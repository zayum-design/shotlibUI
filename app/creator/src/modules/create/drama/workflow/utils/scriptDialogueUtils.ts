/**
 * 剧本对白解析工具（剧本对白预览用）
 *
 * 依据剧本模板格式（SCRIPT_GENERATION.md）解析：
 * - 对白行：`角色名：「台词内容」`（兼容 "" '' 引号；行尾允许 （动作提示） 注释）
 * - 角色简介：`# 人物关系` 段内 `- 角色名：性别，年龄，身份/职业，性格关键词，视觉特征`
 */

/** 单条对白 */
export interface ParsedDialogueLine {
  /** 角色名（与剧本中一致） */
  name: string;
  /** 台词文本（已清理引号与括号内动作/情绪注释） */
  text: string;
}

/** 对白预览中的角色信息 */
export interface ParsedDialogueCharacter {
  name: string;
  /** 人物关系段的角色简介（无则为空） */
  description?: string;
  /** 性别（男/女，从简介首段提取，供音色过滤） */
  gender?: string;
  /** 角色已保存的音色提示词（text_prompt），优先于简介生成的声音描述 */
  voicePrompt?: string;
  /** 对白条数 */
  lineCount: number;
  /** 前 3 句台词摘录（简介缺失时供 AI 匹配音色参考） */
  sampleLines: string[];
}

