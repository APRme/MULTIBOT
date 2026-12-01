const fs = require('fs');
const { normalizeAutoEatConfig } = require('./normalizeAutoEatConfig');

// 默认不信任任何玩家：公开占位名会被他人改名冒充，真实名单必须在
// 实例 config.json / default.config.json 或 trustedPlayersFile 中显式指定。
const DEFAULT_TRUSTED_PLAYERS = [];

function normalizePlayerName(value) {
  return String(value || '').trim();
}

function mergePlayerLists(...lists) {
  const output = [];
  const seen = new Set();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;

    for (const value of list) {
      const name = normalizePlayerName(value);
      if (!name) continue;

      const key = name.toLowerCase();
      if (seen.has(key)) continue;

      seen.add(key);
      output.push(name);
    }
  }

  return output;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getDefaultScriptSchedulerTaskConfig() {
  return {
    Task_Name: '',
    Trigger_On_First_Login: false,
    Trigger_On_Login: false,
    Trigger_On_Login_Delay_Seconds: 0,
    Trigger_On_Times: {
      Enable: false,
      Times: []
    },
    Trigger_On_Interval: {
      Enable: false,
      MinTime: 1,
      MaxTime: 1,
      Unit: 'seconds'
    },
    Action: ''
  };
}

function getDefaultScriptSchedulerConfig() {
  return {
    Enabled: false,
    TaskList: []
  };
}

function normalizeSchedulerTimeString(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,2}:\d{2}:\d{2}$/.test(text)) return null;

  const [hours, minutes, seconds] = text.split(':').map((part) => Number.parseInt(part, 10));
  if (
    Number.isNaN(hours) || Number.isNaN(minutes) || Number.isNaN(seconds) ||
    hours < 0 || hours > 23 ||
    minutes < 0 || minutes > 59 ||
    seconds < 0 || seconds > 59
  ) {
    return null;
  }

  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    String(seconds).padStart(2, '0')
  ].join(':');
}

function normalizeNonNegativeNumber(value, fallbackValue) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackValue;
  return parsed;
}

function normalizeBoolean(value, fallbackValue) {
  if (value === true) return true;
  if (value === false) return false;
  return fallbackValue;
}

