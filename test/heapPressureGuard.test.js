const test = require('node:test');
const assert = require('node:assert/strict');
const { HeapPressureGuard } = require('../src/runtime/HeapPressureGuard');

function makeRuntime(id, options = {}) {
  const restartCalls = [];
  const runtime = {
    config: { id },
    state: options.state || 'online',
    bot: options.bot === undefined
      ? {
        entities: options.entities || {},
        _client: { socket: { bytesRead: options.bytesRead || 0 } }
      }
      : options.bot,
    restartCalls,
    restart(reason) {
      restartCalls.push(reason);
      return Promise.resolve({ ok: true });
    }
  };
  return runtime;
}

function makeManager(runtimes) {
  return { runtimes: new Map(runtimes.map((runtime, index) => [`id-${index}`, runtime])) };
}

function makeNotifier() {
  const events = [];
  return {
    events,
    isEnabled: () => true,
    isEventsEnabled: () => true,
    getEventConfig: () => ({ enabled: true }),
    notifyEvent(payload) {
      events.push(payload);
      return Promise.resolve({ ok: true });
    }
  };
}

function createGuard(options = {}) {
  const heapUsed = options.heapUsed === undefined ? 0 : options.heapUsed;
  const heapLimit = options.heapLimit === undefined ? 1000 : options.heapLimit;
  let nowValue = options.now === undefined ? 1000000 : options.now;
  const guard = new HeapPressureGuard({
    botManager: options.botManager || makeManager([makeRuntime('BotA')]),
    notifier: options.notifier || makeNotifier(),
    logger: null,
    config: {
      enabled: true,
      intervalMs: 1000,
      thresholdRatio: 0.9,
      consecutiveSamples: 3,
      cooldownMs: 600000,
      ...(options.config || {})
    },
    memoryUsageProvider: () => ({ heapUsed, heapTotal: heapLimit, rss: heapUsed }),
    heapLimitProvider: () => heapLimit,
    now: () => nowValue
  });
  guard.__advance = (ms) => { nowValue += ms; };
  return guard;
}

test('HeapPressureGuard stays idle below the threshold and resets the streak', () => {
  const runtime = makeRuntime('BotA');
  const guard = createGuard({ heapUsed: 500, heapLimit: 1000, botManager: makeManager([runtime]) });

  const result = guard.tick();

  assert.equal(result.ratio, 0.5);
  assert.equal(result.acted, false);
  assert.equal(guard.streak, 0);
  assert.deepEqual(runtime.restartCalls, []);
});

test('HeapPressureGuard acts only after consecutive samples above the threshold', () => {
  const runtime = makeRuntime('BotA');
  const guard = createGuard({ heapUsed: 950, heapLimit: 1000, botManager: makeManager([runtime]) });

  assert.equal(guard.tick().acted, false);
  assert.equal(guard.tick().acted, false);
  const third = guard.tick();

  assert.equal(third.acted, true);
  assert.equal(third.action.botId, 'BotA');
  assert.deepEqual(runtime.restartCalls, ['heap_pressure']);
});

test('HeapPressureGuard resets the streak when the heap drops below the threshold', () => {
  let heapUsed = 950;
  const runtime = makeRuntime('BotA');
  const guard = new HeapPressureGuard({
    botManager: makeManager([runtime]),
    notifier: makeNotifier(),
    logger: null,
    config: { enabled: true, thresholdRatio: 0.9, consecutiveSamples: 3, cooldownMs: 0 },
    memoryUsageProvider: () => ({ heapUsed, heapTotal: 1000 }),
    heapLimitProvider: () => 1000,
    now: () => 1000000
  });

  guard.tick();
  guard.tick();
  heapUsed = 100;
  const result = guard.tick();

  assert.equal(result.acted, false);
  assert.equal(guard.streak, 0);
  assert.deepEqual(runtime.restartCalls, []);
});

test('HeapPressureGuard picks the heaviest bot by entity count then bytesRead', () => {
  const light = makeRuntime('Light', { entities: { 1: {}, 2: {} }, bytesRead: 5000 });
  const heavy = makeRuntime('Heavy', { entities: { 1: {}, 2: {}, 3: {}, 4: {} }, bytesRead: 1000 });
  const guard = createGuard({ heapUsed: 950, heapLimit: 1000, botManager: makeManager([light, heavy]) });

  guard.tick();
  guard.tick();
  const result = guard.tick();

  assert.equal(result.acted, true);
  assert.equal(result.action.botId, 'Heavy');
  assert.equal(result.action.entities, 4);
  assert.deepEqual(heavy.restartCalls, ['heap_pressure']);
  assert.deepEqual(light.restartCalls, []);
});

test('HeapPressureGuard honours the cooldown and does not restart twice', () => {
  const runtime = makeRuntime('BotA');
  const guard = createGuard({ heapUsed: 950, heapLimit: 1000, botManager: makeManager([runtime]) });

  guard.tick();
  guard.tick();
  guard.tick();
  guard.tick();
  guard.tick();
  const cooling = guard.tick();

  assert.equal(cooling.acted, false);
  assert.equal(cooling.cooling, true);
  assert.deepEqual(runtime.restartCalls, ['heap_pressure']);

  guard.__advance(600001);
  const afterCooldown = guard.tick();
  assert.equal(afterCooldown.acted, true);
  assert.deepEqual(runtime.restartCalls, ['heap_pressure', 'heap_pressure']);
});

test('HeapPressureGuard notifies without restarting when no bot is online', () => {
  const notifier = makeNotifier();
  const offline = makeRuntime('Offline', { state: 'stopped' });
  const guard = createGuard({ heapUsed: 950, heapLimit: 1000, botManager: makeManager([offline]), notifier });

  guard.tick();
  guard.tick();
  const result = guard.tick();

  assert.equal(result.acted, false);
  assert.equal(result.action.performed, false);
  assert.equal(result.action.reason, 'no_online_bot');
  assert.equal(notifier.events.length, 1);
  assert.equal(notifier.events[0].type, 'heapPressure');
  assert.deepEqual(offline.restartCalls, []);
});

test('HeapPressureGuard start() is a no-op unless enabled', () => {
  const guard = new HeapPressureGuard({
    botManager: makeManager([makeRuntime('BotA')]),
    config: { enabled: false }
  });

  assert.equal(guard.start(), false);
  assert.equal(guard.getStatus().enabled, false);
  // 打开后可以正常启动并停止
  guard.config.enabled = true;
  assert.equal(guard.start(), true);
  guard.stop();
  assert.equal(guard.getStatus().streak, 0);
});

test('HeapPressureGuard treats the exact threshold as pressure', () => {
  const runtime = makeRuntime('BotA');
  const guard = createGuard({ heapUsed: 900, heapLimit: 1000, botManager: makeManager([runtime]) });

  guard.tick();
  guard.tick();
  const result = guard.tick();

  assert.equal(result.ratio, 0.9);
  assert.equal(result.acted, true);
  assert.deepEqual(runtime.restartCalls, ['heap_pressure']);
});
