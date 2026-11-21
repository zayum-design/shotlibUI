import { createHash } from 'crypto';

/**
 * OpenH3-IR sidecar HTTP 客户端(厂商层,仅被 minimaxh3-ir.service 的 openh3 后端使用)
 *
 * OpenH3-IR(ruashots/open-h3-ir,Apache 2.0,MiniMax 官方 awesome 列表收录)是
 * MiniMax H3 Context-IR 的本地开源实现:VL 写作模型(OpenAI 兼容端点)真正读取
 * 参考图像素,产出经 100+ 条命名规则校验的 Context-IR brief(帧网格对齐/台词逐字
 * 锁定/retention 强制声明)。编译器本身零 GPU,部署形态见同目录 README(5090 手册)。
 *
 * 本文件只封装 HTTP 协议(参考图字节上传 / brief 编译提交 / 能力探测),不含业务
 * 决策——重试/中止联动/缓存读写全部复用 minimaxh3-ir.service 既有循环,与 skill
 * 后端同构。official/skill 两后端不经本文件,行为零影响。
 *
 * 字段名口径(2026-10-28,基于 open-h3-ir 0.4.1 公开文档):响应为 presentation/
 * plan/ir 三层;附件「跨机时先 PUT /v1/assets/{sha256} 再以 hash 引用」。请求侧
 * 附件字段名的权威来源是服务的 GET /v1/contract——**PoC 首步必须 curl 核对**,
 * 若与下方常量有出入只需改本文件请求构造段(单一来源,一处修正)。
 */

// ===== 协议字段(已与 5090 实测 contract v2 核对,2026-10-28;再不一致只改这里) =====
/**
 * 内部参考媒体角色 → h3ir 词汇表(contract.roles.image)的映射。
 * h3ir 角色:frame_anchor_first/frame_anchor_last/subject/environment/style/storyboard/
 * placed_subject/replacement_subject;我们只有三种语义(见 assembleMinimaxH3IrInputs)。
 * 实测 role=subject 时 mode_decision 按 explicit-role-rule 推导 ref2va。
 */
const H3IR_ROLE_MAP: Record<string, string> = {
  first_frame: 'frame_anchor_first',
  last_frame: 'frame_anchor_last',
  reference_image: 'subject',
};

/** 提示词语言标签 → h3ir dialogue 语言词汇表(11 种,contract.limits.dialogue_languages) */
const H3IR_LANG_MAP: Record<string, string> = {
  中文: 'Chinese',
  汉语: 'Chinese',
  英文: 'English',
  日文: 'Japanese',
  韩文: 'Korean',
  法文: 'French',
  德文: 'German',
  俄文: 'Russian',
  西班牙文: 'Spanish',
  意大利文: 'Italian',
  葡萄牙文: 'Portuguese',
  阿拉伯文: 'Arabic',
};

const H3IR_CANONICAL_LANGUAGES = new Set(Object.values(H3IR_LANG_MAP));

/** direct/briefs 共用语言规范化:中文别名 → 英文 canonical;未知语言不进入锁定台词协议 */
export function normalizeOpenH3DialogueLanguage(raw: string): string | undefined {
  const language = (raw || '').trim();
  if (H3IR_LANG_MAP[language]) return H3IR_LANG_MAP[language];
  return H3IR_CANONICAL_LANGUAGES.has(language) ? language : undefined;
}

export type OpenH3VoiceSource =
  | 'outside_door'
  | 'phone'
  | 'loudspeaker'
  | 'narration'
  | 'unspecified';

export interface OpenH3VoiceoverMeta {
  source: OpenH3VoiceSource;
  /** 原文命中证据,供 sidecar 逐句引导与排障 */
  cue: string;
}

/** brief 单个附件条目(contract.asset_fields:name by sha256,kind 取 image;note 为绑定语义) */
export interface OpenH3BriefAsset {
  sha256: string;
  kind: 'image';
  role: string;
  /** 该参考图的用途说明(取自提示词中的绑定语句,帮 analyzer 把面部图/服装图绑成同一角色、
   *  标注场景图「仅风格参考」等;CLI 的 --image path:"the pilot" 注释语法即此字段) */
  note?: string;
}

/** brief 的 dialogue 条目(contract.dialogue_fields:text/language/speaker/voiceover) */
export interface OpenH3DialogueLine {
  text: string;
  language: string;
  /** 说话人名(contract speaker 字段→内部 speaker_hint):取自台词前最近的
   *  【角色:X】/角色表名单提及;缺省时 h3ir 默认全挂 S1(2026-10-28 实测 4 句台词
   *  全堆 Shot 1 的 S1,即未传 speaker 的兜底行为) */
  speaker?: string;
  /** 明确识别的画外音及实际声源;无强证据时不设置,避免误伤可见角色 */
  voiceover?: OpenH3VoiceoverMeta;
  /** 开放/中断结尾(——/…/逗号),禁止模型续写补音 */
  openEnded?: boolean;
}

/** brief 请求体(字段名与 contract.brief_fields 一致:intent/assets/seconds/aspect/dialogue/effort/shots) */
export interface OpenH3BriefRequest {
  intent: string;
  seconds: number;
  aspect?: string;
  assets: OpenH3BriefAsset[];
  dialogue?: OpenH3DialogueLine[];
  /** 写作投入档位(fast/standard/max);max=更多写作与修正轮次,质量优先 */
  effort?: 'fast' | 'standard' | 'max';
  /** 预声明镜头数(contract shots 字段;取自提示词【分镜N】标记,见 extractOpenH3ShotCount) */
  shots?: number;
}

/**
 * 从提示词提取台词为 h3ir dialogue 数组,并把原文从 intent 中剥离。两种标记:
 * 1. <d>[语言] ...</d>(官方 skill 口径;语言标签映射到 h3ir 词汇表,未知语言原样保留在 intent);
 * 2. {…}(前端台词标记,如 {最后一张,红桃K。};2026-10-28 实测生产提示词用此格式)——
 *    含中文的段记 Chinese;自然语言英文段(含词间空白或句末标点)记 English;
 *    参数/数字等花括号占位(如 {ratio_16x9}/{2026})原样保留。
 * 2026-10-28 三轮实测:台词嵌 intent 不被 h3ir 识别为锁定对白(被 D4 拒或被 Q2 丢弃);
 * 顶层 dialogue 字段才是锁定入口,产线逐字保留。
 */
