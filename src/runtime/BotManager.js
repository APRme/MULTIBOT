const path = require('path');
const { BotRuntime } = require('./BotRuntime');
const { NotificationWatcher } = require('./NotificationWatcher');
const { MassDisconnectTracker } = require('./MassDisconnectTracker');
const { BroadcastService } = require('../control/BroadcastService');
const { ChatConsoleCoordinator } = require('../logging/ChatConsoleCoordinator');
const { BarkNotifier } = require('../notifications/bark/BarkNotifier');
const { getTimestamp } = require('../util/time');

const DEFAULT_CONSOLE_COMMAND_PREFIX = '/';

function toMb(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return 0;
  }

  return Math.round((numeric / (1024 * 1024)) * 100) / 100;
}

function normalizeConsoleCommandPrefix(prefix) {
  return typeof prefix === 'string' && prefix.length === 1
    ? prefix
    : DEFAULT_CONSOLE_COMMAND_PREFIX;
}

class BotManager {
  constructor(options = {}) {
    this.masterConfig = options.masterConfig;
    this.eventStream = options.eventStream;
    this.sessionService = options.sessionService;
    this.aggregateLogService = options.aggregateLogService || null;
    this.lifecycleLogService = options.lifecycleLogService || null;
    this.consoleConnectorConfig = options.consoleConnectorConfig || null;
    this.diagnosticsConfig = options.diagnosticsConfig || this.masterConfig?.diagnostics || {};
    this.notificationsConfig = options.notificationsConfig || this.masterConfig?.notifications || null;
    this.runtimes = new Map();
    this.runtimesByInstance = new Map();
    this.broadcastService = new BroadcastService();
    this.chatConsoleCoordinator = new ChatConsoleCoordinator();
    this.barkNotifier = new BarkNotifier({
      config: this.notificationsConfig?.bark || {},
      appRoot: this.masterConfig?.appRoot || process.cwd()
    });
    this.notificationWatcher = new NotificationWatcher({
      botManager: this,
      notifier: this.barkNotifier,
      appRoot: this.masterConfig?.appRoot || process.cwd(),
      logger: {
        info: (message) => console.log(`[MULTIBOT][notify] ${message}`),
        warn: (message) => {
          console.warn(`[MULTIBOT][notify] ${message}`);
          if (this.aggregateLogService && typeof this.aggregateLogService.logWarn === 'function') {
            this.aggregateLogService.logWarn(`[notify] ${message}`);
          }
        }
      }
    });
    // 批量掉线判定: 单只掉线不通知, 一次掉一串(默认 30s 内 >=3 只)才推送
    this.massDisconnectTracker = new MassDisconnectTracker({
      config: this.notificationsConfig?.events?.massDisconnect
    });

    for (const botConfig of this.masterConfig.bots) {
      this.registerRuntime(this.createRuntime(botConfig));
    }
  }

  createBotNotFoundError(id) {
    const error = new Error(`bot not found: ${id}`);
    error.statusCode = 404;
    return error;
  }

  createConflictError(message) {
    const error = new Error(message);
    error.statusCode = 409;
    return error;
  }

  createDiagnosticsDisabledError() {
    const error = new Error('memory diagnostics disabled');
    error.statusCode = 503;
    return error;
  }

  isMemoryDetailsEnabled() {
    return this.diagnosticsConfig?.memoryDetails?.enabled === true;
  }

  getInstanceKey(serverDir, botDir) {
    const server = typeof serverDir === 'string' ? serverDir.trim() : '';
    const bot = typeof botDir === 'string' ? botDir.trim() : '';
    if (server && bot) {
      return `${server}/${bot}`;
    }

    return null;
  }

  getInstanceKeyFromConfig(config) {
    if (!config) return null;
    return this.getInstanceKey(config.serverDir, config.botDir);
  }

