'use strict';

// 实体表兜底清扫: mineflayer 的 bot.entities 只有两条收缩路径
//   (1) login 包整表清空; (2) entity_destroy 按 id 删除。
// 没有任何按距离/TTL 的兜底清理, 而 fetchEntity() 会对任何"引用未知 id 的包"按需重建实体,
// 所以一旦某次 entity_destroy 漏掉(或服务端在实体离开追踪范围后不再下发), 该实体就会永久留在表里,
// 并在之后被零散的数据包"复活"。在实体洪水场景(刷怪/世吞/掉落物密集)这会无界增长,
// 最终把整个进程的堆顶到上限, 触发长时间 GC 与掉线。
//
// 本清扫器只对"完整模式(有实体表)"的 bot 生效, 每 intervalMs 扫一次:
//   - isValid === false        -> 已死实体, 直接删
//   - 距离超过 maxDistance     -> 服务端早已不再追踪(不会再有包), 删
//   - item 且存活超过 itemTtl  -> 掉落物 5 分钟必消失, 超时即视为幽灵, 删
// 删除前 emit('entityGone') 保持上层语义, 并把被删实体从自己的生成时间表里清掉。

const DEFAULT_CONFIG = {
  enabled: true,
  intervalMs: 30000,
  maxDistance: 96,
  itemTtlMs: 300000,
  minCountToPrune: 200,
  maxRemovalsPerSweep: 20000,
  logIntervalMs: 300000
};

// 生成时间表上限: 防止实体 id 高速复用把 Map 撑大
const MAX_TRACKED_SPAWNS = 50000;

function toInteger(value, fallback, min) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const truncated = Math.trunc(numeric);
  return truncated >= min ? truncated : fallback;
}

function isItemEntity(entity) {
  if (!entity) return false;
  if (entity.name === 'item' || entity.type === 'item') return true;
  return entity.entityType === 'item' || entity.entityType === 'minecraft:item';
}

function hasPosition(position) {
  return Boolean(position)
    && Number.isFinite(position.x)
    && Number.isFinite(position.y)
    && Number.isFinite(position.z);
}

class EntityTablePruner {
  constructor(options = {}) {
    this.logger = options.logger || null;
    this.config = { ...DEFAULT_CONFIG, ...(options.config || {}) };
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.bot = null;
    this.timer = null;
    this.spawnTimes = new Map();
    this.listeners = [];
    this.lastLogAt = 0;
    this.sweepCount = 0;
    this.removedTotal = 0;
    this.lastSweep = null;
  }

  isEnabled() {
    return this.config.enabled === true;
  }

  getIntervalMs() {
    return toInteger(this.config.intervalMs, DEFAULT_CONFIG.intervalMs, 1000);
  }

  getMaxDistance() {
    return toInteger(this.config.maxDistance, DEFAULT_CONFIG.maxDistance, 1);
  }

  getItemTtlMs() {
    return toInteger(this.config.itemTtlMs, DEFAULT_CONFIG.itemTtlMs, 1000);
  }

  getMinCountToPrune() {
    return toInteger(this.config.minCountToPrune, DEFAULT_CONFIG.minCountToPrune, 1);
  }

  getMaxRemovalsPerSweep() {
    return toInteger(this.config.maxRemovalsPerSweep, DEFAULT_CONFIG.maxRemovalsPerSweep, 1);
  }

  getLogIntervalMs() {
    return toInteger(this.config.logIntervalMs, DEFAULT_CONFIG.logIntervalMs, 0);
  }