export function extractOpenH3Dialogue(
  intent: string,
  opts?: { slotMarkers?: boolean },
): { intent: string; dialogue: OpenH3DialogueLine[]; skipped: number } {
  let skipped = 0;
  // 台词文本净化:剥离 <Picture N> 图片引用标记(台词是纯口播,图片引用只属分镜描述)。
  // 2026-10-31 stable 片段「下午三点,凯悦[图片10]婚礼酒店…」道具标记插在台词中间,
  // 被包进 dialogue.text 后模型写作时自然删除,逐字校验永远对不上(连带 Picture 越界)。
  const stripDialoguePictureTags = (s: string): string =>
    (s || '').replace(/<Picture\s+\d+>/g, '').replace(/\s+/g, ' ').trim();

  // 角色标注括号剥离(2026-11-01 stable 片段21实测):片段分解 LLM 会把被称呼者的
  // 角色标注写进 {} 台词内,如「{巫姑([图5],[图2],苍老威严的老年女声…),那道光救了我}」。
  // 规则:空括号/纯图引用括号直接删除;图片引用+声线关键词是角色标注强证据,
  // 即使声线说明末尾带句号也整段删除;保留角色名作为称呼。
  // 无强证据时,带句读或动作描述的合法括号一律保留,避免误删真实台词。
  const CHARACTER_ANNOTATION_RE =
    /([\p{Script=Han}A-Za-z0-9·]{1,12})[（(]([^（）()]{0,140})[）)]/gu;
  const VOICE_KEYWORDS =
    /嗓音|音色|语速|语气|普通话|口音|方言|男|女|岁|参考|复刻|遵守|装束|发型|五官|面部|锁定|保持|一致|形象|声线|威严|沙哑|清亮|低沉|高亢/i;
  const looksLikeCharacterAnnotation = (inner: string): boolean => {
    const t = inner.trim();
    if (!t) return true; // 空括号(图引用剥完后的残留)
    const pictureTags = t.match(/<Picture\s+\d+>/g) || [];
    // 纯图引用/逗号/空白括号 = 角色图片标注,不是口播内容
    if (!t.replace(/<Picture\s+\d+>/g, '').replace(/[，,\s]/g, '')) return true;
    // 图片+声线关键词是强证据,优先级高于句号判断(声线说明常以「热情外放。」收尾)
    if (pictureTags.length > 0 && VOICE_KEYWORDS.test(t)) return true;
    if (/[。！？!?…—]/.test(t)) return false; // 无强证据时有句读 = 台词内容
    if (inner.includes('，') || inner.includes(',')) {
      return inner.split(/[，,]/).some((seg) => VOICE_KEYWORDS.test(seg));
    }
    return false;
  };
  const stripCharacterAnnotations = (s: string): string =>
    s.replace(CHARACTER_ANNOTATION_RE, (whole, name: string, inner: string) =>
      looksLikeCharacterAnnotation(inner) ? name : whole,
    );
  // 先带图片证据识别角色括号,再清理台词正文里其他 Picture 标记;顺序不能反
  const cleanDialogueText = (s: string): string =>
    stripDialoguePictureTags(stripCharacterAnnotations(s));
  // 台词槽位标记(round-07~10 实测:剥离后写作模型要把 dialogue 数组的台词"自己找位置"
  // 放回分镜,32B 也频繁丢句/错位;在原位留 [DIALOGUE-N] 锚点把放置变成填空题。
  // 默认关闭,生产待实测验证后开启)
  const slotMarkers = opts?.slotMarkers === true;
  // 说话人归属用的角色名单:① 分镜里的【角色:X】标记(名字后可跟 (【】 等任意分隔)
  // ② 角色表条目「- 名字(男/女)」。长名在前防短名抢先匹配
  const roster: string[] = [
    ...new Set(
      [
        ...[...intent.matchAll(/【角色[:：]\s*([一-龥A-Za-z0-9]{1,12})/g)].map(
          (m) => m[1],
        ),
        ...[
          ...intent.matchAll(/(?:^|\n)\s*[-—–*·]?\s*([一-龥]{2,5})[（(](?:男|女)/g),
        ].map((m) => m[1]),
      ],
    ),
  ].sort((a, b) => b.length - a.length);
  /**
   * 只按当前说话子句的强证据识别画外音,不按“手机/门口”等单词猜测。
   * 输出 source 供 sidecar 与质量门使用,普通可见角色保持 undefined。
   */
  const detectVoiceover = (beforeIdx: number, afterIdx: number): OpenH3VoiceoverMeta | undefined => {
    // 台词后的短注记也是权威信号,如「{请开牌。}（画外音，短促，一字一顿）」。
    // 只读取紧邻的一对括号,不扫描后续动作句,避免把下一句画外音传染给当前可见台词。
    const suffix = intent
      .slice(afterIdx, afterIdx + 100)
      .match(/^\s*[（(]([^（）()\n]{0,80})[）)]/);
    if (suffix && /(?:画外音|off-screen|voiceover)/i.test(suffix[1])) {
      return { source: 'narration', cue: suffix[0].trim() };
    }
    // ③ 紧邻台词窗口的可见说话证据优先(2026-11-14 stable 片段3A/片段14 回归):
    //    分镜之间只有空格、没有句号,下面的 240 字窗口会把**前一句台词的语境**带进
    //    “当前句”,于是「门外传来…的吼声{…}」(真画外音)会把同一分镜里紧随其后的
    //    可见角色台词「朝门外喊{…}」也判成 outside_door;「又咽下去，说{别怕，我在。}」
    //    更会因为前一分镜后景里的「门外走廊」被误判 → 质量门要求 off-screen 固定句式,
    //    而模型照实写可见台词 → 整片段重试十几次全失败(stable 实测 6 个片段栽在这)。
    //    规则:台词前 40 字(紧邻窗口)内有说话动词、且窗口内**没有「声源引入式」信号**,
    //    即判为画面内角色说话 → 不是画外音。
    //    区分两类信号:
    //      声源引入式(声音从画外进来):画外音/旁白/传来/传出/挤进来/喊声/电话那头/广播里…
    //      位置式(只说明门墙在哪):门外/屋外/隔壁/门缝/隔着门/门板后
    //    「朝门外喊」「对着门喊」含位置词但不含引入词 → 可见角色 ✓
    const near = intent.slice(Math.max(0, beforeIdx - 40), beforeIdx);
    // 动词表必须覆盖「叫/唤/报」等口语说法:
    // 源文「苏杰推门进来,轻手轻脚躺回床上,小声叫了一句{曼曼?}」是可见角色台词,
    // 动词表漏「叫」⇒ 紧邻规则不触发 ⇒ 又落回 240 字跨分镜逻辑 ⇒ 仍被误判画外音
    // (stable 2026-11-13 片段分镜3 实测)。
    const nearHasSpeakVerb =
      /(?:说|说道|喊|叫|唤|问|答|报|念|嘟囔|嘀咕|低声|轻声|开口|脱口)/.test(near);
    const nearHasSourceSignal =
      /(?:画外音|旁白|内心独白|off-screen|voiceover|传来|传出|挤进来|喊声|叫喊|嗓门|电话那头|听筒里|广播里|扩音器|喇叭里|远处|远端|回荡|飘来)/i.test(
        near,
      );
    if (nearHasSpeakVerb && !nearHasSourceSignal) return undefined;
    // 看台词前 240 字内全部子句,但只在“当前说话子句”或“紧邻前一句(反应句)”中找画外音信号,
    // 避免跨句污染(如「门外画外音…。苏杰低声说{…}」不应把苏杰标成画外音)。
    const recent = intent.slice(Math.max(0, beforeIdx - 240), beforeIdx);
    // 句界除句号外还要含【分镜N】:分镜之间只有空格,只按句号切会让「当前句」跨分镜,
    // 把上一分镜的画外音信号带进下一分镜的可见台词。
    const sentences = recent
      .split(/[。！？；\n]|【分镜\s*\d+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const current = sentences[sentences.length - 1] || '';
    const previous = sentences[sentences.length - 2] || '';
    // 当前句含说话动词(说/道/喊/问/答/念/嘟囔/嘀咕/低声/开口/脱口/回/应)时是可见角色台词,
    // 即使前一句有画外音信号也不继承;仅当前句是反应/动作句(无说话动词)时才允许从前一句继承。
    const speakVerb = /(?:说|道|喊|叫|唤|报|问|答|念|嘟囔|嘀咕|低声|开口|脱口|回|应)/;
    const currentHasSignal =
      /(?:画外音|旁白|内心独白|off-screen|voiceover|传来|传出|挤进来|喊声|叫喊|嗓门|电话|广播|扩音|喇叭|门外|屋外|隔壁|门缝|隔着门|门板后)/i.test(current);
    const isVisibleSpeech = speakVerb.test(current) && !currentHasSignal;
    const clause = currentHasSignal ? current : (isVisibleSpeech ? '' : previous || current);
    const evidence = clause.slice(-120) || recent.slice(-120);
    if (
      /(?:门外|屋外|隔壁|门缝|隔着门|门板后)/.test(clause) &&
      /(?:画外音|声音|嗓门|喊声|叫喊|传来|传出|挤进来)/.test(clause)
    ) {
      return { source: 'outside_door', cue: evidence };
    }
    // 「对电话那头说/报/问」是画面内角色向远端说话,不是远端画外音;
    // 只有「电话那头/听筒里传来」或「电话那头的人说」等远端声源形态才标 phone。
    const visiblePhoneSpeech =
      /(?:对(?:着)?|向(?:着)?)电话那头[^，。！？；]{0,12}(?:说|讲|问|答|报|喊|聊|解释|开口)/.test(clause);
    if (
      !visiblePhoneSpeech &&
      /(?:电话那头|听筒里|电话里(?:传来|传出)|手机听筒)/.test(clause)
    ) {
      return { source: 'phone', cue: evidence };
    }
    if (/(?:广播里|广播中|扩音器|喇叭里|音响里)/.test(clause)) {
      return { source: 'loudspeaker', cue: evidence };
    }
    if (/(?:画外音|旁白|内心独白|off-screen|voiceover)/i.test(clause)) {
      return { source: 'narration', cue: evidence };
    }
    return undefined;
  };
  const isOpenEnded = (text: string): boolean => /(?:——|……|…|，|,)$/.test(text.trim());

  /**
   * 台词归属(保守,宁缺毋滥;2026-10-29 bench-alley-02 实测「最近提及」规则翻车:
   * 「从打手(…)后探出半个身子,{爹的台词}」把爹的台词错给了打手)。
   * 规则:① 语境裁到当前分镜(台词前的最后一个【分镜N】标记;无标记则 800 字窗);
   * ② 介词引导的提及(从X后/向X/对X/把X/被X/与X/和X/跟X)是宾语不是说话人,剔除;
   * ③ 冲突熔断:台词前 100 字内出现另一个角色名(任何形态)→ 返回 undefined
   *   (不给提示,让写作模型从语境自己判断——错误提示比没有更糟,模型会照着错)。
   */
  const attributeSpeaker = (beforeIdx: number): string | undefined => {
    if (!roster.length) return undefined;
    const windowStart = Math.max(0, beforeIdx - 800);
    let ctx = intent.slice(windowStart, beforeIdx);
    const shotM = [...ctx.matchAll(/【分镜\s*\d+/g)].pop();
    if (shotM) ctx = ctx.slice(shotM.index!);
    // 【形象照:X(…)-照名】是图片注解不是「提及」,先抹掉(2026-10-30 实测:注解里的
    // 名字会同时污染候选与冲突熔断)
    ctx = ctx.replace(/【形象照[:：][^】]*】/g, '【形象照】');
    let bestPos = -1;
    let best: string | undefined;
    // 候选位置按角色归集(冲突熔断只看候选形态,被介词剔除的宾语不参与)
    const candPos = new Map<string, number[]>();
    for (const name of roster) {
      const nameRe = new RegExp(escapeRegExp(name), 'g');
      for (const m of ctx.matchAll(nameRe)) {
        const pos = m.index!;
        // 介词/方位/注视宾语剔除(「从打手后探出」「盯住对面【角色:林宸】」)。
        // 名字为【角色:X】形态时,判断位置要越过标签前缀看真正前文。
        // v4(2026-10-30 e80ce5f7 生产实录):扩充及物动词宾语——「小眼睛转为上下
        // 打量林宸,说{苏福台词}」,动宾结构的宾语成为最近候选,正确标记【角色:苏福】
        // 在 117 字外的熔断窗外够不着 → 台词错归宾语。动词后允许体标记(了/着/过/住)
        // 与数量补语(一眼/一下/一番)组合再接名字(「打量了林宸」「瞥了一眼林宸」)。
        let eff = ctx.slice(0, pos);
        const tagM = eff.match(/【角色[:：]$/);
        if (tagM) eff = eff.slice(0, eff.length - tagM[0].length);
        if (
          /(?:打量|瞥见|瞥|瞪|瞅|瞄|扫视|扫|审视|注视|迎上|撞上|碰上|遇到|见到|看见|见|拉住|拽住|扶住|拦住|挡住|推向|推倒|推到|踢向|踢到|拍向|拍到|指向|戳向|扔向|摔向|从|向|对|把|被|与|和|跟|面|看|望|盯|瞧)(?:了|着|过|住)?(?:一眼|一下|一番)?$/.test(
            eff,
          )
        ) {
          continue;
        }
        candPos.set(name, [...(candPos.get(name) ?? []), pos]);
        if (pos > bestPos) {
          bestPos = pos;
          best = name;
        }
      }
    }
    if (!best) return undefined;
    // 冲突熔断:台词前 100 字内存在「另一个角色」的候选形态 → 不归属
    const nearStart = ctx.length - 100;
    for (const [name, positions] of candPos) {
      if (name === best) continue;
      if (positions.some((p) => p >= nearStart)) return undefined;
    }
    return best;
  };
  // 两类标记统一在原文上收集匹配区间,按出现位置排序后从后往前剥离——
  // 保证 dialogue 顺序与台词在文本中的出现顺序一致(混合格式也对)
  type Pick = {
    start: number;
    end: number;
    line?: OpenH3DialogueLine;
  };
  const picks: Pick[] = [];
  // 1) <d>[语言] ...</d>:标签内容先宽松捕获,再由统一 helper 校验/规范化。
  // 所有 <d> 区间都记录(含未知语言),防止内层 brace 被误当独立中文台词。
  const taggedRe = /<d>\s*\[([^\]]+)\]\s*([\s\S]*?)<\/d>/g;
  const taggedRanges: Array<{ start: number; end: number }> = [];
  for (const m of intent.matchAll(taggedRe)) {
    taggedRanges.push({ start: m.index!, end: m.index! + m[0].length });
    const mapped = normalizeOpenH3DialogueLanguage(m[1]);
    if (!mapped) continue;
    const content = cleanDialogueText(m[2] || '');
    const speaker = attributeSpeaker(m.index!);
    const voiceover = detectVoiceover(m.index!, m.index! + m[0].length);
    picks.push({
      start: m.index!,
      end: m.index! + m[0].length,
      line: content
        ? {
            text: content,
            language: mapped,
            ...(speaker ? { speaker } : {}),
            ...(voiceover ? { voiceover } : {}),
            ...(isOpenEnded(content) ? { openEnded: true } : {}),
          }
        : undefined,
    });
    if (!content) skipped++;
  }
  // 2) {…}(前端台词标记):中文段记 Chinese;自然语言英文段记 English。
  // 英文需含词间空白或句末标点,继续排除 {ratio_16x9}/{2026}/{error.message} 等占位。
  const braceRe = /\{([^{}\n]{1,300})\}/g;
  for (const m of intent.matchAll(braceRe)) {
    // <d>[Chinese] {你好}</d> 已由外层标签提取,内层 brace 不得重复计为另一句
    const start = m.index!;
    const end = start + m[0].length;
    if (taggedRanges.some((p) => start >= p.start && end <= p.end)) continue;
    const content = cleanDialogueText(m[1] || '');
    const hasChinese = /[一-鿿]/.test(content);
    const isEnglishDialogue =
      !hasChinese &&
      /[A-Za-z]/.test(content) &&
      (/\s/.test(content) || /[.!?…,。！？，]["'”’)\]]*$/.test(content));
    if (!content || (!hasChinese && !isEnglishDialogue)) continue;
    const speaker = attributeSpeaker(m.index!);
    const voiceover = detectVoiceover(m.index!, m.index! + m[0].length);
    picks.push({
      start: m.index!,
      end: m.index! + m[0].length,
      line: {
        text: content,
        language: hasChinese ? 'Chinese' : 'English',
        ...(speaker ? { speaker } : {}),
        ...(voiceover ? { voiceover } : {}),
        ...(isOpenEnded(content) ? { openEnded: true } : {}),
      },
    });
  }
  const ordered = [...picks].sort((a, b) => a.start - b.start);
  const dialogue: OpenH3DialogueLine[] = ordered
    .filter((p) => p.line)
    .map((p) => p.line!);
  // 槽位序号(按出现顺序,仅计有效台词)
  const slotOf = new Map<(typeof picks)[number], number>();
  let slotNo = 0;
  for (const p of ordered) {
    if (p.line) slotOf.set(p, ++slotNo);
  }
  // 从后往前删除/替换区间,避免前面的改动使后面的下标失效
  let kept = intent;
  for (const p of [...picks].sort((a, b) => b.start - a.start)) {
    const marker = slotMarkers && p.line ? `[DIALOGUE-${slotOf.get(p)}]` : '';
    kept = kept.slice(0, p.start) + marker + kept.slice(p.end);
  }
  // 剥离后收敛多余空白(台词段前后常有的换行/空格),保持提示词整洁
  return {
    intent: kept.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    dialogue,
    skipped,
  };
}

/**
 * 说话动词候选(长词优先)。
 *
 * 这里**不再用负向后顾**排词形(回答/小说/味道…):
 * 负向后顾会把真实口播一起拦掉(「他回答今晚不行」「他答应明天去」被当成非口播 → 误杀),
 * 而误杀比"多抽一条无害区域"严重得多。
 * 词形垃圾改由 alt 的长度/收尾规则兜住(见 stripSpokenVerbTail)。
 */
const SPOKEN_VERB_ALTERNATION = [
  '说道', '喊道', '问道', '答道', '嘟囔', '嘀咕', '应声', '开口',
  '低声说', '低声道', '轻声说', '高声', '耳语', '自语', '嚷', '骂', '叹气', '哼',
  '念叨', '回应', '开口说',
  '说', '喊', '叫', '唤', '问', '答', '报', '念',
].join('|');

/** 说话动词单字(用于 alt 收尾校验:alt 不该以动词残片结尾) */
const SPOKEN_VERB_CHAR_RE = /[说道喊叫唤问答报念嘟咕嚷骂哼]$/;

/**
 * 剥掉小句里第一个说话动词及其补语,得到「这句话真正说的内容」。
 * 例:「说晚上饭局改八点」→「晚上饭局改八点」;「罗大鹏说晚上饭局改八点」→「晚上饭局改八点」。
 * 懒匹配保证取的是第一个(最靠前的)说话动词。
 */
const SPOKEN_VERB_HEAD_RE = new RegExp(
  `^.*?(?:${SPOKEN_VERB_ALTERNATION})[了过]?(?:一[句番通串声下])?`,
);

/** 全半角标点归一(与质量门 dialogueKey 同一张表) */
const GROUNDED_PUNCT_MAP: Record<string, string> = {
  '！': '!',
  '？': '?',
  '，': ',',
  '。': '.',
  '：': ':',
  '；': ';',
  '（': '(',
  '）': ')',
};

/**
 * 小句分隔符:中英文标点都算;顿号、冒号也算——
 * 「罗大鹏-正装照:晚上饭局改八点」要能拆成两个小句,才能对上模型只写后半句的情况。
 * **换行也算**:分镜之间是 \n\n,不合换行会把「分镜末尾的散文台词」与
 * 「下一分镜的【分镜N | Xs】头」粘成一条 ⇒ alt 被污染 ⇒ 修复失效
 * (2026-11-14 复核发现:分镜末尾形态的散文台词仍会误杀)。
 */
const GROUNDED_CLAUSE_SPLIT_RE = /[，。；！？、：,.;!?\n]+/;

/** 分镜头【分镜N | Xs】:切句前先剥掉,否则它会粘进小句 */
const SHOT_HEADER_RE = /【分镜\s*\d+[^】]*】/g;

/**
 * 归一一个小句:去空白、去成对引号、统一全半角标点、去首尾标点。
 * 导出给质量门共用,保证两边的小句口径完全一致。
 */
export function normalizeGroundedClause(text: string): string {
  let s = (text || '').trim();
  for (const [left, right] of [['"', '"'], ["'", "'"], ['「', '」'], ['『', '』']]) {
    if (s.startsWith(left) && s.endsWith(right) && s.length >= 2) {
      s = s.slice(1, -1);
    }
  }
  s = s.replace(/\s+/g, '');
  s = s.replace(/[！？，。：；（）]/g, (punctuation) => GROUNDED_PUNCT_MAP[punctuation]);
  return s.replace(/[.!?:;,)\]}。！？：；，、）】」』”"]+$/, '');
}

/** 把一段文本切成归一后的小句列表 */
export function splitGroundedClauses(text: string): string[] {
  return (text || '')
    .split(GROUNDED_CLAUSE_SPLIT_RE)
    .map((s) => normalizeGroundedClause(s))
    .filter(Boolean);
}

/** 源文可溯口播索引 */
export interface GroundedSpeech {
  /**
   * 源提示词的小句序列(按出现顺序);alt 是「剥掉说话动词」的变体;
   * spoken=true 表示该小句带**口播证据**(含说话动词 / 是引号花括号内容)——
   * 纯叙述、样板句(如「保持面部特征稳定一致」)、全局禁止项不带证据,
   * 不允许被当成可说话内容放行。
   */
  clauses: Array<{ text: string; alt?: string; spoken?: boolean; voiceover?: boolean }>;
  /** 引号/花括号里的独立口播区域(单独计数,不与源文小句混排) */
  regions: string[];
  /** 源提示词原文(用于校验 <d> 内的说话人前缀确实来自源文) */
  source: string;
}

/**
 * 剥掉说话动词后的"真正说的内容"。
 * 词形垃圾(如「他低声说道」→ alt 剩一个「道」)用长度与收尾规则挡住。
 */
function stripSpokenVerbTail(raw: string): string {
  const head = raw.match(SPOKEN_VERB_HEAD_RE);
  if (!head) return '';
  // 再剥一层残留的动词字:「他答应明天去」匹配到的是「答」⇒ 余下「应明天去」⇒ 应剥成「明天去」
  const alt = normalizeGroundedClause(raw.slice(head[0].length)).replace(
    /^[了过]?[说道喊叫唤问答报念嘟咕嚷骂哼回应]+/,
    '',
  );
  if (!alt) return '';
  // 动词残片(「道」「了」这类)不算口播内容
  if (alt.length < 2) return '';
  if (SPOKEN_VERB_CHAR_RE.test(alt)) return '';
  return alt;
}

/**
 * 从源提示词抽取「可溯源口播索引」——台词不一定都用 {} 标注,剧本分解偶尔写成散文。
 *
 * 背景(2026-11-13 stable 片段13「我不是时候」实测):该片段分镜1 把两句台词写成散文
 * ——「说晚上饭局改八点」和「「嗯」了一声」,且 shot.dialogue 留空;H3 skill 规范要求
 * 「所有口播写进 <d>」,模型照做后多出的两条 <d> 被质量门判成「未锁定/续写台词
 * (禁止新增语音)」→ 整片段 IR 连续重试 3 次全失败。
 *
 * 口径(2026-11-14 复核后定稿):
 * - 源文按标点/换行切小句(先剥掉【分镜N】头,避免跨分镜粘连);
 * - 带说话动词的小句额外登记「剥掉说话动词」的 alt 变体,并标记 spoken=true;
 * - 引号/花括号里的内容另立独立区域(「「嗯」」这类嵌在句子中间的口播);
 * - **只有带口播证据(spoken / 独立区域)的小句才允许被放行**——
 *   纯叙述、样板句(「保持面部特征稳定一致」)、全局禁止项(「禁止任何字幕」)
 *   没有口播证据,不能被模型当成台词写进 <d>。
 *
 * 用途仅限放宽质量门的「新增语音」判定(源文可溯即放行),不参与「锁定台词必须逐字
 * 出现」,因此抽取的误报只会让质量门略松,不会制造新的失败。
 */
export function extractGroundedSpeech(prompt: string): GroundedSpeech {
  const text = prompt || '';
  const clauses: Array<{ text: string; alt?: string; spoken?: boolean; voiceover?: boolean }> = [];
  const regions: string[] = [];
  const pushRegion = (raw: string): void => {
    const v = (raw || '').trim();
    if (v) regions.push(v);
  };
  // ① {} 花括号台词
  for (const m of text.matchAll(/\{([^{}]{1,200})\}/g)) pushRegion(m[1]);
  // ② 引号内文本
  for (const m of text.matchAll(/[「『“"]([^「」『』“”"\n]{1,200})[」』”"]/g)) pushRegion(m[1]);
  const regionSet = new Set(regions.map((r) => normalizeGroundedClause(r)));
  // ③ 源文小句(先剥分镜头,避免跨分镜粘连)
  const stripped = text.replace(SHOT_HEADER_RE, '\n');
  // 画外音信号词:散文写就的画外音(「画外音从心里浮起来{…}」「门外传来吼声{…}」)
  // 不在锁定清单里,模型写出的 <d> 会走 grounded 放行 —— 那条路径原本**完全不查画外音结构**,
  // 等于给"画外音被可见角色代说"开了后门。给每条小句标出 voiceover,放行时据此要求画外音结构。
  const VOICEOVER_SIGNAL_RE =
    /(?:画外音|旁白|内心独白|off-screen|voiceover|传来|传出|挤进来|广播|扩音器|喇叭里|电话那头|听筒里)/i;
  // 固定样板句:每个分镜都出现的画质/一致性指令,不是台词,不许被模型写进 <d>
  const BOILERPLATE_RE = /^(?:保持面部特征稳定一致|面部特征保持稳定一致|保持人物与场景一致|无字幕|无文字)/;

  // 按分隔符切,保留分隔符信息:
  //   · 冒号 ⇒ 前一小句可能是说话人(「罗大鹏:台词」形态)
  //   · 句末标点 ⇒ 话语跨度到句末为止(散文台词可跨逗号延续)
  // 用带捕获组的分隔正则切,才能知道每个小句后面跟的是「冒号」还是「句末标点」
  // 成对解析(小句 + 其后的分隔符):两个数组分开 push 会在跳过空片段时错位,
  // 导致「前一小句是不是名字、前面是不是冒号」判断失准。
  const parts = stripped.split(/([，。；！？、：,.;!?\n])/);
  const rawClauses: string[] = [];
  const seps: string[] = []; // seps[i] = rawClauses[i] 之后的分隔符
  for (let i = 0; i < parts.length; i += 2) {
    const raw = parts[i] || '';
    const sep = parts[i + 1] || '';
    if (!raw.trim()) continue;
    rawClauses.push(raw);
    seps.push(sep);
  }
  const sentEnd = (sep: string) => /[。！？；\n]/.test(sep);
  const isColon = (sep: string) => /[：:]/.test(sep);
  // 「角色名:台词」形态的说话人:允许「名字」或「名字-形象照」两种形态
  // (生产提示词里是「罗大鹏-正装照:晚上饭局改八点」)
  const nameLike = (raw: string) => {
    const t = normalizeGroundedClause(raw);
    return (
      !!t &&
      t.length <= 16 &&
      /^[\u4e00-\u9fa5A-Za-z]{1,8}(?:-[\u4e00-\u9fa5A-Za-z]{1,8})?$/.test(t)
    );
  };

  const infos = rawClauses.map((raw) => ({
    raw,
    text: normalizeGroundedClause(raw),
    alt: stripSpokenVerbTail(raw),
  }));
  // 话语锚点:含说话动词,或「角色名:台词」形态(前一小句是名字 + 冒号)
  const anchor = new Array<boolean>(infos.length).fill(false);
  for (let i = 0; i < infos.length; i++) {
    if (infos[i].alt) {
      anchor[i] = true;
      continue;
    }
    const prevSep = seps[i - 1] || '';
    if (i > 0 && isColon(prevSep) && nameLike(rawClauses[i - 1])) anchor[i] = true;
  }
  // 话语跨度:从锚点小句起直到句末标点(散文台词常跨逗号延续)
  const inSpeech = new Array<boolean>(infos.length).fill(false);
  for (let i = 0; i < infos.length; i++) {
    if (!anchor[i]) continue;
    for (let j = i; j < infos.length; j++) {
      inSpeech[j] = true;
      if (j > i && sentEnd(seps[j - 1] || '')) break;
    }
  }
  let prevWasVoiceover = false;
  for (let i = 0; i < infos.length; i++) {
    const { raw, text, alt } = infos[i];
    if (!text) continue;
    const isVoiceover = prevWasVoiceover || VOICEOVER_SIGNAL_RE.test(raw);
    prevWasVoiceover = VOICEOVER_SIGNAL_RE.test(raw);
    const spoken = (inSpeech[i] && !BOILERPLATE_RE.test(text)) || regionSet.has(text);
    clauses.push(
      alt && alt !== text
        ? { text, alt, spoken, voiceover: isVoiceover }
        : { text, spoken, voiceover: isVoiceover },
    );
  }
  return { clauses, regions, source: text };
}

/** 内部角色 → h3ir role(未知角色回退 subject,h3ir 按 subject 参考推导 ref2va) */
export function mapOpenH3Role(role: string): string {
  return H3IR_ROLE_MAP[role] || 'subject';
}

/**
 * 结合 note 语义解析最终 role(2026-10-28 场景图拆分根治项)。
 * r2v 参考图基准 role=subject——analyzer 会把 subject 图拆成独立主体,场景参考图
 * (note 含「风格参考」/「场景」)因此变成桌子/轮盘/筹码等多个 Subject;按 note 语义
 * 改传 style/environment 后 analyzer 不再主体化它。仅作用于 reference_image
 * 基准(首尾帧锚点绝不被 note 改写)。
 */
export function resolveOpenH3AssetRole(role: string, note?: string): string {
  const base = mapOpenH3Role(role);
  if (base !== 'subject' || !note) return base;
  // 收紧判定(二次核查):必须「场景/环境 + 参考」相邻共现或明确「风格/画风参考」,
  // 防人物绑定句中偶然出现「场景/环境」字样被误判(服装图丢引用比场景多主体更糟)
  if (/风格参考|画风参考|样式参考/.test(note)) return 'style';
  if (/(?:场景|环境|场地)[^|]{0,8}参考|参考[^|]{0,8}(?:场景|环境)/.test(note)) {
    return 'environment';
  }
  return base;
}

/**
 * 从提示词提取每张参考图的「绑定语句」作为 asset note(2026-10-28 角色分裂根治项)。
 * 生产提示词的图片语义全在文本里(「面部五官长相全程锁定完美复刻 <Picture 5>」「穿衣穿搭
 * 造型、装束样式严格遵守 <Picture 1>」「场景:参考 <Picture 7>…仅做风格参考」)——
 * 不传 note 时 analyzer 把每张图当独立主体,6 张图变 6 个"人";note 让它知道
 * 「Picture 5 的脸 + Picture 3 的衣服 = 同一个角色」「Picture 6 是风格参考不是主体」。
 *
 * 提取规则(刻意保守,宁缺毋滥):按句读切分(全角半角的 。;!? 与 \n),只收
 * ① 含 <Picture N> 引用 ② 句长 ≤120 字(避开整段分镜剧情,分镜句超长)
 * 的短句,每图去重后最多 3 句、总长 ≤280 字拼接。
 * 2026-10-28 修复:旧正则字符类里 ;!? 全是半角,生产提示词用全角 ;;——
 * 三条角色绑定句(129-146 字)整句超 120 上限被丢 → 6 张人物图全部裸传 →
 * analyzer 把脸照/服装照拆成 6 个独立「人」(角色分裂根因)。
 * @returns 下标数组(0 起,对应图片序):无绑定的图为 undefined,不传 note
 */
export function extractOpenH3AssetNotes(
  prompt: string,
  pictureCount: number,
): Array<string | undefined> {
  const byPic = new Map<number, string[]>();
  const sentences = prompt.split(/(?<=[。;；!！?？\n])/);
  for (const raw of sentences) {
    const s = raw.trim().replace(/[。;；!！?？\s]+$/, '');
    if (!s || s.length > 120) continue;
    const pics = [...s.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]));
    if (!pics.length) continue;
    for (const n of new Set(pics)) {
      if (n < 1 || n > pictureCount) continue;
      const list = byPic.get(n) ?? [];
      // 归一后去重(分镜里同一条绑定句会重复出现)
      const norm = s.replace(/\s+/g, ' ');
      if (!list.some((x) => x === norm)) list.push(norm);
      byPic.set(n, list);
    }
  }
  // 第二遍:角色定义行(「- 名字(男/女):…<Picture A>…<Picture B>…」含 ≥2 张图)
  // 生成跨图「同一人物」配对声明,插到各图 note 最前(2026-10-28 round-01 实测:
  // 字面绑定子句不足以让写作模型把脸照+服装照合并为同一 Subject,显式配对才行)。
  // analyzer 按图独立成卡,跨图关系只能由 note/intent 显式声明
  for (const [name, pics] of extractOpenH3CharacterPictures(prompt, pictureCount)) {
    if (pics.length < 2) continue;
    for (const n of pics) {
      const others = pics.filter((p) => p !== n).map((p) => `<Picture ${p}>`).join('、');
      // 面部图防污染(round-11 实测:写作模型以脸照为主体时连脸照里的 T 恤便装
      // 也当角色服装,盖过服装图的礼服——显式声明「仅面部参考」)
      const isFaceRef = (byPic.get(n) ?? []).some((s) => /面部|五官|长相|脸/.test(s));
      const pair =
        `与 ${others} 同属角色「${name}」的同一人物(互为参考图)` +
        (isFaceRef ? ';此图仅作面部参考,服装/造型/配饰勿参考此图' : '');
      const list = byPic.get(n) ?? [];
      if (!list.some((x) => x === pair)) list.unshift(pair);
      byPic.set(n, list);
    }
  }
  return Array.from({ length: pictureCount }, (_, i) => {
    const list = byPic.get(i + 1);
    if (!list?.length) return undefined;
    const note = list.slice(0, 3).join(' | ').slice(0, 280);
    return note || undefined;
  });
}

/**
 * 从 degraded 草稿(或任何 IR 文本)抠出 subject_definitions 段全文
 * (2026-10-29 skill 协作兜底:该段就是 h3ir analyzer 的 VL 读图结果——
 * 写作管线坏了但读图是好的,抠出来喂给 skill 写作模型当「图的内容」)。
 * 返回 null=段落不存在或为空。
 */
export function extractSubjectDefinitions(irText: string): string | null {
  const m = irText.match(/^subject_definitions:\s*\n([\s\S]*?)(?=^\w[\w-]*:\s*$|\n*$)/m);
  const body = m?.[1]?.trim();
  return body || null;
}

/** 单张参考图「下载 + 哈希」结果(存 ArrayBuffer:PUT body 直用,BodyInit 原生接受) */
export interface OpenH3ImageAsset {
  sha256: string;
  buffer: ArrayBuffer;
}

/**
 * 从角色定义行提取 角色名 → 图片编号列表(「- 名字(男/女):…<Picture A>…<Picture B>…」)。
 * 用途:台词 speaker 富化(见 enrichOpenH3DialogueSpeakers)与配对 note。
 * 注意:在重编号后的 intent 上调用,编号口径与最终 brief 附件序一致。
 */
export function extractOpenH3CharacterPictures(
  prompt: string,
  pictureCount: number,
): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const line of prompt.split('\n')) {
    const head = line.match(/^\s*[-—–*·]?\s*([一-龥]{2,5})[（(](?:男|女)[)）]/);
    if (!head) continue;
    const pics = [
      ...new Set([...line.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]))),
    ].filter((n) => n >= 1 && n <= pictureCount);
    if (!pics.length) continue;
    const prev = map.get(head[1]) ?? [];
    map.set(head[1], [...prev, ...pics.filter((p) => !prev.includes(p))]);
  }
  return map;
}

