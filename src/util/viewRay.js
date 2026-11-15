// 准星射线命中解析(方块)。
//
// mineflayer 的 bot.blockAtCursor 返回的是 world.raycast 的原始命中({position, face, intersect}),
// 且 blockAtEntityCursor 用 falsy 判断 yaw/pitch —— 恰好为 0 时会返回 null,
// 因此这里补一次按 yaw/pitch 手算的射线。
const { Vec3 } = require('vec3');

const DEFAULT_EYE_HEIGHT = 1.62;

function resolveViewHit(bot, range) {
  if (!bot) return null;

  if (typeof bot.blockAtCursor === 'function') {
    try {
      const hit = bot.blockAtCursor(range);
      if (hit) return hit;
    } catch (error) {
    }
  }

  if (!bot.world || typeof bot.world.raycast !== 'function') return null;

  const entity = bot.entity;
  if (!entity || !entity.position) return null;

  const eyeHeight = Number.isFinite(entity.eyeHeight) ? entity.eyeHeight : DEFAULT_EYE_HEIGHT;
  const eye = new Vec3(entity.position.x, entity.position.y + eyeHeight, entity.position.z);

  const yaw = Number.isFinite(entity.yaw) ? entity.yaw : 0;
  const pitch = Number.isFinite(entity.pitch) ? entity.pitch : 0;
  const cosPitch = Math.cos(pitch);
  const direction = new Vec3(
    -Math.sin(yaw) * cosPitch,
    Math.sin(pitch),
    -Math.cos(yaw) * cosPitch
  );

  try {
    return bot.world.raycast(eye, direction, range);
  } catch (error) {
    return null;
  }
}

// 原始射线命中 -> Block(带 diggable/name/digTime)
function resolveBlockFromHit(bot, hit) {
  if (!hit) return null;

  if (hit.diggable !== undefined || typeof hit.digTime === 'function') {
    return hit;
  }

  if (!hit.position || !bot || typeof bot.blockAt !== 'function') {
    return null;
  }

  try {
    return bot.blockAt(hit.position);
  } catch (error) {
    return null;
  }
}

module.exports = {
  resolveViewHit,
  resolveBlockFromHit,
  DEFAULT_EYE_HEIGHT
};
