const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { ChatFeature, parseChatMessage } = require('../src/features/chat/ChatFeature');

test('parseChatMessage keeps extra content of a translate argument', () => {
  // 服务端把"称号 + 真名"放在同一组件里(根 text + extra): 只取 text 会丢名字
  const parsed = parseChatMessage({
    translate: '<%s> %s',
    with: [
      { text: '「铃」', extra: [{ text: '_Yaye_' }] },
      { text: '我发的投影' }
    ]
  });

  assert.equal(parsed, '<「铃」_Yaye_> 我发的投影');
});

test('parseChatMessage renders ChatMessage instances appended by team code', () => {
  const registry = require('prismarine-registry')('1.21.11');
  const ChatMessage = require('prismarine-chat')(registry);
  const display = new ChatMessage({ text: '「铃」', color: 'gold' }).clone();
  display.append(new ChatMessage({ text: 'Ling_x', color: 'white' }), new ChatMessage({ text: '[镇]' }));

  assert.equal(parseChatMessage(display), '「铃」Ling_x[镇]');
});

test('parseChatMessage preserves spaces from nested chat fragments', () => {
  const parsed = parseChatMessage({
    text: '「name1」-',
    extra: [
      { text: '[name2]<player>' },
      { text: ' 123' }
    ]
  });

  assert.equal(parsed, '「name1」-[name2]<player> 123');
});

test('parseChatMessage renders translated private messages', () => {
  const parsed = parseChatMessage({
    translate: 'commands.message.display.incoming',
    with: [
      { text: 'example_player' },
      {
        text: '',
        extra: [
          { text: 'health' },
          { '': ' info' }
        ]
      }
    ]
  });

  assert.equal(parsed, 'example_player whispers to you: health info');
});

test('parseChatMessage renders translate templates and empty-key text', () => {
  const parsed = parseChatMessage({
    translate: '%s whispers to you: %s',
    with: [
      { text: 'example_player' },
      {
        extra: [
          { text: 'hello' },
          { '': ' ' },
          { text: 'world' }
        ]
      }
    ]
  });

  assert.equal(parsed, 'example_player whispers to you: hello world');
});

test('parseChatMessage renders sleep progress with numeric with arguments', () => {
  const parsed = parseChatMessage({
    translate: 'sleep.players_sleeping',
    with: [1, 20]
  });

  assert.equal(parsed, '1/20名玩家已入睡');
});

test('parseChatMessage renders numeric with arguments in generic translate paths', () => {
  const parsed = parseChatMessage({
    translate: 'multiplayer.player.joined',
    with: ['example_player', 3]
  });

  // generic 模板只消费第一个 %s，多余 with 参数（含数字）按既有行为忽略
  assert.equal(parsed, 'example_player加入了游戏');
});

test('parseChatMessage does not append template-style translate keys', () => {
  // 服务端(TrChat 一类)把模板本身当键发来: 渲染出 '<playerName> 1' 即可,
  // 不应再缀上 '[<%s> %s]'
  const parsed = parseChatMessage({
    translate: '<%s> %s',
    with: ['playerName', { text: '1' }]
  });

  assert.equal(parsed, '<playerName> 1');
});

test('parseChatMessage renders the vanilla chat.type.text key as player chat', () => {
  // 原版命名键: 渲染成 '<名字> 内容', 而不是把键名当正文再缀一次键名
  const parsed = parseChatMessage({
    translate: 'chat.type.text',
    with: ['playerName', { text: '1' }]
  });

  assert.equal(parsed, '<playerName> 1');
});

test('parseChatMessage keeps appending keys that have no template mapping', () => {
  // 回归: 未映射的命名键(如成就)保持既有行为 —— 仍然缀出键名(本次未改动)
  const parsed = parseChatMessage({
    translate: 'chat.type.advancement.task',
    with: ['playerName', { text: 'Getting an Upgrade' }]
  });

  assert.equal(parsed, 'playerName 获得了 Getting an Upgrade [chat.type.advancement.task]');
});

