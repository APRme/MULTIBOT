const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { EntityTablePruner } = require('../src/runtime/EntityTablePruner');

function makeEntity(id, options = {}) {
  const position = options.position === null
    ? null
    : { x: options.x === undefined ? 0 : options.x, y: options.y === undefined ? 64 : options.y, z: options.z === undefined ? 0 : options.z };

  return {
    id,
    name: options.name || 'zombie',
    type: options.type || 'mob',
    isValid: options.isValid !== false,
    position
  };
}

function makeBot(options = {}) {
  const bot = new EventEmitter();
  bot.entities = {};
  bot.entity = { id: 1, position: { x: 0, y: 64, z: 0 } };
  bot.vehicle = null;

  for (const entity of options.entities || []) {
    bot.entities[String(entity.id)] = entity;
  }

  bot.entity.id = 1;
  bot.entities['1'] = bot.entity;
  return bot;
}

function createPruner(overrides = {}, nowProvider) {
  return new EntityTablePruner({
    logger: null,
    config: {
      enabled: true,
      intervalMs: 60000,
      maxDistance: 96,
      itemTtlMs: 300000,
      minCountToPrune: 2,
      maxRemovalsPerSweep: 20000,
      logIntervalMs: 0,
      ...overrides
    },
    now: nowProvider || (() => 1000)
  });
}

test('EntityTablePruner skips sweeping while the table is below minCountToPrune', () => {
  const pruner = createPruner({ minCountToPrune: 10 });
  const bot = makeBot({ entities: [makeEntity(2, { x: 5000 })] });
  pruner.start(bot);

  const stats = pruner.sweep();

  assert.equal(stats.checked, 2);
  assert.equal(stats.removed, 0);
  assert.ok(bot.entities['2']);
  pruner.stop();
});

test('EntityTablePruner removes entities far beyond maxDistance and emits entityGone', () => {
  const pruner = createPruner({ minCountToPrune: 1, maxDistance: 96 });
  const far = makeEntity(2, { x: 500, y: 64, z: 0 });
  const near = makeEntity(3, { x: 10, y: 64, z: 0 });
  const bot = makeBot({ entities: [far, near] });
  const gone = [];
  bot.on('entityGone', (entity) => gone.push(entity.id));
  pruner.start(bot);

  const stats = pruner.sweep();

  assert.equal(stats.removed, 1);
  assert.equal(stats.far, 1);
  assert.equal(bot.entities['2'], undefined);
  assert.ok(bot.entities['3']);
  assert.equal(far.isValid, false);
  assert.deepEqual(gone, [2]);
  pruner.stop();
});

test('EntityTablePruner removes already invalid entities', () => {
  const pruner = createPruner({ minCountToPrune: 1 });
  const dead = makeEntity(4, { isValid: false, x: 1 });
  const bot = makeBot({ entities: [dead] });
  pruner.start(bot);

  const stats = pruner.sweep();

  assert.equal(stats.invalid, 1);
  assert.equal(bot.entities['4'], undefined);
  pruner.stop();
});

test('EntityTablePruner drops item entities older than itemTtlMs but keeps nearby mobs', () => {
  let nowValue = 1000;
  const pruner = createPruner({ minCountToPrune: 1, itemTtlMs: 300000 }, () => nowValue);
  const item = makeEntity(5, { name: 'item', type: 'object', x: 1 });
  const mob = makeEntity(6, { name: 'zombie', type: 'mob', x: 2 });
  const bot = makeBot({ entities: [item, mob] });
  pruner.start(bot);

  bot.emit('entitySpawn', item);
  nowValue += 299000;
  let stats = pruner.sweep();
  assert.equal(stats.removed, 0);

  nowValue += 2000;
  stats = pruner.sweep();
  assert.equal(stats.itemTtl, 1);
  assert.equal(bot.entities['5'], undefined);
  assert.ok(bot.entities['6']);
  pruner.stop();
});

test('EntityTablePruner never removes self, vehicle or passengers', () => {
  const pruner = createPruner({ minCountToPrune: 1, maxDistance: 10 });
  const vehicle = makeEntity(7, { name: 'boat', type: 'object', x: 400 });
  const passenger = makeEntity(8, { name: 'player', type: 'player', x: 400 });
  const bot = makeBot({ entities: [vehicle, passenger] });
  bot.vehicle = vehicle;
  bot.entity.passengers = [passenger];
  pruner.start(bot);

  const stats = pruner.sweep();

  assert.equal(stats.removed, 0);
  assert.ok(bot.entities['7']);
  assert.ok(bot.entities['8']);
  pruner.stop();
});

test('EntityTablePruner stop() clears the timer and the spawn listener', () => {
  const pruner = createPruner({ minCountToPrune: 1 });
  const bot = makeBot({ entities: [] });
  pruner.start(bot);
  assert.equal(bot.listenerCount('entitySpawn'), 1);

  pruner.stop();

  assert.equal(bot.listenerCount('entitySpawn'), 0);
  assert.equal(pruner.bot, null);
  bot.emit('entitySpawn', makeEntity(9));
  assert.equal(pruner.spawnTimes.size, 0);
});

test('EntityTablePruner reports status counters', () => {
  const pruner = createPruner({ minCountToPrune: 1, maxDistance: 10 });
  const bot = makeBot({ entities: [makeEntity(2, { x: 100 })] });
  pruner.start(bot);
  pruner.sweep();

  const status = pruner.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.sweepCount, 1);
  assert.equal(status.removedTotal, 1);
  assert.equal(status.maxDistance, 10);
  pruner.stop();
});
