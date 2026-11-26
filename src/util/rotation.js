// 视线旋转 -> 原版(notchian)角度。
// mineflayer 的 entity.yaw/pitch 是弧度且 yaw 方向与协议相反, use_item/block_place 需要协议角度。
const PI = Math.PI;
const TO_DEG = 180 / PI;

function toDegrees(radians) {
  return radians * TO_DEG;
}

function toNotchianYaw(yaw) {
  return toDegrees(PI - yaw);
}

function toNotchianPitch(pitch) {
  return toDegrees(-pitch);
}

// use_item 的 rotation 字段是 vec2f, 线上顺序为 yRot -> xRot(见 1.21.x
// ServerboundUseItemPacket 的读取次序, 服务端按 getYRot()/getXRot() 取用),
// 因此 x 必须是 yaw、y 必须是 pitch。两者都是 float32 的原版角度。
// (+0 用于把 -0 归一为 0, 便于日志与断言)
function buildUseItemRotation(yaw, pitch) {
  return {
    x: Math.fround(toNotchianYaw(yaw)) + 0,
    y: Math.fround(toNotchianPitch(pitch)) + 0
  };
}

module.exports = {
  toNotchianYaw,
  toNotchianPitch,
  buildUseItemRotation
};
