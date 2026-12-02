/**
 * 主体清单与前置提示词(公共纯函数层)
 *
 * 职责:把「本片段用到的角色/场景/道具」抽成一份**主体清单**,并把「主体描述 + 参考图绑定」
 * 渲染成一段**前置提示词**(放在分镜正文之前)。
 *
 * 设计要点(改动前必读):
 * 1. **参考图的收集顺序与数组内容不在本模块决定** —— 本模块只消费采集期登记的绑定,
 *    因此 `referenceImages` 数组与改造前逐字一致(seedance 的 asset:// 链路、H3 的
 *    `<Picture N>` 编号、IR 缓存 images_sig 全部不受影响)。
 * 2. **绑定用「主体级语义键」**(`char:{id}:face` / `char:{id}:portrait` / `scene:{id}:img`
 *    / `prop:{id}:img` / `char:{id}:voice`),不含资产实例 —— 形象照换了、图被删,key 都不变,
 *    渲染时按当前绑定解析出新的编号,已保存的前置提示词文本不用改、指向自动跟上。
 * 3. **前缀文本里的图号用 `{{ref:key}}` 占位符承载**(落库形态),渲染时才换成 `[图N]`。
 *    用户在编辑框里看到/编辑的是 `[图N]` 形态,保存时按「弹窗打开那一刻」的编号快照换成占位符。
 * 4. **行首格式是后端契约**:MiniMax H3 IR 靠 `^\s*[-—–*·]?\s*([一-龥]{2,5})[（(](?:男|女)[)）]`
 *    识别角色行,并按「同一行内 `[图N]` 前后 60 字」判别该图是面部图还是装束图
 *    (backend/.../comfyui/openh3/openh3-client.ts:530)。因此:
 *    - 角色行首的括号里**只能有「男/女」**,年龄等其它信息一律放行身;
 *    - 面部/装束的规范短句必须紧邻各自的 `[图N]`(否则会被判成语义不明 → 锁脸变弱)。
 * 5. **编号空间**:前缀与正文共用同一个编号空间(图片 1 起、音频 1 起,各自独立)。
 *    前缀统一写 `[图N]`/`[音频N]`;正文里的分镜附件沿用现状的 `[图片N]`。
 *    后端 `/\[图片?(\d+)\]/g` 两种形态都认(→ `<Picture N>`)。
 *
 * 本模块是纯函数、无副作用、不含任何厂商标识(厂商差异留在 providers/<vendor>/)。
 */
import type { Character, Scene, Prop, EpisodeSubjectSpec } from '@/shared/types/index';
import { stripAgeStageSuffix } from '@/shared/utils/characterTokenUtils';

/* ============================ 类型 ============================ */

/**
 * 主体类型 —— **同时是主体 key 的前缀**。
 * key 统一为 `${kind}:${id}`(char:c1 / scene:s5 / prop:p2),
 * 由 subjectKey() 单一构造 —— 采集期与清单侧必须用同一个函数,
 * 否则两边 key 对不上 → 绑定全丢(2026-11-11 实测:角色显示"无图")。
 */
export type SubjectKind = 'char' | 'scene' | 'prop';

/** 构造主体 key(全局唯一定义) */
export function subjectKey(kind: SubjectKind, id: string): string {
  return `${kind}:${id}`;
}

/** 参考媒体的用途角色 */
export type RefRole =
  | 'face' // 角色面部参考图(头像 / 同年龄变体头像)
  | 'portrait' // 角色形象照(装束参考)
  | 'costume' // 角色多视图(形象照缺失时的装束兜底)
  | 'scene' // 场景图
  | 'prop' // 道具图
  | 'voice' // 角色音色音频
  | 'attachment'; // 分镜附件(非主体,图号留在正文)

