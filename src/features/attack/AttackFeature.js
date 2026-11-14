// 攻击: 对齐 Carpet 假人的"准星射线"语义。
//
// 依据 Carpet 1.21.11 源码(carpet/helpers/EntityPlayerActionPack + script/utils/Tracer):
//   - 目标由"眼睛 + 视线方向"的射线决定, 取最近命中, 且被方块挡住的不算;
//   - 不自动转向; continuous 对实体是空操作(只用于连续挖方块, 本项目不挖方块);
//   - 持续攻击对应 attack interval <n>(单位: 游戏刻)。
//
// 距离口径复用 treefarm 的研究(见 TreeFarmFeature.resolveEyePosition / distanceToBlockCube):
//   眼睛 = 脚部位置 + eyeHeight(站立 1.62);
//   服务端攻击包只校验 眼睛 -> 实体 AABB 最近点 <= ENTITY_INTERACTION_RANGE(3.0) + 3.0 = 6.0,
//   不校验朝向、不校验遮挡。
//
// mineflayer 已提供 bot.entityAtCursor(maxDistance): eye + view dir 射线、以 blockAtCursor 距离为界、
// 取最近命中, 因此"不隔墙"由它保证, 这里不再自己算射线。
const SERVER_ATTACK_RANGE_LIMIT = 6.0;
const PHYSICS_TICK_FALLBACK_MS = 50;
const PHYSICS_TICK_STALE_MS = 100;
const DEFAULT_EYE_HEIGHT = 1.62;
const DEFAULT_ENTITY_WIDTH = 0.6;
const DEFAULT_ENTITY_HEIGHT = 1.8;

// 只允许 LivingEntity(Carpet 的 isPickable 语义)。
// 1.21.x 的 entity.type 是细粒度值(item=other、僵尸=hostile), 不能再用 '!== object' 判断;
// 攻击 ItemEntity / ExperienceOrb 会被服务端直接 disconnect(invalid_entity_attacked)。
const LIVING_ENTITY_TYPES = new Set([
  'player',
  'mob',
  'animal',
  'living',
  'ambient',
  'hostile',
  'passive'
]);

function describeTarget(target) {
  if (!target) return 'unknown';
  return target.username || target.displayName || target.name || String(target.id);
}

class AttackFeature {
  constructor(options = {}) {
    this.logger = options.logger;
    this.config = options.config || {};
    this.bot = null;
    this.mode = 'idle';
    this.intervalTicks = 1;
    this.countdown = 0;
    this.lastTargetId = null;
    this.lastTickAt = 0;
    this.physicsTickHandler = null;
    this.fallbackTimer = null;
    this.warnedMissingEntityCursor = false;
  }

  // ---------- 生命周期 ----------

  attach(bot) {
    this.detach();
    this.bot = bot;
    if (!bot || typeof bot.on !== 'function') return;

    this.physicsTickHandler = () => {
      this.lastTickAt = Date.now();
      this.onTick();
    };
    bot.on('physicsTick', this.physicsTickHandler);

    // physicsTick 只在 physicsEnabled && shouldUsePhysics 时触发(standby/坐骑/respawn 会停),
    // 用低频兜底保证 interval 仍按 20Hz 推进。
    this.fallbackTimer = setInterval(() => {
      if (!this.bot) return;
      if (Date.now() - this.lastTickAt < PHYSICS_TICK_STALE_MS) return;
      this.lastTickAt = Date.now();
      this.onTick();
    }, PHYSICS_TICK_FALLBACK_MS);
    if (typeof this.fallbackTimer.unref === 'function') {
      this.fallbackTimer.unref();
    }

    if (this.config.autoAttack === true) {
      this.startInterval(this.getIntervalTicks(), 'auto');
    }
  }

  detach() {
    if (this.bot && this.physicsTickHandler && typeof this.bot.removeListener === 'function') {
      this.bot.removeListener('physicsTick', this.physicsTickHandler);
    }

    this.physicsTickHandler = null;
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }

