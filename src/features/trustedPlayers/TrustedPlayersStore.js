const fs = require('fs');
const path = require('path');
const { getTimestamp } = require('../../util/time');

function normalizePlayerName(value) {
  return String(value || '').trim();
}

function mergePlayerLists(...lists) {
  const output = [];
  const seen = new Set();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;

    for (const value of list) {
      const name = normalizePlayerName(value);
      if (!name) continue;

      const key = name.toLowerCase();
      if (seen.has(key)) continue;

      seen.add(key);
      output.push(name);
    }
  }

  return output;
}

// 名单判定兼容层: 真实 store 走 isListed, 历史测试替身只实现了 isTrustedPlayer。
function isPlayerListed(store, sender) {
  if (!store) return false;
  if (typeof store.isListed === 'function') return store.isListed(sender) === true;
  if (typeof store.isTrustedPlayer === 'function') return store.isTrustedPlayer(sender) === true;
  return false;
}

// 可复用的玩家名单存储。现在有两份实例:
// - trustedPlayers    全权命令(私聊控制)
// - semiTrustedPlayers 半信任(仅 tpahere 进站 + lock/unlock)
// 两者结构一致: 配置数组 + 可热重载文件。文件是否参与由对应 *MergeParent 决定,
// 与 trustedPlayers 的历史行为保持一致(不设 MergeParent=true 时只认配置数组)。
class TrustedPlayersStore {
  constructor(options = {}) {
    this.logger = options.logger || null;
    this.config = options.config || {};
    this.paths = options.paths || {};
    this.listName = options.listName || 'trustedPlayers';
    this.logPrefix = options.logPrefix || '[TRUSTED]';
    this.mergeParent = this.config[`${this.listName}MergeParent`] === true;
    this.staticPlayers = Array.isArray(this.config[this.listName])
      ? this.config[this.listName]
      : [];
    this.filePlayers = [];
    this.entries = mergePlayerLists(this.staticPlayers);
    this.loadedAt = null;
    this.watcher = null;
    this.watchTarget = null;
    this.refreshDebounceTimer = null;
  }

  getPlayersFilePath() {
    const fileName = typeof this.config[`${this.listName}File`] === 'string'
      ? this.config[`${this.listName}File`].trim()
      : '';
    if (!fileName) return null;

    return path.resolve(this.paths.accountDir || process.cwd(), fileName);
  }

  readPlayersFile() {
    const filePath = this.getPlayersFilePath();
    if (!filePath || !fs.existsSync(filePath)) {
      return [];
    }

    return fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  }

  refresh() {
    this.filePlayers = this.mergeParent ? this.readPlayersFile() : [];
    this.entries = this.mergeParent
      ? mergePlayerLists(this.staticPlayers, this.filePlayers)
      : mergePlayerLists(this.staticPlayers);
    this.loadedAt = getTimestamp();

    return this.getInfo();
  }

  scheduleRefresh(reason = 'watch') {
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
    }

    this.refreshDebounceTimer = setTimeout(() => {
      this.refreshDebounceTimer = null;
      try {
        this.refresh();
      } catch (error) {
        if (this.logger) {
          this.logger.warn(`${this.logPrefix} ${this.listName} ${reason} refresh failed: ${error.message}`);
        }
      }
    }, 100);
  }

  startWatcher() {
    if (!this.mergeParent) return;

    const filePath = this.getPlayersFilePath();
    if (!filePath) return;

    // 统一 watch 父目录(而不是文件本身): 编辑器原子保存会 rename 覆盖原文件,
    // 目录 watch 对"改名/临时文件+覆盖/重建"都能收到事件。
    const watchTarget = path.dirname(filePath);
    if (!fs.existsSync(watchTarget)) {
      if (this.logger) {
        this.logger.warn(`${this.logPrefix} ${this.listName} watch target missing: ${watchTarget}`);
      }
      return;
    }

    const baseName = path.basename(filePath).toLowerCase();
    try {
      this.watchTarget = watchTarget;
      this.watcher = fs.watch(watchTarget, (eventType, filename) => {
        const normalizedFileName = typeof filename === 'string' ? filename.trim().toLowerCase() : '';
        if (normalizedFileName && normalizedFileName !== baseName) {
          return;
        }

        if (eventType === 'rename' || eventType === 'change' || !eventType) {
          this.scheduleRefresh('watch');
        }
      });

      // 没有 error 监听器时, watcher 的错误会冒到 process 级 uncaughtException,
      // 触发 MultibotApp 的重启所有 bot(60 秒 3 次直接退出)。这里只记录, 不影响连接。
      this.watcher.on('error', (error) => {
        if (this.logger) {
          this.logger.warn(`${this.logPrefix} ${this.listName} watcher failed: ${error.message}`);
        }
      });

      if (this.watcher && typeof this.watcher.unref === 'function') {
        this.watcher.unref();
      }
    } catch (error) {
      if (this.logger) {
        this.logger.warn(`${this.logPrefix} ${this.listName} watcher failed: ${error.message}`);
      }
    }
  }

  start() {
    this.stop();
    this.refresh();
    this.startWatcher();
  }

  stop() {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
      this.refreshDebounceTimer = null;
    }

    this.watchTarget = null;
  }

  getEntries() {
    return this.entries.slice();
  }

  getInfo() {
    return {
      entries: this.getEntries(),
      count: this.entries.length,
      filePath: this.getPlayersFilePath(),
      loadedAt: this.loadedAt
    };
  }

  isListed(sender) {
    const name = normalizePlayerName(sender).toLowerCase();
    if (!name) return false;
    return this.entries.some((player) => player.toLowerCase() === name);
  }

  // 兼容历史命名: 受信任名单的旧调用点与测试替身仍走这个方法。
  isTrustedPlayer(sender) {
    return this.isListed(sender);
  }
}

module.exports = {
  TrustedPlayersStore,
  mergePlayerLists,
  isPlayerListed
};
