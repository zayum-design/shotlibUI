/**
 * 会员个人可自备配置的白名单与元信息(SaaS 模式)
 *
 * 单一事实源:后端校验(PUT 保存)与前端设定面板共用本清单,
 * 经 GET /api/creator/member-env/settings 下发给前端渲染。
 *
 * 语义(2026-11-26 用户确认):
 * - 严格自备:SaaS 模式下登录会员只认自己填的值,不回退 env;
 *   没填 = 对应模型/功能对该会员不可用(UPLOAD_MODE 例外:未填 → 平台本地磁盘)
 * - 不开放的键(系统级,保持 env):DB/Redis/日志/CORS/端口、IR 并发/重试调优、
 *   OSS_SQUARE_*、UPLOAD_OSS_PROVIDER/UPLOAD_BASE_URL/OSS_TRANSFER_SOURCE_ORIGINS、
 *   MINIMAX_API_BASE、OMLX/SELFHOSTED_BASE_URL 等
 */

export type MemberEnvKeyType = 'text' | 'url' | 'enum';

export interface MemberEnvKeyMeta {
  /** 环境变量名(即存储键名) */
  key: string;
  /** 面板显示名 */
  label: string;
  /** 面板分组名 */
  group: string;
  /** 输入类型:text=密钥/文本(密码框),url=服务地址,enum=下拉 */
  type: MemberEnvKeyType;
  /** type=enum 时的合法取值 */
  options?: string[];
  /** 面板说明文案(含「未填写则…」的后果提示) */
  description?: string;
}