test('parseChatMessage still appends real translate keys', () => {
  // 回归: 命名键(含命名空间点号)保持既有行为 —— 仍然缀出键名
  const parsed = parseChatMessage({
    translate: 'death.attack.generic',
    with: [{ text: 'playerName' }]
  });

  assert.equal(parsed, 'playerName 死了 [death.attack.generic]');
});

function createChatFeatureForDisplay(options = {}) {
  const logs = [];
  const activityLogs = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(contextOptions) {
        return { options: contextOptions };
      },
      async executeCommand() {}
    },
    logger: { info: (line) => logs.push(line) },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: options.trustedPlayers || [],
    activityLogFeature: {
      logChatMessage: (line) => activityLogs.push(line)
    }
  });
  if (options.bot) {
    feature.bot = options.bot;
  }
  return { feature, logs, activityLogs };
}

// 真实 mineflayer 的 Team.displayName() 返回的是 ChatMessage 实例:
//   const name = this.prefix.clone(); name.append(new ChatMessage({ text: member, color }), this.suffix); return name
// 关键点: append() 不会更新 .json(仍停在根组件), 追加内容只存在于实例自身的 text/extra 里。
// 这里按真实语义构造, 避免 mock 形状与线上不一致而掩盖渲染缺陷。
function realTeamDisplayName(prefixText, suffixText, member) {
  const registry = require('prismarine-registry')('1.21.11');
  const ChatMessage = require('prismarine-chat')(registry);
  const display = new ChatMessage({ text: prefixText, color: 'gold' }).clone();
  display.append(
    new ChatMessage({ text: member, color: 'white' }),
    new ChatMessage({ text: suffixText, color: 'gray' })
  );
  return display;
}

function fakeTeam(prefix) {
  return {
    displayName(member) {
      return { text: `${prefix}${member}` };
    }
  };
}

// 与线上一致: 返回 ChatMessage 实例(prefix + 玩家名 + suffix)
function chatMessageTeam(prefixText, suffixText = '') {
  return {
    displayName(member) {
      return realTeamDisplayName(prefixText, suffixText, member);
    }
  };
}

test('ChatFeature keeps the player name when the team returns a ChatMessage instance', async () => {
  const { feature, logs, activityLogs } = createChatFeatureForDisplay({
    bot: { teamMap: { playerName: chatMessageTeam('「铃」', '[铃音镇]') } }
  });

  await feature.handleMessage({
    translate: '<%s> %s',
    with: ['playerName', { text: '我发的投影' }]
  });

  // 回归: 曾经 append() 的内容被 .json 递归丢掉, 只剩前缀 => '<「铃」> 我发的投影'
  assert.deepEqual(logs, ['[CHAT] <「铃」playerName[铃音镇]> 我发的投影']);
  assert.deepEqual(activityLogs, ['<「铃」playerName[铃音镇]> 我发的投影']);
});

test('ChatFeature decorates player chat delivered as a ChatMessage instance', async () => {
  const registry = require('prismarine-registry')('1.21.11');
  const ChatMessage = require('prismarine-chat')(registry);
  const { feature, logs, activityLogs } = createChatFeatureForDisplay({
    bot: { teamMap: { Ling_x: chatMessageTeam('「铃」', '[铃音镇]') } }
  });

  // mineflayer 的 bot.on('message') 给的是 ChatMessage 实例, translate 键就是服务端的 '<%s> %s'
  const message = new ChatMessage({
    translate: '<%s> %s',
    with: [{ text: 'Ling_x' }, { text: '我发的投影' }]
  });

  await feature.handleMessage(message);

  assert.deepEqual(logs, ['[CHAT] <「铃」Ling_x[铃音镇]> 我发的投影']);
  assert.deepEqual(activityLogs, ['<「铃」Ling_x[铃音镇]> 我发的投影']);
});

