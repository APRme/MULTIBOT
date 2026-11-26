const { parseMovementOptions } = require('../util/pathfinding');
const { replyLinesSpaced } = require('../util/replySpacing');
const { normalizeUseItemHand } = require('../features/useItem/UseItemFeature');
const { isPlayerListed } = require('../features/trustedPlayers/TrustedPlayersStore');

class CommandDispatcher {
  constructor(options = {}) {
    this.runtime = options.runtime;
    this.logger = options.logger;
    this.lockFeature = options.lockFeature;
    this.trustedPlayersStore = options.trustedPlayersStore || null;
    this.semiTrustedPlayersStore = options.semiTrustedPlayersStore || null;
    this.inventoryFeature = options.inventoryFeature;
    this.movementFeature = options.movementFeature;
    this.rideFeature = options.rideFeature;
    this.fishFeature = options.fishFeature;
    this.vaultFeature = options.vaultFeature;
    this.attackFeature = options.attackFeature;
    this.entityInteractFeature = options.entityInteractFeature;
    this.blockUseFeature = options.blockUseFeature;
    this.useItemFeature = options.useItemFeature;
    this.digFeature = options.digFeature;
    this.cplaceFeature = options.cplaceFeature;
    this.scriptFeature = options.scriptFeature;
    this.recorderFeature = options.recorderFeature;
    this.teleportFeature = options.teleportFeature;
    this.eatFeature = options.eatFeature;
    this.treeFarmFeature = options.treeFarmFeature;
    this.windowFeature = options.windowFeature;
  }

  getCapabilities() {
    if (this.runtime && typeof this.runtime.getCapabilities === 'function') {
      return this.runtime.getCapabilities();
    }

    return {
      entityHandling: true,
      terrainHandling: true,
      inventoryHandling: true
    };
  }

  isEntityHandlingEnabled() {
    return this.getCapabilities().entityHandling !== false;
  }

  isTerrainHandlingEnabled() {
    return this.getCapabilities().terrainHandling !== false;
  }

  isInventoryHandlingEnabled() {
    return this.getCapabilities().inventoryHandling !== false;
  }

  formatCapabilitySuffix(requirements = {}) {
    const disabled = [];

    if (requirements.entityHandling === true && !this.isEntityHandlingEnabled()) {
      disabled.push('entityHandling');
    }

    if (requirements.terrainHandling === true && !this.isTerrainHandlingEnabled()) {
      disabled.push('terrainHandling');
    }

    if (requirements.inventoryHandling === true && !this.isInventoryHandlingEnabled()) {
      disabled.push('inventoryHandling');
    }

    return disabled.length > 0 ? ` [已禁用: ${disabled.join('+')}]` : '';
  }

  ensureCapabilities(context, commandLabel, requirements = {}) {
    const disabled = [];

    if (requirements.entityHandling === true && !this.isEntityHandlingEnabled()) {
      disabled.push('实体处理');
    }

    if (requirements.terrainHandling === true && !this.isTerrainHandlingEnabled()) {
      disabled.push('地形处理');
    }

    if (requirements.inventoryHandling === true && !this.isInventoryHandlingEnabled()) {
      disabled.push('背包处理');
    }

    if (disabled.length === 0) {
      return true;
    }

    context.replyError(`该实例已禁用${disabled.join('和')}，无法执行 ${commandLabel}`);
    return false;
  }

  ensureEntityHandling(context, commandLabel) {
    return this.ensureCapabilities(context, commandLabel, { entityHandling: true });
  }

  ensureTerrainHandling(context, commandLabel) {
    return this.ensureCapabilities(context, commandLabel, { terrainHandling: true });
  }

  ensureEntityAndTerrainHandling(context, commandLabel) {
    return this.ensureCapabilities(context, commandLabel, {
      entityHandling: true,
      terrainHandling: true
    });
  }