/**
 * 角色 → 参考图的「角色分工」解析(2026-11-04,direct 参考图错位根治项)。
 *
 * 病理:源提示词里每个角色的参考图是分工明确的(面部图 / 服装造型图 / 场景图),
 * 但 direct 写作模型只拿到「<Picture N> + note」,官方 guide 的范式又是「一图一 Subject」
 * → 模型面对「一个角色两张图」只能挑一张当主体,挑了服装图、把面部图降级成属性,
 * 于是 subject_definitions 里角色只剩服装图,面部图整个消失 → 出片人物不锁脸。
 *
 * 本函数把源提示词里的分工抽出来(面部桶 / 服装桶),供:
 * - 输入侧:direct 消息里注入「角色→参考图」硬绑定块(见 openh3-direct.ts);
 * - 出口侧:校验产物 subject_definitions 的绑定与源一致(见 h3-output-quality.ts)。
 *
 * 与 extractOpenH3CharacterPictures 的区别:后者只给「名字 → 图片编号集合」(且保留
 * 出现顺序,被 notes 与 speaker 富化依赖,不动);本函数额外判定每张图是面部还是服装。
 */
export interface OpenH3CharacterPictureRoles {
  /** 角色名(源提示词里的中文名) */
  name: string;
  /** 该角色引用的全部参考图编号(升序去重) */
  pictures: number[];
  /** 面部/五官参考图编号(升序) */
  faces: number[];
  /** 服装/造型/发型参考图编号(升序) */
  outfits: number[];
  /** 语义不明的参考图编号(升序):仍属该角色,只是没写清是脸还是装 */
  others: number[];
}

