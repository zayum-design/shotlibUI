/**
 * 中国古代题材配乐守卫（音乐提示词层）
 *
 * 规则：**中国古代的故事一律不使用西方乐器**。
 *
 * 双保险设计：
 * 1. 提示词模板里写明硬规则（让模型本来就不产出西方乐器）
 * 2. 模型不听话时，由本模块在解析阶段**替换/剔除**西方乐器词（兜底），
 *    保证「一律不要西方乐器」这条契约不被模型偶发越界打破。
 *
 * 替换而非删除的原因：删词会留下 "minimal cinematic , sparse , slow 70 BPM"
 * 这种断句残缺的提示词，反而更糟。替换为同功能的中式乐器后语句依然通顺。
 */

/**
 * 古代中国特征词
 *
 * ⚠️ 只收**能唯一指向古代**的词：
 * - 朝代词（唐宋元明清…）
 * - 题材词（古风/武侠/仙侠/修仙/神话/宫斗宅斗…）
 * - 明确典故（聊斋/山海经/封神/西游…）
 *
 * 刻意**不收**「茶馆/客栈/戏台/庙会/节日」这类泛化物象——民国/现代故事里
 * 同样有茶馆、戏台、中秋，收到判定词里会把**民国题材误判成古代**
 * （民国是近代，该走近代语汇：爵士/留声机，而不是五声音阶古装配乐）。
 */
const ANCIENT_CHINA_MARKERS: RegExp[] = [
  // 朝代
  /古代|上古|远古|先秦|春秋|战国|秦朝|西汉|东汉|汉朝|两汉|三国|两晋|晋朝|南北朝|隋朝|唐朝|唐代|盛唐|五代十国|五代|宋朝|宋代|南宋|北宋|辽国|西夏|金国|元朝|元代|明朝|明代|清朝|清代|朝代|清末|明末|唐末|宋末|元末|明初|清初|清末民初|民初/,
  // 题材
  /古风|宫斗|宅斗|武侠|江湖|武林|仙侠|修仙|修真|玄幻仙侠|神话|上古神|传奇话本/,
  // 明确典故（指向特定古代语境）
  /聊斋|山海经|封神|西游|取经|唐僧|孙悟空|盘古|女娲|鬼神|阎王|地府|天庭/,
  // 古代怪谈/闺阁意象（聊斋类故事的强信号：书生·狐狸精·绣楼·媒婆…）
  /书生|秀才|举人|状元|媒婆|绣楼|闺秀|妖狐|狐仙|丑狐|狐妖|精怪|祠堂|棺木|道士|和尚/,
];

/**
 * 明确的「近代/当代中国」标记——命中则**不是**古代题材
 *
 * 民国（1912-1949）属近代，不是古代：它有爵士、留声机、沪剧、评弹，
 * 配乐应走近代语汇，而不是古代五声音阶+古装的路线。
 * 时代标记优先于其它特征词（除非题材本身就是古风/武侠/仙侠这类古装路线）。
 */
const MODERN_CHINA_MARKERS: RegExp[] = [
  /民国|近代|现代|当代|新中国|解放后|改革开放|八十年代|九十年代|千禧|民国风/,
];

/**
 * 判定输入：**故事背景(era) 优先，梗概/概述兜底**
 *
 * 剧本分解后一定会产出「故事背景」(era: 时代名称/年代/国别地域/文化特征/社会背景)，
 * 它是剧本设定的权威来源。判定顺序：
 * 1. era 存在且给出时代方向 → **只按 era 判**（民国=近代，不因梗概里出现"聊斋"就翻成古代）
 * 2. era 缺失或没给方向 → 用剧本类型/风格/梗概推断
 */
export interface AncientChinaContextInput {
  /** 故事背景（era）字段——优先级最高 */
  era?: {
    name?: string;
    year?: string;
    location?: string;
    culture?: string;
    social?: string;
  };
  /** 兜底字段（剧本类型/电影风格/子风格/画风/故事梗概） */
  fallback?: {
    genre?: string;
    agentType?: string;
    subStyle?: string;
    artStyle?: string;
    creationMode?: string;
    summary?: string;
  };
}