test('ChatFeature does not decorate non-chat messages (death/join/whisper)', async () => {
  const { feature, logs } = createChatFeatureForDisplay({
    bot: { teamMap: { playerName: chatMessageTeam('「缘」') } }
  });

  // 死亡消息虽然行首也是玩家名, 但不属于公屏聊天 => 不套称号前缀
  await feature.handleMessage({ translate: 'death.attack.outOfWorld', with: ['playerName'] });
  await feature.handleMessage({ translate: 'multiplayer.player.joined', with: ['playerName'] });

  assert.deepEqual(logs, [
    '[CHAT] playerName 死了 [death.attack.outOfWorld]',
    '[CHAT] playerName加入了游戏'
  ]);
});

test('ChatFeature decorates the sender with its scoreboard team prefix', async () => {
  const { feature, logs, activityLogs } = createChatFeatureForDisplay({
    bot: { teamMap: { playerName: fakeTeam('「称号」[组织]') } }
  });

  await feature.handleMessage({
    translate: '<%s> %s',
    with: ['playerName', { text: '1' }]
  });

  // 只替换名字本身: 外层尖括号来自模板, 保留
  assert.deepEqual(logs, ['[CHAT] <「称号」[组织]playerName> 1']);
  assert.deepEqual(activityLogs, ['<「称号」[组织]playerName> 1']);
});

test('ChatFeature keeps the line unchanged when the sender has no team', async () => {
  const { feature, logs } = createChatFeatureForDisplay({
    bot: { teamMap: { someoneElse: fakeTeam('[X]') } }
  });

  await feature.handleMessage({
    translate: '<%s> %s',
    with: ['playerName', { text: '1' }]
  });

  assert.deepEqual(logs, ['[CHAT] <playerName> 1']);
});

test('ChatFeature does not decorate twice when prefixes already came in the packet', async () => {
  const { feature, logs } = createChatFeatureForDisplay({
    bot: { teamMap: { playerName: fakeTeam('「称号」[组织]') } }
  });

  // 行首已经是装饰后的名字(不是纯名) => 视为服务端已带前缀, 不再重复套用
  await feature.handleMessage({
    translate: '<%s> %s',
    with: ['「称号」[组织]playerName', { text: '1' }]
  });

  assert.deepEqual(logs, ['[CHAT] <「称号」[组织]playerName> 1']);
});

test('ChatFeature tolerates a missing team map in lightweight mode', async () => {
  const { feature, logs } = createChatFeatureForDisplay({ bot: {} });

  await feature.handleMessage({
    translate: '<%s> %s',
    with: ['playerName', { text: '1' }]
  });

  assert.deepEqual(logs, ['[CHAT] <playerName> 1']);
});

test('ChatFeature parses the raw whisper sender and leaves the log undecorated', async () => {
  const commands = [];
  const contexts = [];
  const logs = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(contextOptions) {
        contexts.push(contextOptions);
        return { options: contextOptions };
      },
      async executeCommand(content) {
        commands.push(content);
      }
    },
    logger: { info: (line) => logs.push(line) },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: ['example_player'],
    activityLogFeature: {
      logChatMessage() {}
    }
  });
  feature.bot = { teamMap: { example_player: fakeTeam('[会长]') } };

  await feature.handleMessage('example_player whispers to you: health');

  // 信任校验与命令提取必须基于纯名, 否则带前缀的名字会匹配失败
  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'example_player' }]);
  assert.deepEqual(commands, ['health']);
  // 私聊不属于公屏聊天 => 日志也不套称号前缀
  assert.deepEqual(logs, ['[CHAT] example_player whispers to you: health']);
});

test('ChatFeature forwards trusted whisper commands only', async () => {
  const commands = [];
  const contexts = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(options) {
        contexts.push(options);
        return { options };
      },
      async executeCommand(content, context) {
        commands.push([content, context]);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: ['example_player'],
    activityLogFeature: {
      logChatMessage() {}
    }
  });

  await feature.handleMessage('example_player whispers to you: health');
  await feature.handleMessage('someone whispers to you: health');

  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'example_player' }]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'health');
});

