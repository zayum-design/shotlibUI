/**
 * 中国古代题材判定（前端侧，与后端 `music-style-guard.ts` 同一口径）
 *
 * 用途：弹窗里提示「已启用中国古代配乐约束（禁用西方乐器）」，
 * 让用户在生成前就知道这条硬规则生效中。
 *
 * 判定优先级：**故事背景(era) 优先，梗概/概述兜底**
 * - 剧本分解后一定产出「故事背景」，它是剧本设定的权威来源；
 * - era 给出时代方向时只按 era 判（民国=近代；唐朝=古代）；
 * - era 缺失或没给方向时，才用剧本类型/风格/梗概推断。
 *
 * ⚠️ 只收**能唯一指向古代**的词（朝代/题材/明确典故/古代怪谈意象），
 * 不收「茶馆/客栈/戏台/节日」这类泛化物象——民国/现代故事里同样有。
 */

/** 古代中国特征词（朝代 / 题材 / 明确典故 / 古代怪谈意象） */
const ANCIENT_CHINA_PATTERNS: RegExp[] = [
  /古代|上古|远古|先秦|春秋|战国|秦朝|西汉|东汉|汉朝|两汉|三国|两晋|晋朝|南北朝|隋朝|唐朝|唐代|盛唐|五代十国|五代|宋朝|宋代|南宋|北宋|辽国|西夏|金国|元朝|元代|明朝|明代|清朝|清代|朝代|清末|明末|唐末|宋末|元末|明初|清初|清末民初|民初/,
  /古风|宫斗|宅斗|武侠|江湖|武林|仙侠|修仙|修真|玄幻仙侠|神话|上古神|传奇话本/,
  /聊斋|山海经|封神|西游|取经|唐僧|孙悟空|盘古|女娲|鬼神|阎王|地府|天庭/,
  /书生|秀才|举人|状元|媒婆|绣楼|闺秀|妖狐|狐仙|丑狐|狐妖|精怪|祠堂|棺木|道士|和尚/,
];

/** 明确的「近代/当代中国」标记——命中则不是古代题材 */
const MODERN_CHINA_PATTERNS: RegExp[] = [
  /民国|近代|现代|当代|新中国|解放后|改革开放|八十年代|九十年代|千禧|民国风/,
];

/** 故事背景（era）字段——判定优先级最高 */
export interface MusicEraInfo {
  name?: string;
  year?: string;
  location?: string;
  culture?: string;
  social?: string;
}

/** 判定输入 */
export interface AncientChinaContextInput {
  /** 故事背景（era） */
  era?: MusicEraInfo;
  /** 兜底字段（剧本类型/风格/梗概） */
  fallback?: {
    genre?: string;
    agentType?: string;
    subStyle?: string;
    artStyle?: string;
    creationMode?: string;
    summary?: string;
  };
}

const join = (parts: Array<string | undefined | null>): string =>
  parts.filter(Boolean).join(' ');

/**
 * 判断创作语境是否属于中国古代题材
 * @param input 故事背景（优先）+ 梗概等（兜底）
 */
export function isAncientChinaContext(
  input: AncientChinaContextInput,
): boolean {
  const eraText = input.era
    ? join([
        input.era.name,
        input.era.year,
        input.era.location,
        input.era.culture,
        input.era.social,
      ])
    : '';
  const fallbackText = input.fallback
    ? join([
        input.fallback.genre,
        input.fallback.agentType,
        input.fallback.subStyle,
        input.fallback.artStyle,
        input.fallback.creationMode,
        input.fallback.summary,
      ])
    : '';

  // 1) 故事背景给出时代方向 → 以它为准
  if (eraText.trim()) {
    if (MODERN_CHINA_PATTERNS.some((re) => re.test(eraText))) return false;
    if (ANCIENT_CHINA_PATTERNS.some((re) => re.test(eraText))) return true;
  }

  // 2) 兜底：剧本类型/风格/梗概推断
  if (MODERN_CHINA_PATTERNS.some((re) => re.test(fallbackText))) return false;
  return ANCIENT_CHINA_PATTERNS.some((re) => re.test(fallbackText));
}