function normalizeOptionalPositiveNumber(value, fallbackValue = null) {
  if (value === undefined || value === null || value === '') return fallbackValue;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function normalizeOptionalPositiveInteger(value, fallbackValue = null) {
  if (value === undefined || value === null || value === '') return fallbackValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function normalizeSchedulerIntervalUnit(value) {
  const normalizedValue = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (['second', 'seconds', 'sec', 'secs', 's'].includes(normalizedValue)) return 'seconds';
  if (['hour', 'hours', 'hr', 'hrs', 'h'].includes(normalizedValue)) return 'hours';
  return 'seconds';
}

function normalizeScriptSchedulerTaskConfig(taskConfig, index) {
  const defaultTaskConfig = getDefaultScriptSchedulerTaskConfig();
  const safeTaskConfig = isPlainObject(taskConfig) ? taskConfig : {};
  const mergedTaskConfig = {
    ...defaultTaskConfig,
    ...safeTaskConfig,
    Trigger_On_Times: {
      ...defaultTaskConfig.Trigger_On_Times,
      ...(isPlainObject(safeTaskConfig.Trigger_On_Times) ? safeTaskConfig.Trigger_On_Times : {})
    },
    Trigger_On_Interval: {
      ...defaultTaskConfig.Trigger_On_Interval,
      ...(isPlainObject(safeTaskConfig.Trigger_On_Interval) ? safeTaskConfig.Trigger_On_Interval : {})
    }
  };

  mergedTaskConfig.Task_Name = typeof mergedTaskConfig.Task_Name === 'string' && mergedTaskConfig.Task_Name.trim()
    ? mergedTaskConfig.Task_Name.trim()
    : `Task ${index + 1}`;
  mergedTaskConfig.Action = typeof mergedTaskConfig.Action === 'string'
    ? mergedTaskConfig.Action.trim()
    : '';
  mergedTaskConfig.Trigger_On_First_Login = mergedTaskConfig.Trigger_On_First_Login === true;
  mergedTaskConfig.Trigger_On_Login = mergedTaskConfig.Trigger_On_Login === true;
  mergedTaskConfig.Trigger_On_Login_Delay_Seconds = normalizeNonNegativeNumber(
    mergedTaskConfig.Trigger_On_Login_Delay_Seconds,
    defaultTaskConfig.Trigger_On_Login_Delay_Seconds
  );
  mergedTaskConfig.Trigger_On_Times.Enable = mergedTaskConfig.Trigger_On_Times.Enable === true;
  mergedTaskConfig.Trigger_On_Interval.Enable = mergedTaskConfig.Trigger_On_Interval.Enable === true;
  mergedTaskConfig.Trigger_On_Interval.Unit = normalizeSchedulerIntervalUnit(
    mergedTaskConfig.Trigger_On_Interval.Unit
  );

  const normalizedTimes = Array.isArray(mergedTaskConfig.Trigger_On_Times.Times)
    ? mergedTaskConfig.Trigger_On_Times.Times.map(normalizeSchedulerTimeString).filter(Boolean)
    : [];

  mergedTaskConfig.Trigger_On_Times.Times = Array.from(new Set(normalizedTimes));

  const minTime = normalizeNonNegativeNumber(
    mergedTaskConfig.Trigger_On_Interval.MinTime,
    defaultTaskConfig.Trigger_On_Interval.MinTime
  );
  const maxTime = normalizeNonNegativeNumber(
    mergedTaskConfig.Trigger_On_Interval.MaxTime,
    minTime
  );

  mergedTaskConfig.Trigger_On_Interval.MinTime = Math.min(minTime, maxTime);
  mergedTaskConfig.Trigger_On_Interval.MaxTime = Math.max(minTime, maxTime);

  return mergedTaskConfig;
}

// 实体表兜底清扫(只对完整模式生效): 见 src/runtime/EntityTablePruner.js
function normalizeEntityPruneConfig(rawConfig, defaultConfig = {}) {
  const source = isPlainObject(rawConfig) ? rawConfig : {};
  const defaults = isPlainObject(defaultConfig) ? defaultConfig : {};
  const fallback = {
    enabled: defaults.enabled !== false,
    intervalMs: 30000,
    maxDistance: 96,
    itemTtlMs: 300000,
    minCountToPrune: 200,
    maxRemovalsPerSweep: 20000,
    logIntervalMs: 300000,
    ...defaults
  };

  return {
    enabled: normalizeBoolean(source.enabled, fallback.enabled),
    intervalMs: normalizeOptionalPositiveInteger(source.intervalMs, fallback.intervalMs),
    maxDistance: normalizeOptionalPositiveInteger(source.maxDistance, fallback.maxDistance),
    itemTtlMs: normalizeNonNegativeNumber(source.itemTtlMs, fallback.itemTtlMs),
    minCountToPrune: normalizeOptionalPositiveInteger(source.minCountToPrune, fallback.minCountToPrune),
    maxRemovalsPerSweep: normalizeOptionalPositiveInteger(source.maxRemovalsPerSweep, fallback.maxRemovalsPerSweep),
    logIntervalMs: normalizeNonNegativeNumber(source.logIntervalMs, fallback.logIntervalMs)
  };
}

function normalizeScriptSchedulerConfig(schedulerConfig) {
  const defaultSchedulerConfig = getDefaultScriptSchedulerConfig();
  const safeSchedulerConfig = isPlainObject(schedulerConfig) ? schedulerConfig : {};

  return {
    ...defaultSchedulerConfig,
    ...safeSchedulerConfig,
    Enabled: safeSchedulerConfig.Enabled === true,
    TaskList: Array.isArray(safeSchedulerConfig.TaskList)
      ? safeSchedulerConfig.TaskList.map((taskConfig, index) => normalizeScriptSchedulerTaskConfig(taskConfig, index))
      : []
  };
}

function getDefaultLegacyConfig() {
  return {
    trustedPlayers: DEFAULT_TRUSTED_PLAYERS.slice(),
    trustedPlayersMergeParent: false,
    trustedPlayersFile: null,
    // 半信任名单: 只放行 tpahere 进站请求与 lock/unlock 私聊命令
    semiTrustedPlayers: [],
    semiTrustedPlayersMergeParent: false,
    semiTrustedPlayersFile: null,
    autoRestart: 0,
    teleport: {
      mode: 'whitelist',
      whitelistFile: 'whitelist.txt'
    },
    logging: {
      logToFile: true,
      logFilePath: './assn_chat.log',
      logPlayerList: true,
      playerListPath: './assn_playerList.log',
      playerListIntervalMinutes: 1
    },
    behavior: {
      enableSpawnActions: false,
      whitelistReloadMinutes: 30,
      enableResourcePack: false,
      physicsStandby: false,
      // 实体表兜底清扫(完整模式): 距离/掉落物 TTL/已死实体, 防止 bot.entities 无界增长
      entityPrune: {
        enabled: true,
        intervalMs: 30000,
        maxDistance: 96,
        itemTtlMs: 300000,
        minCountToPrune: 200,
        maxRemovalsPerSweep: 20000,
        logIntervalMs: 300000
      },
      // 锁自然到期后自动执行的命令(游戏内命令需带 /)；空字符串=禁用
      lockAfterExpireCommand: '/home'
    },
    capabilities: {
      entityHandling: true,
      terrainHandling: true,
      inventoryHandling: true
    },
    display: {
      consoleUseAnsi: false
    },
    chat: {
      // whisper 收到非命令内容时的回复：空字符串=不回复（静默），非空=回复该文本
      unknownWhisperReply: ''
    },
    fish: false,
    autoEat: {
      enabled: false,
      threshold: 19,
      items: [],
      cooldownMs: 3000,
      failureBackoffMs: 30000,
      maxFailures: 3
    },
    ScriptScheduler: getDefaultScriptSchedulerConfig(),
    attack: {
      autoAttack: false,
      range: null,
      intervalTicks: null,
      attackRange: 3,
      attackInterval: 2000,
      targetFilter: {
        excludePlayers: false,
        excludeItems: true,
        targetTypes: []
      }
    },
    blockBreakDetection: {
      enabled: false,
      alertTrustedPlayers: [],
      excludeCreativeMode: true,
      logToConsole: true,
      logToFile: false,
      logFilePath: './block-break.log',
      monitoredBlocks: []
    },
    monitoring: {
      enabled: false,
      intervalSeconds: 10,
      targetTypes: [
        'minecraft:wandering_trader',
        'minecraft:trader_llama'
      ]
    },
    recording: {
      enabled: false,
      bootstrapWindowTicks: 20,
      bootstrapTimeoutMs: 5000,
      includeWorldSnapshot: true,
      includeMinimalLocalPlayer: true,
      debug: false,
      debugLogFileEnabled: false,
      debugLogFilePath: './flashback_debug.log',
      debugChunkCapture: false,
      debugChunkCaptureLimit: 20,
      entityScope: 'all_visible',
      equipmentScope: 'all_with_equipment',
      includeTimeUpdates: true,
      includeWeatherState: true,
      includeDifficulty: true,
      includeSpawnPosition: true,
      includeWorldBorder: true,
      includeBlockEntityUpdates: true,
      includeLaterChunkLoads: true,
      includeParticles: true,
      includeCollectAnimation: true,
      includeHurtAnimation: true,
      includeBossBar: true,
      includeScoreboard: true,
      includeTabListHeaderFooter: true,
      includeMapData: true,
      chunkDurationTicks: 6000,
      archiveRotationEnabled: true,
      archiveNominalMinutes: 60,
      archiveOverlapMinutes: 5,
      recoverPendingArchivesOnStart: true,
      shutdownExportTimeoutMs: 60000,
      enableChunkCache: true,
      continueAcrossDimensions: true,
      debugDroppedPackets: false
    }
  };
}

function deepMerge(baseValue, overrideValue) {
  if (!isPlainObject(baseValue)) {
    return isPlainObject(overrideValue) ? { ...overrideValue } : overrideValue;
  }

  const output = { ...baseValue };
  if (!isPlainObject(overrideValue)) {
    return output;
  }

  for (const [key, value] of Object.entries(overrideValue)) {
    if (isPlainObject(value) && isPlainObject(output[key])) {
      output[key] = deepMerge(output[key], value);
      continue;
    }

    output[key] = value;
  }

  return output;
}

function readRawLegacyConfig(filePath, warningLabel = 'legacy config') {
  if (!filePath || !fs.existsSync(filePath)) {
    return {};
  }

  try {
    const rawText = fs.readFileSync(filePath, 'utf8');
    if (!String(rawText).trim()) {
      return {};
    }

    const parsed = JSON.parse(rawText);
    return isPlainObject(parsed) ? parsed : {};
  } catch (error) {
    console.warn(`[MULTIBOT] failed to load ${warningLabel}: ${filePath} ${error.message}`);
    return {};
  }
}

function normalizeLegacyConfig(rawConfig, defaultConfig = getDefaultLegacyConfig()) {
  return {
    ...defaultConfig,
    ...rawConfig,
    trustedPlayersMergeParent: normalizeBoolean(
      rawConfig.trustedPlayersMergeParent,
      defaultConfig.trustedPlayersMergeParent
    ),
    semiTrustedPlayersMergeParent: normalizeBoolean(
      rawConfig.semiTrustedPlayersMergeParent,
      defaultConfig.semiTrustedPlayersMergeParent
    ),
    autoRestart: normalizeNonNegativeNumber(rawConfig.autoRestart, defaultConfig.autoRestart),
    teleport: {
      ...defaultConfig.teleport,
      ...(isPlainObject(rawConfig.teleport) ? rawConfig.teleport : {})
    },
    logging: {
      ...defaultConfig.logging,
      ...(isPlainObject(rawConfig.logging) ? rawConfig.logging : {})
    },
    behavior: {
      ...defaultConfig.behavior,
      ...(isPlainObject(rawConfig.behavior) ? rawConfig.behavior : {}),
      entityPrune: normalizeEntityPruneConfig(rawConfig.behavior?.entityPrune, defaultConfig.behavior.entityPrune),
      lockAfterExpireCommand: typeof rawConfig.behavior?.lockAfterExpireCommand === 'string'
        ? rawConfig.behavior.lockAfterExpireCommand
        : defaultConfig.behavior.lockAfterExpireCommand
    },
    restartFastRetryDelayMs: Number.isFinite(Number(rawConfig.restartFastRetryDelayMs))
      ? Math.max(0, Math.trunc(Number(rawConfig.restartFastRetryDelayMs)))
      : (Number.isFinite(Number(defaultConfig.restartFastRetryDelayMs))
        ? Math.max(0, Math.trunc(Number(defaultConfig.restartFastRetryDelayMs)))
        : undefined),
    restartFastRetryJitterMs: Number.isFinite(Number(rawConfig.restartFastRetryJitterMs))
      ? Math.max(0, Math.trunc(Number(rawConfig.restartFastRetryJitterMs)))
      : (Number.isFinite(Number(defaultConfig.restartFastRetryJitterMs))
        ? Math.max(0, Math.trunc(Number(defaultConfig.restartFastRetryJitterMs)))
        : undefined),

    capabilities: {
      ...defaultConfig.capabilities,
      ...(isPlainObject(rawConfig.capabilities) ? rawConfig.capabilities : {}),
      entityHandling: normalizeBoolean(
        rawConfig.capabilities?.entityHandling,
        defaultConfig.capabilities.entityHandling
      ),
      terrainHandling: normalizeBoolean(
        rawConfig.capabilities?.terrainHandling,
        defaultConfig.capabilities.terrainHandling
      ),
      inventoryHandling: normalizeBoolean(
        rawConfig.capabilities?.inventoryHandling,
        defaultConfig.capabilities.inventoryHandling
      )
    },
    display: {
      ...defaultConfig.display,
      ...(isPlainObject(rawConfig.display) ? rawConfig.display : {})
    },
    chat: {
      ...defaultConfig.chat,
      ...(isPlainObject(rawConfig.chat) ? rawConfig.chat : {}),
      unknownWhisperReply: typeof rawConfig.chat?.unknownWhisperReply === 'string'
        ? rawConfig.chat.unknownWhisperReply
        : defaultConfig.chat.unknownWhisperReply
    },
    fish: rawConfig.fish !== undefined ? rawConfig.fish === true : defaultConfig.fish,
    autoEat: normalizeAutoEatConfig(rawConfig.autoEat, defaultConfig.autoEat),
    ScriptScheduler: normalizeScriptSchedulerConfig(rawConfig.ScriptScheduler),
    attack: {
      ...defaultConfig.attack,
      ...(isPlainObject(rawConfig.attack) ? rawConfig.attack : {}),
      range: normalizeOptionalPositiveNumber(
        rawConfig.attack?.range,
        defaultConfig.attack.range
      ),
      intervalTicks: normalizeOptionalPositiveInteger(
        rawConfig.attack?.intervalTicks,
        defaultConfig.attack.intervalTicks
      ),
      targetFilter: {
        ...defaultConfig.attack.targetFilter,
        ...(isPlainObject(rawConfig.attack?.targetFilter) ? rawConfig.attack.targetFilter : {})
      }
    },
    blockBreakDetection: {
      ...defaultConfig.blockBreakDetection,
      ...(isPlainObject(rawConfig.blockBreakDetection) ? rawConfig.blockBreakDetection : {})
    },
    monitoring: {
      ...defaultConfig.monitoring,
      ...(isPlainObject(rawConfig.monitoring) ? rawConfig.monitoring : {})
    },
    recording: {
      ...defaultConfig.recording,
      ...(isPlainObject(rawConfig.recording) ? rawConfig.recording : {})
    }
  };
}

function loadLegacyBotConfig(legacyConfigPath, options = {}) {
  const defaultConfig = getDefaultLegacyConfig();
  const inheritedRawConfig = readRawLegacyConfig(options.inheritedConfigPath, 'default legacy config');
  const instanceRawConfig = readRawLegacyConfig(legacyConfigPath, 'legacy config');
  const mergedRawConfig = deepMerge(inheritedRawConfig, instanceRawConfig);

  if (
    mergedRawConfig.trustedPlayersMergeParent === true &&
    (Array.isArray(inheritedRawConfig.trustedPlayers) || Array.isArray(instanceRawConfig.trustedPlayers))
  ) {
    mergedRawConfig.trustedPlayers = mergePlayerLists(
      inheritedRawConfig.trustedPlayers,
      instanceRawConfig.trustedPlayers
    );
  }

  if (
    mergedRawConfig.semiTrustedPlayersMergeParent === true &&
    (Array.isArray(inheritedRawConfig.semiTrustedPlayers) || Array.isArray(instanceRawConfig.semiTrustedPlayers))
  ) {
    mergedRawConfig.semiTrustedPlayers = mergePlayerLists(
      inheritedRawConfig.semiTrustedPlayers,
      instanceRawConfig.semiTrustedPlayers
    );
  }

  return normalizeLegacyConfig(mergedRawConfig, defaultConfig);
}

module.exports = {
  loadLegacyBotConfig,
  getDefaultLegacyConfig
};
