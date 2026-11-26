const test = require('node:test');
const assert = require('node:assert/strict');
const {
  UseItemFeature,
  normalizeUseItemHand
} = require('../src/features/useItem/UseItemFeature');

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

function createBot(options = {}) {
  const writes = [];
  const bot = {
    entity: options.entity === undefined
      ? { yaw: options.yaw === undefined ? 0 : options.yaw, pitch: options.pitch === undefined ? 0 : options.pitch, position: { x: 0, y: 64, z: 0 } }
      : options.entity,
    _client: {
      write(name, payload) {
        writes.push({ name, payload });
      }
    },
    inventory: { slots: options.slots || [] },
    heldItem: options.heldItem || null,
    blockAtCursor: options.blockAtCursor || (() => null),
    world: options.world || null,
    blockAt: options.blockAt || (() => null),
    getWrites: () => writes.slice()
  };
  return bot;
}

function createFeature(options = {}) {
  return new UseItemFeature({
    blockUseFeature: options.blockUseFeature || null,
    getSequence: options.getSequence,
    getRotation: options.getRotation,
    getCapabilities: options.getCapabilities
  });
}

test('useitem 主手: 发 use_item(hand=0) 并带当前视角与共享 sequence', async () => {
  const bot = createBot({ heldItem: { name: 'diamond_helmet' }, yaw: 0, pitch: 0 });
  const feature = createFeature({ getSequence: () => 42 });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  const writes = bot.getWrites();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].name, 'use_item');
  assert.equal(writes[0].payload.hand, 0);
  assert.equal(writes[0].payload.sequence, 42);
  assert.equal(writes[0].payload.rotation.x, 180);
  assert.equal(writes[0].payload.rotation.y, 0);
  assert.match(context.messages[0].message, /已使用手中物品: diamond_helmet/);
});

test('useitem 副手: hand=1 且读取 slots[45]', async () => {
  const slots = [];
  slots[45] = { name: 'snowball' };
  const bot = createBot({ slots });
  const feature = createFeature({ getSequence: () => 7 });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'offhand');

  const writes = bot.getWrites();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload.hand, 1);
  assert.match(context.messages[0].message, /已使用副手物品: snowball/);
});

test('useitem 空手: 报错且不发包', async () => {
  const bot = createBot({});
  const feature = createFeature();
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  assert.equal(bot.getWrites().length, 0);
  assert.equal(context.messages[0].type, 'error');
  assert.match(context.messages[0].message, /手上没有物品/);
});

test('useitem 副手为空: 报副手没有物品', async () => {
  const bot = createBot({ heldItem: { name: 'diamond_helmet' } });
  const feature = createFeature();
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'offhand');

  assert.equal(bot.getWrites().length, 0);
  assert.match(context.messages[0].message, /副手没有物品/);
});

test('useitem 地形开启且准星命中方块: 走方块分支不发 use_item', async () => {
  const calls = [];
  const block = { name: 'chest', position: { x: 1, y: 64, z: 2 } };
  const bot = createBot({
    heldItem: { name: 'diamond_helmet' },
    blockAtCursor: () => ({ position: { x: 1, y: 64, z: 2 } }),
    blockAt: () => block
  });
  const blockUseFeature = {
    async handleUseBlockCommand(context, x, y, z) {
      calls.push(['useblock', x, y, z]);
      return true;
    },
    async handleUseBlockWithHand(context, x, y, z, hand) {
      calls.push(['useblock-hand', x, y, z, hand]);
      return true;
    }
  };
  const feature = createFeature({ blockUseFeature });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  assert.deepEqual(calls, [['useblock', 1, 64, 2]]);
  assert.equal(bot.getWrites().length, 0);
});

test('useitem 地形关闭时跳过射线, 直接使用手上物品', async () => {
  const bot = createBot({
    heldItem: { name: 'diamond_helmet' },
    blockAtCursor: () => ({ position: { x: 1, y: 64, z: 2 } }),
    blockAt: () => ({ name: 'chest', position: { x: 1, y: 64, z: 2 } })
  });
  const feature = createFeature({
    blockUseFeature: { async handleUseBlockCommand() { throw new Error('不该走方块分支'); } },
    getCapabilities: () => ({ entityHandling: true, terrainHandling: false })
  });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  assert.equal(bot.getWrites().length, 1);
  assert.equal(bot.getWrites()[0].name, 'use_item');
});

test('useitem 坐标 + 副手: 委托 handleUseBlockWithHand(1)', async () => {
  const calls = [];
  const bot = createBot({});
  const feature = createFeature({
    blockUseFeature: {
      async handleUseBlockCommand() {
        calls.push(['mainhand']);
        return true;
      },
      async handleUseBlockWithHand(context, x, y, z, hand) {
        calls.push(['offhand', x, y, z, hand]);
        return true;
      }
    }
  });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnBlock(context, 3, 64, 5, 'offhand');

  assert.deepEqual(calls, [['offhand', 3, 64, 5, 1]]);
});

test('useitem rotation 字段顺序: x=yaw, y=pitch(按 ServerboundUseItemPacket 的 yRot->xRot)', async () => {
  // 线上顺序是 hand -> sequence -> yRot -> xRot, 而 rotation 是 vec2f(先 x 后 y),
  // 所以 x 必须是 notchian yaw、y 必须是 notchian pitch; 写反会让服务端把朝向对调。
  const bot = createBot({
    heldItem: { name: 'snowball' },
    yaw: Math.PI / 3,
    pitch: -Math.PI / 4
  });
  const feature = createFeature({ getSequence: () => 5 });
  feature.attach(bot);

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  const rotation = bot.getWrites()[0].payload.rotation;
  assert.equal(rotation.x, 120, `yaw 应写在 x, 实际 x=${rotation.x}`);
  assert.equal(rotation.y, 45, `pitch 应写在 y, 实际 y=${rotation.y}`);
});

test('useitem detach 后不可用', async () => {
  const bot = createBot({ heldItem: { name: 'diamond_helmet' } });
  const feature = createFeature();
  feature.attach(bot);
  feature.detach();

  const context = createContext();
  await feature.useOnHand(context, 'mainhand');

  assert.equal(bot.getWrites().length, 0);
  assert.match(context.messages[0].message, /机器人尚未连接/);
});

test('normalizeUseItemHand 支持别名', () => {
  assert.equal(normalizeUseItemHand('mainhand'), 'mainhand');
  assert.equal(normalizeUseItemHand('main'), 'mainhand');
  assert.equal(normalizeUseItemHand('OFFHAND'), 'offhand');
  assert.equal(normalizeUseItemHand('off'), 'offhand');
  assert.equal(normalizeUseItemHand('xyz'), null);
  assert.equal(normalizeUseItemHand(undefined), null);
});
