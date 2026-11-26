const test = require('node:test');
const assert = require('node:assert/strict');
const { CommandDispatcher } = require('../src/command/CommandDispatcher');

function createContext(overrides = {}) {
  const messages = [];
  return {
    source: overrides.source || 'http',
    sender: overrides.sender || 'tester',
    replyInfo(message) {
      messages.push({ type: 'info', message });
    },
    replyError(message) {
      messages.push({ type: 'error', message });
    },
    get messages() {
      return messages;
    }
  };
}

// help 现在按最小间隔逐条异步发送, 断言前需要等待目标内容出现
async function waitForMessage(context, needle, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (context.messages.some((entry) => String(entry.message || '').includes(needle))) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test('CommandDispatcher lockstatus replies a single combined message', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    lockStatuses: [
      { botId: 'alpha', username: 'Alpha', state: 'online', lock: { locked: false } },
      {
        botId: 'beta',
        username: 'Beta',
        state: 'online',
        lock: { locked: true, owner: 'owner1', reason: '挂机', remainingText: '30m', source: 'http' }
      },
      {
        botId: 'gamma',
        username: 'Gamma',
        state: 'online',
        lock: { locked: true, owner: 'owner2', reason: '任务', remainingText: '1h', source: 'whisper' }
      }
    ]
  });
  const context = createContext({ source: 'whisper', sender: 'manager' });

  await dispatcher.dispatch('lockstatus', context);

  assert.equal(context.messages.length, 1, 'must be a single reply');
  assert.equal(
    context.messages[0].message,
    '锁状态: Alpha=未锁定 | Beta=已锁定(owner1,30m,面板) | Gamma=已锁定(owner2,1h,游戏内)'
  );
});

test('CommandDispatcher lockstatus reports no online bots when list is empty', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext({ source: 'whisper', sender: 'manager' });

  await dispatcher.dispatch('lockstatus', context);

  assert.equal(context.messages.length, 1);
  assert.match(context.messages[0].message, /当前没有在线 bot/);
});

test('CommandDispatcher 路由 attack 子命令', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  await dispatcher.dispatch('attack', context);
  await dispatcher.dispatch('attack once', context);
  await dispatcher.dispatch('attack interval 5', context);
  await dispatcher.dispatch('attack continuous', context);
  await dispatcher.dispatch('attack stop', context);

  assert.deepEqual(calls, [
    ['attackCommand', ''],
    ['attackCommand', 'once'],
    ['attackCommand', 'interval 5'],
    ['attackCommand', 'continuous'],
    ['attackCommand', 'stop']
  ]);
});

test('CommandDispatcher attack 子命令受 entityHandling 门禁', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: false,
      terrainHandling: true,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('attack interval 5', context);

  assert.deepEqual(calls, []);
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 attack interval')));
});

test('CommandDispatcher attack stop 不依赖 entityHandling 门禁', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: false,
      terrainHandling: true,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('attack stop', context);

  assert.deepEqual(calls, [['attackCommand', 'stop']]);
});

test('CommandDispatcher attack continuous 需要 terrainHandling', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: true,
      terrainHandling: false,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('attack continuous', context);

  assert.deepEqual(calls, []);
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 attack continuous')));
});

test('CommandDispatcher attack continuous 在仅地形开启时可用', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: false,
      terrainHandling: true,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('attack continuous', context);

  assert.deepEqual(calls, [['attackCommand', 'continuous']]);
});

test('CommandDispatcher 路由 useitem(含手参数)', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  await dispatcher.dispatch('useitem', context);
  await dispatcher.dispatch('useitem offhand', context);
  await dispatcher.dispatch('useitem 1 2 3', context);
  await dispatcher.dispatch('useitem 1 2 3 offhand', context);

  assert.deepEqual(calls, [
    ['useitem-hand', 'mainhand'],
    ['useitem-hand', 'offhand'],
    ['useitem-block', 1, 2, 3, 'mainhand'],
    ['useitem-block', 1, 2, 3, 'offhand']
  ]);
});

test('CommandDispatcher useitem 参数校验', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  await dispatcher.dispatch('useitem 1 2', context);
  await dispatcher.dispatch('useitem 1 2 x', context);

  assert.deepEqual(calls, []);
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('用法: useitem')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('坐标必须是数字')));
});