    this.mode = 'idle';
    this.countdown = 0;
    this.lastTargetId = null;
    this.bot = null;
  }

  // 只停自动攻击, 保留 bot 与 tick 监听(stop 命令会走这里)
  stop() {
    this.mode = 'idle';
    this.countdown = 0;
    this.lastTargetId = null;
  }

  getState() {
    return {
      mode: this.mode,
      intervalTicks: this.intervalTicks,
      range: this.getRange(),
      attacking: this.mode === 'interval',
      lastTargetId: this.lastTargetId
    };
  }

  // ---------- 配置 ----------

  // @n 的"最近实体"选取半径(历史字段, 保持原语义)
  getAttackRange() {
    const value = Number.parseFloat(this.config.attackRange);
    return Number.isFinite(value) && value > 0 ? value : 3;
  }

  // 射线选目标距离; 未配置时按 Carpet: 创造 5.0 / 其他 4.5
  getRange() {
    const configured = Number.parseFloat(this.config.range);
    if (Number.isFinite(configured) && configured > 0) return configured;

    const creative = Boolean(this.bot && this.bot.game && this.bot.game.gameMode === 'creative');
    return creative ? 5 : 4.5;
  }

  getIntervalTicks() {
    const configured = Number.parseInt(this.config.intervalTicks, 10);
    if (Number.isFinite(configured) && configured > 0) return configured;

    const legacyMs = Number.parseInt(this.config.attackInterval, 10);
    if (Number.isFinite(legacyMs) && legacyMs > 0) return Math.max(1, Math.round(legacyMs / 50));
    return 1;
  }

  getTargetFilter() {
    const targetFilter = this.config.targetFilter || {};
    return {
      excludePlayers: targetFilter.excludePlayers === true,
      excludeItems: targetFilter.excludeItems !== false,
      targetTypes: Array.isArray(targetFilter.targetTypes)
        ? targetFilter.targetTypes.map((value) => String(value).toLowerCase()).filter(Boolean)
        : []
    };
  }

  // ---------- 目标判定 ----------

  matchesTargetTypes(entity, targetTypes) {
    if (!targetTypes.length) return true;

    const entityType = String(entity.type || '').toLowerCase();
    const entityName = String(entity.name || '').toLowerCase();
    const entityDisplayName = String(entity.displayName || '').toLowerCase();

    return targetTypes.some((targetType) => {
      // 'mob' 是历史写法, 在 1.21.x 里 entity.type 已是 hostile/animal/passive 等细粒度值
      if (targetType === 'mob') {
        return entityType !== 'player' && LIVING_ENTITY_TYPES.has(entityType);
      }

      if (targetType === 'player' || targetType === 'object' || targetType === 'item' || targetType === 'orb') {
        return entityType === targetType;
      }

      return entityType === targetType || entityName === targetType || entityDisplayName === targetType;
    });
  }

  isSpectatorPlayer(entity) {
    if (!this.bot || !entity || entity.type !== 'player' || !entity.username) return false;
    const info = this.bot.players && this.bot.players[entity.username];
    return Boolean(info && String(info.gamemode || '').toLowerCase() === 'spectator');
  }

  isAllowedTarget(entity) {
    if (!this.bot || !this.bot.entity || !entity || !entity.position) return false;
    if (entity === this.bot.entity) return false;
    if (entity.isValid === false) return false;

    const entityType = String(entity.type || '').toLowerCase();
    if (!LIVING_ENTITY_TYPES.has(entityType)) return false;
    if (this.isSpectatorPlayer(entity)) return false;

    const targetFilter = this.getTargetFilter();
    if (targetFilter.excludePlayers && entityType === 'player') return false;
    if (targetFilter.excludeItems && (entityType === 'item' || entityType === 'orb')) return false;
    if (!this.matchesTargetTypes(entity, targetFilter.targetTypes)) return false;

    if (entity.health !== undefined && entity.health <= 0) return false;

    return true;
  }

  resolveEyePosition() {
    const entity = this.bot && this.bot.entity;
    if (!entity || !entity.position) return null;

    const eyeHeight = Number.isFinite(entity.eyeHeight) ? entity.eyeHeight : DEFAULT_EYE_HEIGHT;
    return {
      x: entity.position.x,
      y: entity.position.y + eyeHeight,
      z: entity.position.z
    };
  }

  // 眼睛 -> 实体 AABB 最近点距离(服务端 attack 包的判定口径)
  distanceToEntityBox(eye, entity) {
    const position = entity && entity.position;
    if (!eye || !position) return Infinity;

    const height = Number.isFinite(entity.height) ? entity.height : DEFAULT_ENTITY_HEIGHT;
    const halfWidth = (Number.isFinite(entity.width) ? entity.width : DEFAULT_ENTITY_WIDTH) / 2;
    const minX = position.x - halfWidth;
    const maxX = position.x + halfWidth;
    const minY = position.y;
    const maxY = position.y + height;
    const minZ = position.z - halfWidth;
    const maxZ = position.z + halfWidth;

    const dx = Math.max(minX - eye.x, 0, eye.x - maxX);
    const dy = Math.max(minY - eye.y, 0, eye.y - maxY);
    const dz = Math.max(minZ - eye.z, 0, eye.z - maxZ);
    return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
  }

  isWithinServerAttackRange(entity) {
    const eye = this.resolveEyePosition();
    if (!eye) return false;
    return this.distanceToEntityBox(eye, entity) <= SERVER_ATTACK_RANGE_LIMIT;
  }

  warnMissingEntityCursor() {
    if (this.warnedMissingEntityCursor) return;
    this.warnedMissingEntityCursor = true;
    if (this.logger) {
      this.logger.warn('[ATTACK] bot.entityAtCursor 不可用(需要 mineflayer ray_trace 插件), 射线攻击已跳过');
    }
  }

  // 射线选目标: 视线正前方 + 方块遮挡之外 + 最近命中
  findRayTarget() {
    if (!this.bot || !this.bot.entity) return null;
    if (typeof this.bot.entityAtCursor !== 'function') {
      this.warnMissingEntityCursor();
      return null;
    }

    let target = null;
    try {
      target = this.bot.entityAtCursor(this.getRange());
    } catch (error) {
      target = null;
    }

    if (!target) return null;
    if (!this.isAllowedTarget(target)) return null;
    if (!this.isWithinServerAttackRange(target)) return null;
    return target;
  }

  findNearestAttackableTarget() {
    if (!this.bot || !this.bot.entity || typeof this.bot.nearestEntity !== 'function') {
      return null;
    }

    const range = this.getAttackRange();
    return this.bot.nearestEntity((entity) => {
      if (!this.isAllowedTarget(entity)) return false;
      return this.bot.entity.position.distanceTo(entity.position) <= range;
    });
  }

  // ---------- 攻击执行 ----------

  attackTarget(target) {
    if (!this.bot || !this.bot.entity) {
      throw new Error('bot not connected');
    }
    if (!target || !target.position) {
      throw new Error('target not found');
    }

    // bot.attack 自带 swing(use_entity + arm_animation); 不额外发 swing
    this.bot.attack(target);

    const name = describeTarget(target);
    if (name !== this.lastTargetId) {
      this.lastTargetId = name;
      if (this.logger) {
        this.logger.info(`[ATTACK] target=${name} mode=${this.mode}`);
      }
    }

    return true;
  }

  // ---------- 状态机 ----------

  onTick() {
    if (!this.bot || !this.bot.entity) return;
    if (this.mode !== 'interval') return;

    if (this.countdown > 0) {
      this.countdown -= 1;
    }
    if (this.countdown > 0) return;

    this.countdown = this.intervalTicks;

    const target = this.findRayTarget();
    if (!target) {
      this.lastTargetId = null;
      return;
    }

    try {
      this.attackTarget(target);
    } catch (error) {
      if (this.logger) {
        this.logger.warn('[ATTACK] interval attack failed', error && error.message ? error.message : error);
      }
    }
  }

  startOnce(context) {
    if (!this.bot || !this.bot.entity) {
      if (context) context.replyError('机器人尚未完全生成，无法攻击。');
      return false;
    }

    const target = this.findRayTarget();
    if (!target) {
      if (context) context.replyError('视线内没有可攻击目标');
      return false;
    }

    try {
      this.lastTargetId = null;
      this.attackTarget(target);
      if (context) context.replyInfo(`已攻击 ${describeTarget(target)}`);
      return true;
    } catch (error) {
      if (context) context.replyError(`攻击失败: ${error.message}`);
      return false;
    }
  }

  startInterval(ticks, source = 'command') {
    const intervalTicks = Number.isFinite(Number(ticks)) && Number(ticks) > 0
      ? Math.floor(Number(ticks))
      : 1;

    this.mode = 'interval';
    this.intervalTicks = intervalTicks;
    this.countdown = intervalTicks;
    this.lastTargetId = null;

    if (this.logger) {
      this.logger.info(`[ATTACK] interval start ticks=${intervalTicks} source=${source}`);
    }
    return true;
  }

  // Carpet 语义: continuous 对实体是空操作(只用于连续挖方块); 本项目不挖方块, 因此不会攻击
  startContinuous() {
    this.mode = 'continuous';
    this.countdown = 0;
    this.lastTargetId = null;
    if (this.logger) {
      this.logger.info('[ATTACK] continuous start (no entity attack, Carpet semantics)');
    }
  }

  // ---------- 命令 ----------

  async handleAttackCommand(context, parts = []) {
    const sub = String(parts[1] || '').trim().toLowerCase();

    if (sub === '') {
      this.startOnce(context);
      return true;
    }

    if (sub === 'once') {
      this.startOnce(context);
      return true;
    }

    if (sub === 'continuous' || sub === 'cont') {
      this.startContinuous();
      context.replyInfo('continuous 模式按 Carpet 语义仅用于连续挖方块；本项目不支持挖方块，不会攻击实体。持续攻击请使用 attack interval <n>');
      return true;
    }

    if (sub === 'interval') {
      const raw = parts[2] === undefined ? '' : String(parts[2]).trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1) {
        context.replyError('用法: attack interval <ticks>（>=1 的整数）');
        return true;
      }

      const ticks = Number(raw);
      this.startInterval(ticks, 'command');

      const range = this.getRange();
      const suffix = range > SERVER_ATTACK_RANGE_LIMIT
        ? `; 注意: 配置距离 ${range} 已超过服务端实体攻击距离上限 ${SERVER_ATTACK_RANGE_LIMIT}，超出部分不会生效`
        : '';
      context.replyInfo(`持续攻击已开启 ticks=${ticks}${suffix}`);
      return true;
    }

    if (sub === 'stop' || sub === 'off') {
      const wasActive = this.mode !== 'idle';
      this.stop();
      context.replyInfo(wasActive ? '已停止自动攻击' : '当前未在自动攻击');
      return true;
    }

    if (sub === '@n') {
      return this.handleAttackNearestCommand(context);
    }

    context.replyError('用法: attack [once|interval <ticks>|continuous|stop|@n]');
    return true;
  }

  async handleAttackNearestCommand(context) {
    if (!this.bot || !this.bot.entity) {
      context.replyError('机器人尚未完全生成，无法攻击。');
      return true;
    }

    const target = this.findNearestAttackableTarget();
    if (!target) {
      context.replyError('在攻击范围内没有找到可攻击的实体。');
      return true;
    }

    try {
      if (typeof this.bot.lookAt === 'function') {
        try {
          await this.bot.lookAt(target.position, true);
        } catch (error) {
        }
      }

      // 转向后复核: 射线必须命中同一个目标, 否则视为被遮挡, 不发攻击包
      if (typeof this.bot.entityAtCursor === 'function') {
        let hit = null;
        try {
          hit = this.bot.entityAtCursor(this.getRange());
        } catch (error) {
          hit = null;
        }

        if (hit !== target) {
          context.replyError('目标被遮挡，未发送攻击');
          return true;
        }
      }

      this.lastTargetId = null;
      this.attackTarget(target);
      context.replyInfo(`正在攻击 ${describeTarget(target)}`);
    } catch (error) {
      context.replyError(`攻击失败: ${error.message}`);
    }

    return true;
  }
}

module.exports = {
  AttackFeature,
  SERVER_ATTACK_RANGE_LIMIT
};