/** 采集期登记的一条参考媒体(尚未归组到主体) */
export interface RawRefBinding {
  /** 稳定键:char:{id}:face / char:{id}:portrait / char:{id}:voice / scene:{id}:img / prop:{id}:img */
  key: string;
  /** 原始 URL —— 展示用。合规模型下 submitUrl 已是 asset://assetId,不能用它渲染缩略图 */
  displayUrl: string;
  /** 实际提交用的 URL(合规模型下可能是 asset://assetId) */
  submitUrl: string;
  kind: 'image' | 'audio';
  role: RefRole;
  /** 归属主体 id(characterId / sceneId / propId);分镜附件等无归属时为空 */
  ownerId?: string;
  ownerKind?: SubjectKind;
  /** 归属主体 key(char:{id} / scene:{id} / prop:{id});无归属时为空串 */
  subjectKey: string;
  /** 1 起编号,与提交数组下标一致 */
  num: number;
  /**
   * 设定图标记（2026-11-27）：该图是「头像+四格表情+三视图」新版式设定图，
   * 一张图同时承载面部(左侧大头像)/表情(左侧四宫格)/装束(右侧三视图)三种参考语义，
   * 且该角色**不再单独提交头像**。前置提示词按设定图形态渲染（见 renderSubjectPrefix）。
   * 数据来源见 utils/characterSheet.ts（开关 + sheetAssetId===assetId 判定）。
   */
  sheet?: boolean;
}

/** 归组后的绑定(与 RawRefBinding 同构 —— subjectKey 在采集期就已知) */
export type RefBinding = RawRefBinding;

/** 一个主体(角色 / 场景 / 道具) */
export interface SubjectEntry {
  /** 主体 key:char:{id} / scene:{id} / prop:{id} */
  key: string;
  kind: SubjectKind;
  id: string;
  name: string;
  /** 性别标签(男 / 女);空串表示角色清单没写性别 */
  gender?: string;
  /** 年龄文本(来自 Character.age);为空表示未写 */
  age?: string;
  /** 主体名(场景/道具同名时用于区分,渲染时用 name) */
  refs: RefBinding[];
  /**
   * 是否「清单外临时角色」(LLM 自造、剧本分解没抽进角色清单)
   * —— 这类角色没有头像/形象照,画面形象无法锁定,需提示用户回剧本分解补上。
   */
  isTemp?: boolean;
}

/**
 * 主体清单构建入参
 *
 * 主体**成员与顺序**由 IR 产出的 `specs` 决定(权威);
 * 参考图绑定来自采集期登记的 `bindings`(编号与提交数组一致)。
 */
export interface SubjectManifestInput {
  characters: Character[];
  scenes: Scene[];
  props: Prop[];
  /** IR 产出的主体清单(权威;缺省时由调用方按分镜文本兜底反解) */
  specs: EpisodeSubjectSpec[];
  /** 采集期登记的全部绑定 */
  bindings: RawRefBinding[];
}

/* ============================ 规范短句常量 ============================ */

/** 面部锁定短句(特征词:面部 / 五官 / 长相) */
export const FACE_CLAUSE = '专属面部五官长相全程锁定完美复刻';
/** 装束锁定短句(特征词:穿搭 / 造型 / 装束) */
export const COSTUME_CLAUSE = '穿衣穿搭造型、装束样式严格遵守';
/** 发型锁定短句(特征词:发型) */
export const HAIR_CLAUSE = '角色发型完全参考';

/** 面部语义特征词(全部取自 FACE_CLAUSE,不是新词表 —— 避免与后端词表漂移) */
const FACE_ANCHORS = ['面部', '五官', '长相'];
/** 装束语义特征词(全部取自 COSTUME_CLAUSE / HAIR_CLAUSE) */
const COSTUME_ANCHORS = ['穿搭', '造型', '装束', '发型'];

/* ============================ 设定图（avatar_expressions）区域短句 ============================ */
/**
 * 新版式设定图的角色行区域指引。**必须沿用 FACE_CLAUSE / COSTUME_CLAUSE / HAIR_CLAUSE 原句**
 * ——后端 H3 IR（extractOpenH3CharacterPictureRoles）按引用点前后 60 字窗口里的
 * 面部/装束语义特征词判别每张图的分工，换了措辞会让设定图被判成「语义不明」锁脸变弱。
 * 已按该窗口规则逐引用点核过：面部引用 → faces；表情/穿着/发型引用 → outfits
 * （同一张图同时进 faces 与 outfits 两桶，binding block 输出「面部/五官=<Picture N>; 服装/造型/发型=<Picture N>」）。
 */