/** 角色行头:「- 名字(男/女):」;场景行/道具行无性别标记,天然不进角色表 */
const OPENH3_CHARACTER_LINE_RE =
  /^\s*[-—–*·]?\s*([一-龥]{2,5})[（(](?:男|女)[)）]/;
/** 面部语义关键词 */
const OPENH3_FACE_KEYWORDS = /面部|五官|长相|脸/;
/** 服装语义关键词(发型/发式同属造型类) */
const OPENH3_OUTFIT_KEYWORDS = /服装|穿搭|造型|装束|服饰|发型|头发|发式/;
/** 语义取词窗口:就近取,避免跨越到别的角色的绑定描述 */
const OPENH3_ROLE_CONTEXT_WINDOW = 60;

export function extractOpenH3CharacterPictureRoles(
  prompt: string,
  pictureCount: number,
): OpenH3CharacterPictureRoles[] {
  const byName = new Map<
    string,
    { faces: Set<number>; outfits: Set<number>; others: Set<number> }
  >();
  for (const line of prompt.split('\n')) {
    const head = line.match(OPENH3_CHARACTER_LINE_RE);
    if (!head) continue;
    const entry = byName.get(head[1]) ?? {
      faces: new Set(),
      outfits: new Set(),
      others: new Set(),
    };
    // 逐个引用点判定语义:取该引用点「就近」的文字(前一个引用点之后 → 下一个引用点之前),
    // 这样「面部 <Picture 4>,服装 <Picture 1>」这种逗号分隔也能各自判准。
    // 越界的引用仍参与切分(只是不计语义):否则它的「面部/服装」字样会串到下一个引用的窗口里
    const refs = [...line.matchAll(/<Picture (\d+)>/g)];
    for (let i = 0; i < refs.length; i++) {
      const n = Number(refs[i][1]);
      const before = line.slice(
        i === 0 ? 0 : refs[i - 1].index! + refs[i - 1][0].length,
        refs[i].index!,
      );
      const after = line.slice(
        refs[i].index! + refs[i][0].length,
        i + 1 < refs.length ? refs[i + 1].index! : line.length,
      );
      const beforeTail = before.slice(-OPENH3_ROLE_CONTEXT_WINDOW);
      const afterHead = after.slice(0, OPENH3_ROLE_CONTEXT_WINDOW);
      if (n < 1 || n > pictureCount) continue;
      if (
        OPENH3_FACE_KEYWORDS.test(beforeTail) ||
        OPENH3_FACE_KEYWORDS.test(afterHead)
      ) {
        entry.faces.add(n);
      } else if (
        OPENH3_OUTFIT_KEYWORDS.test(beforeTail) ||
        OPENH3_OUTFIT_KEYWORDS.test(afterHead)
      ) {
        entry.outfits.add(n);
      } else {
        entry.others.add(n);
      }
    }
    if (!entry.faces.size && !entry.outfits.size && !entry.others.size) continue;
    byName.set(head[1], entry);
  }
  const result: OpenH3CharacterPictureRoles[] = [];
  for (const [name, entry] of byName) {
    const faces = [...entry.faces].sort((a, b) => a - b);
    const outfits = [...entry.outfits].sort((a, b) => a - b);
    const others = [...entry.others].sort((a, b) => a - b);
    result.push({
      name,
      pictures: [...new Set([...faces, ...outfits, ...others])].sort((a, b) => a - b),
      faces,
      outfits,
      others,
    });
  }
  return result;
}

