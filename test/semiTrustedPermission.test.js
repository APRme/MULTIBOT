// 半信任权限档位的端到端接线验证: 用真实的 TrustedPlayersStore + LockFeature + TeleportFeature
// + CommandDispatcher, 只把 bot/runtime 换成最小替身, 覆盖"两条命令 + tpahere 进站 + 热重载 + unlock 边界"。
const test = require('node:test');
const { makeTempDir } = require('./helpers/tempDir');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { CommandDispatcher } = require('../src/command/CommandDispatcher');
const { LockFeature } = require('../src/features/lock/LockFeature');
const { TeleportFeature } = require('../src/features/teleport/TeleportFeature');
const { TrustedPlayersStore } = require('../src/features/trustedPlayers/TrustedPlayersStore');

function createContext(source, sender) {
  const messages = [];
  return {
    source,
    sender,
    label: sender || source,
    messages,
    replyInfo(message) { messages.push({ type: 'info', message }); },
    replyError(message) { messages.push({ type: 'error', message }); }
  };
}

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

// 一套与 BotRuntime 相同的接线: 两份名单 store + 真实 LockFeature(注入受信任谓词) + dispatcher
function createHarness(options = {}) {
  const tempRoot = makeTempDir('multibot-semi-permission-');
  const semiFile = path.join(tempRoot, 'semiTrustedPlayers.txt');
  fs.writeFileSync(semiFile, options.semiFileContent || 'semi_user\n', 'utf8');

  const config = {
    trustedPlayers: ['admin_user'],
    trustedPlayersMergeParent: false,
    semiTrustedPlayers: [],
    semiTrustedPlayersMergeParent: true,
    semiTrustedPlayersFile: 'semiTrustedPlayers.txt',
    teleport: { mode: 'whitelist', whitelistFile: 'whitelist.txt' }
  };
  const paths = { accountDir: tempRoot, lockHistoryPath: path.join(tempRoot, 'lock_history.txt') };

  const trustedStore = new TrustedPlayersStore({ config, paths });
  const semiStore = new TrustedPlayersStore({ config, paths, listName: 'semiTrustedPlayers' });
  const lockFeature = new LockFeature({
    lockHistoryPath: paths.lockHistoryPath,
    isTrustedPlayer: (sender) => trustedStore.isTrustedPlayer(sender)
  });
  const teleportFeature = new TeleportFeature({
    config,
    paths,
    lockFeature,
    trustedPlayersStore: trustedStore,
    semiTrustedPlayersStore: semiStore
  });

  const calls = [];
  const dispatcher = new CommandDispatcher({
    runtime: {
      getCapabilities: () => ({ entityHandling: true, terrainHandling: true, inventoryHandling: true }),
      getGlobalLockStatus: () => [],
      sendChat: (message) => calls.push(['sendChat', message]),
      broadcastSend: (message) => calls.push(['broadcastSend', message]),
      broadcastCommand: async (command) => {
        calls.push(['broadcastCommand', command]);
        return { successBotIds: [], failed: [], skippedBotIds: [] };
      }
    },
    lockFeature,
    trustedPlayersStore: trustedStore,
    semiTrustedPlayersStore: semiStore,
    teleportFeature,
    scriptFeature: {
      async tryHandleScriptControlCommand() {
        return false;
      }
    },
    movementFeature: {
      goto: (x, y, z) => calls.push(['goto', x, y, z])
    }
  });

  trustedStore.start();
  semiStore.start();
  teleportFeature.attach({ chat: (message) => calls.push(['chat', message]) });

  return {
    tempRoot,
    semiFile,
    config,
    trustedStore,
    semiStore,
    lockFeature,
    teleportFeature,
    dispatcher,
    calls,
    stop() {
      trustedStore.stop();
      semiStore.stop();
      lockFeature.stop();
      teleportFeature.stop();
    }
  };
}

