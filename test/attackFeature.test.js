const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { AttackFeature } = require('../src/features/attack/AttackFeature');

function createPosition(x, y, z) {
  return {
    x,
    y,
    z,
    distanceTo(other) {
      return Math.hypot(x - other.x, y - other.y, z - other.z);
    }
  };
}

function createEntity(options = {}) {
  return {
    id: options.id || 2,
    type: options.type || 'mob',
    name: options.name || 'zombie',
    username: options.username,
    position: options.position || createPosition(0, 64, 3),
    width: options.width || 0.6,
    height: options.height || 1.8,
    health: options.health === undefined ? 20 : options.health
  };
}

function createBot(options = {}) {
  const attacks = [];
  const looks = [];
  const bot = new EventEmitter();

  bot.entity = {
    id: 1,
    type: 'player',
    name: 'player',
    username: options.username || 'me',
    position: createPosition(0, 64, 0),
    width: 0.6,
    height: 1.8,
    eyeHeight: 1.62
  };
  bot.entities = {};
  bot.players = options.players || {};
  bot.game = { gameMode: options.gameMode || 'survival' };
  bot.physicsEnabled = true;

  bot.entityAtCursor = (range) => (typeof options.entityAtCursor === 'function'
    ? options.entityAtCursor(range)
    : (options.rayTarget || null));
  bot.nearestEntity = typeof options.nearestEntity === 'function'
    ? options.nearestEntity
    : (() => options.nearestTarget || null);
  bot.attack = (target) => {
    attacks.push(target);
  };
  bot.lookAt = async (position) => {
    looks.push(position);
  };
  const digs = [];
  const digStops = [];
  const digResolvers = [];
  bot.blockAtCursor = (range) => (typeof options.blockAtCursor === 'function'
    ? options.blockAtCursor(range)
    : (options.rayBlock || null));
  bot.dig = (block, forceLook) => {
    digs.push({ block, forceLook });
    if (options.digPromise) return options.digPromise;
    return new Promise((resolve, reject) => {
      digResolvers.push({ resolve, reject });
    });
  };
  bot.resolveDig = (error) => {
    const entry = digResolvers.shift();
    if (!entry) return false;
    if (error) entry.reject(error);
    else entry.resolve();
    return true;
  };
  bot.stopDigging = () => {
    digStops.push(true);
  };
  bot.digTime = () => (options.digTimeMs === undefined ? 1000 : options.digTimeMs);
  if (options.worldRaycast) {
    bot.world = { raycast: options.worldRaycast };
  }
  if (options.blockAt) {
    bot.blockAt = options.blockAt;
  }

  bot.getAttacks = () => attacks.slice();
  bot.getLooks = () => looks.slice();
  bot.getDigs = () => digs.slice();
  bot.getDigStops = () => digStops.slice();

  return bot;
}

function createBlock(x, y, z, options = {}) {
  return {
    name: options.name || 'stone',
    displayName: options.name || 'stone',
    position: { x, y, z },
    diggable: options.diggable !== false
  };
}

// 简易世界: 支持按坐标读/写方块名, 用于验证"以服务端结果为准"
function createWorld(initial = {}) {
  const map = new Map(Object.entries(initial));

  return {
    set(x, y, z, name) {
      map.set(`${x},${y},${z}`, name);
    },
    get(x, y, z) {
      const name = map.get(`${x},${y},${z}`);
      if (name === undefined) return null;
      if (name === 'air') {
        return { name: 'air', position: { x, y, z }, diggable: false };
      }
      return { name, position: { x, y, z }, diggable: true };
    }
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function createContext() {
  const messages = [];
  return {
    messages,
    replyInfo(message) {
      messages.push({ type: 'info', message });
    },
    replyError(message) {
      messages.push({ type: 'error', message });
    }
  };
}

test('attack once 命中射线目标', async () => {
  const target = createEntity({ id: 7, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);

  assert.equal(bot.getAttacks().length, 1);
  assert.equal(bot.getAttacks()[0].id, 7);
  assert.match(context.messages[0].message, /已攻击/);

  feature.detach();
});

test('attack 无参数等价 once, 无目标时报提示', async () => {
  const bot = createBot({ rayTarget: null });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack']);

  assert.equal(bot.getAttacks().length, 0);
  assert.equal(context.messages.length, 1);
  assert.equal(context.messages[0].type, 'error');
  assert.match(context.messages[0].message, /视线内没有可攻击目标/);

  feature.detach();
});

test('attack interval 3 每 3 个 tick 攻击一次', async () => {
  const target = createEntity({ id: 9, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'interval', '3']);
  assert.match(context.messages[0].message, /持续攻击已开启 ticks=3/);

  bot.emit('physicsTick');
  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 0);

  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 1);
  assert.equal(bot.getAttacks()[0].id, 9);

  bot.emit('physicsTick');
  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 1);

  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 2);

  feature.detach();
});

