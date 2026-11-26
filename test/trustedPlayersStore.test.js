const test = require('node:test');
require('./helpers/tempDir'); // 测试临时目录统一重定向到工作区 .temp/test-run/
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TrustedPlayersStore, mergePlayerLists, isPlayerListed } = require('../src/features/trustedPlayers/TrustedPlayersStore');

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error('Timed out waiting for predicate');
}

test('mergePlayerLists preserves order and deduplicates case-insensitively', () => {
  assert.deepEqual(
    mergePlayerLists(['example_player', 'example_trusted'], ['example_player', 'Other', '']),
    ['example_player', 'example_trusted', 'Other']
  );
});

test('TrustedPlayersStore combines static and file players', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-trusted-players-'));
  fs.writeFileSync(path.join(tempRoot, 'trustedPlayers.txt'), 'FileUser\n#ignored\nStaticUser\n', 'utf8');

  const store = new TrustedPlayersStore({
    config: {
      trustedPlayersMergeParent: true,
      trustedPlayers: ['StaticUser'],
      trustedPlayersFile: 'trustedPlayers.txt'
    },
    paths: {
      accountDir: tempRoot
    }
  });

  store.refresh();

  assert.deepEqual(store.getEntries(), ['StaticUser', 'FileUser']);
  assert.equal(store.isTrustedPlayer('fileuser'), true);
  assert.equal(store.isTrustedPlayer('unknown'), false);
});

test('TrustedPlayersStore ignores trustedPlayers.txt when mergeParent is disabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-trusted-players-no-merge-'));
  fs.writeFileSync(path.join(tempRoot, 'trustedPlayers.txt'), 'FileUser\n', 'utf8');

  const store = new TrustedPlayersStore({
    config: {
      trustedPlayers: ['StaticUser'],
      trustedPlayersFile: 'trustedPlayers.txt'
    },
    paths: {
      accountDir: tempRoot
    }
  });

  store.refresh();

  assert.deepEqual(store.getEntries(), ['StaticUser']);
  assert.deepEqual(store.filePlayers, []);
  assert.equal(store.getPlayersFilePath(), path.join(tempRoot, 'trustedPlayers.txt'));
  assert.equal(store.isTrustedPlayer('FileUser'), false);
  assert.equal(store.isTrustedPlayer('StaticUser'), true);
});

test('TrustedPlayersStore auto refreshes file players via fs.watch and stops watcher', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-trusted-players-watch-'));
  const filePath = path.join(tempRoot, 'trustedPlayers.txt');
  fs.writeFileSync(filePath, 'FirstUser\n', 'utf8');

  const store = new TrustedPlayersStore({
    config: {
      trustedPlayersMergeParent: true,
      trustedPlayers: ['StaticUser'],
      trustedPlayersFile: 'trustedPlayers.txt'
    },
    paths: {
      accountDir: tempRoot
    }
  });

  t.after(() => store.stop());
  store.start();
  assert.ok(store.watcher);
  assert.equal(store.isTrustedPlayer('FirstUser'), true);

  fs.writeFileSync(filePath, 'SecondUser\n', 'utf8');
  await waitFor(() => store.isTrustedPlayer('SecondUser') && !store.isTrustedPlayer('FirstUser'));

  assert.deepEqual(store.getEntries(), ['StaticUser', 'SecondUser']);
  store.stop();
  assert.equal(store.watcher, null);
  assert.equal(store.refreshDebounceTimer, null);
});

test('TrustedPlayersStore 用 listName 读半信任名单, 与受信任名单互不干扰', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-semi-players-'));
  fs.writeFileSync(path.join(tempRoot, 'trustedPlayers.txt'), 'FullUser\n', 'utf8');
  fs.writeFileSync(path.join(tempRoot, 'semiTrustedPlayers.txt'), 'SemiUser\n', 'utf8');

  const config = {
    trustedPlayersMergeParent: true,
    trustedPlayers: ['StaticFull'],
    trustedPlayersFile: 'trustedPlayers.txt',
    semiTrustedPlayersMergeParent: true,
    semiTrustedPlayers: ['StaticSemi'],
    semiTrustedPlayersFile: 'semiTrustedPlayers.txt'
  };

  const trusted = new TrustedPlayersStore({ config, paths: { accountDir: tempRoot } });
  const semi = new TrustedPlayersStore({
    config,
    paths: { accountDir: tempRoot },
    listName: 'semiTrustedPlayers',
    logPrefix: '[SEMI]'
  });

  trusted.refresh();
  semi.refresh();

  assert.deepEqual(trusted.getEntries(), ['StaticFull', 'FullUser']);
  assert.deepEqual(semi.getEntries(), ['StaticSemi', 'SemiUser']);
  assert.equal(trusted.isListed('SemiUser'), false);
  assert.equal(semi.isListed('FullUser'), false);
  assert.equal(semi.getPlayersFilePath(), path.join(tempRoot, 'semiTrustedPlayers.txt'));
});

test('半信任名单的 file 同样要求 MergeParent=true 才参与(与 trustedPlayers 一致)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-semi-no-merge-'));
  fs.writeFileSync(path.join(tempRoot, 'semiTrustedPlayers.txt'), 'FileSemi\n', 'utf8');

  const store = new TrustedPlayersStore({
    config: {
      semiTrustedPlayers: ['StaticSemi'],
      semiTrustedPlayersFile: 'semiTrustedPlayers.txt'
    },
    paths: { accountDir: tempRoot },
    listName: 'semiTrustedPlayers'
  });

  store.start();
  assert.deepEqual(store.getEntries(), ['StaticSemi']);
  assert.equal(store.watcher, null);
  store.stop();
});

test('TrustedPlayersStore 的 watcher 挂了 error 监听(避免冒到 uncaughtException)', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-trusted-watch-error-'));
  fs.writeFileSync(path.join(tempRoot, 'trustedPlayers.txt'), 'A\n', 'utf8');

  const store = new TrustedPlayersStore({
    config: {
      trustedPlayersMergeParent: true,
      trustedPlayersFile: 'trustedPlayers.txt'
    },
    paths: { accountDir: tempRoot }
  });

  t.after(() => store.stop());
  store.start();

  assert.ok(store.watcher);
  assert.equal(store.watcher.listenerCount('error'), 1);
});

test('isPlayerListed 同时兼容真实 store 与历史测试替身', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-is-listed-'));
  const store = new TrustedPlayersStore({
    config: { trustedPlayers: ['RealUser'] },
    paths: { accountDir: tempRoot }
  });
  store.refresh();

  assert.equal(isPlayerListed(store, 'realuser'), true);
  assert.equal(isPlayerListed(store, 'other'), false);
  assert.equal(isPlayerListed(null, 'RealUser'), false);
  assert.equal(isPlayerListed({ isTrustedPlayer: (name) => name === 'LegacyUser' }, 'LegacyUser'), true);
});