/** 面部引用区域：该图左侧上方的大头像 */
export const SHEET_FACE_REGION = '（取该图左侧上方的大头像）';
/** 表情引用短句 + 区域：左侧下方四宫格中与剧情情绪对应的一格 */
export const SHEET_EXPRESSION_CLAUSE = '角色表情参考';
export const SHEET_EXPRESSION_REGION = '左侧下方四宫格中与剧情情绪对应的一格';
/** 装束引用区域：该图右侧三个全身视图 */
export const SHEET_COSTUME_REGION = '右侧三个全身视图';

/* ============================ 主体清单 ============================ */

/** 性别标签:与改造前的 refBlockLines / formatter prefixLines 口径完全一致 */
export function subjectGenderLabel(gender?: string): string {
  if (!gender) return '';
  if (gender.includes('女')) return '女';
  if (gender.includes('男')) return '男';
  return '';
}

/** 年龄文本:统一成「28岁」形态;无年龄返回空串 */
export function subjectAgeText(age?: string | number): string {
  if (age === undefined || age === null) return '';
  const raw = String(age).trim();
  if (!raw) return '';
  if (/^\d+$/.test(raw)) return `${raw}岁`;
  return raw;
}

/**
 * 由采集期登记的绑定 + 用到的主体 id 组装主体清单。
 *
 * 不做二次扫描 —— 「谁被用到了」由 buildUniversalReferenceRequest 既有扫描循环顺带记录,
 * 这里只做归组,避免两套扫描逻辑漂移。
 *
 * 顺序:角色 → 场景 → 道具;组内按「首次出现顺序」(usedXxxIds 的顺序)。
 */
export function buildSubjectManifest(input: SubjectManifestInput): SubjectEntry[] {
  const { characters, scenes, props, specs, bindings } = input;

  // 绑定按 key 归组到主体
  const refsBySubjectKey = new Map<string, RefBinding[]>();
  for (const b of bindings) {
    if (!b.subjectKey) continue; // 分镜附件等无归属 → 不进主体清单
    const list = refsBySubjectKey.get(b.subjectKey);
    if (list) list.push(b);
    else refsBySubjectKey.set(b.subjectKey, [b]);
  }

  const entries: SubjectEntry[] = [];

  // 主体成员与顺序 = IR 产出的主体清单
  for (const spec of specs) {
    if (spec.kind === 'char') {
      // 名字解析带**基名兜底**：IR 可能给清单里没有年龄阶段的角色擅自加「-青年」等后缀
      // （实测：清单里是「村妇甲」，IR 写成「村妇甲-青年」）→ 精确匹配失败会让该角色
      // 拿不到头像/形象照 → 参考图不提交。
      const char =
        characters.find((c) => c.id === spec.id) ||
        characters.find((c) => c.name === spec.name) ||
        characters.find((c) => stripAgeStageSuffix(c.name) === stripAgeStageSuffix(spec.name));
      // 清单外临时角色没有 id → 用名字做 key(仍能进清单、面板显示「无图」)
      const id = char?.id || spec.id || spec.name;
      entries.push({
        key: subjectKey('char', id),
        kind: 'char',
        id,
        name: char?.name || spec.name,
        gender: subjectGenderLabel(char?.gender),
        // 年龄以 IR 的令牌为准(它按剧情状态选了形象照),清单年龄兜底
        age: spec.age || subjectAgeText(char?.age),
        refs: refsBySubjectKey.get(subjectKey('char', id)) || [],
        // 角色清单里找不到(名字也匹配不上)→ 清单外临时角色:没有参考图
        isTemp: !char,
      });
      continue;
    }
    if (spec.kind === 'scene') {
      const scene = scenes.find((s) => s.id === spec.id) || scenes.find((s) => s.name === spec.name);
      const id = scene?.id || spec.id;
      entries.push({
        key: subjectKey('scene', id),
        kind: 'scene',
        id,
        name: scene?.name || spec.name,
        refs: refsBySubjectKey.get(subjectKey('scene', id)) || [],
      });
      continue;
    }
    const prop = props.find((p) => p.id === spec.id) || props.find((p) => p.name === spec.name);
    const id = prop?.id || spec.id;
    entries.push({
      key: subjectKey('prop', id),
      kind: 'prop',
      id,
      name: prop?.name || spec.name,
      refs: refsBySubjectKey.get(subjectKey('prop', id)) || [],
    });
  }

  return entries;
}