  createRuntime(botConfig) {
    return new BotRuntime({
      config: botConfig,
      eventStream: this.eventStream,
      sessionService: this.sessionService,
      broadcastService: this.broadcastService,
        sendCommandToBot: (username, command) => this.sendCommandToBotByUsername(username, command, botConfig ? botConfig.serverDir : null),
      aggregateLogService: this.aggregateLogService,
      lifecycleLogService: this.lifecycleLogService,
      chatConsoleCoordinator: this.chatConsoleCoordinator,
      protocolGuardConfig: this.masterConfig ? this.masterConfig.protocolGuard : null,
      // 协议异常日志与其它日志同目录(不依赖进程 cwd; MCSM 启动时 cwd 并非项目根)
      protocolErrorLogPath: path.join(this.masterConfig?.appRoot || process.cwd(), 'logs', 'protocol-errors.log'),
      diagnosticsConfig: this.diagnosticsConfig,
      barkNotifier: this.barkNotifier,
      // 批量掉线: 每次有 bot 断开就上报, 由 BotManager 按时间窗聚合
      onBotDisconnect: (info) => this.handleBotDisconnect(info),
      loggerBufferSize: Math.max(500, Number.parseInt(this.consoleConnectorConfig?.historyLimit, 10) || 0)
    });
  }

  registerRuntime(runtime) {
    const botId = runtime && runtime.config ? runtime.config.id : null;
    if (!botId) {
      throw new Error('runtime config.id is required');
    }

    if (this.runtimes.has(botId)) {
      throw this.createConflictError(`duplicate bot id: ${botId}`);
    }

    const instanceKey = this.getInstanceKeyFromConfig(runtime.config);
    if (instanceKey && this.runtimesByInstance.has(instanceKey)) {
      throw this.createConflictError(`duplicate instance key: ${instanceKey}`);
    }

    this.runtimes.set(botId, runtime);
    if (instanceKey) {
      this.runtimesByInstance.set(instanceKey, runtime);
    }
    this.broadcastService.registerRuntime(runtime);
  }

  unregisterRuntime(runtimeOrId) {
    const runtime = typeof runtimeOrId === 'string'
      ? this.runtimes.get(runtimeOrId)
      : runtimeOrId;

    if (!runtime || !runtime.config) {
      return;
    }

    this.runtimes.delete(runtime.config.id);
    const instanceKey = this.getInstanceKeyFromConfig(runtime.config);
    if (instanceKey) {
      this.runtimesByInstance.delete(instanceKey);
    }
    this.broadcastService.unregisterRuntime(runtime.config.id);
  }

  upsertMasterConfigBot(botConfig) {
    const nextBots = [];
    const nextInstanceKey = this.getInstanceKeyFromConfig(botConfig);

    for (const existingConfig of this.masterConfig.bots) {
      const existingInstanceKey = this.getInstanceKeyFromConfig(existingConfig);
      if (existingConfig.id === botConfig.id) {
        continue;
      }
      if (nextInstanceKey && existingInstanceKey === nextInstanceKey) {
        continue;
      }

      nextBots.push(existingConfig);
    }

    nextBots.push(botConfig);
    this.masterConfig.bots = nextBots;
  }

  removeMasterConfigBotByInstance(serverDir, botDir) {
    const instanceKey = this.getInstanceKey(serverDir, botDir);
    this.masterConfig.bots = this.masterConfig.bots.filter((botConfig) => {
      return this.getInstanceKeyFromConfig(botConfig) !== instanceKey;
    });
  }

  async start() {
    if (this.notificationWatcher && typeof this.notificationWatcher.start === 'function') {
      this.notificationWatcher.start();
    }

    for (const botConfig of this.masterConfig.bots) {
      if (botConfig.enabled !== false && botConfig.autoStart === true) {
        await this.startBot(botConfig.id);
      }
    }
  }

  async stop(reason = 'shutdown') {
    if (this.notificationWatcher && typeof this.notificationWatcher.stop === 'function') {
      this.notificationWatcher.stop();
    }

    for (const runtime of this.runtimes.values()) {
      await runtime.stop(reason);
    }

    if (this.chatConsoleCoordinator && typeof this.chatConsoleCoordinator.stop === 'function') {
      this.chatConsoleCoordinator.stop();
    }
  }

  getBot(id) {
    return this.runtimes.get(id) || null;
  }

  getBotByInstance(serverDir, botDir) {
    return this.runtimesByInstance.get(this.getInstanceKey(serverDir, botDir)) || null;
  }

  listBots() {
    return Array.from(this.runtimes.values()).map((runtime) => runtime.getSummary());
  }

