'use strict';

// 堆压看护: 进程堆接近 V8 上限时, 与其让 9 个 bot 一起卡死被服务端 RST(实测就是这种表现),
// 不如主动把"嫌疑最大"的那一个 bot 重启掉, 把内存还回去并保住其余 bot。
// 触发条件: heapUsed / heap_size_limit >= thresholdRatio 连续 consecutiveSamples 次;
// 冷却期内只告警不动作, 避免堆还没降下来就连续重启。
// 嫌疑度: 实体表条目数(权重最高) + 该连接累计入站字节。

const v8 = require('v8');

const DEFAULT_CONFIG = {
  enabled: false,
  intervalMs: 10000,
  thresholdRatio: 0.9,
  consecutiveSamples: 3,
  cooldownMs: 600000
};

function toInteger(value, fallback, min) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const truncated = Math.trunc(numeric);
  return truncated >= min ? truncated : fallback;
}

function toRatio(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 1) return fallback;
  return numeric;
}

function defaultHeapLimit() {
  const stats = v8.getHeapStatistics();
  return stats && Number.isFinite(stats.heap_size_limit) ? stats.heap_size_limit : 0;
}

class HeapPressureGuard {
  constructor(options = {}) {
    this.botManager = options.botManager || null;
    this.notifier = options.notifier || null;
    this.logger = options.logger || null;
    this.config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
    this.memoryUsageProvider = typeof options.memoryUsageProvider === 'function'
      ? options.memoryUsageProvider
      : () => process.memoryUsage();
    this.heapLimitProvider = typeof options.heapLimitProvider === 'function'
      ? options.heapLimitProvider
      : defaultHeapLimit;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.timer = null;
    this.streak = 0;
    this.lastActionAt = 0;
    this.actionCount = 0;
    this.lastAction = null;
  }

  isEnabled() {
    return this.config.enabled === true;
  }

  getIntervalMs() {
    return toInteger(this.config.intervalMs, DEFAULT_CONFIG.intervalMs, 1000);
  }

  getThresholdRatio() {
    return toRatio(this.config.thresholdRatio, DEFAULT_CONFIG.thresholdRatio);
  }

  getConsecutiveSamples() {
    return toInteger(this.config.consecutiveSamples, DEFAULT_CONFIG.consecutiveSamples, 1);
  }

  getCooldownMs() {
    return toInteger(this.config.cooldownMs, DEFAULT_CONFIG.cooldownMs, 0);
  }