/* ============================ 前置提示词渲染 ============================ */

/** 取主体某用途的绑定（refs 缺失时按空处理,不让调用方抛错） */
function pickRef(subject: SubjectEntry, role: RefRole): RefBinding | undefined {
  return (subject.refs || []).find((r) => r.role === role);
}

/**
 * 渲染前置提示词(主体清单 → 文本)。
 *
 * 行格式**逐字复刻**改造前的「参考锁定块」(seedance formatter 的 prefixLines 与
 * workflowStore.episode.utils.ts 的 refBlockLines 本就同构),差异只有两处:
 * 1. 角色行身多一段年龄(改造前年龄在分镜正文里,见 updates 里的说明);
 * 2. 新增道具行(改造前道具的图号引用在分镜正文里)。
 *
 * 行首括号里只有「男/女」——后端 OPENH3_CHARACTER_LINE_RE 的硬要求,年龄放行身。
 *
 * characters / props 用于取「角色音色描述」与「道具简介」——主体清单本身不携带这两段自由文本。
 */
export function renderSubjectPrefix(
  subjects: SubjectEntry[],
  characters: Character[],
  props: Prop[],
): string {
  const charById = new Map(characters.map((c) => [c.id, c]));
  const propById = new Map(props.map((p) => [p.id, p]));
  const lines: string[] = [];

  for (const subject of subjects) {
    if (subject.kind === 'char') {
      const face = pickRef(subject, 'face');
      const portrait = pickRef(subject, 'portrait');
      const costume = pickRef(subject, 'costume');
      const voice = pickRef(subject, 'voice');
      const parts: string[] = [];

      // 年龄(行身,不能进行首括号)
      if (subject.age) parts.push(subject.age);

      // ── 设定图形态（2026-11-27）：一张图同时承载面部/表情/装束/发型 ──
      // 该角色未提交头像（装配层免交），全部引用点指向同一张设定图的不同区域。
      const sheet = (portrait?.sheet && portrait) || (costume?.sheet && costume) || undefined;
      if (sheet) {
        const n = sheet.num;
        parts.push(`${FACE_CLAUSE} [图${n}]${SHEET_FACE_REGION}，绝对不能改动`);
        parts.push(`${SHEET_EXPRESSION_CLAUSE} [图${n}]${SHEET_EXPRESSION_REGION}`);
        parts.push(`${COSTUME_CLAUSE} [图${n}]${SHEET_COSTUME_REGION}`);
        parts.push(`${HAIR_CLAUSE} [图${n}]，全程保持一致不得改动`);
      } else {
        if (face) parts.push(`${FACE_CLAUSE} [图${face.num}]，绝对不能改动`);
        if (portrait) {
          parts.push(`${COSTUME_CLAUSE} [图${portrait.num}]`);
          parts.push(`${HAIR_CLAUSE} [图${portrait.num}]，全程保持一致不得改动`);
        } else if (costume) {
          parts.push(`${COSTUME_CLAUSE} [图${costume.num}]`);
        }
      }
      if (voice) parts.push(`发音音色必须严格参考 [音频${voice.num}]`);

      const char = charById.get(subject.id);
      if (char?.voicePrompt) parts.push(char.voicePrompt.replace(/。+\s*$/, ''));

      if (parts.length === 0) continue; // 与改造前一致:没有任何绑定的角色不产生锁定行
      let line = `- ${subject.name}`;
      if (subject.gender) line += `（${subject.gender}）`;
      line += '：';
      lines.push(line + parts.join('；') + '。');
      continue;
    }

    if (subject.kind === 'scene') {
      const img = pickRef(subject, 'scene');
      if (!img) continue; // 无图场景不产生悬空引用(与改造前一致)
      lines.push(
        `- 场景：参考 [图${img.num}]（${subject.name}），图片仅做风格参考，实际场景要按剧情描述和需要进行调整`,
      );
      continue;
    }

    // 道具
    const img = pickRef(subject, 'prop');
    if (!img) continue;
    const prop = propById.get(subject.id);
    const desc = (prop?.description || '').trim();
    lines.push(`- 道具：参考 [图${img.num}]（${subject.name}）${desc ? `，${desc}` : ''}`);
  }

  return lines.join('\n');
}