test('ChatFeature forwards translated trusted whisper commands', async () => {
  const commands = [];
  const contexts = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(options) {
        contexts.push(options);
        return { options };
      },
      async executeCommand(content, context) {
        commands.push([content, context]);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: ['example_player'],
    activityLogFeature: {
      logChatMessage() {}
    }
  });

  await feature.handleMessage({
    translate: 'commands.message.display.incoming',
    with: [
      { text: 'example_player' },
      { text: 'health' }
    ]
  });

  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'example_player' }]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'health');
});

test('ChatFeature uses trusted players store for whisper commands when available', async () => {
  const commands = [];
  const contexts = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(options) {
        contexts.push(options);
        return { options };
      },
      async executeCommand(content, context) {
        commands.push([content, context]);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: [],
    trustedPlayersStore: {
      isTrustedPlayer(sender) {
        return String(sender).toLowerCase() === 'fileuser';
      }
    },
    activityLogFeature: {
      logChatMessage() {}
    }
  });

  await feature.handleMessage('FileUser whispers to you: health');
  await feature.handleMessage('Other whispers to you: health');

  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'FileUser' }]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'health');
});

test('ChatFeature detects teleport request messages', async () => {
  const calls = [];
  const logs = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    teleportFeature: {
      handleTeleportRequest(sender) {
        calls.push(['tpa', sender]);
      },
      handleTeleportHereRequest(sender) {
        calls.push(['tpahere', sender]);
      }
    },
    logger: { info(message) { logs.push(message); } },
    trustedPlayers: []
  });

  await feature.handleMessage('example_player 请求传送到你的位置');
  await feature.handleMessage('example_player 请求你传送到他的位置');

  assert.deepEqual(calls, [
    ['tpa', 'example_player'],
    ['tpahere', 'example_player']
  ]);
  assert.deepEqual(logs.filter((message) => message.includes('收到来自')), [
    '[TPA] 收到来自 example_player 的传送请求',
    '[TPAHERE] 收到来自 example_player 的传送至此请求'
  ]);
});

test('ChatFeature detects EssC teleport request messages', async () => {
  const calls = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    teleportFeature: {
      handleTeleportRequest(sender) {
        calls.push(['tpa', sender]);
      },
      handleTeleportHereRequest(sender) {
        calls.push(['tpahere', sender]);
      }
    },
    trustedPlayers: []
  });

  await feature.handleMessage('EssC »  playerName 想要传送到你这里。\n输入 /tpaccept 接受或 /tpdeny 拒绝。');
  await feature.handleMessage('EssC »  playerName 想要你传送到他们那里。\n输入 /tpaccept 接受或 /tpdeny 拒绝。');
  await feature.handleMessage('EssC »  playerName wants to teleport to you.\nType /tpaccept to accept or /tpdeny to deny.');
  await feature.handleMessage('EssC »  playerName wants you to teleport to them.\nType /tpaccept to accept or /tpdeny to deny.');
  await feature.handleMessage('EssC >  otherPlayer 想要你传送到该玩家位置。\r\n输入 /tpaccept 接受或 /tpdeny 拒绝。');

  assert.deepEqual(calls, [
    ['tpa', 'playerName'],
    ['tpahere', 'playerName'],
    ['tpa', 'playerName'],
    ['tpahere', 'playerName'],
    ['tpahere', 'otherPlayer']
  ]);
});

test('ChatFeature requires the complete message to match a teleport prompt', async () => {
  const calls = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    teleportFeature: {
      handleTeleportRequest(sender) {
        calls.push(['tpa', sender]);
      },
      handleTeleportHereRequest(sender) {
        calls.push(['tpahere', sender]);
      }
    }
  });

  await feature.handleMessage('Somebody: example_player 请求传送到你的位置');
  await feature.handleMessage('[聊天] example_player 想要你传送到他们那里。');
  await feature.handleMessage('example_player 请求传送到你的位置 只是聊天');
  await feature.handleMessage('OtherPlayer example_player 请求你传送到他的位置');

  assert.deepEqual(calls, []);
});