/**
 * 台词 speaker 富化(round-09 实测:仅有中文名时 32B 把庄家台词安到玩家头上——
 * 名字到 Subject 的映射要靠猜;补上参考图锚点后「spoken by 苏一福(参考图 <Picture 3>、
 * <Picture 6>)」让写作模型把台词钉到正确的脸/服装图)。
 */
export function enrichOpenH3DialogueSpeakers(
  dialogue: OpenH3DialogueLine[],
  charPics: Map<string, number[]>,
): OpenH3DialogueLine[] {
  return dialogue.map((d) => {
    if (!d.speaker) return d;
    const pics = charPics.get(d.speaker);
    if (!pics?.length) return d;
    return {
      ...d,
      speaker: `${d.speaker}(参考图 ${pics.map((p) => `<Picture ${p}>`).join('、')})`,
    };
  });
}

/**
 * 从提示词提取显式分镜数(【分镜N】标记的最大 N),作为 brief 的 shots 字段
 * (2026-10-28 round-02 实测:预声明镜头数可消除 P5-camera 类失败——
 * 写作模型不必自行发明镜头结构)。无标记返回 undefined(不传 shots,由 h3ir 自行规划)。
 * 上限 12:防异常提示词把无关数字识别为分镜数。
 */
export function extractOpenH3ShotCount(prompt: string): number | undefined {
  let max = 0;
  for (const m of prompt.matchAll(/【分镜\s*(\d{1,2})/g)) {
    max = Math.max(max, Number(m[1]));
  }
  return max >= 1 && max <= 12 ? max : undefined;
}