test('CommandDispatcher useitem 门禁: 背包与地形', async () => {
  const calls = [];

  const noInventory = createDispatcher(calls, {
    capabilities: { entityHandling: true, terrainHandling: true, inventoryHandling: false }
  });
  const context1 = createContext();
  await noInventory.dispatch('useitem', context1);
  assert.ok(context1.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 useitem')));

  const noTerrain = createDispatcher(calls, {
    capabilities: { entityHandling: true, terrainHandling: false, inventoryHandling: true }
  });
  const context2 = createContext();
  await noTerrain.dispatch('useitem 1 2 3', context2);
  assert.ok(context2.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 useitem')));

  assert.deepEqual(calls, []);
});

function createDispatcher(calls, overrides = {}) {
  const capabilities = overrides.capabilities || {
    entityHandling: true,
    terrainHandling: true,
    inventoryHandling: true
  };

  const runtime = {
    getCapabilities() {
      return capabilities;
    },
    getGlobalLockStatus() {
      return overrides.lockStatuses || [];
    },
    getHealthText() {
      return 'ok';
    },
    getPositionText() {
      return 'pos';
    },
    sendChat(message) {
      calls.push(['sendChat', message]);
    },
    broadcastSend(message) {
      calls.push(['broadcastSend', message]);
      return ['bot-a'];
    },
    async broadcastCommand(command, options) {
      calls.push(['broadcastCommand', command, options]);
      return {
        command,
        successBotIds: ['bot-a'],
        failed: [],
        skippedBotIds: ['bot-b']
      };
    },
    async changeSlot(slotNumber) {
      calls.push(['changeSlot', slotNumber]);
    },
    stopAllActions() {
      calls.push(['stopAllActions']);
    },
    getEntityListText() {
      return 'entities';
    },
    ...(overrides.runtime || {})
  };

  return new CommandDispatcher({
    runtime,
    lockFeature: {
      async handleLockCommand() { return false; },
      async handleUnlockCommand() { return false; },
      shouldEnforceWhisperLock() { return false; },
      isAllowedWhisperCommandDuringLock() { return true; },
      replyTeleportLockBlocked() {
        calls.push(['lockBlocked']);
      },
      ...(overrides.lockFeature || {})
    },
    inventoryFeature: {
      async handleCommand(context, trimmed) {
        calls.push(['inv', trimmed]);
      },
      getQuickbarText() {
        return '快捷栏信息: 1:stone';
      },
      ...(overrides.inventoryFeature || {})
    },
    movementFeature: {
      goto(x, y, z, movementOptions) {
        calls.push(['goto', x, y, z, movementOptions]);
      },
      async lookDegrees(context, yaw, pitch) {
        calls.push(['look', yaw, pitch]);
        return true;
      },
      toggleSneak() {
        calls.push(['shift']);
        return true;
      },
      toggleCircle() {
        calls.push(['circle']);
        return true;
      },
      stopCircle() {
        calls.push(['stopCircle']);
      },
      ...(overrides.movementFeature || {})
    },
    rideFeature: {
      async handleRideCommand(context, parts) {
        calls.push(['ride', parts.join(' ')]);
        return true;
      },
      ...(overrides.rideFeature || {})
    },
    fishFeature: {
      async handleFishCommand() {
        calls.push(['fish']);
        return true;
      },
      ...(overrides.fishFeature || {})
    },
    eatFeature: {
      async handleEatCommand(context, itemArg) {
        calls.push(['eat', itemArg]);
        return true;
      },
      ...(overrides.eatFeature || {})
    },
    attackFeature: {
      async handleAttackNearestCommand() {
        calls.push(['attack']);
        return true;
      },
      async handleAttackCommand(context, parts) {
        const sub = String((parts && parts[1]) || '').toLowerCase();
        if (sub === '@n') {
          return this.handleAttackNearestCommand(context);
        }

        calls.push(['attackCommand', (parts || []).slice(1).join(' ')]);
        return true;
      },
      getState() {
        return { mode: 'idle', attacking: false };
      },
      stop() {
        calls.push(['attackStop']);
      },
      ...(overrides.attackFeature || {})
    },
    entityInteractFeature: {
      async handleInteractNearestCommand() {
        calls.push(['interact']);
        return true;
      },
      ...(overrides.entityInteractFeature || {})
    },
    blockUseFeature: {
      async handleUseBlockCommand(context, x, y, z) {
        calls.push(['useblock', x, y, z]);
        return true;
      },
      async handleContinuousUseBlockCommand(context, x, y, z) {
        calls.push(['cuseblock', x, y, z]);
        return true;
      },
      stopContinuousPlacement() {
        calls.push(['stopplace']);
        return true;
      },
      ...(overrides.blockUseFeature || {})
    },
    useItemFeature: {
      async useOnHand(context, hand) {
        calls.push(['useitem-hand', hand]);
        return true;
      },
      async useOnBlock(context, x, y, z, hand) {
        calls.push(['useitem-block', x, y, z, hand]);
        return true;
      },
      ...(overrides.useItemFeature || {})
    },
    digFeature: {
      async handleDigCommand(context, x, y, z) {
        calls.push(['dig', x, y, z]);
        return true;
      },
      async handleAreaDigCommand(context, x1, y1, z1, x2, y2, z2) {
        calls.push(['areadig', x1, y1, z1, x2, y2, z2]);
        return true;
      },
      stopDigging() {
        calls.push(['stopdig']);
        return true;
      },
      ...(overrides.digFeature || {})
    },
    cplaceFeature: {
      async handleCommand(context, trimmed) {
        calls.push(['cplace', trimmed]);
        return true;
      },
      async handleStopCommand() {
        calls.push(['stopcplace']);
        return true;
      },
      ...(overrides.cplaceFeature || {})
    },
    vaultFeature: {
      handleCommand() {
        calls.push(['vault']);
      },
      ...(overrides.vaultFeature || {})
    },
    scriptFeature: {
      async tryHandleScriptControlCommand() { return false; },
      stopActiveScript() {
        calls.push(['stopscript']);
        return false;
      },
      ...(overrides.scriptFeature || {})
    },
    recorderFeature: {
      getStatusText() { return 'record'; },
      async finish() {
        calls.push(['finishrecord']);
      },
      async abort() {
        calls.push(['abortrecord']);
      },
      ...(overrides.recorderFeature || {})
    },
    teleportFeature: {
      refreshWhitelist() {
        calls.push(['reloadwhitelist']);
        return { count: 2 };
      },
      ...(overrides.teleportFeature || {})
    },
    trustedPlayersStore: overrides.trustedPlayersStore || null,
    semiTrustedPlayersStore: overrides.semiTrustedPlayersStore || null
  });
}

test('CommandDispatcher getping reports latency from runtime', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    runtime: {
      async measurePing() {
        return { ok: true, text: 'Ping: 42ms' };
      }
    }
  });
  const context = createContext();
  const handled = await dispatcher.dispatch('getping', context);
  assert.equal(handled, true);
  assert.deepEqual(context.messages, [{ type: 'info', message: 'Ping: 42ms' }]);
});