test('ChatFeature appends strict custom teleport matchers from server config', async () => {
  const calls = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    teleportPromptMatchers: {
      stripLines: ['^使用 /tpaccept 接受，使用 /tpdeny 拒绝。$'],
      tpa: ['^(?<sender>[A-Za-z0-9_]{1,16}) 向你发起了传送申请$'],
      tpahere: ['^(?<sender>[A-Za-z0-9_]{1,16}) 邀请你传送到其位置$']
    },
    teleportFeature: {
      handleTeleportRequest(sender) {
        calls.push(['tpa', sender]);
      },
      handleTeleportHereRequest(sender) {
        calls.push(['tpahere', sender]);
      }
    }
  });

  await feature.handleMessage('CustomUser 向你发起了传送申请\n使用 /tpaccept 接受，使用 /tpdeny 拒绝。');
  await feature.handleMessage('CustomUser 邀请你传送到其位置');
  await feature.handleMessage('聊天前缀 CustomUser 向你发起了传送申请');

  assert.deepEqual(calls, [
    ['tpa', 'CustomUser'],
    ['tpahere', 'CustomUser']
  ]);
});

test('ChatFeature wraps custom alternations in a full-message boundary', async () => {
  const calls = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() { return {}; },
      async executeCommand() {}
    },
    teleportPromptMatchers: {
      tpa: ['^(?<sender>[A-Za-z0-9_]{1,16}) 安全申请$|(?<sender2>[A-Za-z0-9_]{1,16}) 危险申请']
    },
    teleportFeature: {
      handleTeleportRequest(sender) { calls.push(sender); },
      handleTeleportHereRequest() {}
    }
  });

  await feature.handleMessage('前置内容 BadUser 危险申请');
  assert.deepEqual(calls, []);
});

test('ChatFeature delegates chat console output to the shared coordinator when available', async () => {
  const consoleLogs = [];
  const coordinatorCalls = [];
  const activityLogs = [];
  const feature = new ChatFeature({
    runtime: {
      config: {
        id: 'example_net',
        serverDir: 'my_server'
      },
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    logger: {
      info(message) {
        consoleLogs.push(message);
      }
    },
    chatConsoleCoordinator: {
      submit(payload) {
        coordinatorCalls.push(payload);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: [],
    activityLogFeature: {
      logChatMessage(message) {
        activityLogs.push(message);
      }
    }
  });

  await feature.handleMessage('hello world');

  assert.deepEqual(consoleLogs, []);
  assert.equal(coordinatorCalls.length, 1);
  assert.equal(coordinatorCalls[0].message, '[CHAT] hello world');
  assert.equal(coordinatorCalls[0].level, 'info');
  assert.equal(coordinatorCalls[0].runtime.config.serverDir, 'my_server');
  assert.deepEqual(activityLogs, [
    'hello world'
  ]);
});

test('ChatFeature detaches message listener and bot reference', () => {
  const bot = new EventEmitter();
  let handled = 0;
  const feature = new ChatFeature({
    runtime: {
      createCommandContext() {
        return {};
      },
      async executeCommand() {}
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    }
  });

  feature.handleMessage = async () => {
    handled += 1;
  };

  feature.attach(bot);
  assert.equal(bot.listenerCount('message'), 1);
  assert.equal(feature.bot, bot);

  feature.detach();
  bot.emit('message', 'hello');

  assert.equal(bot.listenerCount('message'), 0);
  assert.equal(feature.bot, null);
  assert.equal(feature.messageHandler, null);
  assert.equal(handled, 0);
});

// ===== 私聊格式可配(server.json 的 whisperMatchers.incoming) =====
const CUSTOM_WHISPER_RULE = '^\\[(?<sender>[A-Za-z0-9_]{1,16}) → 我\\]\\s*(?<content>.*)$';

function createWhisperFeature(options = {}) {
  const commands = [];
  const contexts = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(contextOptions) {
        contexts.push(contextOptions);
        return { options: contextOptions };
      },
      async executeCommand(content) {
        commands.push(content);
      }
    },
    logger: { info: () => {} },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: options.trustedPlayers || ['example_player'],
    activityLogFeature: { logChatMessage() {} },
    whisperMatchers: { incoming: [CUSTOM_WHISPER_RULE] }
  });
  return { feature, commands, contexts };
}

