const { Vec3 } = require('vec3');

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
// continuous 挖掘: 以世界/服务端状态为准(客户端会在 finishDigging 时乐观置 air)。
// 目标方块连续 N 个 tick 都是 air 才计为"已破坏", 避免多阶段方块/被拒挖掘造成虚报。
const DEFAULT_DIG_AIR_CONFIRM_TICKS = 4;
const DEFAULT_DIG_RETRY_DELAY_MS = 120;
const DEFAULT_DIG_MAX_ATTEMPTS = 16;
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
    this.capabilities = {
      entityHandling: options.capabilities?.entityHandling !== false,
      terrainHandling: options.capabilities?.terrainHandling !== false
    };
    this.bot = null;
    this.mode = 'idle';
    this.intervalTicks = 1;
    this.countdown = 0;
    this.lastTargetId = null;
    this.lastTickAt = 0;
    this.physicsTickHandler = null;
    this.fallbackTimer = null;
    this.warnedMissingEntityCursor = false;
    this.warnedMissingDigApi = false;
    this.digTargetKey = null;
    this.digBlockName = null;
    this.digTargetPosition = null;
    this.digStartedAt = 0;
    this.digTimeoutAt = 0;
    this.digInFlight = false;
    this.digAttempts = 0;
    this.digBlocks = 0;
    this.digAirTicks = 0;
    this.digRetryAt = 0;
    this.digCooldownKey = null;
    this.digCooldownUntil = 0;
    this.digAirConfirmTicks = Number.isInteger(options.digAirConfirmTicks) && options.digAirConfirmTicks > 0
      ? options.digAirConfirmTicks
      : DEFAULT_DIG_AIR_CONFIRM_TICKS;
    this.digRetryDelayMs = Number.isFinite(options.digRetryDelayMs)
      ? Math.max(0, options.digRetryDelayMs)
      : DEFAULT_DIG_RETRY_DELAY_MS;
    this.digMaxAttempts = Number.isInteger(options.digMaxAttempts) && options.digMaxAttempts > 0
      ? options.digMaxAttempts
      : DEFAULT_DIG_MAX_ATTEMPTS;
  }

  getCapabilities() {
    return {
      entityHandling: this.capabilities.entityHandling !== false,
      terrainHandling: this.capabilities.terrainHandling !== false
    };
  }

  isEntityHandlingEnabled() {
    return this.getCapabilities().entityHandling;
  }

  isTerrainHandlingEnabled() {
    return this.getCapabilities().terrainHandling;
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
      if (this.isEntityHandlingEnabled()) {
        this.startInterval(this.getIntervalTicks(), 'auto');
      } else if (this.logger) {
        this.logger.info('[CAP] skip autoAttack because entityHandling=false');
      }
    }
  }

  detach() {
    this.cancelDig('detach');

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

  // 只停自动攻击/持续挖掘, 保留 bot 与 tick 监听(stop 命令会走这里)
  stop() {
    this.cancelDig('stop');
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
      digging: Boolean(this.digTargetKey),
      digTarget: this.digTargetKey,
      digBlock: this.digBlockName,
      digBlocks: this.digBlocks,
      digAttempts: this.digAttempts,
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

  // 服务端方块交互上限: 生存 4.5+1.0=5.5, 创造 5.0+1.0=6.0(眼睛->方块 AABB)
  getBlockReachLimit() {
    const creative = Boolean(this.bot && this.bot.game && this.bot.game.gameMode === 'creative');
    return creative ? 6 : 5.5;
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

    if (this.mode === 'continuous') {
      this.continuousTick();
      return;
    }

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

  // ---------- continuous: 持续挖准星方块(Carpet continuous 的 BLOCK 分支) ----------

  continuousTick() {
    if (!this.bot || !this.bot.entity) return;

    const canRaycast = typeof this.bot.blockAtCursor === 'function'
      || (this.bot.world
        && typeof this.bot.world.raycast === 'function'
        && typeof this.bot.blockAt === 'function');

    if (!canRaycast || typeof this.bot.dig !== 'function') {
      if (!this.warnedMissingDigApi) {
        this.warnedMissingDigApi = true;
        if (this.logger) {
          this.logger.warn('[ATTACK] continuous 需要 blockAtCursor/bot.dig(terrainHandling 或完整插件), 已跳过');
        }
      }
      return;
    }

    const range = this.getRange();

    // 已有目标: 先按目标坐标复核是否真的消失(以世界状态为准, 不信任 dig promise)
    if (this.digTargetKey) {
      this.pollDigTarget();
      return;
    }

    // Carpet: continuous 不打实体; 实体比方块更近时不攻击, 也不越过它挖
    // 只有 LivingEntity 算挡路(Carpet 的射线只命中 isPickable 实体);
    // 掉落物/经验球等 type=other 的实体不参与, 否则生存挖矿掉的方块会把自己卡住。
    // 另外 entityAtCursor 可能把 bot 自身也选中(自身盒包住眼睛), 必须先排除。
    if (typeof this.bot.entityAtCursor === 'function') {
      let entity = null;
      try {
        entity = this.bot.entityAtCursor(range);
      } catch (error) {
        entity = null;
      }

      const blocksDigging = entity
        && entity !== this.bot.entity
        && entity.id !== this.bot.entity.id
        && LIVING_ENTITY_TYPES.has(String(entity.type || '').toLowerCase());

      if (blocksDigging) {
        return;
      }
    }

    let block = null;
    try {
      block = this.resolveBlockFromHit(this.resolveViewHit(range));
    } catch (error) {
      block = null;
    }

    if (!block || !block.position || block.diggable !== true) {
      return;
    }

    const key = `${block.position.x},${block.position.y},${block.position.z}`;

    // 连续多次仍挖不掉的方块(基岩类/工具不匹配等)冷却 2 秒, 避免每 tick 重试
    if (key === this.digCooldownKey && Date.now() < this.digCooldownUntil) {
      return;
    }

    this.beginDig(block, key);
  }

  pollDigTarget() {
    const key = this.digTargetKey;
    const position = this.digTargetPosition;
    if (!key || !position) {
      this.clearDigState();
      return;
    }

    const now = Date.now();
    if (this.digTimeoutAt > 0 && now > this.digTimeoutAt) {
      if (this.logger) {
        this.logger.warn(`[ATTACK] continuous dig timeout target=${key} attempts=${this.digAttempts}`);
      }
      this.giveUpDig(key);
      return;
    }

    let current = null;
    if (this.bot && typeof this.bot.blockAt === 'function') {
      try {
        current = this.bot.blockAt(position);
      } catch (error) {
        current = null;
      }
    }

    // 方块连续 N tick 为 air 才计为已破坏(抵消客户端乐观置 air 与多阶段方块)
    if (current && typeof current.name === 'string' && current.name === 'air') {
      this.digAirTicks += 1;
      if (this.digAirTicks >= this.digAirConfirmTicks) {
        this.digBlocks += 1;
        if (this.logger) {
          this.logger.info(`[ATTACK] continuous dig done target=${key} blocks=${this.digBlocks}`);
        }
        this.clearDigState();
      }
      return;
    }

    this.digAirTicks = 0;

    if (!current || typeof current.name !== 'string') {
      this.digRetryAt = now + this.digRetryDelayMs;
      return;
    }

    if (this.digInFlight) return;
    if (now < this.digRetryAt) return;

    if (this.digAttempts >= this.digMaxAttempts) {
      if (this.logger) {
        this.logger.warn(`[ATTACK] continuous dig give up target=${key} attempts=${this.digAttempts}`);
      }
      this.giveUpDig(key);
      return;
    }

    this.beginDig(current, key, true);
  }

  beginDig(block, key, keepTarget = false) {
    if (!keepTarget) {
      this.digTargetKey = key;
      this.digBlockName = block.name;
      this.digTargetPosition = block.position;
      this.digAttempts = 0;
      this.digAirTicks = 0;
      this.digStartedAt = Date.now();
      this.digTimeoutAt = Date.now() + Math.max(4000, this.getDigTimeoutMs(block) * 3);
      if (this.logger) {
        this.logger.info(`[ATTACK] continuous dig start target=${key} block=${block.name}`);
      }
    }

    this.digAttempts += 1;
    this.digInFlight = true;
    this.digRetryAt = 0;

    if (!this.digTargetPosition) {
      this.digTargetPosition = block.position;
    }

    let digPromise = null;
    try {
      digPromise = this.bot.dig(block, 'ignore');
    } catch (error) {
      this.digInFlight = false;
      if (this.logger) {
        this.logger.warn('[ATTACK] continuous dig failed', error && error.message ? error.message : error);
      }
      this.digRetryAt = Date.now() + this.digRetryDelayMs;
      return;
    }

    if (!digPromise || typeof digPromise.then !== 'function') {
      this.digInFlight = false;
      this.digRetryAt = Date.now() + this.digRetryDelayMs;
      return;
    }

    const settle = (error) => {
      if (error && this.logger) {
        this.logger.warn('[ATTACK] continuous dig failed', error && error.message ? error.message : error);
      }
      if (this.digTargetKey !== key) return;

      this.digInFlight = false;
      this.digRetryAt = Date.now() + this.digRetryDelayMs;
    };

    digPromise.then(() => settle(null)).catch((error) => settle(error));
  }

  giveUpDig(key) {
    if (this.bot && typeof this.bot.stopDigging === 'function') {
      try {
        this.bot.stopDigging();
      } catch (error) {
      }
    }

    this.digCooldownKey = key;
    this.digCooldownUntil = Date.now() + 2000;
    this.clearDigState();
  }

  // 视线射线命中: bot.blockAtCursor 返回的是 world.raycast 的原始命中({position, face, intersect}),
  // 且 mineflayer 的 blockAtEntityCursor 用 falsy 判断 yaw/pitch —— 恰好为 0 时会返回 null,
  // 这里退回自己按 yaw/pitch 手算一次射线。
  resolveViewHit(range) {
    if (!this.bot) return null;

    if (typeof this.bot.blockAtCursor === 'function') {
      try {
        const hit = this.bot.blockAtCursor(range);
        if (hit) return hit;
      } catch (error) {
      }
    }

    if (!this.bot.world || typeof this.bot.world.raycast !== 'function') return null;

    const eye = this.resolveEyePosition();
    const entity = this.bot && this.bot.entity;
    if (!eye || !entity) return null;

    const yaw = Number.isFinite(entity.yaw) ? entity.yaw : 0;
    const pitch = Number.isFinite(entity.pitch) ? entity.pitch : 0;
    const cosPitch = Math.cos(pitch);
    const direction = new Vec3(
      -Math.sin(yaw) * cosPitch,
      Math.sin(pitch),
      -Math.cos(yaw) * cosPitch
    );

    try {
      return this.bot.world.raycast(new Vec3(eye.x, eye.y, eye.z), direction, range);
    } catch (error) {
      return null;
    }
  }

  // 原始命中 -> Block(带 diggable/name/digTime)
  resolveBlockFromHit(hit) {
    if (!hit) return null;

    if (hit.diggable !== undefined || typeof hit.digTime === 'function') {
      return hit;
    }

    if (!hit.position || !this.bot || typeof this.bot.blockAt !== 'function') {
      return null;
    }

    try {
      return this.bot.blockAt(hit.position);
    } catch (error) {
      return null;
    }
  }

  getDigTimeoutMs(block) {
    let digTime = 2000;
    if (this.bot && typeof this.bot.digTime === 'function') {
      try {
        const value = this.bot.digTime(block);
        if (Number.isFinite(value)) digTime = Math.max(0, value);
      } catch (error) {
      }
    }

    return Math.max(2000, digTime + 2000);
  }

  cancelDig(reason) {
    if (!this.digTargetKey) return;

    if (reason === 'timeout' && this.logger) {
      this.logger.warn(`[ATTACK] continuous dig cancelled target=${this.digTargetKey} reason=${reason}`);
    }

    if (this.bot && typeof this.bot.stopDigging === 'function') {
      try {
        this.bot.stopDigging();
      } catch (error) {
      }
    }

    this.clearDigState();
  }

  clearDigState() {
    this.digTargetKey = null;
    this.digBlockName = null;
    this.digTargetPosition = null;
    this.digStartedAt = 0;
    this.digTimeoutAt = 0;
    this.digInFlight = false;
    this.digAttempts = 0;
    this.digAirTicks = 0;
    this.digRetryAt = 0;
  }

  startOnce(context) {
    if (!this.isEntityHandlingEnabled()) {
      if (context) context.replyError('该实例已禁用实体处理，无法执行 attack once');
      return false;
    }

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
    if (!this.isEntityHandlingEnabled()) {
      if (this.logger) {
        this.logger.info(`[CAP] skip attack interval because entityHandling=false source=${source}`);
      }
      return false;
    }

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

  // Carpet 语义: continuous = 按住左键, 只挖准星方块, 不打实体
  startContinuous() {
    this.cancelDig('restart');
    this.mode = 'continuous';
    this.countdown = 0;
    this.lastTargetId = null;
    this.digBlocks = 0;
    this.digAttempts = 0;
    this.digCooldownKey = null;
    this.digCooldownUntil = 0;
    if (this.logger) {
      this.logger.info('[ATTACK] continuous start (dig look-target blocks, no entity attack)');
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
      if (!this.isTerrainHandlingEnabled()) {
        context.replyError('该实例已禁用地形处理，无法执行 attack continuous');
        return true;
      }

      this.startContinuous();

      const range = this.getRange();
      const suffix = range > this.getBlockReachLimit()
        ? `; 注意: 配置距离 ${range} 已超过服务端方块交互上限 ${this.getBlockReachLimit()}，超出部分不会生效`
        : '';
      context.replyInfo(`持续挖掘已开启（准星方块）${suffix}`);
      return true;
    }

    if (sub === 'interval') {
      const raw = parts[2] === undefined ? '' : String(parts[2]).trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1) {
        context.replyError('用法: attack interval <ticks>（>=1 的整数）');
        return true;
      }

      const ticks = Number(raw);
      if (!this.startInterval(ticks, 'command')) {
        context.replyError('该实例已禁用实体处理，无法执行 attack interval');
        return true;
      }

      const range = this.getRange();
      const suffix = range > SERVER_ATTACK_RANGE_LIMIT
        ? `; 注意: 配置距离 ${range} 已超过服务端实体攻击距离上限 ${SERVER_ATTACK_RANGE_LIMIT}，超出部分不会生效`
        : '';
      context.replyInfo(`持续攻击已开启 ticks=${ticks}${suffix}`);
      return true;
    }

    if (sub === 'stop' || sub === 'off') {
      const wasDigging = this.mode === 'continuous';
      const wasActive = this.mode !== 'idle';
      const digBlocks = this.digBlocks;
      this.stop();

      if (!wasActive) {
        context.replyInfo('当前未在自动攻击');
      } else if (wasDigging && digBlocks > 0) {
        context.replyInfo(`已停止持续挖掘（共挖 ${digBlocks} 个方块）`);
      } else if (wasDigging) {
        context.replyInfo('已停止持续挖掘');
      } else {
        context.replyInfo('已停止自动攻击');
      }
      return true;
    }

    if (sub === '@n') {
      return this.handleAttackNearestCommand(context);
    }

    context.replyError('用法: attack [once|interval <ticks>|continuous|stop|@n]');
    return true;
  }

  async handleAttackNearestCommand(context) {
    if (!this.isEntityHandlingEnabled()) {
      context.replyError('该实例已禁用实体处理，无法执行 attack @n');
      return true;
    }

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
