/**
 * crypto.randomUUID 兼容性兜底(2026-10-25)
 *
 * 背景:crypto.randomUUID 是 [SecureContext] API,仅在 HTTPS 或 localhost 下存在。
 * 局域网 IP(http://192.168.x.x)等非安全上下文访问时该属性为 undefined,
 * 项目内 27 处调用(projectStore / workflow store / instant 模块)会抛
 * "crypto.randomUUID is not a function",导致创建项目等功能完全不可用。
 *
 * 方案:非安全上下文下向 Crypto.prototype 注入 RFC4122 v4 降级实现。
 * - 优先 crypto.getRandomValues(它不受 SecureContext 限制,随机质量足够);
 * - 极端环境(连 getRandomValues 都没有)再降级 Math.random。
 * 正常安全上下文下零改动(原生实现优先),注入动作无副作用。
 */

function randomUUIDFallback(): `${string}-${string}-${string}-${string}-${string}` {
  // 首选:getRandomValues 在非安全上下文同样可用
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
  }
  // 兜底:Math.random(仅极端老环境,防注入失败导致调用点直接崩溃)
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  }) as `${string}-${string}-${string}-${string}-${string}`;
}

// 仅在缺失时注入;用 defineProperty 写原型而非直接赋实例属性,避免 getter-only 报错
if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function') {
  try {
    Object.defineProperty(Crypto.prototype, 'randomUUID', {
      value: randomUUIDFallback,
      writable: true,
      configurable: true,
    });
  } catch {
    // 原型不可写时退回实例赋值;再失败则放弃(该环境下 Math.random 兜底也不会生效)
    try {
      (crypto as { randomUUID?: unknown }).randomUUID = randomUUIDFallback;
    } catch {
      /* 忽略 */
    }
  }
}

export {};