  // 权限档位: full = 受信任玩家/面板/控制台/脚本调度; semi = 半信任玩家; none = 未知玩家。
  // 必须每条命令按 context.sender 现算:
  // - 名单文件热重载后立即生效(不能缓存到连接期);
  // - broadcast 会把 source/sender 复制到其它 bot, 只有按 sender 重算才不会绕过权限。
  resolvePlayerTier(context) {
    // 没接入任何名单时(单测/嵌入式调用)不做档位判断, 保持历史行为
    if (!this.trustedPlayersStore && !this.semiTrustedPlayersStore) return 'full';
    if (!context || !context.sender) return 'full';
    if (context.source !== 'whisper' && context.source !== 'broadcast') return 'full';
    if (isPlayerListed(this.trustedPlayersStore, context.sender)) return 'full';
    if (isPlayerListed(this.semiTrustedPlayersStore, context.sender)) return 'semi';
    return 'none';
  }

  // 半信任玩家只放行这两条命令; 它们在 dispatch 开头就由 LockFeature 处理掉,
  // 这里保留白名单是为了语义明确, 也防止将来处理顺序变化后误放行其它命令。
  isSemiTrustedAllowedCommand(command) {
    const normalized = String(command || '').toLowerCase();
    return normalized === 'lock' || normalized === 'unlock';
  }

  getHelpLines() {
    const capabilities = this.getCapabilities();
    const withCapability = (line, requirements) => `  ${line}${this.formatCapabilitySuffix(requirements)}`;

    return [
      '可用命令:',
      '  health',
      '  getpos',
      '  getping',
      '  send <内容>',
      '  broadcast send <内容> | broadcast inv <子命令> | broadcast eat <物品id>',
      '  inv ...',
      '  chest <info|click|swap|drag|move|close|help>',
      '  changeslot <1-9|info>',
      '  look <yaw> <pitch>',
      withCapability('goto <x> <y> <z> [选项...]', { terrainHandling: true }),
      '  shift',
      '  circle',
      '  ride | ride <uuid>',
      withCapability('ride player | ride w [a]', { entityHandling: true, terrainHandling: true }),
      withCapability('fish', { entityHandling: true }),
      withCapability('eat <物品id>', { inventoryHandling: true }),
      withCapability('autoeat [on|off|status]', { inventoryHandling: true }),
      '  treefarm start <x> <y> <z> | treefarm stop | treefarm status',
      withCapability('attack [once|interval <ticks>|stop]', { entityHandling: true }),
      withCapability('attack continuous (持续挖准星方块)', { terrainHandling: true }),
      withCapability('attack @n', { entityHandling: true }),
      withCapability('interact @n', { entityHandling: true }),
      withCapability('useitem [mainhand|offhand]（使用手中物品/准星方块）', { inventoryHandling: true }),
      withCapability('useitem <x> <y> <z> [mainhand|offhand]', { terrainHandling: true }),
      withCapability('useblock <x> <y> <z>', { terrainHandling: true }),
      withCapability('cuseblock <x> <y> <z>', { terrainHandling: true }),
      '  stopplace',
      withCapability('dig <x> <y> <z>', { terrainHandling: true }),
      withCapability('dig <x1> <y1> <z1> <x2> <y2> <z2>', { terrainHandling: true }),
      '  stopdig',
      withCapability('cplace [间隔ms] [stop|nostop]', { terrainHandling: true }),
      '  stopcplace',
      '  vault [x y z]',
      '  vaultqueue <玩家名...> [--settle=ms] [--delay=ms] [--at=x,y,z] [--no-back]   (只保存配置到内存)',
      '  vaultqueue --start   (执行队列) | vaultqueue stop   (停止运行中的队列)',
      '  vaultqueue --reset   (清空已保存的配置)',
      '  script <文件>',
      '  stopscript',
      '  reloadwhitelist',
      '  recordstatus',
      '  finishrecord',
      '  abortrecord',
      withCapability('entity list', { entityHandling: true }),
      '  lock / unlock',
      '  lockstatus（查看所有在线 bot 锁状态）',
      `当前能力: entityHandling=${capabilities.entityHandling ? 'on' : 'off'} terrainHandling=${capabilities.terrainHandling ? 'on' : 'off'} inventoryHandling=${capabilities.inventoryHandling ? 'on' : 'off'}`
    ];
  }

