'use strict';

// 批量掉线判定: 窗口内(默认 30s)有多少只"不同"的 bot 掉线。
// 用途: 单个 bot 掉线是常态(自动重连), 不值得推送; 但"一次掉一串"通常意味着服务端/网络/
// 进程内存出了大问题(实测: 堆顶到上限时 9 只会被服务端一起 RST), 这种要立刻通知。
// 纯计数逻辑, 不做通知; 由调用方( BotManager )在 triggered 时推送并自行处理冷却之外的重复。

const DEFAULT_CONFIG = {
  enabled: true,
  windowMs: 30000,
  minBots: 3,
  cooldownMs: 600000
};

function toInteger(value, fallback, min) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const truncated = Math.trunc(numeric);
  return truncated >= min ? truncated : fallback;
}

class MassDisconnectTracker {
  constructor(options = {}) {
    this.config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.entries = [];
    this.lastTriggerAt = 0;
    this.triggerCount = 0;
    this.recordCount = 0;
  }

  isEnabled() {
    return this.config.enabled !== false;
  }

  getWindowMs() {
    return toInteger(this.config.windowMs, DEFAULT_CONFIG.windowMs, 1);
  }

  getMinBots() {
    return toInteger(this.config.minBots, DEFAULT_CONFIG.minBots, 1);
  }

  getCooldownMs() {
    return toInteger(this.config.cooldownMs, DEFAULT_CONFIG.cooldownMs, 0);
  }

  prune(now) {
    const cutoff = now - this.getWindowMs();
    while (this.entries.length > 0 && this.entries[0].at < cutoff) {
      this.entries.shift();
    }
  }

  record(botId, reason = '') {
    const result = { triggered: false, cooling: false, count: 0, bots: [], windowMs: this.getWindowMs() };

    if (!this.isEnabled()) return result;

    const now = this.now();
    this.entries.push({
      botId: String(botId || 'unknown'),
      reason: String(reason || ''),
      at: now
    });
    this.recordCount += 1;
    this.prune(now);

    const bots = Array.from(new Set(this.entries.map((entry) => entry.botId)));
    result.count = bots.length;
    result.bots = bots;

    if (bots.length < this.getMinBots()) return result;

    if (now - this.lastTriggerAt < this.getCooldownMs()) {
      result.cooling = true;
      return result;
    }

    this.lastTriggerAt = now;
    this.triggerCount += 1;
    result.triggered = true;
    // 触发后清空, 让下一次"另一波"重新从 0 计数(冷却期内的重复仍然由冷却兜住)
    this.entries = [];
    return result;
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      windowMs: this.getWindowMs(),
      minBots: this.getMinBots(),
      cooldownMs: this.getCooldownMs(),
      pending: this.entries.length,
      recordCount: this.recordCount,
      triggerCount: this.triggerCount,
      lastTriggerAt: this.lastTriggerAt
    };
  }
}

module.exports = {
  MassDisconnectTracker,
  DEFAULT_MASS_DISCONNECT_CONFIG: DEFAULT_CONFIG
};
