// useitem: 右键使用物品(可指定主/副手), 以及可选的坐标形式(等价 useblock)。
//
// 依据:
//   - 协议里"右键"分两种: use_item(无方块坐标, 用于吃东西/穿盔甲/拉弓/放船…)与
//     block_place(带方块坐标, 用于开门/箱子/按钮/放置)。
//   - 1.21+ 的 use_item 需要 yaw/pitch(原版角度), 否则服务端会把 bot 视角转过去。
//   - 对齐 MCC: 地形开启且准星命中方块时优先按方块右键, 否则使用该手物品。
const { resolveViewHit, resolveBlockFromHit } = require('../../util/viewRay');
const { buildUseItemRotation } = require('../../util/rotation');

const VIEW_RAY_RANGE = 4.5;
const OFFHAND_SLOT = 45;
const HAND_ALIASES = new Map([
  ['mainhand', 'mainhand'],
  ['main', 'mainhand'],
  ['offhand', 'offhand'],
  ['off', 'offhand']
]);

function normalizeUseItemHand(value) {
  const text = String(value || '').trim().toLowerCase();
  return HAND_ALIASES.get(text) || null;
}

class UseItemFeature {
  constructor(options = {}) {
    this.logger = options.logger || null;
    this.blockUseFeature = options.blockUseFeature || null;
    this.getRotation = typeof options.getRotation === 'function' ? options.getRotation : null;
    this.getSequence = typeof options.getSequence === 'function' ? options.getSequence : null;
    this.getCapabilities = typeof options.getCapabilities === 'function' ? options.getCapabilities : null;
    this.bot = null;
    this.useItemSequence = 0;
  }

  attach(bot) {
    this.bot = bot;
  }

  stop() {
  }

  detach() {
    this.stop();
    this.bot = null;
  }

  isTerrainHandlingEnabled() {
    if (!this.getCapabilities) return true;
    try {
      return this.getCapabilities().terrainHandling !== false;
    } catch (error) {
      return true;
    }
  }

  nextSequence() {
    if (this.getSequence) return this.getSequence();
    this.useItemSequence = (this.useItemSequence + 1) % 32767;
    return this.useItemSequence;
  }

  resolveRotation() {
    const entity = this.bot && this.bot.entity;
    if (entity && Number.isFinite(entity.yaw) && Number.isFinite(entity.pitch)) {
      return buildUseItemRotation(entity.yaw, entity.pitch);
    }

    if (this.getRotation) {
      try {
        const raw = this.getRotation();
        if (raw && Number.isFinite(raw.yaw) && Number.isFinite(raw.pitch)) {
          return buildUseItemRotation(raw.yaw, raw.pitch);
        }
      } catch (error) {
      }
    }

    return { x: 0, y: 0 };
  }

  getOffhandItem() {
    const slots = this.bot && this.bot.inventory && Array.isArray(this.bot.inventory.slots)
      ? this.bot.inventory.slots
      : null;
    if (!slots) return null;
    return slots[OFFHAND_SLOT] || null;
  }

  getHeldItem(hand) {
    if (hand === 'offhand') return this.getOffhandItem();
    return this.bot ? this.bot.heldItem || null : null;
  }

  resolveViewBlock() {
    if (!this.isTerrainHandlingEnabled()) return null;
    if (!this.bot || !this.bot.entity) return null;

    const hit = resolveViewHit(this.bot, VIEW_RAY_RANGE);
    const block = resolveBlockFromHit(this.bot, hit);
    if (!block || !block.position) return null;
    if (String(block.name || 'air') === 'air') return null;
    return block;
  }

  async useOnHand(context, hand = 'mainhand') {
    if (!this.bot) {
      context.replyError('机器人尚未连接');
      return true;
    }

    // 地形开启且准星命中方块: 与 MCC 一致, 优先按方块右键
    const viewBlock = this.resolveViewBlock();
    if (viewBlock) {
      return this.useOnBlock(
        context,
        Math.floor(viewBlock.position.x),
        Math.floor(viewBlock.position.y),
        Math.floor(viewBlock.position.z),
        hand
      );
    }

    const item = this.getHeldItem(hand);
    if (!item) {
      context.replyError(hand === 'offhand' ? '副手没有物品' : '手上没有物品');
      return true;
    }

    if (!this.bot._client || typeof this.bot._client.write !== 'function') {
      context.replyError('客户端连接不可用');
      return true;
    }

    try {
      this.bot._client.write('use_item', {
        hand: hand === 'offhand' ? 1 : 0,
        sequence: this.nextSequence(),
        rotation: this.resolveRotation()
      });
    } catch (error) {
      context.replyError(`使用物品失败: ${error.message}`);
      return true;
    }

    if (this.logger) {
      this.logger.info(`[USEITEM] hand=${hand} item=${item.name}`);
    }
    context.replyInfo(`已使用${hand === 'offhand' ? '副手' : '手中'}物品: ${item.name}`);
    return true;
  }

  async useOnBlock(context, x, y, z, hand = 'mainhand') {
    if (!this.bot) {
      context.replyError('机器人尚未连接');
      return true;
    }

    if (!this.blockUseFeature) {
      context.replyError('方块交互模块未初始化');
      return true;
    }

    if (hand === 'offhand') {
      return this.blockUseFeature.handleUseBlockWithHand(context, x, y, z, 1);
    }

    return this.blockUseFeature.handleUseBlockCommand(context, x, y, z);
  }
}

module.exports = {
  UseItemFeature,
  normalizeUseItemHand,
  VIEW_RAY_RANGE
};
