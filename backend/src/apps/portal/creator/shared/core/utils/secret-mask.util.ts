/**
 * secret-mask.util.ts — 日志凭据脱敏（2026-12-01）
 *
 * ## 为什么有这层
 * 托管 ComfyUI（算家云等）要求把凭据放在基址的查询串里（`http://host?api_key=xxx`），
 * 拼出来的每个请求地址都带着它。此前只有 HTTP 请求日志（logging.interceptor）做了脱敏，
 * 下面两处会把带凭据的地址原样落盘：
 *   1. `writeLLMLog` 写的 `ai_model_call` 条目——`url`、`request.baseUrl` 原样写进
 *      `logs/<env>/llm` 与 `logs/<env>/api`（实测 stable 两个目录各有 7000+ 个文件带明文）；
 *   2. 代理转存（AiAssetProxyService）打到控制台的下载地址，经 nohup 落进 `.stable/backend.log` 等。
 * 这一层只认「参数名 = 值」这一种形态（URL 查询串 / JSON 文本），只动值，不动别的内容：
 * 提示词正文、剧本、响应里的其它字段逐字不变。
 *
 * ## 口径
 * - 掩码与 logging.interceptor.maskSensitiveValue 一致：前 4 位 + **** + 后 4 位（长度 ≤ 8 的整体 ****），
 *   排障时仍能对上是哪一把 key，又拿不到完整值；
 * - 幂等：已脱敏的值再过一遍不变；
 * - 不处理 `signature` / `sig`：OSS 签名地址里的签名是时效签名，api 日志是数据恢复的事实源
 *   （见 updates/2026-11-15），把它打码会让可恢复的地址变得不可用。
 * - 对已知的敏感头（authorization / x-api-key / cookie）按键名整值掩码。
 */

/** URL 查询串里视为凭据的参数名（小写比较） */
const CREDENTIAL_QUERY_KEYS = [
  'api_key',
  'apikey',
  'api-key',
  'x-api-key',
  'access_token',
  'refresh_token',
  'token',
  'key',
  'secret',
  'password',
  'passwd',
];

/** JSON 文本里视为凭据的键名（比查询串窄：单独的 `key` 可能是业务字段，不打码） */
const CREDENTIAL_JSON_KEYS = CREDENTIAL_QUERY_KEYS.filter((k) => k !== 'key');

/** 敏感请求头：authorization / x-api-key 保留首尾便于对上是哪一把 key；cookie 整体掩码（后半段可能还有会话值） */
const SENSITIVE_HEADER_KEYS = ['authorization', 'x-api-key'];
const COOKIE_HEADER_KEYS = ['cookie'];

const KEYS_RE_SRC = CREDENTIAL_QUERY_KEYS.join('|');
const JSON_KEYS_RE_SRC = CREDENTIAL_JSON_KEYS.join('|');

/** `?api_key=xxx` / `&token=xxx` / `#api_key=xxx`：值到下一个 & # 或空白 / 引号为止 */
const QUERY_SECRET_RE = new RegExp(`([?&#](?:${KEYS_RE_SRC})=)([^&#\\s"'<>]+)`, 'gi');
/** `"api_key":"xxx"`：JSON 文本形态（request.baseUrl 等字段常是整段 JSON 字符串） */
const JSON_SECRET_RE = new RegExp(`("(?:${JSON_KEYS_RE_SRC})"\\s*:\\s*")([^"]*?)(")`, 'gi');
/** `\"api_key\":\"xxx\"`：JSON 字符串里再嵌一层 JSON 文本（某字段值本身是序列化后的 JSON） */
const ESCAPED_JSON_SECRET_RE = new RegExp(
  String.raw`(\\"(?:${JSON_KEYS_RE_SRC})\\"\s*:\s*\\")([^"\\]*?)(\\")`,
  'gi',
);
/** 快速判定：不含任何「参数名=」或「"参数名":」的字符串直接跳过，不做替换 */
const QUICK_TEST_RE = new RegExp(
  String.raw`[?&#](?:${KEYS_RE_SRC})=|\\?"(?:${JSON_KEYS_RE_SRC})\\?"\s*:`,
  'i',
);

