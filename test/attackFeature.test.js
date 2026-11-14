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
  bot.blockAtCursor = () => null;

  bot.getAttacks = () => attacks.slice();
  bot.getLooks = () => looks.slice();

  return bot;
}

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

test('attack continuous 不攻击实体(Carpet 语义)', async () => {
  const target = createEntity({ id: 11, position: createPosition(0, 64, 3) });
  const bot = createBot({ rayTarget: target });
  const feature = new AttackFeature({ config: { autoAttack: false } });
  feature.attach(bot);

  const context = createContext();
  await feature.handleAttackCommand(context, ['attack', 'continuous']);

  assert.match(context.messages[0].message, /continuous/);
  for (let i = 0; i < 5; i += 1) bot.emit('physicsTick');
  assert.equal(bot.getAttacks().length, 0);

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