/** 进程内已上传资产去重:同图跨片段不重传(h3ir 侧 PUT 幂等;进程重启后重传一次无害) */
const uploadedAssets = new Set<string>();

/** 下载参考图字节并计算 sha256(不落盘;URL 为系统内已有资源地址) */
export async function fetchImageAsset(
  url: string,
  timeoutMs: number,
): Promise<OpenH3ImageAsset> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    throw new Error(`下载参考图失败 HTTP ${resp.status}: ${url.slice(0, 120)}`);
  }
  const buffer = await resp.arrayBuffer();
  if (!buffer.byteLength) {
    throw new Error(`参考图内容为空: ${url.slice(0, 120)}`);
  }
  const sha256 = createHash('sha256')
    .update(new Uint8Array(buffer))
    .digest('hex');
  return { sha256, buffer };
}

/**
 * 上传一张参考图到 h3ir 资产库(PUT /v1/assets/{sha256},幂等)。
 * 同哈希进程内已传过则跳过(h3ir 按内容寻址,同文件永不重复存储)。
 * @returns 是否实际发生了网络传输(false=去重跳过)
 */
export async function putOpenH3Asset(
  baseUrl: string,
  asset: OpenH3ImageAsset,
  timeoutMs: number,
): Promise<boolean> {
  if (uploadedAssets.has(asset.sha256)) return false;
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/assets/${asset.sha256}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: asset.buffer,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`上传参考图失败 HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  uploadedAssets.add(asset.sha256);
  return true;
}

/**
 * 提交 brief 编译(POST /v1/briefs,同步等待编译完成——VL 写作 + 校验 + 可能的
 * 就地修正,5090 实测约 15~20s,超时给足 10 分钟档防 VL 排队)。
 * 响应体原样返回(三层 presentation/plan/ir 由 extractOpenH3IrText 解析;
 * 实测取 ir.prompt 或 ir 层字符串,见 extractOpenH3IrText)。
 */
export async function postOpenH3Brief(
  baseUrl: string,
  request: OpenH3BriefRequest,
  timeoutMs: number,
): Promise<unknown> {
  const body: Record<string, unknown> = {
    intent: request.intent,
    seconds: request.seconds,
    assets: request.assets,
  };
  if (request.aspect) body.aspect = request.aspect;
  if (request.dialogue?.length) body.dialogue = request.dialogue;
  if (request.effort) body.effort = request.effort;
  if (request.shots) body.shots = request.shots;
  const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/briefs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`brief 响应非 JSON: ${text.slice(0, 300)}`);
  }
}

/**
 * brief 响应信封的质量元数据(2026-10-28 观测黑洞根治项)。
 * h3ir 信封顶层有 status(ready/degraded/needs_input)/source/fallback_reason,
 * ir.provenance 有 rejected_rules/analyzer_model/prose_model/fix_rounds——
 * 此前后端只取 ir.prompt 全部丢弃,degraded(写作模型被拒→确定性草稿兜底,
 * 不消费剧情)已发生却日志无迹,只能靠人眼看出成片烂。
 */
export interface OpenH3BriefMeta {
  /** ready | degraded | needs_input(h3ir 信封口径;缺失=旧版/异常响应) */
  status?: string;
  /** written | draft | enriched 等(draft=确定性草稿兜底) */
  source?: string;
  /** 回退原因(degraded 时 h3ir 给出,如「the written brief still failed … T6-…」) */
  fallbackReason?: string;
  /** 写作产物被弃时命中的校验规则(provenance.rejected_rules) */
  rejectedRules: string[];
  /** 实际读图/写作的模型(provenance.analyzer_model/prose_model,核对档位用) */
  analyzerModel?: string;
  proseModel?: string;
  /** 修正轮次(provenance.fix_rounds) */
  fixRounds?: number;
  /** 被拒的写作产物全文(provenance.rejected_written,截断 60KB)——
   *  degraded 时机械自愈的输入,见 rescueOpenH3RejectedWritten */
  rejectedWritten?: string;
}

/** 从 brief 响应提取质量元数据(形态异常时尽力而为,不抛错——观测不能压垮主流程) */
export function extractOpenH3BriefMeta(resp: unknown): OpenH3BriefMeta {
  const r = resp as any;
  const prov = r?.ir?.provenance ?? r?.provenance ?? {};
  const rules = prov?.rejected_rules;
  return {
    status: typeof r?.status === 'string' ? r.status : undefined,
    source: typeof r?.source === 'string' ? r.source : undefined,
    fallbackReason:
      typeof r?.fallback_reason === 'string' ? r.fallback_reason : undefined,
    rejectedRules: Array.isArray(rules)
      ? rules.filter((x: unknown) => typeof x === 'string')
      : [],
    analyzerModel:
      typeof prov?.analyzer_model === 'string' ? prov.analyzer_model : undefined,
    proseModel: typeof prov?.prose_model === 'string' ? prov.prose_model : undefined,
    fixRounds: typeof prov?.fix_rounds === 'number' ? prov.fix_rounds : undefined,
    rejectedWritten:
      typeof prov?.rejected_written === 'string'
        ? prov.rejected_written.slice(0, 60_000)
        : undefined,
  };
}

// ===== degraded 被拒稿机械自愈(2026-10-28,round-07/08 实测驱动) =====
/**
 * 背景:32B 写作模型的*内容*已是生产级(剧情/动作/台词归属全对),但格式习惯致命——
 * `### **标题:**` markdown 装饰、开头寒暄行、台词写成 `**"…"** (Chinese)`、
 * 从校验规则文案里抄来 `[video editing] <Video 1>` 幻觉前缀、段落后追加尾声。
 * h3ir 0.4.1 的机械修复器只处理弯引号,修正轮(模型自己改)越改越坏 → 全部 degraded。
 * 这些全是*机械可纠*的形态问题,本函数在不改变语义的前提下归一,救回内容。
 *
 * 铁律:只做不改变语义的形态归一。锁定台词缺失(如「开牌。」被写作模型丢了)属于
 * 内容缺失,不自愈(返回 undefined 走抛错)——少一句台词就是改剧本。
 *
 * 修复项(全部记录到 fixes 供日志):
 * 1. 裁掉首个 subject_definitions: 前的寒暄/说明行;
 * 2. 六个段落标题去 markdown 装饰(### **x:** / ### x: / **x:** → x:);
 * 3. 台词包装归一:`**"…"** (Chinese)` / `"…" (Chinese)` 等 → `<d>[语言] …</d>`
 *    (语言以锁定台词记录为准;已在 <d> 内的不动;重复进多个 <d> 的保留第一个,
 *    其余解包为普通文本——D10 语义:一句台词只说一次);
 * 4. 幻觉媒体句清除:含 <Video N> 的句子整句删除(summary 的 [video editing] 例句抄袭),
 *    清除后仍有 <Video 引用 → 自愈失败;
 * 5. summary 任务前缀归一:首个非空行的 […] 标签替换/补为 [reference generation];
 * 6. 尾声裁剪:non_diegetic_music 段只保留首段(其后都是模型追加的散场废话);
 * 7. 残留 ** 与前导 # 清除。
 * 门槛(任一不过即失败):六段标题齐全 / [Shot 1] 存在 / 每句锁定台词在 <d> 内
 * 逐字恰好一次 / 无 <Video 引用 / 无 ** 残留。
 */
export interface OpenH3RescueResult {
  text: string;
  fixes: string[];
}

const RESCUE_SECTIONS = [
  'subject_definitions',
  'summary',
  'retention_analysis',
  'detailed_description',
  'overall_soundscape',
  'non_diegetic_music',
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function rescueOpenH3RejectedWritten(
  raw: string,
  dialogue: OpenH3DialogueLine[],
): OpenH3RescueResult | undefined {
  if (!raw || !raw.trim()) return undefined;
  const fixes: string[] = [];
  let text = raw.replace(/\r\n/g, '\n');

  // 2) 段落标题去装饰(先做,后续定位都依赖干净标题)
  const beforeHeaders = text;
  text = text.replace(
    new RegExp(
      `^[ \\t]*#{0,6}[ \\t]*(?:\\*\\*)?[ \\t]*(${RESCUE_SECTIONS.join('|')})[ \\t]*(?:\\*\\*)?[ \\t]*:(?:\\*\\*)?[ \\t]*$`,
      'gim',
    ),
    '$1:',
  );
  if (text !== beforeHeaders) fixes.push('段落标题去 markdown 装饰');

  // 1) 裁 preamble(首个 subject_definitions: 之前的寒暄/说明)
  const start = text.search(/^subject_definitions:/m);
  if (start < 0) return undefined;
  if (start > 0) {
    text = text.slice(start);
    fixes.push('裁掉前言寒暄行');
  }

  // 3) 台词包装归一(语言以锁定记录为准;先标记既有 <d> 区间防重复包装)
  for (const d of dialogue) {
    const esc = escapeRegExp(d.text);
    // 已在 <d>…TEXT…</d> 内的次数
    const taggedRe = new RegExp(`<d>\\s*\\[[^\\]]*\\]\\s*${esc}\\s*</d>`, 'g');
    let kept = false;
    // 包装形态:**"TEXT"** (Chinese) / "TEXT" (Chinese) / **"TEXT"** / 「TEXT」 等
    const wrapperRe = new RegExp(
      `(?:\\*\\*)?["'「『]?${esc}(?:"|'|」|』)?(?:\\*\\*)?(?:\\s*\\([A-Za-z一-龥]{2,20}\\)\\.?)?`,
      'g',
    );
    const dSpans: Array<[number, number]> = [];
    for (const m of text.matchAll(/<d>[\s\S]*?<\/d>/g)) {
      dSpans.push([m.index!, m.index! + m[0].length]);
    }
    let converted = 0;
    text = text.replace(wrapperRe, (match, offset: number) => {
      // 已在 <d> 内的原样保留(并记一句已锁定)
      if (dSpans.some(([s, e]) => offset >= s && offset < e)) {
        if (!kept) kept = true;
        return match;
      }
      converted++;
      return `<d>[${d.language}] ${d.text}</d>`;
    });
    if (converted > 0) fixes.push(`台词「${d.text.slice(0, 12)}…」包装归一为 <d>`);
    // <d> 内引号归一:<d>[X] "TEXT"</d> → <d>[X] TEXT</d>(round-09 实测形态;
    // 引号是模型加的装饰,verbatim 口径不含引号,D4 会判「改动」)
    const quotedRe = new RegExp(
      `<d>(\\s*\\[[^\\]]*\\]\\s*)["'「『]\\s*${esc}\\s*["'」』](\\s*</d>)`,
      'g',
    );
    const beforeQuote = text;
    text = text.replace(quotedRe, `<d>$1${d.text}$2`);
    if (text !== beforeQuote) fixes.push(`台词「${d.text.slice(0, 12)}…」<d> 内引号剥除`);
    // 重复进多个 <d>:保留第一个,其余解包为纯文本(D10:一句台词只说一次)
    const all = [...text.matchAll(taggedRe)];
    if (all.length > 1) {
      let seen = 0;
      text = text.replace(taggedRe, (match) => {
        seen++;
        return seen === 1 ? match : d.text;
      });
      fixes.push(`台词「${d.text.slice(0, 12)}…」重复 ${all.length} 次,去重保留首个`);
    }
  }

  // 4) 幻觉媒体句清除(含 <Video N> 的整句)
  const beforePhantom = text;
  text = text.replace(/[^.\n]*<Video\s*\d+>[^.]*\.\s*/g, '');
  if (text !== beforePhantom) fixes.push('清除 <Video N> 幻觉引用句');
  if (/<Video\s*\d/.test(text)) return undefined;

  // 5) summary 任务前缀归一([reference generation])
  const summaryM = text.match(/^summary:\s*\n([\s\S]*?)(?=^retention_analysis:)/m);
  if (summaryM) {
    const body = summaryM[1];
    const firstLine = body.split('\n').find((l) => l.trim());
    if (firstLine) {
      let newLine: string | undefined;
      const tagM = firstLine.match(/^(\s*)\[[^\]]+\]\s*/);
      if (tagM && tagM[0].trim() !== '[reference generation]') {
        newLine = firstLine.replace(/^(\s*)\[[^\]]+\]\s*/, '$1[reference generation] ');
      } else if (!tagM) {
        newLine = firstLine.replace(/^(\s*)/, '$1[reference generation] ');
      }
      if (newLine && newLine !== firstLine) {
        text = text.replace(firstLine, newLine);
        fixes.push('summary 任务前缀归一为 [reference generation]');
      }
    }
  }

  // 6) 尾声裁剪(non_diegetic_music 段只留首段)
  const musicM = text.match(/^non_diegetic_music:\s*\n([\s\S]*)$/m);
  if (musicM) {
    const rest = musicM[1];
    const paraEnd = rest.search(/\n\s*\n/);
    if (paraEnd >= 0 && rest.slice(paraEnd).trim()) {
      text = text.slice(0, musicM.index! + musicM[0].indexOf(rest) + paraEnd) + '\n';
      fixes.push('裁掉 non_diegetic_music 后的尾声废话');
    }
  }

  // 7) 残留装饰清除(**、前导 #、纯 --- 分隔线)
  const beforeDecor = text;
  text = text
    .replace(/\*\*/g, '')
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*-{3,}[ \t]*$/gm, '');
  if (text !== beforeDecor) fixes.push('清除残留 ** / # 装饰');

  // 门槛:六段齐全 / 有镜头 / 台词逐字恰好一次(且在 detailed_description 段内——
  // 防修正轮的「修改说明」清单混入计数,bench-alley-04 实测形态)/ 无幻觉媒体 / 无残留装饰
  for (const s of RESCUE_SECTIONS) {
    if (!new RegExp(`^${s}:`, 'm').test(text)) return undefined;
  }
  if (!/^\[Shot 1\]/m.test(text)) return undefined;
  const dd = text.match(/^detailed_description:\s*\n([\s\S]*?)(?=^overall_soundscape:)/m);
  if (!dd) return undefined;
  for (const d of dialogue) {
    const esc = escapeRegExp(d.text);
    const re = new RegExp(`<d>\\s*\\[[^\\]]*\\]\\s*${esc}\\s*</d>`, 'g');
    if ([...text.matchAll(re)].length !== 1) return undefined; // 缺失(0)属内容缺失不自愈
    if (!dd[1].match(re)) return undefined; // 不在镜头段内(在说明/其他段)不收
  }
  if (/\*\*/.test(text) || /<Video\s*\d/.test(text)) return undefined;

  return { text: text.trim() + '\n', fixes };
}