/** 会员可自备的 29 个键(分组顺序即面板展示顺序) */
export const MEMBER_ENV_KEYS: MemberEnvKeyMeta[] = [
  // ---- 文本生成 Key ----
  {
    key: 'DEEPSEEK_API_KEY',
    label: 'DeepSeek API Key',
    group: '文本生成',
    type: 'text',
    description: '未填写则 DeepSeek 文本模型不可用',
  },
  {
    key: 'MOONSHOT_API_KEY',
    label: 'Moonshot (Kimi) API Key',
    group: '文本生成',
    type: 'text',
    description: '未填写则 Kimi 文本模型不可用',
  },
  {
    key: 'SELFHOSTED_API_KEY',
    label: '自建 OpenAI 兼容服务 Key',
    group: '文本生成',
    type: 'text',
    description: '未填写则自建文本模型不可用(服务地址由管理员配置)',
  },
  {
    key: 'OMLX_API_KEY',
    label: 'oMLX 本地推理 Key',
    group: '文本生成',
    type: 'text',
    description: '未填写则 oMLX 本地模型不可用(服务地址由管理员配置)',
  },
  // ---- 图片与视频 Key ----
  {
    key: 'MINIMAX_API_KEY',
    label: 'MiniMax API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则 MiniMax 图片/视频模型与 IR 官方后端不可用',
  },
  {
    key: 'VOLCENGINE_API_KEY',
    label: '火山引擎 API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则豆包图片/视频/文本模型不可用',
  },
  {
    key: 'VOLCENGINE_TTS_API_KEY',
    label: '火山引擎 TTS API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则回退使用上面的火山引擎通用 Key,两者都未填则 TTS/音色设计不可用',
  },
  {
    key: 'VOLCENGINE_AK',
    label: '火山引擎 AccessKey (AK)',
    group: '图片与视频',
    type: 'text',
    description: '扩图/Seedance 素材等签名调用使用;未填写则对应功能不可用',
  },
  {
    key: 'VOLCENGINE_SK',
    label: '火山引擎 SecretKey (SK)',
    group: '图片与视频',
    type: 'text',
    description: '与 AK 配对使用',
  },
  {
    key: 'ALIYUN_DASHSCOPE_API_KEY',
    label: '阿里云百炼 API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则通义图片/视频模型不可用',
  },
  {
    key: 'NANO_BANANA_API_KEY',
    label: 'Nano Banana API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则 Nano Banana 图片模型不可用',
  },
  {
    key: 'APIYI_API_KEY',
    label: 'APIyi 聚合网关 Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则 APIyi 图片模型不可用',
  },
  {
    key: 'SAND_API_KEY',
    label: 'Sand AI API Key',
    group: '图片与视频',
    type: 'text',
    description: '未填写则 Sand AI (Magi) 视频模型不可用',
  },
  // ---- 语音与音乐 Key ----
  {
    key: 'ALIYUN_NLS_APP_KEY',
    label: '阿里云语音识别 Key (DashScope)',
    group: '语音与音乐',
    type: 'text',
    description: '未填写则语音识别不可用',
  },
  {
    key: 'SUNO_API_KEY',
    label: 'Suno API Key',
    group: '语音与音乐',
    type: 'text',
    description: '未填写则 Suno 音乐生成不可用',
  },
  // ---- 存储与上传 ----
  {
    key: 'UPLOAD_MODE',
    label: '上传存储模式',
    group: '存储与上传',
    type: 'enum',
    options: ['local', 'oss'],
    description: '未填写则使用平台本地磁盘存储;选 oss 则生成/上传的资产存入你自己的 OSS',
  },
  {
    key: 'OSS_REGION',
    label: 'OSS Region',
    group: '存储与上传',
    type: 'text',
    description: '如 oss-cn-hangzhou;使用自己的 OSS 时必填',
  },
  {
    key: 'OSS_BUCKET',
    label: 'OSS Bucket',
    group: '存储与上传',
    type: 'text',
    description: '使用自己的 OSS 时必填',
  },
  {
    key: 'OSS_ACCESS_KEY_ID',
    label: 'OSS AccessKeyId',
    group: '存储与上传',
    type: 'text',
    description: '使用自己的 OSS 时必填',
  },
  {
    key: 'OSS_ACCESS_KEY_SECRET',
    label: 'OSS AccessKeySecret',
    group: '存储与上传',
    type: 'text',
    description: '使用自己的 OSS 时必填',
  },
  {
    key: 'OSS_ENDPOINT',
    label: 'OSS Endpoint(可选)',
    group: '存储与上传',
    type: 'url',
    description: '自建 S3 兼容端点等场景使用,一般留空',
  },
  {
    key: 'OSS_CUSTOM_DOMAIN',
    label: 'OSS 自定义域名(可选)',
    group: '存储与上传',
    type: 'url',
    description: '自定义加速域名,留空则用 bucket 默认域名',
  },
  // ---- ComfyUI 与 IR ----
  {
    key: 'COMFYUI_BASE_URL',
    label: 'ComfyUI 服务器地址',
    group: 'ComfyUI 与 IR',
    type: 'url',
    description: '未填写则全部 ComfyUI 模型(图片/视频/音乐)不可用;如 http://1.2.3.4:8188',
  },
  {
    key: 'MINIMAXH3_IR_BACKEND',
    label: 'H3 提示词优化(IR)后端',
    group: 'ComfyUI 与 IR',
    type: 'enum',
    options: ['official', 'skill', 'openh3'],
    description: '未选择则 H3 视频生成不可用;official 需 MiniMax Key,skill 需改写模型,openh3 需服务地址',
  },
  {
    key: 'MINIMAXH3_IR_SKILL_MODEL',
    label: 'IR 改写模型 ID(skill 后端)',
    group: 'ComfyUI 与 IR',
    type: 'text',
    description: 'IR 后端选 skill 时必填,须为平台已注册的文本模型 id(如 kimi-k3)',
  },
  {
    key: 'MINIMAXH3_IR_OPENH3_URL',
    label: 'IR OpenH3 服务地址(openh3 后端)',
    group: 'ComfyUI 与 IR',
    type: 'url',
    description: 'IR 后端选 openh3 时必填,只填到端口,如 http://1.2.3.4:8080',
  },
  {
    key: 'MINIMAXH3_IR_OPENH3_TOKEN',
    label: 'IR OpenH3 Token(可选)',
    group: 'ComfyUI 与 IR',
    type: 'text',
    description: 'IR 服务需要鉴权时填写,以 Bearer 头透传',
  },
  {
    key: 'MINIMAXH3_IR_OPENH3_MODE',
    label: 'IR OpenH3 写作模式',
    group: 'ComfyUI 与 IR',
    type: 'enum',
    options: ['briefs', 'direct'],
    description: '未填写默认 briefs',
  },
  {
    key: 'MINIMAXH3_IR_OPENH3_EFFORT',
    label: 'IR OpenH3 投入档位',
    group: 'ComfyUI 与 IR',
    type: 'enum',
    options: ['fast', 'standard', 'max'],
    description: '未填写默认 max',
  },
];

/** 白名单键集合(O(1) 判定) */
export const MEMBER_ENV_KEY_SET: ReadonlySet<string> = new Set(
  MEMBER_ENV_KEYS.map((k) => k.key),
);

/** 是否为会员可自备的键 */
export function isMemberEnvKey(key: string): boolean {
  return MEMBER_ENV_KEY_SET.has(key);
}

/** URL 类键(保存时做 http(s) 与私网校验) */
export const MEMBER_ENV_URL_KEYS: ReadonlySet<string> = new Set(
  MEMBER_ENV_KEYS.filter((k) => k.type === 'url').map((k) => k.key),
);

/** 枚举键 → 合法取值 */
export const MEMBER_ENV_ENUM_OPTIONS: ReadonlyMap<string, string[]> = new Map(
  MEMBER_ENV_KEYS.filter((k) => k.type === 'enum').map((k) => [k.key, k.options || []]),
);

/** 单值最大长度(密钥/地址都远小于此) */
export const MEMBER_ENV_VALUE_MAX_LENGTH = 512;