// 对白行：角色名（1-12字，不含空白/标点/标记符）+ 冒号 + 引号包裹的台词。
// 引号兼容多种形态（防模型输出漂移）：直角「」、『』、直双引号 ""、单引号 ''、中文弯引号 “ ”
// 对白行：姓名（1-12 字，允许连字符年龄后缀如「林小满-童年」）+ 全角或半角冒号 + 引号台词
const DIALOGUE_RE =
  /^([^\s：「'"“‘【#·（(]{1,14})\s*[：:]\s*(?:「([^」\n]+)」|『([^』\n]+)』|"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”)\s*(?:[（(][^）)]*[）)])?\s*$/;

// 人物关系段内的角色简介行：`- 角色名：性别，年龄，...`（允许缩进）。
// 兼容模型输出漂移：编号列表（1. ）、加粗（**名**）、圆点/星号；跳过 `- 角色A —[关系]→ 角色B：说明` 关系行
const RELATION_CHARACTER_RE = /^\s*(?:[-•*]|\d+[.、)])\s*\*{0,2}(.+?)\*{0,2}\s*[：:]\s*(.+)$/;

/** 清理台词中的括号注释（动作/情绪提示不送 TTS） */
function cleanDialogueText(raw: string): string {
  return raw
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从人物关系段提取角色简介表 */
function parseRelationCharacters(script: string): Map<string, string> {
  const result = new Map<string, string>();
  const sectionMatch = script.match(/#\s*人物关系\s*\n([\s\S]*?)(?=\n#\s|\n##\s|$)/);
  if (!sectionMatch) return result;
  for (const line of sectionMatch[1].split('\n')) {
    const m = line.match(RELATION_CHARACTER_RE);
    if (!m) continue;
    // 关系行（角色A —[关系]→ 角色B：说明）不是角色简介，跳过
    if (m[1].includes('—') || m[1].includes('→')) continue;
    const name = m[1].trim();
    const desc = m[2].trim();
    if (name && desc && !result.has(name)) result.set(name, desc);
  }
  return result;
}

/**
 * 名称归并匹配（对候选名集合执行）：
 * 剧本生成的对白行常把动作描写粘在人名后（如「钱一兰头也不抬：」「陈桂英朝里屋：」），
 * 或人物关系段用简称而对白用全名（标准名「桂英」vs 对白「陈桂英」）。
 * 匹配优先级（同级取最长候选名）：
 * 1. 完全相等
 * 2. 行名以候选名开头（人名+动作后缀）：钱一兰头也不抬 → 钱一兰
 * 3. 候选名出现在行名头部（含姓的全名+动作，候选名为简称）：陈桂英朝里屋 → 桂英
 * 4. 候选名以行名结尾（对白用简称，候选名为全名）：桂英 → 陈桂英
 * 未匹配时返回 null
 */
function matchNameAmong(lineName: string, candidates: string[]): string | null {
  if (candidates.includes(lineName)) return lineName;

  // 2. 人名+动作后缀：行名以候选名开头
  const prefixMatch = candidates
    .filter((n) => n.length >= 2 && n.length < lineName.length && lineName.startsWith(n))
    .sort((a, b) => b.length - a.length)[0];
  if (prefixMatch) return prefixMatch;

  // 3. 含姓全名+动作：候选名出现在行名前 2 字内（容忍一个姓氏字符）
  const headMatch = candidates
    .filter((n) => {
      if (n.length < 2 || n.length >= lineName.length) return false;
      const idx = lineName.indexOf(n);
      return idx > 0 && idx <= 2;
    })
    .sort((a, b) => b.length - a.length)[0];
  if (headMatch) return headMatch;

  // 4. 对白用简称：候选名以行名结尾
  const suffixMatch = candidates
    .filter((n) => n.length >= 2 && n.length > lineName.length && n.endsWith(lineName))
    .sort((a, b) => b.length - a.length)[0];
  if (suffixMatch) return suffixMatch;

  return null;
}

/**
 * 行内多句切分（2026-11-16）：模型不守「一句一行」格式时，把一行里的多句
 * 「角色名：台词」按**已知角色名**的边界切开。
 *
 * 触发场景（实测）：模型把一拍的 5-8 句台词挤成一行且不带引号——
 *   「相思豆：野姐，韩大炮今天真会来？野花香：不来好说，我把他承认书发广场舞群。」
 * 逐行正则整行不匹配 ⇒ 台词**凭空消失**（对白预览 / 音色匹配 / TTS 全丢），
 * 且片段分解会照抄这个排布 ⇒ 成片变成"一句一个镜"的碎片（实测一集 100+ 片段）。
 *
 * 保守策略（避免把动作描写误切成台词）：
 * - 锚点只用**已知角色名**（人物关系段标准名 + 已按标准格式解析出的原始名）
 * - 只有同一行出现 **≥2 个**「已知角色名 + 冒号」时才切分
 * - 引号包裹时取引号内，否则取整段（去掉紧跟冒号后的标点）
 */
function splitInlineDialogueParts(
  line: string,
  knownNames: string[],
): Array<{ rawName: string; text: string }> {
  const names = knownNames
    .filter((n) => n && n.length >= 2 && n.length <= 14)
    .sort((a, b) => b.length - a.length);
  if (names.length === 0) return [];

  // 收集所有「已知角色名 + ：」的位置
  const marks: Array<{ start: number; end: number; name: string }> = [];
  for (const name of names) {
    let from = 0;
    for (;;) {
      const idx = line.indexOf(name, from);
      if (idx < 0) break;
      const after = line.slice(idx + name.length);
      const colon = after.match(/^\s*[：:]/);
      if (colon) {
        marks.push({ start: idx, end: idx + name.length + colon[0].length, name });
      }
      from = idx + name.length;
    }
  }

  // 已知角色名之外的说话人：启发式识别「2-4 字中文 + ：」，且**必须紧跟在句末标点之后**
  // （或位于行首）⇒ 才算一句新台词的开头。靠这条把"……发广场舞群。美美：那、那你不难过吗？"
  // 里的「美美」也切出来（该角色可能不在人物关系段里）。
  const generic = /([一-龥]{2,4})\s*[：:]/g;
  let gm: RegExpExecArray | null;
  while ((gm = generic.exec(line)) !== null) {
    const start = gm.index;
    const name = gm[1];
    if (names.includes(name)) continue; // 已知角色名已收
    const before = line.slice(0, start).trim();
    const atLineStart = before === '';
    const afterSentenceEnd = /[。？！…」"’）)]$/.test(before);
    if (!atLineStart && !afterSentenceEnd) continue;
    marks.push({ start, end: start + gm[0].length, name });
  }

  if (marks.length < 2) return [];
  marks.sort((a, b) => a.start - b.start);

  // 去掉被更长标记包含的（如「王总」被「王总的老婆」覆盖）
  const kept = marks.filter(
    (mk, i) =>
      !marks.some(
        (other, j) => j !== i && other.start < mk.start && other.end >= mk.end,
      ),
  );

  const out: Array<{ rawName: string; text: string }> = [];
  for (let i = 0; i < kept.length; i++) {
    const seg = line
      .slice(kept[i].end, i + 1 < kept.length ? kept[i + 1].start : line.length)
      .trim();
    const text = cleanDialogueText(extractInlineText(seg));
    if (!text) continue;
    out.push({ rawName: kept[i].name, text });
  }
  return out;
}

/** 从行内段落里取台词正文：有引号取引号内，否则去首尾标点 */
function extractInlineText(seg: string): string {
  const quoted = seg.match(/[「『"“]([^」』"”\n]+)[」』"”]/);
  if (quoted) return quoted[1];
  return seg.replace(/^[，,。、：:\s]+/, '').trim();
}

/**
 * 解析剧本中的对白与说话角色（两遍扫描自举归并）：
 *
 * pass1 收集全部说话人原始名 + 人物关系段标准名；
 * pass2 归并——即使人物关系段解析失败（深度思考模型输出格式漂移），
 * 也能靠对白行自身的「短名吸收长名」完成归并（如「钱一兰把野菜轻轻放进篮子」→「钱一兰」），
 * 不再完全依赖关系段。
 */
export function parseScriptDialogues(script: string): {
  dialogues: ParsedDialogueLine[];
  characters: ParsedDialogueCharacter[];
} {
  const relationCharacters = parseRelationCharacters(script);
  const standardNames = Array.from(relationCharacters.keys());

  // ===== pass1：收集对白行（原始名 + 台词）=====
  // 模型偶尔不守"一句一行 + 直角引号"的格式，把一拍的台词挤成一行（实测：
  // 「相思豆：野姐，韩大炮今天真会来？野花香：不来好说…」）⇒ 逐行正则整行不匹配，
  // 台词会**凭空消失**（对白预览/音色匹配/TTS 全部丢）。所以这里加一道行内切分兜底。
  const rawLines: Array<{ rawName: string; text: string }> = [];
  const pendingLines: string[] = [];
  for (const rawLine of script.split('\n')) {
    // ⚠️ 剥掉行首的节拍标记：模型常把「【片段节拍N】」与该拍的**第一句台词写在同一行**
    // （实测：`【片段节拍2】相思豆：「野姐…」`）⇒ 不剥则整行不匹配 ⇒ 那一句凭空丢失。
    const line = rawLine
      .trim()
      .replace(/^【\s*片段节拍\s*\d+\s*】\s*/, '')
      .trim();
    // 跳过列表项与标记行（场景形象照行 `- 角色A：「形象照名称」——描述` 以 - 开头，被正则的角色名字符集排除）
    const m = line.match(DIALOGUE_RE);
    if (!m) {
      if (line && !/^[-*•·]/.test(line) && !/^\d+[.、)]/.test(line)) pendingLines.push(line);
      continue;
    }
    const rawName = m[1].trim();
    const rawText = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '').trim();
    const text = cleanDialogueText(rawText);
    if (!rawName || !text) continue;
    rawLines.push({ rawName, text });
  }

  // ===== pass1b：行内多句切分（模型不守格式时的兜底）=====
  // 锚点 = 人物关系段标准名 + 已按标准格式解析出的原始名；切分只在**同一行出现 ≥2 个
  // 已知角色名 + 冒号**时才做（避免把动作描写误切成台词）。
  const knownNames = Array.from(new Set([...standardNames, ...rawLines.map((l) => l.rawName)]));
  for (const line of pendingLines) {
    const parts = splitInlineDialogueParts(line, knownNames);
    for (const p of parts) {
      rawLines.push({ rawName: p.rawName, text: p.text });
      if (!knownNames.includes(p.rawName)) knownNames.push(p.rawName);
    }
  }

  // ===== 自举归并映射：每个原始名 → 规范名 =====
  // 候选集 = 关系段标准名（优先）+ 全部对白原始名（关系段解析失败时的兜底来源）
  const allRawNames = Array.from(new Set(rawLines.map((l) => l.rawName)));
  const candidatePool = [...standardNames, ...allRawNames];
  const nameMap = new Map<string, string>();
  for (const rawName of allRawNames) {
    // 优先在关系段标准名中匹配；匹配不到再与其它对白原始名互匹配（短名吸收长名）
    const matched =
      matchNameAmong(rawName, standardNames) ??
      matchNameAmong(
        rawName,
        candidatePool.filter((n) => n !== rawName),
      );
    if (matched) {
      nameMap.set(rawName, matched);
    } else if (rawName.length > 3) {
      // 兜底：长名无任何锚点（该角色的纯名从未在对白/关系段出现，如「钱墨线拍着炕席」），
      // 截取前 3 字（中文人名主流长度）作为规范名；若其纯名后续出现会经规则 2 自动归并到同一角色
      nameMap.set(rawName, rawName.slice(0, 3));
    } else {
      nameMap.set(rawName, rawName);
    }
  }

  // ===== pass2：按归并名构建对白与角色 =====
  const dialogues: ParsedDialogueLine[] = [];
  const characterMap = new Map<string, ParsedDialogueCharacter>();

  for (const { rawName, text } of rawLines) {
    const name = nameMap.get(rawName) || rawName;

    dialogues.push({ name, text });

    let character = characterMap.get(name);
    if (!character) {
      const description = relationCharacters.get(name) || '';
      // 简介首段为 男/女 时提取为性别
      let gender: string | undefined;
      let descRest = description;
      if (description) {
        const firstSegment = description.split(/[，,]/)[0]?.trim();
        if (firstSegment === '男' || firstSegment === '女') {
          gender = firstSegment;
          descRest = description.slice(firstSegment.length).replace(/^[，,]/, '').trim();
        }
      }
      character = {
        name,
        description: descRest || undefined,
        gender,
        lineCount: 0,
        sampleLines: [],
      };
      characterMap.set(name, character);
    }
    character.lineCount += 1;
    if (character.sampleLines.length < 3) {
      character.sampleLines.push(text.length > 30 ? `${text.slice(0, 30)}…` : text);
    }
  }

  return { dialogues, characters: Array.from(characterMap.values()) };
}

// ============ 片段对白提取（Step 3 片段对白预览用） ============

/** 角色参考音频（会话级：base64 随生成请求上传，objectUrl 供本地试听） */
export interface ReferenceAudio {
  base64: string;
  fileName: string;
  objectUrl: string;
}

/** base64 音频 → blob URL（会话级试听，不入持久化） */
export function base64ToBlobUrl(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
}

/** 片段对白分组：一个片段 = 一个语音生成批次（一段连续音频） */
export interface EpisodeDialogueGroup {
  episodeId: string;
  episodeTitle: string;
  /** 本片段的分镜对白（按分镜顺序） */
  lines: ParsedDialogueLine[];
}

/** 分镜提示词中的角色标记（character-id 稳定，展示名可能经名字替换漂移） */
const ROLE_MARKER_RE = /@<role\s+[^>]*character-id="([^"]+)"[^>]*>([^<]*)<\/role>/g;

/** 旁白角色名（分镜对白未绑定说话角色标记时的兜底） */
export const NARRATOR_NAME = '旁白';

/**
 * 定位单条分镜对白的说话人：
 * 对白以 {对白} 格式嵌在分镜提示词中，且紧跟在说话角色的动作/表情描述之后，
 * 故取对白位置之前最近的 @<role> 标记为说话人（character-id 优先映射角色真名）。
 * 提示词中找不到对白原文（名字替换漂移）时退而匹配 {…} 括号块内容；
 * 全部失败时归为旁白。
 */
function findShotSpeaker(
  shot: { prompt?: string; dialogue?: string },
  characters: Array<{ id: string; name: string }>,
): string {
  const prompt = shot.prompt || '';
  const dialogue = (shot.dialogue || '').trim();
  if (!prompt || !dialogue) return NARRATOR_NAME;

  // 定位对白在提示词中的位置
  let idx = prompt.indexOf(dialogue);
  if (idx < 0) {
    const braceRe = /\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = braceRe.exec(prompt)) !== null) {
      if (m[1].trim() === dialogue) {
        idx = m.index;
        break;
      }
    }
  }

  // 取对白位置之前最近的 @<role> 标记（idx<0 时用整个提示词兜底）
  const before = idx >= 0 ? prompt.slice(0, idx) : prompt;
  let speakerId = '';
  let markerName = '';
  let m: RegExpExecArray | null;
  const re = new RegExp(ROLE_MARKER_RE.source, 'g');
  while ((m = re.exec(before)) !== null) {
    speakerId = m[1];
    markerName = m[2].trim();
  }
  if (speakerId) {
    const c = characters.find((ch) => ch.id === speakerId);
    if (c) return c.name;
  }
  const cleanMarkerName = markerName.replace(/[​‌‍﻿]/g, '').trim();
  if (cleanMarkerName) return cleanMarkerName;

  // 后续 shot 允许省图片标记但保留角色全名:按对白前最近出现的清单名回源,
  // 防止把「林宸……{台词}」误归旁白;真正没有名字的才归旁白。
  // 守卫:仅当说话子句含「说/道/喊/问/答/念/嘟囔/嘀咕」等动词时才回源,
  // 避免把旁白/画外音误判给前文任意角色名(如场景描述里偶然出现的人名)。
  const speakVerbRe = /(?:说|道|喊|问|答|念|嘟囔|嘀咕|低声|开口|脱口|回|应)/;
  const lastSentence = before.split(/[。！？；\n]/).pop() || before;
  if (!speakVerbRe.test(lastSentence)) return NARRATOR_NAME;

  let nearest = -1;
  let speaker = '';
  for (const c of characters) {
    const name = (c.name || '').trim();
    if (!name) continue;
    const pos = before.lastIndexOf(name);
    if (pos > nearest) {
      nearest = pos;
      speaker = c.name;
    }
  }
  return speaker || NARRATOR_NAME;
}