  // 批量掉线: 窗口内"不同 bot"的掉线数达到阈值时推送一次。
  // 单只掉线是常态(自动重连), 不值得打扰; 一次掉一串通常意味着服务端/网络/进程内存出了大问题。
  handleBotDisconnect(info = {}) {
    if (!this.massDisconnectTracker) return null;

    const botId = info && info.botId ? String(info.botId) : 'unknown';
    const reason = info && info.reason ? String(info.reason) : '';
    let result;
    try {
      result = this.massDisconnectTracker.record(botId, reason);
    } catch (error) {
      return null;
    }

    if (!result || result.triggered !== true) {
      return result;
    }

    const botsText = result.bots.join(', ');
    const windowSeconds = Math.round(result.windowMs / 1000);
    console.warn(`[MULTIBOT][notify] 批量掉线 ${result.count} 只 / ${windowSeconds}s: ${botsText}`);

    if (this.barkNotifier && typeof this.barkNotifier.notifyEvent === 'function') {
      try {
        const promise = this.barkNotifier.notifyEvent({
          type: 'massDisconnect',
          key: 'mass:disconnect',
          severity: 'critical',
          title: 'MULTIBOT Downdetector',
          body: `MULTIBOT 批量掉线: ${windowSeconds}s 内 ${result.count} 只 (${botsText})`
            + (reason ? ` 最近原因: ${reason}` : ''),
          label: null
        });
        if (promise && typeof promise.catch === 'function') {
          promise.catch(() => null);
        }
      } catch (error) {
      }
    }

    return result;
  }

  getBotDiagnostics() {
    if (!this.isMemoryDetailsEnabled()) {
      return [];
    }

    return Array.from(this.runtimes.values()).map((runtime) => {
      if (runtime && typeof runtime.getRuntimeDiagnostics === 'function') {
        return runtime.getRuntimeDiagnostics();
      }

      const summary = runtime && typeof runtime.getSummary === 'function'
        ? runtime.getSummary()
        : {};
      return {
        id: summary.id || runtime?.config?.id || 'unknown',
        state: summary.state || 'unknown',
        desiredRunning: summary.desiredRunning === true,
        hasBot: Boolean(runtime?.bot),
        worldColumns: 0,
        entities: 0,
        players: 0,
        pathfinderLoaded: false,
        client: null,
        chunkPackets: null
      };
    });
  }

  getMemoryDiagnostics() {
    if (!this.isMemoryDetailsEnabled()) {
      throw this.createDiagnosticsDisabledError();
    }

    const memoryUsage = process.memoryUsage();
    const botMemory = this.getBotDiagnostics();
    const endedBotRefs = botMemory.flatMap((bot) => {
      return Array.isArray(bot.endedBotRefs) ? bot.endedBotRefs : [];
    });
    const totals = botMemory.reduce((accumulator, bot) => {
      accumulator.worldColumns += Number.isFinite(bot.worldColumns) ? bot.worldColumns : 0;
      accumulator.entities += Number.isFinite(bot.entities) ? bot.entities : 0;
      accumulator.players += Number.isFinite(bot.players) ? bot.players : 0;
      if (bot.hasBot) accumulator.liveBotObjects += 1;
      if (bot.pathfinderLoaded) accumulator.pathfinderLoaded += 1;
      return accumulator;
    }, {
      worldColumns: 0,
      entities: 0,
      players: 0,
      liveBotObjects: 0,
      pathfinderLoaded: 0
    });

    return {
      timestamp: getTimestamp(),
      pid: process.pid,
      memory: {
        rssMB: toMb(memoryUsage.rss),
        heapTotalMB: toMb(memoryUsage.heapTotal),
        heapUsedMB: toMb(memoryUsage.heapUsed),
        externalMB: toMb(memoryUsage.external),
        arrayBuffersMB: toMb(memoryUsage.arrayBuffers)
      },
      totals,
      endedBotRefs,
      botMemory
    };
  }

  getBotDetails(id) {
    const runtime = this.getBot(id);
    if (!runtime) return null;
    return runtime.getDetails();
  }

  async startBot(id) {
    const runtime = this.getBot(id);
    if (!runtime) throw this.createBotNotFoundError(id);
    return runtime.start();
  }

  async stopBot(id, reason = 'manual_stop') {
    const runtime = this.getBot(id);
    if (!runtime) throw this.createBotNotFoundError(id);
    return runtime.stop(reason);
  }

  async restartBot(id, reason = 'manual_restart') {
    const runtime = this.getBot(id);
    if (!runtime) throw this.createBotNotFoundError(id);
    return runtime.restart(reason);
  }

