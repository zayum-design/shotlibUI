/**
 * ComfyUI 厂商层 · SageAttention 后端状态探测
 *
 * 背景(2026-11-23):
 * SageAttention 在 ComfyUI 里是**进程级启动参数** `--use-sage-attention`
 * (`comfy/ldm/modules/attention.py:925` 在**模块导入期**把 `optimized_attention`
 * 换成 `attention_sage`),而 MiniMax-H3 的注意力在**整块 DiT 内部**
 * (`comfy/ldm/minimax/model.py:207`)——所以它**不是工作流节点**,
 * 平台侧**无法按请求切换**,只能读出「这台 ComfyUI 当前跑在哪个后端」。
 *
 * ComfyUI 的 HTTP API 不暴露 attention 后端(`/system_stats`、`/features` 都没有),
 * 故依赖一个**只读**的自定义节点(shotlib-sage-probe):把真实后端写进
 * `INPUT_TYPES()` 的参数默认值,平台侧一次 `GET /object_info/<类名>` 即可读到。
 *
 * 为什么不用「提交一个探针任务」:ComfyUI 队列是**串行**的,探针任务会排在
 * 生产任务后面等上几分钟,完全不可用;`/object_info` 是纯只读 HTTP,不占队列。
 *
 * 探针节点未部署时返回 `unknown`(不报错、不阻塞),平台侧据此只做日志标注,
 * **不改变任何生成行为**。
 */
import { Fetcher, joinComfyUrl } from './comfyui-api';

/** attention 后端标识 */
export type SageBackend = 'sage' | 'pytorch' | 'unknown';

/** 探针节点类名(与服务器端 shotlib-sage-probe 节点包一致) */
export const SAGE_PROBE_CLASS = 'ShotLibSageProbe';

/** 探测结果缓存时长:后端状态只随 ComfyUI 重启变化,无需高频探测 */
const CACHE_TTL_MS = 60_000;

export interface SageProbeResult {
  /** 探针节点是否已部署并注册 */
  deployed: boolean;
  /** 当前 attention 后端(探针未部署时为 unknown) */
  backend: SageBackend;
  /** 探测细节,供日志区分「未部署」「200 空对象=未注册」「解析失败」 */
  detail: string;
  /** 探测时刻(ms) */
  checkedAt: number;
}

let cachedResult: SageProbeResult | null = null;
let inflight: Promise<SageProbeResult> | null = null;

/**
 * 从 `/object_info` 响应里解析 attention 后端
 *
 * 期望结构(探针节点把真实后端同时挂在两个通道上):
 *   { "ShotLibSageProbe": { "input": { "required": {
 *       "status":  ["STRING", {"default":"backend=sage; sageattention=1.0.6"}],
 *       "backend": [["sage"]] } } } }
 *
 * 读两个通道(任一命中即可)——依据**服务器实测**的下发规则:
 *   1) `status` 的 default:**STRING 一定下发 default**(实测 428 个 STRING 输入里
 *      283 个带 default)→ 首选通道,文本里正则取 backend=
 *   2) `backend` 的 **options[0]**:**COMBO 不下发 default、只下发 options**
 *      (实测 `UNETLoader.weight_dtype` 的 meta 只有 {advanced:true})→ 用单选项
 *      承载状态;同时兼容 `["COMBO", {options:[...]}]` 这种写法
 */
export function parseSageBackend(payload: unknown): SageBackend {
  const root = payload as Record<string, any> | null | undefined;
  const node = root?.[SAGE_PROBE_CLASS];
  const required = node?.input?.required as Record<string, any> | undefined;
  if (!required) return 'unknown';

  const specOf = (key: string): { default?: unknown; options?: string[] } => {
    const spec = required[key];
    if (!Array.isArray(spec)) return {};
    const meta =
      spec[1] && typeof spec[1] === 'object' ? (spec[1] as any) : null;
    // 选项来源两种:spec[0] 本身就是列表,或 meta.options
    const options = Array.isArray(spec[0])
      ? (spec[0] as unknown[])
      : Array.isArray(meta?.options)
        ? (meta?.options as unknown[])
        : undefined;
    return {
      default: meta?.default,
      options: options?.map((o) => String(o)),
    };
  };

  // 通道 1:status 文本里正则取 backend=(STRING default 一定下发)
  const status = specOf('status');
  if (typeof status.default === 'string') {
    const m = /backend\s*=\s*(sage|pytorch)/i.exec(status.default);
    if (m) return m[1].toLowerCase() as SageBackend;
  }

  // 通道 2:backend COMBO 的单选项 options[0](COMBO 不下发 default)
  const backend = specOf('backend');
  const opt0 = backend.options?.[0];
  if (opt0 === 'sage' || opt0 === 'pytorch') return opt0;
  if (typeof backend.default === 'string') {
    if (/sage/i.test(backend.default)) return 'sage';
    if (/pytorch/i.test(backend.default)) return 'pytorch';
  }

  return 'unknown';
}