/* ============================ 前置提示词 <-> 占位符模板 ============================ */

/** 占位符形态:{{ref:key}} */
const REF_PLACEHOLDER_RE = /\{\{ref:([^}]+)\}\}/g;
/** 用户可见的图号形态:[图4] / [图片4] */
const IMAGE_NUM_RE = /\[图片?(\d+)\]/g;
/** 用户可见的音频号形态:[音频2] */
const AUDIO_NUM_RE = /\[音频(\d+)\]/g;

/** 编号 → 稳定 key 的映射(图与音频各自独立编号) */
export interface PrefixNumberMap {
  image: Map<number, string>;
  audio: Map<number, string>;
}

/** 由绑定列表生成「编号 → key」映射 */
export function buildPrefixNumberMap(bindings: RawRefBinding[]): PrefixNumberMap {
  const image = new Map<number, string>();
  const audio = new Map<number, string>();
  for (const b of bindings) {
    if (b.kind === 'audio') audio.set(b.num, b.key);
    else image.set(b.num, b.key);
  }
  return { image, audio };
}

/** 保存时的净化结果 */
export interface PrefixSaveResult {
  /** 落库的模板文本(占位符形态) */
  template: string;
  /** 剔除的裸编号(不在快照内 → 无法解析,剔除避免误导模型) */
  droppedNumbers: number[];
}

/**
 * 护栏 C:剔除花括号段落。
 *
 * H3 的 extractOpenH3Dialogue(backend/.../openh3/openh3-client.ts:118)把 `{…}` 当**台词**
 * 抽走并做逐字校验 —— 用户在前置提示词里写 `{备注}` 会被当成台词(IR 拒稿或把它念出来)。
 * 参数占位符({ratio_16x9} 这类)同样剔掉:宁可少信息,也不能被当成台词。
 */
export function sanitizePrefixText(text: string): { text: string; droppedBraces: number } {
  if (!text) return { text: text || '', droppedBraces: 0 };
  let dropped = 0;
  const out = text.replace(/\{[^{}]*\}/g, () => {
    dropped += 1;
    return '';
  });
  return { text: out, droppedBraces: dropped };
}

/**
 * 保存时:用户编辑后的文本 → 占位符模板。
 *
 * - `[图N]`/`[图片N]` → `{{ref:key}}`(key 来自**弹窗打开那一刻**的编号快照);
 * - 快照里没有的编号 → **剔除并记录**(绝不静默错绑:把 [图9] 认成另一个主体的脸);
 * - `[音频N]` 同理。
 */
export function prefixTextToTemplate(text: string, numMap: PrefixNumberMap): PrefixSaveResult {
  const droppedNumbers: number[] = [];

  const convertImage = (_m: string, numStr: string) => {
    const num = parseInt(numStr, 10);
    const key = numMap.image.get(num);
    if (!key) {
      droppedNumbers.push(num);
      return '';
    }
    return `{{ref:${key}}}`;
  };
  const convertAudio = (_m: string, numStr: string) => {
    const num = parseInt(numStr, 10);
    const key = numMap.audio.get(num);
    if (!key) {
      droppedNumbers.push(num);
      return '';
    }
    return `{{ref:${key}}}`;
  };

  let template = (text || '').replace(IMAGE_NUM_RE, convertImage).replace(AUDIO_NUM_RE, convertAudio);

  // 剔除替换后残留的空括号 / 残尾标点(例如把 [图9] 剔掉后留下的「专属…[]」)
  template = template
    .replace(/[，,、]\s*(?=[，,。、）)\s]|$)/g, '')
    .replace(/（\s*[，,、]*\s*）/g, '')
    .replace(/[，,、]{2,}/g, '，')
    .replace(/[，,、]\s*）/g, '）');

  return { template, droppedNumbers: Array.from(new Set(droppedNumbers)) };
}