test('ChatFeature applies custom whisper matchers from server config', async () => {
  const { feature, commands, contexts } = createWhisperFeature();

  await feature.handleMessage('[example_player → 我] send 123');

  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'example_player' }]);
  assert.deepEqual(commands, ['send 123']);
});

test('ChatFeature rejects public chat that mimics the custom whisper format', async () => {
  const { feature, commands, contexts } = createWhisperFeature();

  // 有人在公屏构造结构类似的行: 行首还有 [生存] 与 » 前缀 => 必须整行不匹配
  await feature.handleMessage('[生存]  example_player » [example_player → 我] send 123');

  assert.deepEqual(contexts, []);
  assert.deepEqual(commands, []);
});

test('ChatFeature requires the configured receiver marker and a valid sender name', async () => {
  const { feature, commands } = createWhisperFeature();

  await feature.handleMessage('[example_player → 你] send 123');
  await feature.handleMessage('[a very long name → 我] send 123');
  await feature.handleMessage('[中文名字 → 我] send 123');
  await feature.handleMessage('前缀 [example_player → 我] send 123');

  assert.deepEqual(commands, []);
});

test('ChatFeature keeps the builtin vanilla whisper form working with custom matchers', async () => {
  const { feature, commands } = createWhisperFeature();

  await feature.handleMessage('example_player whispers to you: health');

  assert.deepEqual(commands, ['health']);
});

test('ChatFeature only executes custom whisper commands from trusted players', async () => {
  const { feature, commands, contexts } = createWhisperFeature();

  await feature.handleMessage('[someone → 我] send 123');

  assert.deepEqual(commands, []);
  assert.deepEqual(contexts, []);
});

test('ChatFeature 半信任玩家的私聊也会进 dispatcher(由后者做命令白名单)', async () => {
  const commands = [];
  const contexts = [];
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(options) {
        contexts.push(options);
        return { options };
      },
      async executeCommand(content, context) {
        commands.push([content, context]);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: ['example_player'],
    semiTrustedPlayersStore: {
      isListed(sender) {
        return String(sender).toLowerCase() === 'semi_user';
      }
    },
    activityLogFeature: {
      logChatMessage() {}
    }
  });

  await feature.handleMessage('semi_user whispers to you: lock 1h 挂机');
  await feature.handleMessage('stranger whispers to you: lock 1h 挂机');

  assert.deepEqual(contexts, [{ source: 'whisper', sender: 'semi_user' }]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], 'lock 1h 挂机');
});

test('ChatFeature 半信任名单热重载后立即生效(不缓存)', async () => {
  const commands = [];
  let listed = false;
  const feature = new ChatFeature({
    runtime: {
      createCommandContext(options) {
        return { options };
      },
      async executeCommand(content) {
        commands.push(content);
      }
    },
    teleportFeature: {
      handleTeleportRequest() {},
      handleTeleportHereRequest() {}
    },
    trustedPlayers: [],
    semiTrustedPlayersStore: {
      isListed(sender) {
        return listed && String(sender).toLowerCase() === 'late_user';
      }
    },
    activityLogFeature: {
      logChatMessage() {}
    }
  });

  await feature.handleMessage('late_user whispers to you: unlock');
  assert.deepEqual(commands, []);

  listed = true;
  await feature.handleMessage('late_user whispers to you: unlock');
  assert.deepEqual(commands, ['unlock']);
});