/**
 * 角色名匹配：候选名与角色名完全相等、互为前缀（角色名带年龄后缀
 * 「贺楠楠-青年」而对白文本用基名「贺楠楠」）均视为同一角色。
 * 命中多个角色时取名字最长者，未命中返回 null。
 */
function matchCharacterName(candidate: string, characters: Array<{ id: string; name: string }>): string | null {
  const matched = characters
    .filter((c) => c.name === candidate || c.name.startsWith(candidate) || candidate.startsWith(c.name))
    .sort((a, b) => b.name.length - a.name.length);
  return matched.length > 0 ? matched[0].name : null;
}

/** 对白文本内的说话人前缀：姓名（1-12 字，不含标点/空白/冒号）+ 全角或半角冒号 */
const DIALOGUE_SPEAKER_RE = /([^\s：:，,。！!？?；;"'"「」『』（）()]{1,12})[：:]/g;

/**
 * 拆分复合分镜对白：分镜生成模型常把多角色对话合并进一个分镜的对白字段
 * （如「李丝丝：有人？…我先坐这儿。贺楠楠：你坐前面去，听得清楚。」），
 * 按文本内嵌的已知名角色名前缀切分为独立对白行；
 * 无内嵌说话人前缀时整条归提示词解析出的说话人（fallbackSpeaker）。
 */