/** 把一组字段拼成文本 */
function joinFields(
  parts: Array<string | undefined | null>,
): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * 判断创作语境是否属于「中国古代」题材
 *
 * @param input 故事背景（优先）+ 梗概等（兜底）
 */
export function isAncientChinaContext(
  input: AncientChinaContextInput,
): boolean {
  const eraText = input.era
    ? joinFields([
        input.era.name,
        input.era.year,
        input.era.location,
        input.era.culture,
        input.era.social,
      ])
    : '';
  const fallbackText = input.fallback
    ? joinFields([
        input.fallback.genre,
        input.fallback.agentType,
        input.fallback.subStyle,
        input.fallback.artStyle,
        input.fallback.creationMode,
        input.fallback.summary,
      ])
    : '';

  // 1) 故事背景存在且给了时代方向 → 以它为准（民国=近代；唐朝=古代）
  if (eraText.trim()) {
    if (MODERN_CHINA_MARKERS.some((re) => re.test(eraText))) return false;
    if (ANCIENT_CHINA_MARKERS.some((re) => re.test(eraText))) return true;
    // era 有内容但没给方向线索 → 继续用兜底字段推断
  }

  // 2) 兜底：剧本类型/风格/梗概推断
  if (MODERN_CHINA_MARKERS.some((re) => re.test(fallbackText))) return false;
  return ANCIENT_CHINA_MARKERS.some((re) => re.test(fallbackText));
}

/**
 * 中国传统乐器白名单（命中这些词时，即使包含被禁词根也不替换）
 * 例：`bamboo flute`（竹笛）不应被 `flute` 规则误伤。
 */
const CHINESE_INSTRUMENT_MARKERS =
  /chinese|traditional|oriental|eastern|ancient|guzheng|erhu|dizi|pipa|ruan|sheng|xiao|suona|yangqin|gaohu|shuangqing|biwa|dongxiao|konghou|sanxian|zhongruan|guqin|nanyin|bamboo|pentatonic|zheng|qin|wooden|temple|courtyard|pavilion|bianzhong|guqin|zhuxuan/i;

/**
 * 西方乐器 → 同功能中式乐器（替换表，长词优先）
 * 空格与空间词一并处理：西方空间 → 中式空间。
 */
const WESTERN_REPLACEMENTS: Record<string, string> = {
  // 键盘
  'grand piano': 'guzheng',
  'upright piano': 'guzheng',
  'electric piano': 'yangqin',
  'jazz piano': 'guzheng',
  'prepared piano': 'guzheng',
  'soft piano': 'guzheng',
  'felt piano': 'guzheng',
  'honky tonk piano': 'yangqin',
  wurlitzer: 'yangqin',
  rhodes: 'yangqin',
  piano: 'guzheng',
  celesta: 'guzheng',
  harpsichord: 'konghou',
  clavinet: 'sheng',
  'pipe organ': 'sheng',
  organ: 'sheng',
  accordion: 'sanxian',
  // 电子
  synthesizer: 'erhu',
  'analog synth': 'erhu',
  'synth pads': 'erhu',
  synth: 'erhu',
  moog: 'erhu',
  '808': 'tanggu',
  'drum machine': 'chinese frame drum',
  'electronic drums': 'chinese frame drum',
  // 弦乐
  'electric guitar': 'pipa',
  'acoustic guitar': 'pipa',
  'bass guitar': 'sanxian',
  guitar: 'pipa',
  violin: 'erhu',
  viola: 'zhongruan',
  cello: 'erhu',
  'double bass': 'gaohu',
  'upright bass': 'gaohu',
  contrabass: 'gaohu',
  'string section': 'erhu and pipa ensemble',
  'orchestral strings': 'erhu and pipa ensemble',
  orchestra: 'traditional chinese ensemble',
  orchestral: 'traditional chinese',
  strings: 'erhu and pipa',
  harp: 'konghou',
  sitar: 'pipa',
  banjo: 'sanxian',
  mandolin: 'ruan',
  fiddle: 'erhu',
  // 管乐
  trumpet: 'dizi',
  trombone: 'suona',
  tuba: 'suona',
  'french horn': 'suona',
  saxophone: 'suona',
  sax: 'suona',
  clarinet: 'dizi',
  oboe: 'xiao',
  bassoon: 'xiao',
  flute: 'dizi',
  // 打击
  'drum kit': 'chinese frame drum',
  'drum set': 'chinese frame drum',
  'brushed kit': 'chinese frame drum',
  'brushed snare': 'chinese frame drum',
  'jazz kit': 'chinese frame drum',
  'rock drums': 'chinese frame drum',
  'acoustic drums': 'chinese frame drum',
  'live drums': 'chinese frame drum',
  timpani: 'tanggu',
  'concert drums': 'tanggu',
// 空间（西方 → 中式）
  'concert hall': 'traditional wooden hall',
  'symphony hall': 'traditional wooden hall',
  'recital hall': 'traditional wooden hall',
  'concert reverb': 'room tone',
  'hall reverb': 'room tone',
  ballroom: 'courtyard',
  cathedral: 'temple hall',
  church: 'temple hall',
  parlor: 'wooden chamber',
  'club room': 'courtyard',
  'tight hall': 'wooden chamber',
  'wide hall': 'traditional wooden hall',
  'wide lobby': 'courtyard',
  'cavernous reverb': 'stone chamber echo',
  'cavernous stairwell': 'stone stairwell echo',
  'cavernous': 'stone chamber',
  auditorium: 'room tone',
  hall: 'wooden hall',
  studio: 'wooden chamber',
};