test('CommandDispatcher routes migrated MULTIBOT commands', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  await dispatcher.dispatch('help', context);
  await dispatcher.dispatch('send hello', context);
  await dispatcher.dispatch('broadcast send hi all', context);
  await dispatcher.dispatch('broadcast inv dropall', context);
  await dispatcher.dispatch('broadcast eat bread', context);
  await dispatcher.dispatch('inv quickbar', context);
  await dispatcher.dispatch('changeslot info', context);
  await dispatcher.dispatch('changeslot 2', context);
  await dispatcher.dispatch('look 90 0', context);
  await dispatcher.dispatch('goto 1 2 3 true', context);
  await dispatcher.dispatch('shift', context);
  await dispatcher.dispatch('circle', context);
  await dispatcher.dispatch('ride player', context);
  await dispatcher.dispatch('fish', context);
  await dispatcher.dispatch('eat bread', context);
  await dispatcher.dispatch('attack @n', context);
  await dispatcher.dispatch('interact @n', context);
  await dispatcher.dispatch('useblock 10 64 10', context);
  await dispatcher.dispatch('cuseblock 10 64 11', context);
  await dispatcher.dispatch('stopplace', context);
  await dispatcher.dispatch('stop cuseblock', context);
  await dispatcher.dispatch('dig 1 2 3', context);
  await dispatcher.dispatch('dig 1 2 3 4 5 6', context);
  await dispatcher.dispatch('stopdig', context);
  await dispatcher.dispatch('cplace 1000', context);
  await dispatcher.dispatch('stopcplace', context);
  await dispatcher.dispatch('vault', context);
  await dispatcher.dispatch('reloadwhitelist', context);
  await dispatcher.dispatch('recordstatus', context);
  await dispatcher.dispatch('finishrecord', context);
  await dispatcher.dispatch('abortrecord', context);
  await dispatcher.dispatch('stop', context);
  await dispatcher.dispatch('entity list', context);

  assert.deepEqual(calls, [
    ['sendChat', 'hello'],
    ['broadcastSend', 'hi all'],
    ['broadcastCommand', 'inv dropall', { source: 'http', sender: 'tester' }],
    ['broadcastCommand', 'eat bread', { source: 'http', sender: 'tester' }],
    ['inv', 'inv quickbar'],
    ['changeSlot', 2],
    ['look', 90, 0],
    ['goto', 1, 2, 3, ['sprint']],
    ['shift'],
    ['circle'],
    ['stopCircle'],
    ['ride', 'ride player'],
    ['fish'],
    ['eat', 'bread'],
    ['attack'],
    ['interact'],
    ['useblock', 10, 64, 10],
    ['cuseblock', 10, 64, 11],
    ['stopplace'],
    ['stopplace'],
    ['dig', 1, 2, 3],
    ['areadig', 1, 2, 3, 4, 5, 6],
    ['stopdig'],
    ['cplace', 'cplace 1000'],
    ['stopcplace'],
    ['vault'],
    ['reloadwhitelist'],
    ['finishrecord'],
    ['abortrecord'],
    ['stopAllActions'],
    ['stopscript']
  ]);

  assert.ok(await waitForMessage(context, "broadcast inv <子命令>"), '缺少帮助行: ' + "broadcast inv <子命令>");
  assert.ok(await waitForMessage(context, 'broadcast eat <物品id>'), '缺少: broadcast eat <物品id>');
  assert.ok(await waitForMessage(context, '当前能力: entityHandling=on terrainHandling=on inventoryHandling=on'), '缺少: 当前能力: entityHandling=on terrainHandling=on inventoryHandling=on');
  assert.ok(await waitForMessage(context, '已广播执行: inv dropall'), '缺少: 已广播执行: inv dropall');
  assert.ok(await waitForMessage(context, '已广播执行: eat bread'), '缺少: 已广播执行: eat bread');
  assert.ok(await waitForMessage(context, '快捷栏信息: 1:stone'), '缺少: 快捷栏信息: 1:stone');
  assert.ok(await waitForMessage(context, '当前共有 2 个玩家'), '缺少: 当前共有 2 个玩家');
  assert.ok(context.messages.some((entry) => entry.message === 'record'));
  assert.ok(context.messages.some((entry) => entry.message === 'entities'));
});