/**
 * 从 brief 响应提取 IR 文档文本(作为 processed_prompt 使用,与 official 云端的
 * task.content.prompt / skill 的改写全文同位)。
 * 5090 实测口径(2026-10-28):响应三层 presentation/plan/ir;ir 为对象,文档文本
 * 在 ir.prompt(另含 sections/manifest/target 等结构);ir 字符串形态兜底。
 */
export function extractOpenH3IrText(resp: unknown): string {
  const r = resp as any;
  const ir = r?.ir;
  const text =
    typeof ir === 'string' ? ir : (ir?.prompt || ir?.document || ir?.text || '').toString();
  const trimmed = (text || '').trim();
  if (!trimmed) {
    const keys = r && typeof r === 'object' ? Object.keys(r).join(',') : typeof r;
    throw new Error(`brief 响应未含 ir 文档(顶层键: ${keys});完整响应: ${JSON.stringify(r)?.slice(0, 300)}`);
  }
  return trimmed;
}

/**
 * 图片覆盖检查:产物 brief 全文里被引用(<Picture N>)的编号集合,返回未被引用的
 * 编号列表(1 起)。2026-10-30 生产实测:h3ir 会给出 status=ready 但 analyzer/写作
 * 主动剪枝的产物——7 张附件(3 角色脸+装束配对 + 场景)只给前 2 张建 Subject,
 * 其余 4 张零引用(公共层装配与配对 note 均正确,丢图发生在服务端)。ready ≠ 全覆盖,
 * 调用方按缺口阈值判劣稿进重试循环(每次重新采样,analyzer 有不稳定性,重跑可恢复)。
 */