  start() {
    if (!this.isEnabled() || this.timer) return false;

    this.streak = 0;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.log('warn', `[HEAP] 堆压巡检失败: ${error && error.message ? error.message : error}`);
      }
    }, this.getIntervalMs());

    if (this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }

    return true;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.streak = 0;
  }

  getHeapSample() {
    const usage = this.memoryUsageProvider() || {};
    const heapLimit = Number(this.heapLimitProvider());
    const heapUsed = Number(usage.heapUsed) || 0;
    if (!Number.isFinite(heapLimit) || heapLimit <= 0) {
      return { heapUsed, heapLimit: 0, ratio: 0 };
    }

    return { heapUsed, heapLimit, ratio: heapUsed / heapLimit };
  }

  tick() {
    const sample = this.getHeapSample();
    const result = { ...sample, streak: this.streak, acted: false, action: null };

    if (sample.ratio < this.getThresholdRatio()) {
      this.streak = 0;
      result.streak = 0;
      return result;
    }

    this.streak += 1;
    result.streak = this.streak;
    if (this.streak < this.getConsecutiveSamples()) {
      return result;
    }

    if (this.now() - this.lastActionAt < this.getCooldownMs()) {
      result.cooling = true;
      return result;
    }

    result.action = this.performAction(sample);
    result.acted = result.action.performed === true;
    return result;
  }

  listRuntimes() {
    if (!this.botManager || !this.botManager.runtimes) return [];
    return Array.from(this.botManager.runtimes.values()).filter(Boolean);
  }

  pickVictim() {
    let best = null;

    for (const runtime of this.listRuntimes()) {
      if (!runtime || !runtime.bot || runtime.state !== 'online') continue;
      if (typeof runtime.restart !== 'function') continue;

      const bot = runtime.bot;
      let entities = 0;
      try {
        entities = bot.entities ? Object.keys(bot.entities).length : 0;
      } catch (error) {
        entities = 0;
      }

      let bytesRead = 0;
      try {
        bytesRead = bot._client && bot._client.socket ? Number(bot._client.socket.bytesRead) || 0 : 0;
      } catch (error) {
        bytesRead = 0;
      }

      const score = (entities * 100000) + bytesRead;
      const candidate = {
        runtime,
        botId: runtime.config && runtime.config.id ? runtime.config.id : 'unknown',
        entities,
        bytesRead,
        score
      };

      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }

    return best;
  }

  performAction(sample) {
    this.streak = 0;
    this.lastActionAt = this.now();

    const victim = this.pickVictim();
    const percent = Math.round(sample.ratio * 1000) / 10;
    const usedMb = Math.round(sample.heapUsed / (1024 * 1024));
    const limitMb = Math.round(sample.heapLimit / (1024 * 1024));

    if (!victim) {
      const action = { performed: false, reason: 'no_online_bot', percent, usedMb, limitMb };
      this.lastAction = { ...action, at: this.lastActionAt };
      this.log('warn', `[HEAP] 堆占用 ${percent}% (${usedMb}/${limitMb}MB) 但没有可重启的在线 bot`);
      this.notify({
        type: 'heapPressure',
        key: 'heap:no-victim',
        severity: 'critical',
        body: `MULTIBOT 堆占用 ${percent}% (${usedMb}/${limitMb}MB)，但没有可重启的在线 bot`
      });
      return action;
    }

    const action = {
      performed: true,
      botId: victim.botId,
      entities: victim.entities,
      bytesRead: victim.bytesRead,
      percent,
      usedMb,
      limitMb
    };
    this.lastAction = { ...action, at: this.lastActionAt };
    this.actionCount += 1;

    this.log(
      'warn',
      `[HEAP] 堆占用 ${percent}% (${usedMb}/${limitMb}MB)，重启最重 bot=${victim.botId}`
      + ` (entities=${victim.entities} bytesRead=${Math.round(victim.bytesRead / (1024 * 1024))}MB) 以释放内存`
    );

    this.notify({
      type: 'heapPressure',
      key: `heap:${victim.botId}`,
      severity: 'critical',
      label: victim.botId,
      body: `MULTIBOT 堆占用 ${percent}% (${usedMb}/${limitMb}MB)，已重启 ${victim.botId}`
        + ` (entities=${victim.entities}，入站 ${Math.round(victim.bytesRead / (1024 * 1024))}MB)`
    });

    try {
      const restartResult = victim.runtime.restart('heap_pressure');
      if (restartResult && typeof restartResult.catch === 'function') {
        restartResult.catch((error) => {
          this.log('warn', `[HEAP] 重启 ${victim.botId} 失败: ${error && error.message ? error.message : error}`);
        });
      }
    } catch (error) {
      this.log('warn', `[HEAP] 重启 ${victim.botId} 抛错: ${error && error.message ? error.message : error}`);
    }

    return action;
  }

  notify(payload) {
    const notifier = this.notifier;
    if (!notifier || typeof notifier.notifyEvent !== 'function') return null;
    if (typeof notifier.isEnabled === 'function' && !notifier.isEnabled()) return null;
    if (typeof notifier.isEventsEnabled === 'function' && !notifier.isEventsEnabled()) return null;

    if (typeof notifier.getEventConfig === 'function') {
      const eventConfig = notifier.getEventConfig(payload.type);
      if (eventConfig && eventConfig.enabled === false) return null;
    }

    try {
      const promise = notifier.notifyEvent({
        type: payload.type,
        key: payload.key,
        severity: payload.severity || 'active',
        title: 'MULTIBOT Downdetector',
        body: payload.body,
        label: payload.label || null
      });
      return promise && typeof promise.catch === 'function' ? promise.catch(() => null) : promise;
    } catch (error) {
      return null;
    }
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      intervalMs: this.getIntervalMs(),
      thresholdRatio: this.getThresholdRatio(),
      consecutiveSamples: this.getConsecutiveSamples(),
      cooldownMs: this.getCooldownMs(),
      streak: this.streak,
      actionCount: this.actionCount,
      lastAction: this.lastAction
    };
  }

  log(level, message) {
    if (!this.logger || typeof this.logger[level] !== 'function') {
      if (level === 'warn') console.warn(message);
      return;
    }
    this.logger[level](message);
  }
}

module.exports = {
  HeapPressureGuard,
  DEFAULT_HEAP_PRESSURE_CONFIG: DEFAULT_CONFIG
};