test('CommandDispatcher validates broadcast syntax', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  await dispatcher.dispatch('broadcast look 1 2', context);
  await dispatcher.dispatch('broadcast send', context);
  await dispatcher.dispatch('broadcast inv', context);
  await dispatcher.dispatch('broadcast eat', context);

  assert.deepEqual(calls, []);
  assert.equal(context.messages.length, 4);
  assert.equal(context.messages[0].type, 'error');
  assert.match(context.messages[0].message, /send/);
  assert.equal(context.messages[1].type, 'error');
  assert.equal(context.messages[2].type, 'error');
  assert.match(context.messages[2].message, /broadcast inv/);
  assert.equal(context.messages[3].type, 'error');
  assert.match(context.messages[3].message, /broadcast eat/);
});

test('CommandDispatcher respects whisper lock enforcement', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    lockFeature: {
      async handleLockCommand() { return false; },
      async handleUnlockCommand() { return false; },
      shouldEnforceWhisperLock() { return true; },
      isAllowedWhisperCommandDuringLock() { return false; },
      replyTeleportLockBlocked() {
        calls.push(['lockBlocked']);
      }
    }
  });

  await dispatcher.dispatch('goto 1 2 3', createContext({ source: 'whisper', sender: 'example_player' }));

  assert.deepEqual(calls, [['lockBlocked']]);
});

test('CommandDispatcher parses goto movement options and rejects invalid words', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);

  const context = {
    replyInfo(message) {
      calls.push(['replyInfo', message]);
    },
    replyError(message) {
      calls.push(['replyError', message]);
    }
  };

  await dispatcher.dispatch('goto 1 2 3', context);
  await dispatcher.dispatch('goto 1 2 3 dig sprint', context);
  await dispatcher.dispatch('goto 1 2 3 true', context);
  await dispatcher.dispatch('goto 1 2 3 fly', context);

  assert.ok(calls.some((entry) => entry[0] === 'goto' && JSON.stringify(entry[4]) === '[]'));
  assert.ok(calls.some((entry) => entry[0] === 'goto' && JSON.stringify(entry[4]) === '["dig","sprint"]'));
  assert.ok(calls.some((entry) => entry[0] === 'goto' && JSON.stringify(entry[4]) === '["sprint"]'));
  assert.ok(calls.some((entry) => entry[0] === 'replyError' && String(entry[1]).includes('无效的移动选项')));
});

