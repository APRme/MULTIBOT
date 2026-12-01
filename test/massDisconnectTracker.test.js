const test = require('node:test');
const assert = require('node:assert/strict');
const { MassDisconnectTracker } = require('../src/runtime/MassDisconnectTracker');

function createTracker(overrides = {}, clock = { now: 1000000 }) {
  const tracker = new MassDisconnectTracker({
    config: {
      enabled: true,
      windowMs: 30000,
      minBots: 3,
      cooldownMs: 600000,
      ...overrides
    },
    now: () => clock.now
  });
  tracker.__clock = clock;
  return tracker;
}

test('MassDisconnectTracker stays quiet below minBots', () => {
  const tracker = createTracker({ minBots: 3 });

  assert.equal(tracker.record('BotA').triggered, false);
  const second = tracker.record('BotB');

  assert.equal(second.triggered, false);
  assert.equal(second.count, 2);
  assert.deepEqual(second.bots, ['BotA', 'BotB']);
});

test('MassDisconnectTracker triggers once minBots distinct bots disconnect inside the window', () => {
  const tracker = createTracker({ minBots: 3 });

  tracker.record('BotA');
  tracker.record('BotB');
  const result = tracker.record('BotC');

  assert.equal(result.triggered, true);
  assert.equal(result.count, 3);
  assert.deepEqual(result.bots, ['BotA', 'BotB', 'BotC']);
  assert.equal(tracker.getStatus().triggerCount, 1);
});

test('MassDisconnectTracker counts each bot only once per window', () => {
  const tracker = createTracker({ minBots: 3 });

  tracker.record('BotA');
  tracker.record('BotA');
  const again = tracker.record('BotA');

  assert.equal(again.triggered, false);
  assert.equal(again.count, 1);
  assert.deepEqual(again.bots, ['BotA']);
});

test('MassDisconnectTracker prunes entries older than windowMs', () => {
  const tracker = createTracker({ minBots: 3, windowMs: 30000 });

  tracker.record('BotA');
  tracker.record('BotB');
  tracker.__clock.now += 31000;
  const result = tracker.record('BotC');

  assert.equal(result.triggered, false);
  assert.equal(result.count, 1);
  assert.deepEqual(result.bots, ['BotC']);
});

test('MassDisconnectTracker suppresses a second burst during cooldown', () => {
  const tracker = createTracker({ minBots: 3, cooldownMs: 600000 });

  tracker.record('BotA');
  tracker.record('BotB');
  assert.equal(tracker.record('BotC').triggered, true);

  tracker.__clock.now += 10000;
  tracker.record('BotD');
  tracker.record('BotE');
  const second = tracker.record('BotF');

  assert.equal(second.triggered, false);
  assert.equal(second.cooling, true);
  assert.equal(tracker.getStatus().triggerCount, 1);

  tracker.__clock.now += 600001;
  tracker.record('BotG');
  tracker.record('BotH');
  const third = tracker.record('BotI');
  assert.equal(third.triggered, true);
  assert.equal(tracker.getStatus().triggerCount, 2);
});

test('MassDisconnectTracker ignores everything when disabled', () => {
  const tracker = createTracker({ enabled: false, minBots: 2 });

  const result = tracker.record('BotA');

  assert.equal(result.triggered, false);
  assert.equal(result.count, 0);
  assert.equal(tracker.getStatus().recordCount, 0);
});

test('MassDisconnectTracker exposes status counters', () => {
  const tracker = createTracker({ minBots: 2 });
  tracker.record('BotA');

  const status = tracker.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.windowMs, 30000);
  assert.equal(status.minBots, 2);
  assert.equal(status.pending, 1);
  assert.equal(status.recordCount, 1);
  assert.equal(status.triggerCount, 0);
});