test('attack continuous 持续挖准星方块: 同块只 dig 一次且不转向', async () => {
  const block = createBlock(0, 64, 3);
  const bot = createBot({ rayBlock: block, digPromise: new Promise(() => {}) });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  assert.match(context.messages[0].message, /持续挖掘已开启/);

  bot.emit('physicsTick');
  bot.emit('physicsTick');
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 1);
  assert.equal(bot.getDigs()[0].forceLook, 'ignore');
  assert.equal(feature.getState().digging, true);
  assert.equal(feature.getState().digTarget, '0,64,3');

  feature.detach();
});

test('attack continuous 方块消失后转到下一块', async () => {
  const world = createWorld({ '0,64,3': 'stone', '0,64,4': 'stone' });
  let rayBlock = createBlock(0, 64, 3);
  const bot = createBot({
    blockAtCursor: () => rayBlock,
    blockAt: (position) => world.get(position.x, position.y, position.z)
  });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    digAirConfirmTicks: 1,
    digRetryDelayMs: 0
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 1);
  assert.equal(feature.getState().digTarget, '0,64,3');

  world.set(0, 64, 3, 'air');
  bot.resolveDig();
  await flush();
  bot.emit('physicsTick');
  assert.equal(feature.getState().digBlocks, 1);

  rayBlock = createBlock(0, 64, 4);
  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 2);
  assert.equal(feature.getState().digTarget, '0,64,4');
  assert.equal(bot.getDigStops().length, 0);

  feature.detach();
});

test('attack continuous 实体在前时不开始挖, 移走后开始挖', async () => {
  const block = createBlock(0, 64, 3);
  const entity = createEntity({ id: 101, position: createPosition(0, 64, 2) });
  let withEntity = true;
  const bot = createBot({
    blockAtCursor: () => block,
    entityAtCursor: () => (withEntity ? entity : null),
    digPromise: new Promise(() => {})
  });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 0);
  assert.equal(bot.getAttacks().length, 0);

  withEntity = false;
  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 1);

  feature.detach();
});

test('attack continuous 不可挖方块不 dig', async () => {
  const bot = createBot({ rayBlock: createBlock(0, 64, 3, { name: 'bedrock', diggable: false }) });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 0);

  feature.detach();
});

test('attack continuous stop 停止挖掘并按服务端结果统计方块数', async () => {
  const world = createWorld({ '0,64,3': 'stone' });
  const bot = createBot({
    rayBlock: createBlock(0, 64, 3),
    blockAt: (position) => world.get(position.x, position.y, position.z)
  });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    digAirConfirmTicks: 1,
    digRetryDelayMs: 0
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 1);
  assert.equal(feature.getState().digBlocks, 0);

  // 服务端仍未破坏 -> 不计数(会重试同一方块)
  bot.resolveDig();
  await flush();
  bot.emit('physicsTick');
  assert.equal(feature.getState().digBlocks, 0);

  // 服务端确认破坏 -> 计数
  world.set(0, 64, 3, 'air');
  bot.resolveDig();
  await flush();
  bot.emit('physicsTick');
  assert.equal(feature.getState().digBlocks, 1);

  await feature.handleAttackCommand(context, ['attack', 'stop']);
  assert.match(context.messages[context.messages.length - 1].message, /已停止持续挖掘（共挖 1 个方块）/);

  const digsAfter = bot.getDigs().length;
  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, digsAfter);

  feature.detach();
});