function splitCompositeDialogue(
  text: string,
  characters: Array<{ id: string; name: string }>,
  fallbackSpeaker: string,
): ParsedDialogueLine[] {
  // 收集全部命中已知角色的说话人前缀位置
  const marks: Array<{ start: number; end: number; speaker: string }> = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(DIALOGUE_SPEAKER_RE.source, 'g');
  while ((m = re.exec(text)) !== null) {
    const speaker = matchCharacterName(m[1].trim(), characters);
    if (speaker) marks.push({ start: m.index, end: re.lastIndex, speaker });
  }

  if (marks.length === 0) {
    return [{ name: fallbackSpeaker, text }];
  }

  const lines: ParsedDialogueLine[] = [];
  // 首个说话人前缀之前的文本（动作残留等）并入其台词
  const preamble = text.slice(0, marks[0].start).trim();
  for (let i = 0; i < marks.length; i++) {
    const content = text.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].start : undefined).trim();
    const body = i === 0 && preamble ? `${preamble}${content}` : content;
    if (body) lines.push({ name: marks[i].speaker, text: body });
  }
  if (lines.length === 0) return [{ name: fallbackSpeaker, text }];
  return lines;
}

/**
 * 从各片段的分镜中提取对白（Step 3 片段对白预览数据源）：
 * - 遍历片段 → 分镜，提取有对白的分镜（跳过软删除/重复 id 片段）
 * - 每条对白解析说话人（分镜提示词中对白前最近的 @<role> 标记，未命中归旁白）
 * - 同时汇总出场角色（含简介/性别/台词摘录），供参考音频与声音定义使用
 */
