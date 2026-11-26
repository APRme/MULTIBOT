const test = require('node:test');
require('./helpers/tempDir'); // 测试临时目录统一重定向到工作区 .temp/test-run/
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadLegacyBotConfig } = require('../src/config/loadLegacyBotConfig');

test('loadLegacyBotConfig no longer injects legacy ../replays outputDir by default', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({
    recording: {
      enabled: true
    }
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath);

  assert.equal(config.recording.enabled, true);
  assert.equal(Object.prototype.hasOwnProperty.call(config.recording, 'outputDir'), false);
});

test('loadLegacyBotConfig preserves explicit recording outputDir overrides', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-explicit-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({
    recording: {
      enabled: true,
      outputDir: '../custom-replays'
    }
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath);

  assert.equal(config.recording.outputDir, '../custom-replays');
});

test('loadLegacyBotConfig defaults capabilities to enabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-cap-default-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

  const config = loadLegacyBotConfig(configPath);

  assert.equal(config.trustedPlayersFile, null);
  assert.deepEqual(config.trustedPlayers, []);
  assert.deepEqual(config.capabilities, {
    entityHandling: true,
    terrainHandling: true,
    inventoryHandling: true
  });
});

test('loadLegacyBotConfig lets instance config override inherited capability defaults', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-cap-override-'));
  const defaultConfigPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(defaultConfigPath, JSON.stringify({
    capabilities: {
      entityHandling: false,
      terrainHandling: false
    }
  }), 'utf8');

  fs.writeFileSync(configPath, JSON.stringify({
    capabilities: {
      entityHandling: true
    }
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, {
    inheritedConfigPath: defaultConfigPath
  });

  assert.deepEqual(config.capabilities, {
    entityHandling: true,
    terrainHandling: false,
    inventoryHandling: true
  });
});

test('loadLegacyBotConfig defaults lockAfterExpireCommand to /home and honors overrides', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-lock-expire-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');
  const defaults = loadLegacyBotConfig(configPath);
  assert.equal(defaults.behavior.lockAfterExpireCommand, '/home');

  fs.writeFileSync(configPath, JSON.stringify({
    behavior: {
      lockAfterExpireCommand: ''
    }
  }), 'utf8');
  const disabled = loadLegacyBotConfig(configPath);
  assert.equal(disabled.behavior.lockAfterExpireCommand, '');

  fs.writeFileSync(configPath, JSON.stringify({
    behavior: {
      lockAfterExpireCommand: '/spawn'
    }
  }), 'utf8');
  const custom = loadLegacyBotConfig(configPath);
  assert.equal(custom.behavior.lockAfterExpireCommand, '/spawn');
});

test('loadLegacyBotConfig inherits and overrides trustedPlayersFile', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-trusted-file-'));
  const defaultConfigPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(defaultConfigPath, JSON.stringify({
    trustedPlayersFile: '../trustedPlayers.txt'
  }), 'utf8');

  fs.writeFileSync(configPath, JSON.stringify({
    trustedPlayersFile: 'localTrustedPlayers.txt'
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, {
    inheritedConfigPath: defaultConfigPath
  });

  assert.equal(config.trustedPlayersFile, 'localTrustedPlayers.txt');
});

test('loadLegacyBotConfig merges trustedPlayers from inherited config when enabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-trusted-merge-'));
  const defaultConfigPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(defaultConfigPath, JSON.stringify({
    trustedPlayers: ['ParentA', 'SharedUser'],
    trustedPlayersMergeParent: false
  }), 'utf8');

  fs.writeFileSync(configPath, JSON.stringify({
    trustedPlayersMergeParent: true,
    trustedPlayers: ['SharedUser', 'ChildB']
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, {
    inheritedConfigPath: defaultConfigPath
  });

  assert.equal(config.trustedPlayersMergeParent, true);
  assert.deepEqual(config.trustedPlayers, ['ParentA', 'SharedUser', 'ChildB']);
});

test('loadLegacyBotConfig keeps instance trustedPlayers override when merge is disabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-trusted-override-'));
  const defaultConfigPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(defaultConfigPath, JSON.stringify({
    trustedPlayers: ['ParentA', 'SharedUser']
  }), 'utf8');

  fs.writeFileSync(configPath, JSON.stringify({
    trustedPlayersMergeParent: false,
    trustedPlayers: ['ChildB', 'SharedUser']
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, {
    inheritedConfigPath: defaultConfigPath
  });

  assert.equal(config.trustedPlayersMergeParent, false);
  assert.deepEqual(config.trustedPlayers, ['ChildB', 'SharedUser']);
});

test('loadLegacyBotConfig defaults chat.unknownWhisperReply to empty string', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-chat-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

  const config = loadLegacyBotConfig(configPath);

  assert.equal(config.chat.unknownWhisperReply, '');
});

test('loadLegacyBotConfig keeps chat.unknownWhisperReply custom text and rejects non-strings', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-chat2-'));
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(configPath, JSON.stringify({
    chat: {
      unknownWhisperReply: '私聊仅支持命令，输入 help 查看'
    }
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath);
  assert.equal(config.chat.unknownWhisperReply, '私聊仅支持命令，输入 help 查看');

  fs.writeFileSync(configPath, JSON.stringify({
    chat: {
      unknownWhisperReply: false
    }
  }), 'utf8');
  const config2 = loadLegacyBotConfig(configPath);
  assert.equal(config2.chat.unknownWhisperReply, '');
});

test('loadLegacyBotConfig defaults semiTrustedPlayers to empty and merge to disabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-semi-default-'));
  const configPath = path.join(tempRoot, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

  const config = loadLegacyBotConfig(configPath);

  assert.deepEqual(config.semiTrustedPlayers, []);
  assert.equal(config.semiTrustedPlayersFile, null);
  assert.equal(config.semiTrustedPlayersMergeParent, false);
});

test('loadLegacyBotConfig merges semiTrustedPlayers from inherited config when enabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-semi-merge-'));
  const inheritedPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(inheritedPath, JSON.stringify({
    semiTrustedPlayersMergeParent: true,
    semiTrustedPlayers: ['SharedSemi'],
    semiTrustedPlayersFile: '../semiTrustedPlayers.txt'
  }), 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({
    semiTrustedPlayers: ['InstanceSemi']
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, { inheritedConfigPath: inheritedPath });

  assert.deepEqual(config.semiTrustedPlayers, ['SharedSemi', 'InstanceSemi']);
  assert.equal(config.semiTrustedPlayersFile, '../semiTrustedPlayers.txt');
  assert.equal(config.semiTrustedPlayersMergeParent, true);
});

test('loadLegacyBotConfig keeps instance semiTrustedPlayers when merge is disabled', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multibot-legacy-config-semi-no-merge-'));
  const inheritedPath = path.join(tempRoot, 'default.config.json');
  const configPath = path.join(tempRoot, 'config.json');

  fs.writeFileSync(inheritedPath, JSON.stringify({
    semiTrustedPlayers: ['SharedSemi']
  }), 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({
    semiTrustedPlayers: ['InstanceSemi']
  }), 'utf8');

  const config = loadLegacyBotConfig(configPath, { inheritedConfigPath: inheritedPath });

  assert.deepEqual(config.semiTrustedPlayers, ['InstanceSemi']);
});