/** 前 4 位 + **** + 后 4 位（与 logging.interceptor.maskSensitiveValue 同口径） */
function maskValue(value: string): string {
  if (!value) return '****';
  if (value.length <= 8) return '****';
  return `${value.substring(0, 4)}****${value.substring(value.length - 4)}`;
}

/** 一段文本里的凭据值掩码；没有凭据形态时原样返回同一引用 */
export function maskSecretsInText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  if (!QUICK_TEST_RE.test(text)) return text;
  const maskJsonValue = (prefix: string, value: string, suffix: string) => {
    // 已脱敏的值（含 ****）保持不变
    if (value.includes('****')) return `${prefix}${value}${suffix}`;
    return `${prefix}${maskValue(value)}${suffix}`;
  };
  return text
    .replace(QUERY_SECRET_RE, (_m, prefix: string, value: string) => `${prefix}${maskValue(value)}`)
    .replace(JSON_SECRET_RE, (_m, prefix: string, value: string, suffix: string) => maskJsonValue(prefix, value, suffix))
    .replace(ESCAPED_JSON_SECRET_RE, (_m, prefix: string, value: string, suffix: string) => maskJsonValue(prefix, value, suffix));
}

/** 普通对象：原型是 Object.prototype 或 null。Date / Buffer / Map / 类实例都不是，JSON 序列化各有各的形态，不能拆 */
function isPlainObject(node: object): boolean {
  const proto = Object.getPrototypeOf(node);
  return proto === Object.prototype || proto === null;
}

/**
 * 递归脱敏一个即将写进日志的对象（不修改入参）：
 * - 字符串 → maskSecretsInText；
 * - 敏感头的值 → 掩码；
 * - 普通数组 / 普通对象 → 逐项处理；
 * - **其它一切（Date、Buffer、Map、类实例、数组子类）原样返回**——它们 JSON 序列化后各有形态，
 *   拆成普通对象会让日志里丢失信息（Date 变成 `{}`）。
 * 超过 12 层或遇到循环引用时原样返回该节点（日志对象不会这么深，防御性兜底）。
 */
export function maskSecretsDeep<T>(value: T, depth = 0, seen?: WeakSet<object>): T {
  if (typeof value === 'string') return maskSecretsInText(value) as T;
  if (!value || typeof value !== 'object') return value;
  if (depth > 12) return value;
  const node = value as unknown as object;
  seen = seen || new WeakSet<object>();
  if (seen.has(node)) return value;
  seen.add(node);
  if (Array.isArray(value)) {
    // Buffer / Uint8Array 等数组子类不动（它们序列化成 {type,data}，拆开就变了）
    if (Object.getPrototypeOf(node) !== Array.prototype) return value;
    return value.map((item) => maskSecretsDeep(item, depth + 1, seen)) as T;
  }
  if (!isPlainObject(node)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // 用 defineProperty 写键：responseData 可能来自 JSON.parse，带有 own 键 `__proto__` 时，
    // 普通赋值会改掉 out 的原型而不是写入这个键（日志丢键、且 out 的原型被换成上游给的值）
    const set = (val: unknown) =>
      Object.defineProperty(out, k, { value: val, enumerable: true, writable: true, configurable: true });
    if (typeof v === 'string') {
      const lower = k.toLowerCase();
      if (COOKIE_HEADER_KEYS.some((h) => lower.includes(h))) {
        set('****');
        continue;
      }
      if (SENSITIVE_HEADER_KEYS.some((h) => lower.includes(h))) {
        // 调用方可能已把 authorization 脱成「Bear****6047」——已含 **** 的不再处理
        set(v.includes('****') ? v : maskValue(v));
        continue;
      }
    }
    set(maskSecretsDeep(v, depth + 1, seen));
  }
  return out as T;
}