export function extractEpisodeDialogueGroups(
  episodes: Array<{
    id: string;
    title?: string;
    deleted?: boolean;
    shots?: Array<{ id?: string; dialogue?: string; prompt?: string }>;
  }>,
  characters: Array<{
    id: string;
    name: string;
    gender?: string;
    age?: string | number;
    description?: string;
    voicePrompt?: string;
  }>,
): { groups: EpisodeDialogueGroup[]; characters: ParsedDialogueCharacter[] } {
  const groups: EpisodeDialogueGroup[] = [];
  const characterMap = new Map<string, ParsedDialogueCharacter>();
  const seenIds = new Set<string>();

  for (const ep of episodes) {
    if (!ep || ep.deleted || !ep.id || seenIds.has(ep.id)) continue;
    seenIds.add(ep.id);

    const lines: ParsedDialogueLine[] = [];
    for (const shot of ep.shots || []) {
      const text = cleanDialogueText(shot.dialogue || '');
      if (!text) continue;
      // 先按提示词解析说话人，再按文本内嵌角色名前缀拆分复合对白（多角色合并字段）
      const fallbackSpeaker = findShotSpeaker(shot, characters);
      lines.push(...splitCompositeDialogue(text, characters, fallbackSpeaker));
    }
    if (lines.length === 0) continue;

    groups.push({ episodeId: ep.id, episodeTitle: ep.title || '', lines });

    for (const line of lines) {
      let c = characterMap.get(line.name);
      if (!c) {
        const src = characters.find((ch) => ch.name === line.name);
        const gender = src?.gender;
        c = {
          name: line.name,
          description: src?.description || undefined,
          gender: gender === '男' || gender === '女' ? gender : undefined,
          voicePrompt: src?.voicePrompt || undefined,
          lineCount: 0,
          sampleLines: [],
        };
        characterMap.set(line.name, c);
      }
      c.lineCount += 1;
      if (c.sampleLines.length < 3) {
        c.sampleLines.push(line.text.length > 30 ? `${line.text.slice(0, 30)}…` : line.text);
      }
    }
  }

  return { groups, characters: Array.from(characterMap.values()) };
}