test('CommandDispatcher blocks entity-gated commands when entityHandling is disabled', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: false,
      terrainHandling: true,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('help', context);
  await dispatcher.dispatch('attack @n', context);
  await dispatcher.dispatch('interact @n', context);
  await dispatcher.dispatch('fish', context);
  await dispatcher.dispatch('ride player', context);
  await dispatcher.dispatch('entity list', context);
  await dispatcher.dispatch('dig 1 2 3', context);

  assert.deepEqual(calls, [['dig', 1, 2, 3]]);
  assert.ok(await waitForMessage(context, "attack @n [已禁用: entityHandling]"), '缺少帮助行: ' + "attack @n [已禁用: entityHandling]");
  assert.ok(await waitForMessage(context, '当前能力: entityHandling=off terrainHandling=on inventoryHandling=on'), '缺少: 当前能力: entityHandling=off terrainHandling=on inventoryHandling=on');
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 attack @n')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 interact @n')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 fish')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 ride')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 entity list')));
});

test('CommandDispatcher blocks terrain-gated commands when terrainHandling is disabled', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    capabilities: {
      entityHandling: true,
      terrainHandling: false,
      inventoryHandling: true
    }
  });
  const context = createContext();

  await dispatcher.dispatch('help', context);
  await dispatcher.dispatch('goto 1 2 3', context);
  await dispatcher.dispatch('useblock 1 2 3', context);
  await dispatcher.dispatch('dig 1 2 3', context);
  await dispatcher.dispatch('cplace 500', context);
  await dispatcher.dispatch('vault', context);
  await dispatcher.dispatch('ride', context);
  await dispatcher.dispatch('look 90 0', context);
  await dispatcher.dispatch('shift', context);
  await dispatcher.dispatch('circle', context);
  await dispatcher.dispatch('attack @n', context);

  assert.deepEqual(calls, [
    ['look', 90, 0],
    ['shift'],
    ['circle'],
    ['attack']
  ]);
  assert.ok(await waitForMessage(context, "goto <x> <y> <z> [选项...] [已禁用: terrainHandling]"), '缺少帮助行: ' + "goto <x> <y> <z> [选项...] [已禁用: terrainHandling]");
  assert.ok(await waitForMessage(context, 'ride | ride <uuid>'), '缺少: ride | ride <uuid>');
  assert.ok(await waitForMessage(context, 'ride player | ride w [a] [已禁用: terrainHandling]'), '缺少: ride player | ride w [a] [已禁用: terrainHandling]');
  assert.ok(await waitForMessage(context, '当前能力: entityHandling=on terrainHandling=off inventoryHandling=on'), '缺少: 当前能力: entityHandling=on terrainHandling=off inventoryHandling=on');
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 goto')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 useblock')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 dig')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 cplace')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 vault')));
  assert.ok(context.messages.some((entry) => entry.type === 'error' && entry.message.includes('无法执行 ride')));
});

test('CommandDispatcher returns false for unknown commands', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext();

  const handled = await dispatcher.dispatch('unknown command', context);

  assert.equal(handled, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(context.messages, [{ type: 'info', message: '命令未迁移或未识别: unknown command' }]);
});

test('CommandDispatcher silences unknown whisper commands by default', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls);
  const context = createContext({ source: 'whisper', sender: 'trusted_player' });

  const handled = await dispatcher.dispatch('随便聊聊', context);

  assert.equal(handled, false);
  assert.deepEqual(context.messages, []);
});

test('CommandDispatcher replies configured text for unknown whisper commands', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    runtime: {
      config: {
        legacyConfig: {
          chat: {
            unknownWhisperReply: '私聊仅支持命令，输入 help 查看'
          }
        }
      }
    }
  });
  const context = createContext({ source: 'whisper', sender: 'trusted_player' });

  const handled = await dispatcher.dispatch('随便聊聊', context);

  assert.equal(handled, false);
  assert.deepEqual(context.messages, [{ type: 'info', message: '私聊仅支持命令，输入 help 查看' }]);
});

// ---- 半信任名单(新增权限档位) ----