test('半信任玩家端到端: 只有 lock/unlock 生效, 其它命令静默; 受信任玩家不受影响', async (t) => {
  const harness = createHarness();
  t.after(() => harness.stop());

  const semi = createContext('whisper', 'semi_user');
  await harness.dispatcher.dispatch('goto 10 64 10', semi);
  await harness.dispatcher.dispatch('send /op semi_user', semi);
  await harness.dispatcher.dispatch('broadcast inv dropall', semi);
  await harness.dispatcher.dispatch('script evil.txt', semi);

  assert.deepEqual(harness.calls, [], '被拦下的命令不应产生任何副作用');
  assert.deepEqual(semi.messages, [], '静默: 不回执');

  const admin = createContext('whisper', 'admin_user');
  await harness.dispatcher.dispatch('goto 1 2 3', admin);
  assert.deepEqual(harness.calls, [['goto', 1, 2, 3]], '受信任玩家仍可正常执行');

  const lockContext = createContext('whisper', 'semi_user');
  await harness.dispatcher.dispatch('lock 1h 挂机', lockContext);
  assert.equal(harness.lockFeature.getTeleportLockStatus().locked, true);
  assert.equal(harness.lockFeature.getTeleportLockStatus().owner, 'semi_user');
  assert.match(lockContext.messages[0].message, /锁定成功/);
});

test('半信任玩家端到端: 只能解自己建的锁, 受信任玩家可解别人的锁', async (t) => {
  const harness = createHarness();
  t.after(() => harness.stop());

  await harness.dispatcher.dispatch('lock 1h 挂机', createContext('whisper', 'semi_user'));

  const otherSemi = createContext('whisper', 'semi_other');
  // 名单里没有 semi_other 时连 lock/unlock 都不该执行; 这里把他也写进名单再验证 unlock 边界
  fs.writeFileSync(harness.semiFile, 'semi_user\nsemi_other\n', 'utf8');
  assert.equal(await waitFor(() => harness.semiStore.isListed('semi_other')), true);

  await harness.dispatcher.dispatch('unlock', otherSemi);
  assert.equal(harness.lockFeature.getTeleportLockStatus().locked, true, '半信任玩家不能抢解别人的锁');
  assert.match(otherSemi.messages[0].message, /只有锁定人或受信任玩家可以解锁/);

  const admin = createContext('whisper', 'admin_user');
  await harness.dispatcher.dispatch('unlock', admin);
  assert.equal(harness.lockFeature.getTeleportLockStatus().locked, false, '受信任玩家可解任意锁');
});

test('半信任名单热重载端到端: 改文件后新玩家立即可用, 无需重连', async (t) => {
  const harness = createHarness({ semiFileContent: '# 先放一个占位\n' });
  t.after(() => harness.stop());

  const lateContext = createContext('whisper', 'late_user');
  await harness.dispatcher.dispatch('lock 1h 测试', lateContext);
  assert.deepEqual(lateContext.messages, [], '名单里没有 late_user 时应静默');
  assert.equal(harness.lockFeature.getTeleportLockStatus().locked, false);

  fs.writeFileSync(harness.semiFile, 'late_user\n', 'utf8');
  assert.equal(await waitFor(() => harness.semiStore.isListed('late_user')), true, '热重载应在 2 秒内生效');

  await harness.dispatcher.dispatch('lock 1h 热重载', lateContext);
  assert.equal(harness.lockFeature.getTeleportLockStatus().locked, true);
  assert.equal(harness.lockFeature.getTeleportLockStatus().owner, 'late_user');
});

test('半信任玩家端到端: tpahere 进站放行, 普通 tpa 仍按 teleport.mode', (t) => {
  const harness = createHarness();
  t.after(() => harness.stop());
  fs.writeFileSync(path.join(harness.tempRoot, 'whitelist.txt'), 'tpa_user\n', 'utf8');
  harness.teleportFeature.refreshWhitelist();

  harness.teleportFeature.handleTeleportHereRequest('semi_user');
  harness.teleportFeature.handleTeleportHereRequest('admin_user');
  harness.teleportFeature.handleTeleportHereRequest('stranger');
  harness.teleportFeature.handleTeleportRequest('tpa_user');
  harness.teleportFeature.handleTeleportRequest('semi_user');

  assert.deepEqual(harness.calls, [
    ['chat', '/tpaccept'],
    ['chat', '/minecraft:w semi_user 已接受你的传送请求。'],
    ['chat', '/tpaccept'],
    ['chat', '/minecraft:w admin_user 已接受你的传送请求。'],
    ['chat', '/tpdeny'],
    ['chat', '/tpaccept'],
    ['chat', '/minecraft:w tpa_user 已接受你的传送请求。'],
    ['chat', '/tpdeny']
  ]);
});