/**
 * 设定图回退（2026-11-27）：用户手改过的前置提示词（旧形态落库）里存有 `{{ref:char:x:face}}`，
 * 该角色的形象照换成设定图后头像不再单独提交 ⇒ face key 失效。此时回指该角色的设定图绑定
 * （面部语义仍成立——设定图左侧上方的大头像就是面部参考），避免「面部锁定」句丢掉图号。
 */
function fallbackSheetFaceBinding(
  key: string,
  bindings: RawRefBinding[],
): RawRefBinding | undefined {
  const m = key.match(/^char:(.+):face$/);
  if (!m) return undefined;
  return bindings.find(
    (b) =>
      !!b.sheet &&
      b.kind === 'image' &&
      (b.key === `char:${m[1]}:portrait` || b.key === `char:${m[1]}:costume`),
  );
}

/**
 * 渲染时:占位符模板 → 文本(把 `{{ref:key}}` 换成 `[图N]` / `[音频N]`)。
 *
 * key 已失效(资产被删/主体消失)→ 占位符直接去掉(该图也没被提交,不留悬空引用)。
 * face key 失效但该角色有设定图 → 回指设定图（见 fallbackSheetFaceBinding）。
 */
export function prefixTemplateToText(
  template: string,
  bindings: RawRefBinding[],
): { text: string; missingKeys: string[] } {
  if (!template) return { text: '', missingKeys: [] };
  const byKey = new Map(bindings.map((b) => [b.key, b]));
  const missingKeys: string[] = [];

  const text = template.replace(REF_PLACEHOLDER_RE, (_m: string, key: string) => {
    const binding = byKey.get(key) || fallbackSheetFaceBinding(key, bindings);
    if (!binding) {
      missingKeys.push(key);
      return '';
    }
    return binding.kind === 'audio' ? `[音频${binding.num}]` : `[图${binding.num}]`;
  });

  return {
    text: text
      .replace(/[，,、]\s*(?=[，,。、）)\s]|$)/g, '')
      .replace(/（\s*[，,、]*\s*）/g, '')
      .replace(/[，,、]{2,}/g, '，')
      .replace(/[，,、]\s*）/g, '）'),
    missingKeys: Array.from(new Set(missingKeys)),
  };
}

/* ============================ 护栏 B:结构自愈 ============================ */

/** 修复结果 */
export interface PrefixRepairResult {
  text: string;
  /** 修复项说明(给用户看) */
  repairs: string[];
}

/** 角色行首(与后端 OPENH3_CHARACTER_LINE_RE 同构,名字 2-5 汉字) */
const CHARACTER_LINE_HEAD_RE = /^\s*[-—–*·]?\s*([一-龥]{2,5})[（(](?:男|女)[)）]/;

/**
 * 护栏 B:用户编辑后的文本 → 结构自愈。
 *
 * 修两件事:
 * 1. 角色行首被破坏(丢了性别标记/换了破折号)→ 补回 `- 名字(性别):`;
 * 2. 面部图 / 装束图丢了规范短句 → 在对应 `[图N]` 前补回。
 *    (判据与后端一致:同一行内、该引用点与上一个引用点之间的文字里有没有语义特征词)
 *
 * 短句与特征词全部取自本模块自己的常量(FACE_CLAUSE / COSTUME_CLAUSE / HAIR_CLAUSE),
 * **不新增词表** —— 避免与后端词表漂移(仓库里已吃过一次前后端信号词表分叉的亏)。
 */