export function findUnreferencedPictures(
  irText: string,
  totalCount: number,
): number[] {
  const referenced = new Set<number>();
  for (const m of irText.matchAll(/<Picture (\d+)>/g)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= totalCount) referenced.add(n);
  }
  const missing: number[] = [];
  for (let n = 1; n <= totalCount; n++) {
    if (!referenced.has(n)) missing.push(n);
  }
  return missing;
}

/**
 * 探测 h3ir 服务能力(GET /v1/capabilities):启动时打横幅日志用,不通过不阻塞
 * 启动(服务可能晚于本后端拉起)。返回 null=不可达(调用方仅记日志)。
 */
export async function fetchOpenH3Capabilities(
  baseUrl: string,
  timeoutMs: number,
): Promise<unknown | null> {
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/capabilities`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/**
 * 上传失败的参考图标签重编号:prompt 中 <Picture N> 按存活序重排,失败编号的
 * 标记整体删除(与 comfyui 适配器取料失败的重编号语义一致)。
 * 超出 total 的编号不动(防御:衍生尾帧后置拼接发生在 IR 之后,理论上不出现)。
 * @param prompt     原始提示词(含 <Picture N> 标签)
 * @param failedZeroBased 上传失败的图片下标(0 起,对应 <Picture 下标+1>)
 * @param total      原参考图总数
 */
export function renumberPictureTags(
  prompt: string,
  failedZeroBased: number[],
  total: number,
): string {
  const failed = new Set(failedZeroBased.map((i) => i + 1));
  let next = 0;
  const remap = new Map<number, number | null>(); // null = 删除标记
  for (let no = 1; no <= total; no++) {
    remap.set(no, failed.has(no) ? null : ++next);
  }
  return prompt.replace(/<Picture (\d+)>/g, (m, d) => {
    const no = Number(d);
    if (!remap.has(no)) return m;
    const to = remap.get(no);
    return to === null ? '' : `<Picture ${to}>`;
  });
}