  async dispatch(content, context) {
    const trimmed = String(content || '').trim();
    if (!trimmed) {
      return true;
    }

    const rawParts = trimmed.split(/\s+/).filter(Boolean);
    const lowerParts = rawParts.map((part) => part.toLowerCase());
    const command = lowerParts[0] || '';

    // 档位检查放在 lock/unlock 之前: 名单外(none)一律静默; 半信任(semi)只放行 lock/unlock,
    // 其余静默忽略——不回执, 与"非受信任玩家私聊命令被忽略"的观感保持一致。
    const playerTier = this.resolvePlayerTier(context);
    if (playerTier === 'none') {
      return true;
    }
    if (playerTier === 'semi' && !this.isSemiTrustedAllowedCommand(command)) {
      return true;
    }

    if (await this.lockFeature.handleLockCommand(context, rawParts)) {
      return true;
    }

    if (await this.lockFeature.handleUnlockCommand(context, rawParts)) {
      return true;
    }

    // 汇总所有在线 bot 的锁状态(whisper 任一 bot 即可查看, 找空闲 bot)。
    // 单条消息回复(不逐行多发), 避免触发服务器消息数量限制。
    if (command === 'lockstatus' && rawParts.length === 1) {
      const statuses = this.runtime.getGlobalLockStatus();
      if (statuses.length === 0) {
        context.replyInfo('当前没有在线 bot');
        return true;
      }

      const parts = statuses.map((entry) => {
        const label = entry.username || entry.botId;
        if (!entry.lock || !entry.lock.locked) {
          return `${label}=未锁定`;
        }
        const source = entry.lock.source === 'whisper'
          ? '游戏内'
          : (entry.lock.source === 'http' || entry.lock.source === 'console')
            ? '面板'
            : (entry.lock.source || '未知');
        return `${label}=已锁定(${entry.lock.owner},${entry.lock.remainingText},${source})`;
      });

      context.replyInfo(`锁状态: ${parts.join(' | ')}`);
      return true;
    }

    if (
      this.lockFeature.shouldEnforceWhisperLock(context) &&
      !this.lockFeature.isAllowedWhisperCommandDuringLock(trimmed, rawParts)
    ) {
      this.lockFeature.replyTeleportLockBlocked(context);
      return true;
    }

    if (await this.scriptFeature.tryHandleScriptControlCommand(context, trimmed)) {
      return true;
    }

    if (command === 'help') {
      const helpLines = this.getHelpLines();
      const merged = [];
      // 两条并一条, 减少消息条数; 发送时再按间隔节流
      for (let index = 0; index < helpLines.length; index += 2) {
        merged.push(helpLines.slice(index, index + 2).map((line) => String(line).trim()).join('  |  '));
      }
      replyLinesSpaced(context, merged).catch(() => {});
      return true;
    }

    if (command === 'health' && rawParts.length === 1) {
      context.replyInfo(this.runtime.getHealthText());
      return true;
    }

    if (command === 'getpos' && rawParts.length === 1) {
      context.replyInfo(this.runtime.getPositionText());
      return true;
    }

    if (command === 'getping' && rawParts.length === 1) {
      const result = await this.runtime.measurePing();
      context.replyInfo(result.text);
      return true;
    }

    if (command === 'recordstatus' && rawParts.length === 1) {
      context.replyInfo(this.recorderFeature.getStatusText());
      return true;
    }

    if (command === 'finishrecord' && rawParts.length === 1) {
      await this.recorderFeature.finish('manual_finish');
      context.replyInfo(this.recorderFeature.getStatusText());
      return true;
    }

    if (command === 'abortrecord' && rawParts.length === 1) {
      await this.recorderFeature.abort('manual_abort');
      context.replyInfo('录制已中止');
      return true;
    }

    if (command === 'send') {
      const message = trimmed.slice(rawParts[0].length).trim();
      if (!message) {
        context.replyError('用法: send <内容>');
        return true;
      }

      this.runtime.sendChat(message);
      context.replyInfo(`已发送: ${message}`);
      return true;
    }

    if (command === 'broadcast') {
      const broadcastBody = trimmed.slice(rawParts[0].length).trim();
      if (!broadcastBody) {
        context.replyError('用法: broadcast send <内容> | broadcast inv <子命令> | broadcast eat <物品id>');
        return true;
      }

      if (/^send(\s+|$)/i.test(broadcastBody)) {
        const message = broadcastBody.replace(/^send\s*/i, '').trim();
        if (!message) {
          context.replyError('用法: broadcast send <内容>');
          return true;
        }

        this.runtime.broadcastSend(message);
        context.replyInfo(`已发送广播请求: send ${message}`);
        return true;
      }

      if (/^inv(\s+|$)/i.test(broadcastBody)) {
        const inventoryCommand = broadcastBody.trim();
        const inventoryBody = inventoryCommand.replace(/^inv\s*/i, '').trim();
        if (!inventoryBody) {
          context.replyError('用法: broadcast inv <子命令>');
          return true;
        }

        const result = await this.runtime.broadcastCommand(inventoryCommand, {
          source: context ? context.source : null,
          sender: context ? context.sender : null
        });

        context.replyInfo(
          `已广播执行: ${inventoryCommand}（成功 ${result.successBotIds.length}，失败 ${result.failed.length}，跳过 ${result.skippedBotIds.length}）`
        );
        return true;
      }

      if (/^eat(\s+|$)/i.test(broadcastBody)) {
        const eatCommand = broadcastBody.trim();
        const eatArg = eatCommand.replace(/^eat\s*/i, '').trim();
        if (!eatArg) {
          context.replyError('用法: broadcast eat <物品id>');
          return true;
        }

        const result = await this.runtime.broadcastCommand(eatCommand, {
          source: context ? context.source : null,
          sender: context ? context.sender : null
        });

        context.replyInfo(
          `已广播执行: ${eatCommand}（成功 ${result.successBotIds.length}，失败 ${result.failed.length}，跳过 ${result.skippedBotIds.length}）`
        );
        return true;
      }

      context.replyError('广播目前仅支持 send、inv ... 和 eat ...');
      return true;
    }

    if (command === 'inv') {
      await this.inventoryFeature.handleCommand(context, trimmed);
      return true;
    }

    if (command === 'chest') {
      if (!this.windowFeature || typeof this.windowFeature.handleChestCommand !== 'function') {
        context.replyError('窗口模块未初始化');
        return true;
      }

      await this.windowFeature.handleChestCommand(context, trimmed);
      return true;
    }

    if (command === 'changeslot') {
      if (lowerParts[1] === 'info' && rawParts.length === 2) {
        context.replyInfo(this.inventoryFeature.getQuickbarText());
        return true;
      }

      const slotNumber = Number.parseInt(rawParts[1], 10);
      if (!Number.isInteger(slotNumber) || slotNumber < 1 || slotNumber > 9 || rawParts.length !== 2) {
        context.replyError('用法: changeslot <1-9|info>');
        return true;
      }

      await this.runtime.changeSlot(slotNumber);
      context.replyInfo(`已切换到快捷栏 ${slotNumber}`);
      return true;
    }

    if (command === 'look') {
      if (rawParts.length !== 3) {
        context.replyError('用法: look <yaw> <pitch>');
        return true;
      }

      const yaw = Number.parseFloat(rawParts[1]);
      const pitch = Number.parseFloat(rawParts[2]);
      if (Number.isNaN(yaw) || Number.isNaN(pitch)) {
        context.replyError('yaw 和 pitch 必须是数字');
        return true;
      }

      await this.movementFeature.lookDegrees(context, yaw, pitch);
      context.replyInfo(`已转向 yaw=${yaw} pitch=${pitch}`);
      return true;
    }

    if (command === 'goto') {
      if (!this.ensureTerrainHandling(context, 'goto')) {
        return true;
      }

      if (rawParts.length < 4) {
        context.replyError('用法: goto <x> <y> <z> [选项...]（选项: sprint/dig/tower/parkour，可组合；默认仅普通走路）');
        return true;
      }

      const x = Number.parseFloat(rawParts[1]);
      const y = Number.parseFloat(rawParts[2]);
      const z = Number.parseFloat(rawParts[3]);

      if ([x, y, z].some((value) => Number.isNaN(value))) {
        context.replyError('坐标必须是数字');
        return true;
      }

      const movementOptions = parseMovementOptions(rawParts.slice(4));
      if (movementOptions === null) {
        context.replyError('无效的移动选项，可用: sprint/dig/tower/parkour（可组合，例如 "goto 10 64 20 dig sprint"）');
        return true;
      }

      this.movementFeature.goto(x, y, z, movementOptions);
      context.replyInfo(
        `正在移动到 (${x}, ${y}, ${z})${movementOptions.length > 0 ? ` (${movementOptions.join('+')})` : ' (仅走路)'}`
      );
      return true;
    }

    if (command === 'shift' && rawParts.length === 1) {
      return this.movementFeature.toggleSneak(context);
    }

    if (command === 'circle' && rawParts.length === 1) {
      return this.movementFeature.toggleCircle(context);
    }

    if (command === 'ride') {
      // 轻量模式(entityHandling/terrainHandling 全关)下, ride 与 ride <uuid> 由轻量实体索引支持
      const lightweightRide = !this.isEntityHandlingEnabled() && !this.isTerrainHandlingEnabled();
      if (!lightweightRide && !this.ensureEntityAndTerrainHandling(context, 'ride')) {
        return true;
      }

      if (this.movementFeature && typeof this.movementFeature.stopCircle === 'function') {
        this.movementFeature.stopCircle();
      }
      return this.rideFeature.handleRideCommand(context, rawParts);
    }

    if (command === 'fish' && rawParts.length === 1) {
      if (!this.ensureEntityHandling(context, 'fish')) {
        return true;
      }

      return this.fishFeature.handleFishCommand(context);
    }

    if (command === 'treefarm') {
      return this.treeFarmFeature.handleTreeFarmCommand(context, lowerParts.slice(1));
    }

    if (command === 'vaultqueue') {
      const queueArgs = rawParts.slice(1);

      if (queueArgs.length > 0 && String(queueArgs[0]).toLowerCase() === 'stop') {
        this.vaultFeature.cancelQueue(context);
        return true;
      }

      this.vaultFeature.handleQueueCommand(context, queueArgs);
      return true;
    }

    if (command === 'eat') {
      if (!this.ensureCapabilities(context, 'eat', { inventoryHandling: true })) {
        return true;
      }

      const itemArg = trimmed.slice(rawParts[0].length).trim();
      return this.eatFeature.handleEatCommand(context, itemArg);
    }

    if (command === 'autoeat') {
      if (!this.ensureCapabilities(context, 'autoeat', { inventoryHandling: true })) {
        return true;
      }

      return this.eatFeature.handleAutoEatCommand(context, lowerParts[1] || 'status');
    }

    if (command === 'attack') {
      const attackSub = String(lowerParts[1] || '').toLowerCase();

      if (attackSub === 'stop' || attackSub === 'off') {
        return this.attackFeature.handleAttackCommand(context, rawParts);
      }

      if (attackSub === 'continuous' || attackSub === 'cont') {
        if (!this.ensureCapabilities(context, 'attack continuous', { terrainHandling: true })) {
          return true;
        }

        return this.attackFeature.handleAttackCommand(context, rawParts);
      }

      const attackLabel = attackSub === '@n'
        ? 'attack @n'
        : (attackSub ? `attack ${attackSub}` : 'attack');
      if (!this.ensureEntityHandling(context, attackLabel)) {
        return true;
      }

      return this.attackFeature.handleAttackCommand(context, rawParts);
    }

    if ((command === 'interact' || command === 'activate') && lowerParts[1] === '@n' && rawParts.length === 2) {
      if (!this.ensureEntityHandling(context, `${command} @n`)) {
        return true;
      }

      return this.entityInteractFeature.handleInteractNearestCommand(context);
    }

    if (command === 'useitem') {
      if (!this.useItemFeature) {
        context.replyError('useitem 模块未初始化');
        return true;
      }

      const useItemArgs = rawParts.slice(1);
      let hand = 'mainhand';

      const explicitHand = useItemArgs.length > 0
        ? normalizeUseItemHand(useItemArgs[useItemArgs.length - 1])
        : null;
      if (explicitHand) {
        hand = explicitHand;
        useItemArgs.pop();
      }

      if (useItemArgs.length === 0) {
        if (!this.ensureCapabilities(context, 'useitem', { inventoryHandling: true })) {
          return true;
        }

        return this.useItemFeature.useOnHand(context, hand);
      }

      if (useItemArgs.length === 3) {
        if (!this.ensureTerrainHandling(context, 'useitem')) {
          return true;
        }

        const x = Number.parseInt(useItemArgs[0], 10);
        const y = Number.parseInt(useItemArgs[1], 10);
        const z = Number.parseInt(useItemArgs[2], 10);
        if ([x, y, z].some((value) => Number.isNaN(value))) {
          context.replyError('坐标必须是数字');
          return true;
        }

        return this.useItemFeature.useOnBlock(context, x, y, z, hand);
      }

      context.replyError('用法: useitem [x y z] [mainhand|offhand]');
      return true;
    }

    if (command === 'useblock') {
      if (!this.ensureTerrainHandling(context, 'useblock')) {
        return true;
      }

      if (rawParts.length !== 4) {
        context.replyError('用法: useblock x y z');
        return true;
      }

      const x = Number.parseInt(rawParts[1], 10);
      const y = Number.parseInt(rawParts[2], 10);
      const z = Number.parseInt(rawParts[3], 10);
      if ([x, y, z].some((value) => Number.isNaN(value))) {
        context.replyError('坐标必须是数字');
        return true;
      }

      return this.blockUseFeature.handleUseBlockCommand(context, x, y, z);
    }

    if (command === 'cuseblock') {
      if (!this.ensureTerrainHandling(context, 'cuseblock')) {
        return true;
      }

      if (rawParts.length !== 4) {
        context.replyError('用法: cuseblock x y z');
        return true;
      }

      const x = Number.parseInt(rawParts[1], 10);
      const y = Number.parseInt(rawParts[2], 10);
      const z = Number.parseInt(rawParts[3], 10);
      if ([x, y, z].some((value) => Number.isNaN(value))) {
        context.replyError('坐标必须是数字');
        return true;
      }

      return this.blockUseFeature.handleContinuousUseBlockCommand(context, x, y, z);
    }

    if (command === 'stopplace' && rawParts.length === 1) {
      return this.blockUseFeature.stopContinuousPlacement(context);
    }

    if (command === 'stop' && lowerParts[1] === 'cuseblock' && rawParts.length === 2) {
      return this.blockUseFeature.stopContinuousPlacement(context);
    }

    if (command === 'stopdig' && rawParts.length === 1) {
      return this.digFeature.stopDigging(context);
    }

    if (command === 'dig') {
      if (!this.ensureTerrainHandling(context, 'dig')) {
        return true;
      }

      if (rawParts.length === 7) {
        const x1 = Number.parseInt(rawParts[1], 10);
        const y1 = Number.parseInt(rawParts[2], 10);
        const z1 = Number.parseInt(rawParts[3], 10);
        const x2 = Number.parseInt(rawParts[4], 10);
        const y2 = Number.parseInt(rawParts[5], 10);
        const z2 = Number.parseInt(rawParts[6], 10);
        if ([x1, y1, z1, x2, y2, z2].some((value) => Number.isNaN(value))) {
          context.replyError('坐标必须是数字');
          return true;
        }

        return this.digFeature.handleAreaDigCommand(context, x1, y1, z1, x2, y2, z2);
      }

      if (rawParts.length !== 4) {
        context.replyError('用法: dig x y z | dig x1 y1 z1 x2 y2 z2');
        return true;
      }

      const x = Number.parseInt(rawParts[1], 10);
      const y = Number.parseInt(rawParts[2], 10);
      const z = Number.parseInt(rawParts[3], 10);
      if ([x, y, z].some((value) => Number.isNaN(value))) {
        context.replyError('坐标必须是数字');
        return true;
      }

      return this.digFeature.handleDigCommand(context, x, y, z);
    }

    if (command === 'cplace') {
      if (!this.ensureTerrainHandling(context, 'cplace')) {
        return true;
      }

      return this.cplaceFeature.handleCommand(context, trimmed);
    }

    if (command === 'stopcplace' && rawParts.length === 1) {
      return this.cplaceFeature.handleStopCommand(context);
    }

    if (command === 'vault') {
      const vaultArgs = rawParts.slice(1);
      const lightweight = !this.isEntityHandlingEnabled() && !this.isTerrainHandlingEnabled();

      if (lightweight) {
        if (!this.isInventoryHandlingEnabled()) {
          context.replyError('vault 需要背包处理能力(inventoryHandling)才能装备钥匙');
          return true;
        }

        if (vaultArgs.length !== 3) {
          context.replyError('轻量模式需要提供宝库坐标: vault <x> <y> <z>');
          return true;
        }
      } else if (vaultArgs.length !== 0 && vaultArgs.length !== 3) {
        context.replyError('用法: vault [x y z]');
        return true;
      } else if (vaultArgs.length === 0 && !this.ensureTerrainHandling(context, 'vault')) {
        return true;
      }

      this.vaultFeature.handleCommand(context, vaultArgs);
      return true;
    }

    if (command === 'reloadwhitelist' && rawParts.length === 1) {
      const info = this.teleportFeature.refreshWhitelist();
      const refreshed = [`白名单已刷新，当前共有 ${info.count} 个玩家`];

      // 名单文件本身会 fs.watch 热重载; 这里是手动兜底(watcher 没启起来时用)。
      if (this.trustedPlayersStore && typeof this.trustedPlayersStore.refresh === 'function') {
        refreshed.push(`受信任 ${this.trustedPlayersStore.refresh().count} 个`);
      }
      if (this.semiTrustedPlayersStore && typeof this.semiTrustedPlayersStore.refresh === 'function') {
        refreshed.push(`半信任 ${this.semiTrustedPlayersStore.refresh().count} 个`);
      }

      context.replyInfo(refreshed.join('；'));
      return true;
    }

    if (command === 'stop' && rawParts.length === 1) {
      this.runtime.stopAllActions();
      const scriptStopped = this.scriptFeature.stopActiveScript({
        context,
        silentIfNotRunning: true,
        silentRequesterAck: false
      });
      if (!scriptStopped) {
        context.replyInfo('已停止当前动作');
      }
      return true;
    }

    if (command === 'entity' && lowerParts[1] === 'list' && rawParts.length === 2) {
      if (!this.ensureEntityHandling(context, 'entity list')) {
        return true;
      }

      context.replyInfo(this.runtime.getEntityListText());
      return true;
    }

    if (context && context.source !== 'console') {
      if (context.source === 'whisper') {
        // whisper 非命令内容：空字符串=静默不回复，非空=回复配置文本
        const unknownReply = this.runtime && this.runtime.config
          ? (this.runtime.config.legacyConfig?.chat?.unknownWhisperReply || '')
          : '';
        if (unknownReply) {
          context.replyInfo(unknownReply);
        }
      } else {
        context.replyInfo(`命令未迁移或未识别: ${trimmed}`);
      }
    }

    return false;
  }
}

module.exports = {
  CommandDispatcher
};