test('attack continuous 服务端仍未破坏时重试同一方块', async () => {
  const world = createWorld({ '0,64,3': 'stone' });
  const bot = createBot({
    rayBlock: createBlock(0, 64, 3),
    blockAt: (position) => world.get(position.x, position.y, position.z)
  });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    digAirConfirmTicks: 1,
    digRetryDelayMs: 0
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 1);

  bot.resolveDig();
  await flush();
  bot.emit('physicsTick');
  assert.equal(feature.getState().digBlocks, 0);
  assert.equal(bot.getDigs().length, 2);
  assert.equal(feature.getState().digAttempts, 2);

  feature.detach();
});

test('attack continuous 多阶段方块(雪层)多次尝试后按方块计数', async () => {
  const world = createWorld({ '0,64,3': 'snow' });
  const bot = createBot({
    rayBlock: createBlock(0, 64, 3, { name: 'snow' }),
    blockAt: (position) => world.get(position.x, position.y, position.z)
  });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    digAirConfirmTicks: 1,
    digRetryDelayMs: 0,
    digMaxAttempts: 8
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  for (let i = 0; i < 4; i += 1) {
    bot.emit('physicsTick');
    bot.resolveDig();
    await flush();
  }

  assert.equal(feature.getState().digBlocks, 0);
  assert.ok(feature.getState().digAttempts >= 3);

  world.set(0, 64, 3, 'air');
  bot.emit('physicsTick');
  assert.equal(feature.getState().digBlocks, 1);

  feature.detach();
});

test('attack continuous 挖不动时按超时取消', async () => {
  const bot = createBot({
    rayBlock: createBlock(0, 64, 3),
    digPromise: new Promise(() => {}),
    digTimeMs: 0
  });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');
  assert.equal(bot.getDigs().length, 1);

  feature.digTimeoutAt = Date.now() - 1;
  bot.emit('physicsTick');
  assert.equal(bot.getDigStops().length, 1);
  assert.equal(feature.getState().digging, false);

  feature.detach();
});

test('attack continuous yaw/pitch 为 0 时用 world.raycast 兜底', async () => {
  const block = createBlock(0, 64, 3);
  const bot = createBot({
    blockAtCursor: () => null,
    worldRaycast: () => ({ position: { x: 0, y: 64, z: 3 } }),
    blockAt: () => block,
    digPromise: new Promise(() => {})
  });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 1);
  assert.equal(bot.getDigs()[0].block.name, 'stone');

  feature.detach();
});

test('attack continuous 从原始射线命中({position})解析出 Block', async () => {
  const block = createBlock(0, 64, 4);
  const bot = createBot({
    blockAtCursor: () => ({ position: { x: 0, y: 64, z: 4 }, intersect: null }),
    blockAt: () => block,
    digPromise: new Promise(() => {})
  });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 1);
  assert.equal(feature.getState().digTarget, '0,64,4');

  feature.detach();
});

test('attack continuous 射线选中自身时不视为挡路', async () => {
  const block = createBlock(0, 64, 3);
  const bot = createBot({
    rayBlock: block,
    digPromise: new Promise(() => {})
  });
  bot.entityAtCursor = () => bot.entity;

  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 1);
  assert.equal(bot.getDigStops().length, 0);

  feature.detach();
});

test('attack continuous 掉落物(type=other)不阻断挖掘', async () => {
  const block = createBlock(0, 64, 3);
  const item = createEntity({ id: 121, type: 'other', name: 'item', position: createPosition(0, 64, 2) });
  const bot = createBot({
    blockAtCursor: () => block,
    entityAtCursor: () => item,
    digPromise: new Promise(() => {})
  });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);
  bot.emit('physicsTick');

  assert.equal(bot.getDigs().length, 1);
  assert.equal(feature.getState().digging, true);

  feature.detach();
});

test('attack continuous 在 terrainHandling=false 时拒绝', async () => {
  const bot = createBot({ rayBlock: createBlock(0, 64, 3) });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    capabilities: { entityHandling: true, terrainHandling: false }
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  assert.equal(context.messages[0].type, 'error');
  assert.match(context.messages[0].message, /禁用地形处理/);
  assert.equal(feature.getState().mode, 'idle');

  feature.detach();
});