export function repairSubjectPrefix(
  text: string,
  subjects: SubjectEntry[],
  bindings: RawRefBinding[],
): PrefixRepairResult {
  if (!text) return { text: text || '', repairs: [] };
  const repairs: string[] = [];
  const byKey = new Map(bindings.map((b) => [b.key, b]));

  const lines = text.split('\n');
  const outLines = lines.map((line) => {
    // 找这一行归属的主体:行内出现的占位符所属的主体
    const keysInLine = [...line.matchAll(REF_PLACEHOLDER_RE)].map((m) => m[1]);
    if (keysInLine.length === 0) return line;
    const subjectKeys = new Set(
      keysInLine
        .map((k) => byKey.get(k)?.subjectKey)
        .filter((k): k is string => !!k),
    );
    if (subjectKeys.size !== 1) return line; // 跨主体 / 无法归属 → 不动
    const subject = subjects.find((s) => s.key === Array.from(subjectKeys)[0]);
    if (!subject) return line;

    let working = line;

    // ① 行首自愈
    if (subject.kind === 'char') {
      const head = subject.gender
        ? `- ${subject.name}（${subject.gender}）：`
        : `- ${subject.name}：`;
      if (!CHARACTER_LINE_HEAD_RE.test(working) || !working.trimStart().startsWith('- ')) {
        // 行首不是规范形态 → 用规范行首替换掉原来的行首部分
        const m = working.match(/^(\s*)([-—–*·]?\s*)([^\n]*?)(：|:)/);
        if (m) {
          working = `${m[1]}${head}${working.slice(m[0].length)}`;
          repairs.push(`已补回「${subject.name}」的规范角色行首(${head.trim()})`);
        }
      }
    }

    // ② 语义锚点自愈:面部图 / 装束图前必须各有规范短句
    //    设定图行（sheet）:面部/装束引用同一个 key —— 面部锚补在首处引用（左侧大头像），
    //    装束锚补在「之前窗口含装束特征词」的那处引用（右侧三视图），不碰中间的表情引用。
    const portraitRef = pickRef(subject, 'portrait');
    const costumeRef = pickRef(subject, 'costume');
    const sheetRef = (portraitRef?.sheet && portraitRef) || (costumeRef?.sheet && costumeRef) || undefined;
    const faceKey = pickRef(subject, 'face')?.key || sheetRef?.key;
    const costumeKey = portraitRef?.key || costumeRef?.key;
    if (faceKey) working = ensureAnchorAt(working, faceKey, FACE_CLAUSE, FACE_ANCHORS, repairs, subject, 'first');
    if (costumeKey) working = ensureAnchorAt(working, costumeKey, COSTUME_CLAUSE, COSTUME_ANCHORS, repairs, subject, 'costume');

    return working;
  });

  return { text: outLines.join('\n'), repairs };
}

/**
 * 确保某个占位符之前(同一行内、与上一个引用点之间)有对应语义特征词,没有则补上规范短句。
 *
 * 同 key 多引用（设定图行一个 key 连写面部/表情/穿着/发型四个引用点）:
 * - target='first'   → 锚定首处引用（面部语义在最前）；
 * - target='costume' → 在首处之后的引用里找「之前窗口已含装束特征词」的那处，
 *   都没有（用户删了装束短句）→ 补到最后一处之前。
 * 单引用（旧形态面部/装束各一个 key）时两种 target 都落到首处 —— 与改造前 ensureAnchor 行为逐字节一致。
 */
function ensureAnchorAt(
  line: string,
  refKey: string,
  clause: string,
  anchors: string[],
  repairs: string[],
  subject: SubjectEntry,
  target: 'first' | 'costume',
): string {
  const placeholder = `{{ref:${refKey}}}`;
  const positions: number[] = [];
  let searchFrom = 0;
  for (;;) {
    const idx = line.indexOf(placeholder, searchFrom);
    if (idx < 0) break;
    positions.push(idx);
    searchFrom = idx + placeholder.length;
  }
  if (positions.length === 0) return line;

  let targetIdx: number;
  if (target === 'first') {
    targetIdx = positions[0];
  } else {
    const candidates = positions.slice(1);
    const withAnchor = candidates.find((idx) => {
      const beforeStart = findPrevRefEnd(line, idx);
      const before = line.slice(beforeStart, idx);
      return anchors.some((a) => before.includes(a));
    });
    targetIdx = withAnchor ?? candidates[candidates.length - 1] ?? positions[0];
  }

  // 该引用点之前、且上一个引用点之后的文字(与后端 extractOpenH3CharacterPictureRoles 同口径)
  const beforeStart = findPrevRefEnd(line, targetIdx);
  const before = line.slice(beforeStart, targetIdx);
  if (anchors.some((a) => before.includes(a))) return line;

  const repaired = `${line.slice(0, targetIdx)}${clause} ${line.slice(targetIdx)}`;
  repairs.push(`已为「${subject.name}」补回语义锚点「${clause}」(后端靠它区分面部图/装束图)`);
  return repaired;
}