/**
 * 探测当前 ComfyUI 的 attention 后端(带 60 秒缓存 + 并发去重)
 *
 * 失败不抛错:探针未部署 / 网络异常都返回 `backend:'unknown'`,
 * 调用方据此只做日志标注,不影响生成。
 */
export async function probeSageBackend(
  fetcher: Fetcher,
  baseUrl: string,
  options?: { force?: boolean },
): Promise<SageProbeResult> {
  const now = Date.now();
  if (
    !options?.force &&
    cachedResult &&
    now - cachedResult.checkedAt < CACHE_TTL_MS
  ) {
    return cachedResult;
  }
  // 并发去重:多个请求同时探测只发一次 HTTP
  if (!options?.force && inflight) return inflight;

  const run = (async (): Promise<SageProbeResult> => {
    let result: SageProbeResult;
    try {
      const resp = await fetcher(
        joinComfyUrl(baseUrl, `/object_info/${encodeURIComponent(SAGE_PROBE_CLASS)}`),
        { method: 'GET', timeout: 8000 },
      );
      if (!resp.ok) {
        result = {
          deployed: false,
          backend: 'unknown',
          detail: `HTTP ${resp.status}(探针节点未部署?见 updates/2026-11-23-ComfyUI-sage加速变体.md)`,
          checkedAt: Date.now(),
        };
      } else {
        const text = await resp.text();
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(text) as Record<string, unknown>;
        } catch {
          result = {
            deployed: false,
            backend: 'unknown',
            detail: `响应非 JSON(长度 ${text.length})`,
            checkedAt: Date.now(),
          };
          cachedResult = result;
          inflight = null;
          return result;
        }
        const deployed =
          typeof data === 'object' &&
          data !== null &&
          SAGE_PROBE_CLASS in data &&
          Object.keys(data).length > 0;
        if (!deployed) {
          result = {
            deployed: false,
            backend: 'unknown',
            detail: `HTTP 200 但响应无该类(目录在但启动未注册,需重启 ComfyUI;响应长度 ${text.length})`,
            checkedAt: Date.now(),
          };
        } else {
          const backend = parseSageBackend(data);
          result = {
            deployed: true,
            backend,
            detail:
              backend === 'unknown'
                ? '探针已注册,但未能从参数默认值解析出后端(ComfyUI 版本差异?)'
                : `当前 attention 后端 = ${backend}`,
            checkedAt: Date.now(),
          };
        }
      }
    } catch (error: any) {
      result = {
        deployed: false,
        backend: 'unknown',
        detail: `探测异常: ${error?.message || error}`,
        checkedAt: Date.now(),
      };
    }
    cachedResult = result;
    inflight = null;
    return result;
  })();

  inflight = run;
  return run;
}

/** 读缓存里的后端(不发起探测;无缓存返回 unknown) */
export function getCachedSageBackend(): SageBackend {
  if (!cachedResult) return 'unknown';
  if (Date.now() - cachedResult.checkedAt >= CACHE_TTL_MS) return 'unknown';
  return cachedResult.backend;
}

/** 探测结果的展示文案(日志/说明用) */
export function describeSageBackend(result: SageProbeResult): string {
  if (!result.deployed) {
    return `sage 状态未知(探针未部署: ${result.detail})`;
  }
  if (result.backend === 'sage') {
    return 'sage attention 已启用(H3 注意力走 int8 sage 内核)';
  }
  if (result.backend === 'pytorch') {
    return 'sage attention 未启用(当前 pytorch attention;选 sage 变体无加速效果)';
  }
  return result.detail;
}

/** 变体是否声明为 sage 加速版(model.json 变体级字段 sage_accel:true) */
export function isSageAccelVariant(variant: unknown): boolean {
  return (
    !!variant &&
    typeof variant === 'object' &&
    (variant as Record<string, unknown>).sage_accel === true
  );
}