test('attack once/interval 在 entityHandling=false 时拒绝', async () => {
  const target = createEntity({ id: 111, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({
    config: { autoAttack: false },
    capabilities: { entityHandling: false, terrainHandling: true }
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);
  await feature.handleAttackCommand(context, ['attack', 'interval', '5']);

  assert.equal(bot.getAttacks().length, 0);
  assert.ok(context.messages.every((entry) => entry.type === 'error'));
  assert.match(context.messages[0].message, /禁用实体处理/);
  assert.equal(feature.getState().mode, 'idle');

  feature.detach();
});

test('attack stop 停止持续攻击', async () => {
  const target = createEntity({ id: 13, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'interval', '1']);
  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 1);

  await feature.handleAttackCommand(context, ['attack', 'stop']);
  assert.match(context.messages[context.messages.length - 1].message, /已停止自动攻击/);

  bot.emit('physicsTick');
  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 1);

  feature.detach();
});

test('attack interval 非法参数报错且不改变状态', async () => {
  const bot = createBot({ rayTarget: null });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'interval', '0']);
  await feature.handleAttackCommand(context, ['attack', 'interval', 'abc']);
  await feature.handleAttackCommand(context, ['attack', 'interval']);

  assert.equal(context.messages.length, 3);
  for (const entry of context.messages) {
    assert.equal(entry.type, 'error');
    assert.match(entry.message, /用法: attack interval/);
  }
  assert.equal(feature.getState().mode, 'idle');

  feature.detach();
});

test('目标过滤: excludePlayers 生效', async () => {
  const target = createEntity({ id: 21, type: 'player', username: 'PvP', position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({
    config: { autoAttack: false, targetFilter: { excludePlayers: true, excludeItems: true, targetTypes: [] } }
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);

  assert.equal(bot.getAttacks().length, 0);
  assert.match(context.messages[0].message, /视线内没有可攻击目标/);

  feature.detach();
});

test('服务端 6.0 上限: 超距不发包', async () => {
  const target = createEntity({ id: 31, position: createPosition(0, 64, 10) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);

  assert.equal(bot.getAttacks().length, 0);
  assert.match(context.messages[0].message, /视线内没有可攻击目标/);

  feature.detach();
});

test('detach 后不再响应 physicsTick', async () => {
  const target = createEntity({ id: 41, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'interval', '1']);
  feature.detach();

  bot.emit('physicsTick');
  bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 0);
});

test('autoAttack=true 时 attach 即进入 interval 模式', () => {
  const target = createEntity({ id: 51, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({
    config: { autoAttack: true, intervalTicks: 2 }
  });
  feature.attach(bot);

  const state = feature.getState();
  assert.equal(state.mode, 'interval');
  assert.equal(state.intervalTicks, 2);
  assert.equal(state.attacking, true);
  assert.equal(state.range, 4.5);

  feature.detach();
});

test('attack @n 被遮挡时不发攻击包', async () => {
  const target = createEntity({ id: 61, position: createPosition(0, 64, 3) });
  const bot = createBot({
    nearestTarget: target,
    entityAtCursor: () => null
  });
  const feature = new AttackFeature({ config: { autoAttack: false, attackRange: 4 } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', '@n']);

  assert.equal(bot.getAttacks().length, 0);
  assert.equal(bot.getLooks().length, 1);
  assert.match(context.messages[0].message, /目标被遮挡/);

  feature.detach();
});

test('非 LivingEntity(掉落物)不参与射线攻击', async () => {
  const item = createEntity({ id: 81, type: 'other', name: 'item', position: createPosition(0, 64, 2) });
  const bot = createBot({ rayTarget: item });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);

  assert.equal(bot.getAttacks().length, 0);
  assert.match(context.messages[0].message, /视线内没有可攻击目标/);

  feature.detach();
});

test('1.21.x 细粒度类型(hostile)仍可攻击, targetTypes=[mob] 生效', async () => {
  const zombie = createEntity({ id: 91, type: 'hostile', name: 'zombie', position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: zombie });
  const feature = new AttackFeature({
    config: { autoAttack: false, targetFilter: { excludePlayers: false, excludeItems: true, targetTypes: ['mob'] } }
  });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'once']);

  assert.equal(bot.getAttacks().length, 1);
  assert.equal(bot.getAttacks()[0].id, 91);

  feature.detach();
});

test('getState 暴露 interval 状态', async () => {
  const target = createEntity({ id: 71, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'interval', '5']);

  const state = feature.getState();
  assert.equal(state.mode, 'interval');
  assert.equal(state.intervalTicks, 5);
  assert.equal(state.attacking, true);
  assert.equal(state.range, 4.5);

  feature.detach();
});