/**
 * 纯西方风格词（无法用中式乐器替代，直接剔除）
 */
const WESTERN_STYLE_TERMS: string[] = [
  'orchestral pop',
  'orchestral cinematic',
  'marching band',
  'brass band',
  'big band',
  'hip hop',
  'hiphop',
  'breakbeat',
  'drum and bass',
  'house beat',
  'lo-fi',
  'lofi',
  'edm',
  'techno',
  'trance',
  'trap',
  'jazz',
  'swing',
  'swinging',
  'stride',
  'bebop',
  'blues',
  'bluegrass',
  'funk',
  'soul',
  'motown',
  'disco',
  'rock',
  'metal',
  'punk',
  'reggae',
  'latin',
  'salsa',
  'mambo',
  'flamenco',
  'tango',
];

/**
 * 音乐会语汇 → 影视配乐语汇（**全题材生效**）
 *
 * 影视配乐（film score / underscore）是贴在画面底下的，不是给听众演奏的独立乐曲：
 * symphony / concert / anthem / fanfare 这类音乐会语汇会让音乐听起来像"音乐厅作品"，
 * 而不是剧集配乐，故一律替换/剔除。
 */
const CONCERT_HALL_REPLACEMENTS: Record<string, string> = {
  'symphony orchestra': 'cinematic ensemble',
  'symphonic orchestra': 'cinematic ensemble',
  'symphony hall': 'cinematic mix',
  'concert hall': 'cinematic mix',
  'recital hall': 'intimate underscore mix',
  'symphony': 'cinematic',
  'symphonic': 'cinematic',
  'chamber music': 'intimate underscore',
  'chamber orchestra': 'intimate underscore ensemble',
  'grand theme': 'thematic motif',
  'anthem': 'broad thematic statement',
  fanfare: 'orchestral brass hit',
  'marching band': 'steady pulse',
  'brass band': 'tight brass hits',
  'big band': 'tight ensemble',
  'concert': '',
  'recital': '',
  overture: '',
  gala: '',
  'concert ending': 'scene tail-out',
  'concert climax': 'dramatic peak',
};

/**
 * 全题材清洗：把音乐会语汇换成影视配乐语汇
 * @param text 原始提示词
 */