function createPlayerStore(names) {
  const list = names.map((name) => String(name));
  return {
    isListed(sender) {
      return list.some((name) => name.toLowerCase() === String(sender || '').toLowerCase());
    },
    refresh() {
      return { count: list.length };
    }
  };
}

test('CommandDispatcher 半信任玩家只能执行 lock/unlock, 其余静默忽略', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    semiTrustedPlayersStore: createPlayerStore(['semi_user']),
    trustedPlayersStore: createPlayerStore(['admin_user']),
    lockFeature: {
      async handleLockCommand(context, parts) {
        if (String(parts[0] || '').toLowerCase() !== 'lock') return false;
        calls.push(['lock', parts.join(' ')]);
        return true;
      },
      async handleUnlockCommand(context, parts) {
        if (String(parts[0] || '').toLowerCase() !== 'unlock') return false;
        calls.push(['unlock']);
        return true;
      }
    }
  });
  const context = createContext({ source: 'whisper', sender: 'semi_user' });

  const results = [];
  for (const line of ['goto 1 2 3', 'send /op semi_user', 'broadcast send hi', 'script evil.txt', 'stop', 'vaultqueue --start', 'lockstatus', 'help']) {
    results.push(await dispatcher.dispatch(line, context));
  }

  assert.deepEqual(results, [true, true, true, true, true, true, true, true]);
  assert.deepEqual(context.messages, [], '被拦下时不回执(静默)');
  assert.deepEqual(calls, [], '一条都不应真正执行');

  assert.equal(await dispatcher.dispatch('lock 1h 挂机', context), true);
  assert.equal(await dispatcher.dispatch('unlock', context), true);
  assert.deepEqual(calls, [['lock', 'lock 1h 挂机'], ['unlock']]);
});

test('CommandDispatcher 受信任玩家不受半信任闸门影响', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    trustedPlayersStore: createPlayerStore(['admin_user']),
    semiTrustedPlayersStore: createPlayerStore(['semi_user'])
  });
  const context = createContext({ source: 'whisper', sender: 'admin_user' });

  await dispatcher.dispatch('goto 1 2 3', context);

  assert.deepEqual(calls, [['goto', 1, 2, 3, []]]);
});

test('CommandDispatcher 名单外玩家的 whisper 一律静默(纵深防御)', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    trustedPlayersStore: createPlayerStore(['admin_user']),
    semiTrustedPlayersStore: createPlayerStore(['semi_user'])
  });
  const context = createContext({ source: 'whisper', sender: 'stranger' });

  const handled = await dispatcher.dispatch('goto 1 2 3', context);

  assert.equal(handled, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(context.messages, []);
});

test('CommandDispatcher 按 sender 重算档位: broadcast 复制过来的半信任玩家同样被拦', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    trustedPlayersStore: createPlayerStore(['admin_user']),
    semiTrustedPlayersStore: createPlayerStore(['semi_user'])
  });

  const semiBroadcast = createContext({ source: 'broadcast', sender: 'semi_user' });
  await dispatcher.dispatch('inv dropall', semiBroadcast);
  assert.deepEqual(calls, [], '半信任玩家不能借 broadcast 绕到其它 bot 上执行');
  assert.deepEqual(semiBroadcast.messages, []);

  const trustedBroadcast = createContext({ source: 'broadcast', sender: 'admin_user' });
  await dispatcher.dispatch('inv dropall', trustedBroadcast);
  assert.deepEqual(calls, [['inv', 'inv dropall']]);
});

test('CommandDispatcher 面板/控制台来源不受名单档位影响', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    trustedPlayersStore: createPlayerStore(['admin_user']),
    semiTrustedPlayersStore: createPlayerStore(['semi_user'])
  });
  const context = createContext({ source: 'http', sender: 'panel' });

  await dispatcher.dispatch('goto 1 2 3', context);

  assert.deepEqual(calls, [['goto', 1, 2, 3, []]]);
});

test('CommandDispatcher reloadwhitelist 同时刷新受信任与半信任名单', async () => {
  const calls = [];
  const dispatcher = createDispatcher(calls, {
    trustedPlayersStore: createPlayerStore(['admin_user']),
    semiTrustedPlayersStore: createPlayerStore(['semi_user'])
  });
  const context = createContext({ source: 'whisper', sender: 'admin_user' });

  await dispatcher.dispatch('reloadwhitelist', context);

  assert.equal(context.messages.length, 1);
  assert.equal(
    context.messages[0].message,
    '白名单已刷新，当前共有 2 个玩家；受信任 1 个；半信任 1 个'
  );
});