  start(bot) {
    this.stop();

    if (!bot || !this.isEnabled() || !bot.entities || typeof bot.on !== 'function') {
      return false;
    }

    this.bot = bot;
    const onSpawn = (entity) => {
      if (!entity || entity.id === undefined || entity.id === null) return;
      this.spawnTimes.set(String(entity.id), this.now());
    };
    bot.on('entitySpawn', onSpawn);
    this.listeners.push({ eventName: 'entitySpawn', handler: onSpawn });

    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (error) {
        this.log('warn', `[ENTITY] 清扫失败: ${error && error.message ? error.message : error}`);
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

    if (this.bot && typeof this.bot.removeListener === 'function') {
      for (const listener of this.listeners) {
        this.bot.removeListener(listener.eventName, listener.handler);
      }
    }

    this.listeners = [];
    this.spawnTimes.clear();
    this.bot = null;
  }

  getProtectedIds(bot) {
    const protectedIds = new Set();
    const add = (entity) => {
      if (entity && entity.id !== undefined && entity.id !== null) {
        protectedIds.add(String(entity.id));
      }
    };

    add(bot.entity);
    add(bot.vehicle);

    const passengerSources = [bot.entity && bot.entity.passengers, bot.vehicle && bot.vehicle.passengers];
    for (const passengers of passengerSources) {
      if (!Array.isArray(passengers)) continue;
      for (const passenger of passengers) add(passenger);
    }

    return protectedIds;
  }

  getSelfPosition(bot) {
    const position = bot.entity ? bot.entity.position : null;
    return hasPosition(position) ? position : null;
  }

  isOutOfRange(selfPosition, entityPosition, maxDistanceSq) {
    if (!selfPosition || !hasPosition(entityPosition)) return false;

    const dx = entityPosition.x - selfPosition.x;
    const dy = entityPosition.y - selfPosition.y;
    const dz = entityPosition.z - selfPosition.z;
    return (dx * dx) + (dy * dy) + (dz * dz) > maxDistanceSq;
  }

  isExpiredItem(entity, now, itemTtlMs) {
    if (!isItemEntity(entity)) return false;

    const spawnedAt = this.spawnTimes.get(String(entity.id));
    if (spawnedAt === undefined) return false;
    return now - spawnedAt >= itemTtlMs;
  }

  removeEntity(bot, id, entity) {
    try {
      bot.emit('entityGone', entity);
    } catch (error) {
      this.log('warn', `[ENTITY] 清理时 entityGone 监听抛错: ${error && error.message ? error.message : error}`);
    }

    entity.isValid = false;
    delete bot.entities[id];
    this.spawnTimes.delete(String(entity.id));
  }

  pruneSpawnTimes(bot) {
    if (this.spawnTimes.size > MAX_TRACKED_SPAWNS) {
      this.spawnTimes.clear();
      return;
    }

    for (const key of Array.from(this.spawnTimes.keys())) {
      if (!bot.entities || !Object.prototype.hasOwnProperty.call(bot.entities, key)) {
        this.spawnTimes.delete(key);
      }
    }
  }

  sweep() {
    const stats = {
      checked: 0,
      removed: 0,
      remain: 0,
      invalid: 0,
      far: 0,
      itemTtl: 0
    };

    const bot = this.bot;
    if (!bot || !bot.entities) return stats;

    const ids = Object.keys(bot.entities);
    stats.checked = ids.length;
    stats.remain = ids.length;

    if (ids.length < this.getMinCountToPrune()) {
      this.pruneSpawnTimes(bot);
      this.sweepCount += 1;
      this.lastSweep = { ...stats, at: this.now() };
      return stats;
    }

    const protectedIds = this.getProtectedIds(bot);
    const selfPosition = this.getSelfPosition(bot);
    const maxDistanceSq = this.getMaxDistance() ** 2;
    const itemTtlMs = this.getItemTtlMs();
    const maxRemovals = this.getMaxRemovalsPerSweep();
    const now = this.now();

    for (const id of ids) {
      if (stats.removed >= maxRemovals) break;

      const entity = bot.entities[id];
      if (!entity) continue;
      if (protectedIds.has(String(entity.id))) continue;

      let reason = null;
      if (entity.isValid === false) {
        reason = 'invalid';
      } else if (this.isOutOfRange(selfPosition, entity.position, maxDistanceSq)) {
        reason = 'far';
      } else if (this.isExpiredItem(entity, now, itemTtlMs)) {
        reason = 'itemTtl';
      }

      if (!reason) continue;

      this.removeEntity(bot, id, entity);
      stats.removed += 1;
      stats[reason] += 1;
    }

    this.pruneSpawnTimes(bot);
    stats.remain = Object.keys(bot.entities).length;

    this.sweepCount += 1;
    this.removedTotal += stats.removed;
    this.lastSweep = { ...stats, at: this.now() };

    if (stats.removed > 0) {
      const logIntervalMs = this.getLogIntervalMs();
      if (now - this.lastLogAt >= logIntervalMs) {
        this.lastLogAt = now;
        this.log(
          'warn',
          `[ENTITY] 实体表清理 removed=${stats.removed} remain=${stats.remain}`
          + ` (invalid=${stats.invalid} far=${stats.far} itemTtl=${stats.itemTtl})`
          + ` 阈值: 距离>${this.getMaxDistance()}格 / 掉落物>${Math.round(itemTtlMs / 1000)}s`
        );
      }
    }

    return stats;
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      intervalMs: this.getIntervalMs(),
      maxDistance: this.getMaxDistance(),
      itemTtlMs: this.getItemTtlMs(),
      minCountToPrune: this.getMinCountToPrune(),
      sweepCount: this.sweepCount,
      removedTotal: this.removedTotal,
      trackedSpawns: this.spawnTimes.size,
      lastSweep: this.lastSweep
    };
  }

  log(level, message) {
    if (!this.logger || typeof this.logger[level] !== 'function') return;
    this.logger[level](message);
  }
}

module.exports = {
  EntityTablePruner,
  DEFAULT_ENTITY_PRUNE_CONFIG: DEFAULT_CONFIG
};