  // 进程内给指定游戏名的 bot 下发一条命令(不经过服务器私聊, 无冷却)
  // 注意: 必须限定同一服务器, 否则跨服时可能投给同名但不同服的实例
  async sendCommandToBotByUsername(username, command, serverDir = null) {
    const name = String(username || '').trim().toLowerCase();
    if (!name) return false;

    const candidates = [];
    for (const runtime of this.runtimes.values()) {
      const runtimeUsername = String((runtime.config && runtime.config.username) || '').toLowerCase();
      if (runtimeUsername !== name) continue;
      if (serverDir && runtime.config && runtime.config.serverDir !== serverDir) continue;
      candidates.push(runtime);
    }

    // 同名实例可能有一份离线, 优先投给在线的那份
    const onlineCandidate = candidates.find((runtime) => Boolean(runtime.bot));
    const target = onlineCandidate || candidates[0];
    if (!target) return false;

    try {
      await this.executeCommand(target.config.id, command, { source: 'vaultqueue' });
      return true;
    } catch (error) {
      return false;
    }
  }

  async executeCommand(id, command, options = {}) {
    const runtime = this.getBot(id);
    if (!runtime) throw this.createBotNotFoundError(id);

    const context = runtime.createCommandContext({
      source: options.source || 'http',
      sender: options.sender || 'api'
    });
    const handled = await runtime.executeCommand(command, context);

    return {
      handled,
      messages: context.getMessages(),
      bot: runtime.getDetails()
    };
  }

  async executeConsoleInput(id, input, options = {}) {
    const runtime = this.getBot(id);
    if (!runtime) throw this.createBotNotFoundError(id);

    const source = options.source || 'console';
    const sender = options.sender || 'panel';
    const commandPrefix = normalizeConsoleCommandPrefix(options.commandPrefix);
    const rawInput = typeof input === 'string' ? input : '';
    const trimmedInput = rawInput.trim();
    const context = runtime.createCommandContext({ source, sender });

    if (trimmedInput === 'exit' || trimmedInput === `${commandPrefix}exit`) {
      context.replyInfo('正在停止该实例...');
      const bot = await this.stopBot(id, 'console_exit');
      return {
        handled: true,
        messages: context.getMessages(),
        bot,
        inputMode: 'exit'
      };
    }

    if (rawInput.startsWith(commandPrefix)) {
      const commandContent = rawInput.slice(commandPrefix.length);
      const handled = await runtime.executeCommand(commandContent, context);

      if (!handled) {
        runtime.sendChat(rawInput);
      }

      return {
        handled,
        messages: handled ? context.getMessages() : [],
        bot: runtime.getDetails(),
        inputMode: handled ? 'command' : 'chat_fallback'
      };
    }

    runtime.sendChat(rawInput);
    return {
      handled: false,
      messages: [],
      bot: runtime.getDetails(),
      inputMode: 'chat'
    };
  }

  async addOrReplaceBotConfig(botConfig, options = {}) {
    const instanceKey = this.getInstanceKeyFromConfig(botConfig);
    const existingByInstance = instanceKey ? this.runtimesByInstance.get(instanceKey) : null;
    const existingById = this.runtimes.get(botConfig.id) || null;

    if (existingById && existingById !== existingByInstance) {
      throw this.createConflictError(`duplicate bot id: ${botConfig.id}`);
    }

    let shouldStart = options.start === true;
    let previousDesiredRunning = false;

    if (existingByInstance) {
      previousDesiredRunning = existingByInstance.desiredRunning === true;
      await existingByInstance.stop(options.reason || 'bot_reconfigure');
      this.unregisterRuntime(existingByInstance);
    }

    this.upsertMasterConfigBot(botConfig);

    const runtime = this.createRuntime(botConfig);
    this.registerRuntime(runtime);

    if (options.inheritRunning === true && previousDesiredRunning) {
      shouldStart = true;
    }

    if (options.respectAutoStart === true && botConfig.enabled !== false && botConfig.autoStart === true) {
      shouldStart = true;
    }

    if (shouldStart && botConfig.enabled !== false) {
      await runtime.start();
    }

    return runtime.getDetails();
  }

  async removeBotByInstance(serverDir, botDir, reason = 'bot_remove') {
    const runtime = this.getBotByInstance(serverDir, botDir);
    if (runtime) {
      await runtime.stop(reason);
      this.unregisterRuntime(runtime);
    }

    this.removeMasterConfigBotByInstance(serverDir, botDir);
    return runtime ? runtime.getDetails() : null;
  }
}

module.exports = {
  BotManager
};