/** 找到上一个引用点的结束位置(没有则 0) */
function findPrevRefEnd(line: string, idx: number): number {
  let end = 0;
  for (const m of line.matchAll(REF_PLACEHOLDER_RE)) {
    const start = m.index ?? 0;
    if (start >= idx) break;
    end = start + m[0].length;
  }
  return end;
}

/* ============================ 护栏 A:孤儿图兜底 ============================ */

/**
 * 找出「已提交但整条提示词都没引用」的绑定(孤儿图)。
 *
 * H3 IR 的 findUnreferencedPictures(backend/.../openh3/openh3-client.ts:980)会对产物里
 * 零引用 ≥2 张图的稿子判劣稿拒收并进重试(¥5-7/次)。用户在编辑框里删掉某个 `[图N]`
 * 就会制造孤儿图 → 提交前必须兜住。
 */
export function collectUnreferencedBindings(
  promptText: string,
  bindings: RawRefBinding[],
): RawRefBinding[] {
  const text = promptText || '';
  const referenced = new Set<number>();
  for (const m of text.matchAll(/\[图片?(\d+)\]/g)) referenced.add(parseInt(m[1], 10));
  for (const m of text.matchAll(/\[音频(\d+)\]/g)) referenced.add(parseInt(m[1], 10));
  return bindings.filter((b) => !referenced.has(b.num));
}

/* ============================ 分镜正文:身份信息剥离 ============================ */

/**
 * 剥离分镜提示词里的「身份信息」(年龄 + 形象照),只留主体名。
 *
 * 外科式:只删身份信息,**括号里的其它文字(表演提示)保留** —— 例如
 * `@<role ...>李艾艾</role>（愤怒地质问）` 原样不动。
 *
 * 年龄只在「角色标签紧跟的括号」内删除 —— 全局删 `\d+岁` 会误伤
 * 「一个3岁的小孩在跑」这类正当画面描述。
 *
 * ⚠️ 调用面只有两处:① 分镜列表显示 ② 视频提交正文。
 *    **不得**用于 generateShotPrompt / parseFramePrompt / processGeneratedEpisode ——
 *    parseFramePrompt 靠 `@<portrait>` 标签把形象照抽进参考图数组,剥了会毁掉参考图的装束参照。
 */
export function stripSubjectDetails(text: string): string {
  if (!text) return text;
  let out = text;

  // ① 形象照标记(标签形态 / 中文方括号形态)—— 无歧义,全局删
  out = out.replace(/@<portrait(?:\s+[^>]*)?>[\s\S]*?<\/portrait>/gi, '');
  out = out.replace(/【形象照:[^】]*】/g, '');

  // ② 角色标签紧跟的括号里删年龄
  out = out.replace(
    /(@<role(?:\s+[^>]*)?>[^<]*<\/role>)(】)?\s*（([^）]*)）/g,
    (m, tag: string, closeBracket: string | undefined, inner: string) => {
      // 年龄占位（2026-12-01）：「年龄未知」逐处删；「不适用」「未知」（非人类角色 / 未注明年龄）
      // 只在括号里**整个**就是它时才把括号去掉——夹在其它文字里的同名词是表演提示
      // （「（神情未知）」「（来意不适用）」），不能动
      const noAge = inner
        .replace(/\d+\s*岁/g, '')
        .replace(/年龄未知/g, '')
        .replace(/[，,、\s]+$/, '')
        .replace(/^[，,、\s]+/, '');
      const cleaned = noAge === '不适用' || noAge === '未知' ? '' : noAge;
      if (!cleaned) return `${tag}${closeBracket || ''}`;
      return `${tag}${closeBracket || ''}（${cleaned}）`;
    },
  );

  // ③ 清理空括号与残尾标点
  out = out
    .replace(/（\s*[，,、]*\s*）/g, '')
    .replace(/（[，,、]\s*/g, '（')
    .replace(/[，,、]\s*）/g, '）')
    .replace(/[，,、]{2,}/g, '，');

  return out.trim();
}