// ============ 批次提示词组装（剧本/片段对白预览共用） ============

/**
 * 将角色简介翻译为官方音色提示词格式的声音描述：
 * 「年龄段+性别，嗓音特质词…」（参照官方示例「中青年男性，台湾口音，嗓音低沉，浑厚，富有磁性，成熟」），
 * 不复述人物小传原文（视觉特征等与声音无关的信息裁剪掉）。
 */
export function buildVoiceDescription(c: ParsedDialogueCharacter): string {
  // 旁白无角色简介，用解说声线描述兜底
  if (c.name === NARRATOR_NAME) return '语气平实自然、吐字清晰的解说声音';

  // 优先使用角色已保存的音色提示词（text_prompt，剧本分解时生成/用户可编辑），
  // 不再由简介临时推断声音（简介推断曾与实际音色不符，见 2026-10-10 生产反馈）
  const saved = (c.voicePrompt || '').trim();
  if (saved) return saved;

  // 裁剪视觉特征等与声音无关的段落
  const desc = (c.description || '').split(/视觉特征|外貌/)[0];

  // 性别兜底：gender 字段缺失时先尝试从简介推断（剧本分解 LLM 可能漏标），
  // 推断不出则保持中性——绝不武断默认女声（未知性别一律女声会让男性角色
  // 系统性出女声）
  let gender = c.gender === '男' ? '男' : c.gender === '女' ? '女' : '';
  if (!gender) {
    if (/他|男性|男生|男友|丈夫|老公|爸爸|父亲|爹|哥哥|爷爷|叔叔|伯伯|男士|男主|少年|少男|小伙子/.test(desc)) {
      gender = '男';
    } else if (/她|女性|女生|女友|妻子|老婆|妈妈|母亲|娘|姐姐|奶奶|阿姨|女士|女主|少女|姑娘/.test(desc)) {
      gender = '女';
    }
  }

  // 年龄 → 官方式年龄段词，并保留具体年龄数字（如「28岁的中青年女声」「约52岁的老年女声」）
  const ageMatch = desc.match(/(约\s*|大约)?(\d+)\s*岁/);
  const age = ageMatch ? parseInt(ageMatch[2], 10) : NaN;
  let band: string;
  if (Number.isFinite(age)) {
    if (age <= 12) band = gender === '男' ? '男童' : gender === '女' ? '女童' : '童声';
    else if (age <= 17) band = gender === '男' ? '少年男声' : gender === '女' ? '少女声' : '少年声音';
    else if (age <= 35) band = gender === '男' ? '中青年男声' : gender === '女' ? '中青年女声' : '青年声音';
    else if (age <= 50) band = gender === '男' ? '中年男声' : gender === '女' ? '中年女声' : '中年声音';
    else band = gender === '男' ? '老年男声' : gender === '女' ? '老年女声' : '老年声音';
    const approx = ageMatch?.[1] ? '约' : '';
    band = `${approx}${age}岁的${band}`;
  } else if (/(婆婆|奶奶|老太|老爷|大爷)/.test(desc)) {
    band = gender === '男' ? '老年男声' : gender === '女' ? '老年女声' : '老年声音';
  } else {
    band = gender === '男' ? '男声' : gender === '女' ? '女声' : '自然嗓音';
  }

  // 人设关键词 → 嗓音特质词（按命中顺序取前 3 个）。
  // 只描述静态声线（音色/质感/气质），不含条件性语气与演绎指令——
  // 台词的语气演绎统一交给末尾的「语气贴合台词情绪」，避免「护犊时语气急切」
  // 之类的场景语气与温柔台词冲突
  const VOICE_TRAIT_RULES: Array<[RegExp, string]> = [
    [/性子硬|强硬|强势|泼辣|厉害|能扛|护孩|护犊/, '嗓音硬朗有力'],
    [/倔|执拗/, '带着倔强劲'],
    [/温柔|体贴|贤惠|慈祥|暖心/, '嗓音温软柔和'],
    [/沉稳|稳重|成熟|老练|可靠/, '嗓音沉稳'],
    [/活泼|元气|开朗|阳光|俏皮/, '嗓音清亮明快'],
    [/阴鸷|狠|毒|冷厉|冷酷|霸道/, '嗓音低沉冷厉'],
    [/病弱|咳嗽|虚弱|体弱|病劳/, '嗓音虚弱沙哑'],
    [/疲惫|憔悴|操劳|辛苦/, '带着疲惫沙哑感'],
    [/娇|撒娇|甜美|甜妹/, '嗓音甜美软糯'],
    [/御姐|女王|气场|霸气/, '嗓音低沉有气场'],
    [/精明|算计|市侩|绕弯/, '带着市井精明气'],
    [/懂事|乖巧|听话/, '嗓音稚嫩乖巧'],
    [/沉默寡言|寡言|内向|文静/, '声音轻缓内敛'],
  ];
  const traits = VOICE_TRAIT_RULES.filter(([re]) => re.test(desc))
    .map(([, t]) => t)
    .slice(0, 3);

  return [band, ...traits].join('，');
}