export function sanitizeConcertHallLanguage(text: string): {
  cleaned: string;
  replaced: string[];
  removed: string[];
} {
  if (!text) return { cleaned: text, replaced: [], removed: [] };
  let cleaned = text;
  const replaced: string[] = [];
  const removed: string[] = [];

  const entries = Object.entries(CONCERT_HALL_REPLACEMENTS).sort(
    (a, b) => b[0].length - a[0].length,
  );
  for (const [term, replacement] of entries) {
    const re = new RegExp(`(^|[^a-zA-Z])${escapeRegExp(term)}([^a-zA-Z]|$)`, 'gi');
    cleaned = cleaned.replace(re, (match, pre, post) => {
      const idx = cleaned.indexOf(match);
      const before = cleaned.slice(Math.max(0, idx - 40), idx);
      if (CHINESE_INSTRUMENT_MARKERS.test(before)) return match;
      if (replacement) {
        replaced.push(term);
        return `${pre}${replacement}${post === ',' ? ',' : post === ' ' ? ' ' : ''}`;
      }
      removed.push(term);
      return `${pre}${post === ',' ? ',' : post === ' ' ? ' ' : ''}`;
    });
  }

  cleaned = cleaned
    .replace(/,\s*,/g, ',')
    .replace(/,\s*(and|with|,)\s*$/gi, '')
    .replace(/^\s*(and|with)\s+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*\./g, '.')
    .trim();

  return { cleaned, replaced: Array.from(new Set(replaced)), removed: Array.from(new Set(removed)) };
}

/**
 * 中国古代题材清洗：把西方乐器/风格词替换或剔除
 * @param text 原始提示词
 */
export function sanitizeAncientPrompt(text: string): {
  cleaned: string;
  removed: string[];
  replaced: string[];
} {
  if (!text) return { cleaned: text, removed: [], replaced: [] };
  let cleaned = text;
  const removed: string[] = [];
  const replaced: string[] = [];

  // 1) 乐器/空间词 → 中式替换
  const replacementEntries = Object.entries(WESTERN_REPLACEMENTS).sort(
    (a, b) => b[0].length - a[0].length,
  );
  for (const [term, replacement] of replacementEntries) {
    const re = new RegExp(`(^|[^a-zA-Z])${escapeRegExp(term)}([^a-zA-Z]|$)`, 'gi');
    cleaned = cleaned.replace(re, (match, pre, post, offset: number) => {
      const before = cleaned.slice(Math.max(0, offset - 40), offset);
      // 命中位置前 40 字符内若有中国传统乐器/空间标记（如 bamboo flute、wooden hall）则保留
      if (CHINESE_INSTRUMENT_MARKERS.test(before)) return match;
      replaced.push(term);
      return `${pre}${replacement}${post === ',' ? ',' : post === ' ' ? ' ' : ''}`;
    });
  }

  // 2) 纯西方风格词 → 剔除
  for (const term of WESTERN_STYLE_TERMS) {
    const re = new RegExp(`(^|[^a-zA-Z])${escapeRegExp(term)}([^a-zA-Z]|$)`, 'gi');
    cleaned = cleaned.replace(re, (match, pre, post, offset: number) => {
      const before = cleaned.slice(Math.max(0, offset - 40), offset);
      if (CHINESE_INSTRUMENT_MARKERS.test(before)) return match;
      removed.push(term);
      return `${pre}${post === ',' ? ',' : post === ' ' ? ' ' : ''}`;
    });
  }

  // 3) 清理清洗后残留的悬空连接词与多余逗号
  cleaned = cleaned
    .replace(/,\s*,/g, ',')
    .replace(/,\s*(and|with|,)\s*$/gi, '')
    .replace(/^\s*(and|with)\s+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*\./g, '.')
    .trim();

  return {
    cleaned,
    removed: Array.from(new Set(removed)),
    replaced: Array.from(new Set(replaced)),
  };
}

/**
 * 检测文本里是否仍残留西方乐器/风格词
 * （替换表与风格表都覆盖不到的新词，需要整条替换为兜底提示词）
 */
export function containsWesternTerms(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  for (const term of Object.keys(WESTERN_REPLACEMENTS)) {
    const re = new RegExp(`(^|[^a-zA-z])${escapeRegExp(term)}([^a-zA-Z]|$)`, 'i');
    const m = lower.match(re);
    if (m) {
      // 白名单保护：中式乐器/空间词命中则不算
      const offset = m.index ?? 0;
      const before = lower.slice(Math.max(0, offset - 40), offset);
      if (!CHINESE_INSTRUMENT_MARKERS.test(before)) return true;
    }
  }
  for (const term of WESTERN_STYLE_TERMS) {
    if (new RegExp(`(^|[^a-zA-z])${escapeRegExp(term)}([^a-zA-Z]|$)`, 'i').test(lower)) {
      return true;
    }
  }
  return false;
}

/** 转义正则特殊字符 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