/**
 * 组装单批次完整剧本式提示词：
 * 开头为本批出场角色的声音定义（refSlotByName 命中的参考音频角色以 @音频N 引用，
 * N 为调用方分配的参考编号；无参考角色用官方格式声音描述），随后逐句对白
 * （参考角色台词行内再次引用 @音频N 强化绑定）。
 */
export function buildBatchPrompt(
  lines: ParsedDialogueLine[],
  allCharacters: ParsedDialogueCharacter[],
  refSlotByName: Map<string, number>,
): string {
  // 本批出场角色（保持原始顺序去重）
  const seen = new Set<string>();
  const members: ParsedDialogueCharacter[] = [];
  for (const d of lines) {
    if (!seen.has(d.name)) {
      seen.add(d.name);
      const c = allCharacters.find((ch) => ch.name === d.name);
      if (c) members.push(c);
    }
  }

  const definitions = members
    .map((c) => {
      const slot = refSlotByName.get(c.name);
      if (slot) {
        return `${c.name}的声音与@音频${slot}完全一致（保持其音色、年龄感与说话风格）`;
      }
      // 官方音色提示词格式：年龄段+性别，嗓音特质（如「中青年女声，嗓音硬朗有力」）
      return `${c.name}是${buildVoiceDescription(c)}`;
    })
    .join('\n');

  const dialogueLines = lines
    .map((d) => {
      const slot = refSlotByName.get(d.name);
      return slot
        ? `${d.name}用与@音频${slot}完全一致的声音，语气贴合台词情绪，说：「${d.text}」`
        : `${d.name}用贴合台词情绪的语气说：「${d.text}」`;
    })
    .join('\n');

  return `${definitions}\n\n${dialogueLines}`;
}
