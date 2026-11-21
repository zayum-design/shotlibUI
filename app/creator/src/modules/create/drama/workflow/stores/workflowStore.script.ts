import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { resetMinimaxH3IrApi } from '../api/episodeApi';
import { invalidateIrPrewarm } from './workflowStore.irEntry';
import type { AssetPromptChanges, AssetPromptChangeItem, EpisodePromptChanges, EpisodePromptChangeItem, MissingCharacterInput, ReviewScriptResponse, ReviewStreamEvent, ReviewEpisodesStreamEvent } from '../api/scriptApi';
import { completeCharactersApi } from '../api/scriptApi';
import { saveWorkflowStateToLocal, generateShotPrompt } from '../utils/workflowUtils';
import { convertPromptToHtml, injectPortraitMarkers, stripPromptToText } from './workflowStore.episode.utils';
import { trimPortraitsToEpisodeQuota } from '../utils/portraitSlots';
import { MAX_PORTRAITS_PER_CHARACTER } from '@/shared/types/index';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { shouldPreview, triggerPreview, persistWorkflowState, saveToServer, notifyScriptGenerated } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';
import { saveGuard } from '../utils/workflowSaveGuard';
import { useLoadingStore } from '@/shared/stores/useLoadingStore';

/**
 * 深度思考增量 → loading 思考行管道：按换行切行逐行展示，
 * 行内残留由调用方在流结束后 flush（生成/校验/片段流式共用）
 */
export function createThinkingSink(appendLine: (line: string) => void) {
  let buffer = '';
  return {
    push(delta: string) {
      buffer += delta;
      const parts = buffer.split('\n');
      buffer = parts.pop() || '';
      for (const p of parts) {
        const t = p.trim();
        if (t) appendLine(t);
      }
    },
    flush() {
      if (buffer.trim()) {
        appendLine(buffer.trim());
        buffer = '';
      }
    },
  };
}

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/** 新增片段的分镜时长归一化：单镜 1-maxTotal s，且合计 ≤ maxTotal（视频模型硬上限）。
 * LLM 输出可能超限，按比例向下压缩（每镜保底 1s），避免视频生成失败/尾部镜头被截断 */
const normalizeAddedShotDurations = (shots: any[], maxTotal = 15): number[] => {
  const durations = shots.map((s) => Math.min(Math.max(s?.duration || 5, 1), maxTotal));
  const total = durations.reduce((sum, d) => sum + d, 0);
  if (total <= maxTotal) return durations;
  const scale = maxTotal / total;
  return durations.map((d) => Math.max(1, Math.floor(d * scale)));
};

/**
 * 形象照名称补齐角色名前缀（如「平妻常服照」→「柳氏-平妻常服照」）。
 * 命名规则要求「角色名-时间场景装照」以保证跨角色全局唯一（分镜提示词按名称精确匹配
 * 形象照引用，重名会关联到错误角色），但 LLM 在续集（第2集+）中经常漏加前缀，这里统一兜底：
 * 1) 已是「角色名…」开头 → 不动；
 * 2) 年龄阶段拆分角色：新格式「本名-年龄段」（如 李丝丝-青年）、旧格式「本名（年龄段）」
 *    （存量项目，如 李丝丝（成年））——形象照已以其本名开头 → 不重复拼接；
 *    以年龄段开头（如「青年-居家便装照」）→ 替换为完整角色名前缀（李丝丝-青年-居家便装照）；
 * 3) 以角色名的后缀开头（如 孙悟空/「悟空-…」、贴身丫鬟/「丫鬟-…」）→ 替换为全名前缀，避免别名歧义；
 * 4) 其他 → 直接补上「角色名-」前缀。
 * 该归一化是幂等的，且发生在形象照写入 store 之前，下游角色清单/标记注入/名称匹配全部用新名。
 */
const AGE_STAGES = ['童年', '少年', '青年', '中年', '晚年', '老年', '成年'];

/** 解析年龄阶段拆分角色的本名与年龄段：兼容新格式「本名-年龄段」与旧格式「本名（年龄段）」 */
const parseAgeStageName = (charName: string): { baseName: string; stage: string } | null => {
  // 旧格式全角括号：李丝丝（成年）
  const parenMatch = charName.match(/^(.+?)（([^（）]+)）$/);
  if (parenMatch) return { baseName: parenMatch[1], stage: parenMatch[2] };
  // 新格式半角横杠：李丝丝-青年（段名必须在已知年龄段词表内，避免误切「欧阳-锋」类真名）
  const dashIdx = charName.lastIndexOf('-');
  if (dashIdx > 0) {
    const stage = charName.slice(dashIdx + 1);
    if (AGE_STAGES.includes(stage)) {
      return { baseName: charName.slice(0, dashIdx), stage };
    }
  }
  return null;
};

const ensurePortraitNamePrefix = (charName: string | undefined, portraitName: string | undefined): string | undefined => {
  if (!charName || !portraitName) return portraitName;
  if (portraitName.startsWith(charName)) return portraitName;
  // 角色名已作为独立「-」分段出现（如 LLM 以「场2-李丝丝-幼儿园日常装」等场号前缀命名）
  // → 视为已带前缀，不再拼接（否则会出现「李丝丝-场2-李丝丝-…」的重复名称）
  const nameSegments = portraitName.split('-');
  if (nameSegments.includes(charName)) return portraitName;
  // 年龄阶段拆分角色：LLM 常以本名或年龄段作为形象照前缀
  const ageStage = parseAgeStageName(charName);
  if (ageStage) {
    const { baseName, stage } = ageStage;
    // 形象照已带本名前缀（如「李丝丝-青年居家便装照」「场2-李丝丝-青年-居家装」）→ 视为已有前缀，
    // 不再拼接（否则会出现「李丝丝-青年-李丝丝-…」的冗余名称）
    if (portraitName.startsWith(baseName) || nameSegments.includes(baseName)) return portraitName;
    // 以年龄段开头（如「青年-居家便装照」）→ 替换为完整角色名前缀，保证归属唯一
    if (portraitName.startsWith(stage)) {
      return `${charName}-${portraitName.slice(stage.length).replace(/^-/, '')}`;
    }
  }
  const dashIdx = portraitName.indexOf('-');
  if (dashIdx >= 2) {
    const head = portraitName.slice(0, dashIdx);
    // 前缀是角色名的后缀片段（≥2字），视为别名前缀，替换为全名
    if (head.length >= 2 && charName.endsWith(head)) {
      return `${charName}${portraitName.slice(dashIdx)}`;
    }
  }
  return `${charName}-${portraitName}`;
};

/**
 * 根据角色信息自动生成音色提示词 (text_prompt)
 * 优先使用 LLM 返回的 gender、age 字段，不再从 description 正则提取
 */
function generateVoicePromptFromDescription(
  character: { gender?: string; age?: string | number; description?: string }
): string {
  const desc = character.description || '';
  if (desc.trim().length === 0) {
    return '自然语速，情感丰富';
  }
  const parts: string[] = [];

  // 性别：直接使用 LLM 返回的字段
  if (character.gender === '女') {
    parts.push('女性');
  } else if (character.gender === '男') {
    parts.push('男性');
  }

  // 年龄：直接使用 LLM 返回的字段
  const age = character.age;
  if (typeof age === 'number') {
    if (age <= 5) parts.push('婴儿声');
    else if (age <= 25) parts.push('年轻');
    else if (age <= 50) parts.push('中年');
    else parts.push('老年');
  } else if (typeof age === 'string') {
    if (age.includes('婴儿') || age.includes('幼儿')) parts.push('婴儿声');
    else if (age.includes('少年') || age.includes('青年') || age.includes('年轻')) parts.push('年轻');
    else if (age.includes('中年')) parts.push('中年');
    else if (age.includes('老')) parts.push('老年');
  }

  // 口音/语种（从 description 提取，与音色选择无关）
  if (/粤语|广东话/.test(desc)) {
    parts.push('粤语口音');
  } else if (/四川|川普/.test(desc)) {
    parts.push('四川口音');
  } else if (/东北/.test(desc)) {
    parts.push('东北口音');
  } else if (/台湾/.test(desc)) {
    parts.push('台湾口音');
  } else if (/英文|英语|美式|英式|伦敦|纽约/.test(desc)) {
    parts.push('英文');
  } else if (/日本|日语|东京/.test(desc)) {
    parts.push('日语');
  } else {
    parts.push('普通话');
  }

  // 语调/音色特征（从 description 提取）
  if (/温柔|温婉|柔和|轻声|细语/.test(desc)) {
    parts.push('温柔');
  } else if (/低沉|浑厚|沙哑|磁性|沧桑/.test(desc)) {
    parts.push('低沉');
  } else if (/高亢|洪亮|嘹亮|清脆|响亮/.test(desc)) {
    parts.push('高亢');
  } else if (/冷|冷酷|冷漠|冰冷|淡然|淡漠/.test(desc)) {
    parts.push('冷淡');
  } else if (/活泼|开朗|轻快|阳光|俏皮/.test(desc)) {
    parts.push('活泼');
  } else if (/沉稳|稳重|成熟|内敛/.test(desc)) {
    parts.push('沉稳');
  }

  // 语速
  if (/快|急促|急切|匆忙/.test(desc)) {
    parts.push('语速偏快');
  } else if (/慢|迟缓|悠然|缓缓/.test(desc)) {
    parts.push('语速偏慢');
  } else {
    parts.push('语速中等');
  }

  const result = parts.join('，');
  return result.length > 200 ? result.substring(0, 200) : result;
}

interface TTSVoiceItem {
  speaker_id: string;
  name: string;
  category: string;
  language: string;
  dialect: string;
  features: string;
  gender: string;
}

/**
 * 根据角色信息自动匹配推荐 TTS 音色
 * 直接使用 LLM 返回的 gender、age 字段过滤，禁止从 description 正则提取
 */
function matchTTSSpeakerFromDescription(
  character: { name?: string; gender?: string; age?: string | number; description?: string },
  voices: TTSVoiceItem[]
): string | undefined {
  if (voices.length === 0) {
    return undefined;
  }

  // 性别：直接使用 LLM 返回的 gender 字段
  const charGender = character.gender;
  const gender: 'female' | 'male' | undefined =
    charGender === '女' ? 'female' : charGender === '男' ? 'male' : undefined;

  // 年龄：直接使用 LLM 返回的 age 字段
  let ageTag: 'baby' | 'young' | 'middle' | 'old' | undefined;
  const age = character.age;
  if (typeof age === 'number') {
    if (age <= 5) ageTag = 'baby';
    else if (age <= 25) ageTag = 'young';
    else if (age <= 50) ageTag = 'middle';
    else ageTag = 'old';
  } else if (typeof age === 'string') {
    if (age.includes('婴儿') || age.includes('幼儿')) ageTag = 'baby';
    else if (age.includes('少年') || age.includes('青年') || age.includes('年轻')) ageTag = 'young';
    else if (age.includes('中年')) ageTag = 'middle';
    else if (age.includes('老')) ageTag = 'old';
  }

  // 按性别筛选
  let candidates = voices;
  if (gender) {
    candidates = candidates.filter((v) => v.gender === gender);
  }
  if (candidates.length === 0) {
    candidates = voices;
  }

  // 按名称匹配度排序（越匹配的越靠前）
  const scored = candidates.map((v) => {
    let score = 0;
    const name = v.name;

    // 年龄匹配
    if (ageTag === 'young' && /小源|小|甜|桃|少|youth|young/.test(name)) score += 3;
    if (ageTag === 'old' && /叔|爷|老/.test(name)) score += 3;
    if (ageTag === 'middle' && /飞|沉|稳/.test(name)) score += 2;
    if (ageTag === 'baby' && /宝|童|儿/.test(name)) score += 3;

    // 通用场景音色优先（默认推荐）
    if (v.category === '通用场景') score += 1;

    return { voice: v, score };
  });

  scored.sort((a, b) => b.score - a.score);

  // 为避免相同性别/年龄的角色总是分配到同一个音色，
  // 使用角色名称+描述的哈希值从高分候选中稳定地选取一个偏移位置
  const topCandidates = scored.slice(0, Math.max(3, Math.ceil(scored.length / 3)));
  const hashInput = (character.name || '') + (character.gender || '') + (character.age || '') + (character.description || '');
  let hash = 0;
  for (let i = 0; i < hashInput.length; i++) {
    hash = ((hash << 5) - hash + hashInput.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % topCandidates.length;
  return topCandidates[index]?.voice.speaker_id;
}

export function createScriptSlice(set: SetFn, get: GetFn) {
  return {
generateScript: async (subStyle?: string, artStyle?: string, regenerateSummary?: boolean) => {
  const { topic, textModel, agentType, skills, previousEpisodeScript, previousEpisodeSummary, summary, era, isEnding, genre } = get();
  if (!topic.trim()) return false;

  // 是否忽略当前故事梗概，重新生成整个故事
  const shouldRegenerateSummary = regenerateSummary === true || !summary.trim();

  // 如果存在上一集故事梗概/剧本/逐片段概述，构建包含上下文的复合提示词（续集）
  let actualTopic = topic;
  // 衔接依据一：上一集逐片段概述（每片段的标题+详细描述按顺序合并，
  // 能完整还原上一集剧情脉络，避免只凭压缩梗概续写导致剧情断裂）。
  // 旧数据无片段概述时回退到上一集剧本结尾原文
  const prevFragments = get().previousEpisodeFragments || [];
  const prevFragmentsText = prevFragments
    .filter((f) => f.description)
    .map((f, i) => `片段${i + 1}「${f.title || '未命名'}」：${f.description}`)
    .join('\n');
  const prevScriptTail = !prevFragmentsText && previousEpisodeScript
    ? previousEpisodeScript.slice(-1500)
    : '';
  // 续集判定：梗概/剧本/逐片段概述 任一存在即视为续集。
  // 历史生产事故（第7集变新故事）：旧门禁只认梗概/剧本，数据里只有片段概述时
  // 被当成第1集全新创作，发给模型的只剩裸话题
  const hasPrevSummaryOrScript = !!(previousEpisodeSummary || previousEpisodeScript);
  const hasContinuationContext = hasPrevSummaryOrScript || prevFragments.length > 0;
  if (!hasPrevSummaryOrScript && prevFragments.length > 0) {
    console.warn(
      `[generateScript] 续集上下文部分缺失：previousEpisodeScript/Summary 为空，仅 ${prevFragments.length} 条片段概述可用于衔接`,
    );
  }
  if (hasContinuationContext) {
    // 构建故事背景描述
    const eraParts: string[] = [];
    if (era) {
      if (era.name) eraParts.push(`时代背景：${era.name}`);
      if (era.year) eraParts.push(`年代：${era.year}`);
      if (era.location) eraParts.push(`地点：${era.location}`);
      if (era.description) eraParts.push(`背景描述：${era.description}`);
      if (era.socialBackground) eraParts.push(`社会环境：${era.socialBackground}`);
      if (era.culturalFeatures) eraParts.push(`文化特征：${era.culturalFeatures}`);
      if (era.visualStyle) eraParts.push(`视觉风格：${era.visualStyle}`);
      if (era.globalPrompt) eraParts.push(`全局设定：${era.globalPrompt}`);
    }
    const eraText = eraParts.length > 0 ? eraParts.join('\n') : '暂无详细背景设定';
    const previousContext = previousEpisodeSummary || previousEpisodeScript || '';

    // 梗概/剧本均缺失但片段概述存在时，省略空梗概段——逐片段概述段即最高优先级衔接依据
    const prevSummarySection = previousContext
      ? `\n\n【上一集故事梗概】\n${previousContext}`
      : '';

    // 衔接依据二：上一集已分解的形象照/场景/道具清单（项目级资产）。
    // 只给梗概时模型看不到这些名称只能现编，导致续集资产与第1集对不上
    const prevPortraitNames = (get().characters || []).flatMap((c) =>
      (c.fullBodyImages || [])
        .map((img) => img?.name)
        .filter((name): name is string => !!name),
    );
    const prevSceneNames = (get().scenes || [])
      .map((s) => s?.name)
      .filter((name): name is string => !!name);
    const prevPropNames = (get().props || [])
      .map((p) => p?.name)
      .filter((name): name is string => !!name);
    const prevAssetsSection =
      prevPortraitNames.length > 0 || prevSceneNames.length > 0 || prevPropNames.length > 0
        ? `\n\n【上一集已有资产（续集复用，禁止新造同义名称）】\n` +
          (prevPortraitNames.length > 0
            ? `- 形象照：${prevPortraitNames.join('、')}\n`
            : '') +
          (prevSceneNames.length > 0
            ? `- 场景：${prevSceneNames.join('、')}\n`
            : '') +
          (prevPropNames.length > 0
            ? `- 道具：${prevPropNames.join('、')}`
            : '')
        : '';

    // 衔接依据三：上一集角色清单（含年龄基线）——无此清单时模型不知道角色上一集几岁，
    // 用户写「N年后」也无法推算新年龄，导致续集角色仍按上一集年龄写作
    const prevCharacterLines = (get().characters || [])
      .map((c) => {
        const parts: string[] = [c.name];
        if (c.gender) parts.push(`性别：${c.gender}`);
        if (c.age !== undefined && c.age !== null && String(c.age).trim() !== '') {
          parts.push(`年龄：${String(c.age)}`);
        }
        if (c.description) parts.push(`设定：${String(c.description).slice(0, 80)}`);
        return `- ${parts.join('，')}`;
      })
      .join('\n');
    const prevCharactersSection = prevCharacterLines
      ? `\n\n【上一集角色清单（年龄基线，时间跨度推算依据）】\n${prevCharacterLines}`
      : '';

    const prevPlotSection = prevFragmentsText
      ? `\n\n【上一集完整剧情（逐片段概述，按播放顺序，最高优先级衔接依据）】\n${prevFragmentsText}`
      : prevScriptTail
        ? `\n\n【上一集剧本结尾原文（最高优先级衔接依据）】\n……${prevScriptTail}`
        : '';

    const currentSummarySection = !shouldRegenerateSummary && summary.trim()
      ? `\n\n【本集故事梗概】\n${summary.trim()}\n请严格依据以上本集故事梗概生成剧本正文，梗概中的关键情节点必须在剧本中一一对应呈现。`
      : '';

    actualTopic = `【重要：本集是续集，不是第一集】你必须基于上一集故事梗概继续创作下一集，绝对禁止重新创作独立的第一集或从头开始的故事。

请根据以下主题创作下一集剧本，要求与上一集剧情紧密衔接、逻辑连贯地发展。

【故事主题/方向】
${topic}${currentSummarySection}

【故事背景设定】
${eraText}
${prevSummarySection}${prevPlotSection}${prevAssetsSection}${prevCharactersSection}

创作要求：
1. 本集是上一集的直接延续，剧情必须自然衔接、连贯发展；上一集逐片段概述中的关键事件、人物状态变化、伏笔都必须视为已发生的事实，禁止与之矛盾
2. **开头接续（最高优先级）**：本集第一个片段节拍必须从上一集**最后一个片段概述所描述的结尾画面**自然接续——同一场景时人物的位置、姿势、手中道具、情绪落点必须与上集结尾完全一致；若换场或时间跳跃，必须用一句过渡描述交代（如"次日清晨""半小时后"），禁止无过渡跳变
3. 保持已有角色的性格设定和关系一致性；上一集出现的形象照、场景和道具在本集中出现时，**必须原样使用【上一集已有资产】清单中的名称**（含角色名前缀，一字不差）；角色在本集需要新造型时，按形象照命名规则以「角色名-时间场景装」新建，不得改写清单中已有的名称。**唯一例外**：角色因剧情时间跨度长大/变老（见第 8 条）时，带年龄段的旧形象照名不再适用，必须按新年龄段新建形象照
4. 可以根据主题方向引入新角色或新场景来推动剧情
5. 延续上一集的悬念或冲突，并适当展开新的情节线
6. 剧本格式与上一集保持一致
7. 故事背景设定（时代、地点、社会环境、文化特征等）必须与上一集完全一致
8. **角色年龄随剧情时间同步增长（时间跨度铁律，高于资产复用规则）**：若【故事主题/方向】中明确了时间跨度（如「13年后」「十年后」「三个月后」），【上一集角色清单】中所有角色的年龄必须按该跨度同步增长，并在「人物关系」的角色年龄与「剧本正文」中按新年龄写作——**禁止仍按上一集年龄写作**。正文开头必须写时间过渡描述与可见的时间锚点（季节/光线/人物状态变化），长大的角色必须写出可见的成长变化（身高、体型、面容、着装气质）；跨年龄分桶时（童年≤12 / 少年13-17 / 青年18-35 / 中年36-59 / 晚年≥60）形象照应体现新年龄段，禁止让已成年的角色顶着童年形象出镜`;
  } else if (!shouldRegenerateSummary && summary.trim()) {
    // 第1集基于当前故事梗概重新生成剧本
    actualTopic = `【故事梗概】
${summary.trim()}

【创作主题/方向】
${topic}

请基于以上故事梗概和主题创作第1集短剧剧本。故事梗概是对本集核心剧情的概述，剧本应完整呈现梗概中的关键情节点，并按输出格式创作。`;
  }

  const doGenerate = async () => {
    // 记录当前项目ID，用于后续校验防止跨项目数据污染
    const startedProjectId = get().currentProjectId;
    const startedEpisodeNumber = get().currentEpisodeNumber ?? 1;

    set({ isGeneratingScript: true });
    const loading = useLoadingStore.getState();
    loading.show({ title: '正在生成剧本...', description: '请稍候，这可能需要一分钟左右' });
    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    const taskId = addTask({ type: 'script-generate', name: `生成剧本: ${actualTopic}`, status: 'running', prompt: topic, modelVariant: textModel });
    try {
      // ===== 深度思考分流：用户开关开启且模型为 reasoning 变体时走流式生成，
      // loading 中逐行展示思考过程（默认关闭，与片段生成的开关行为一致） =====
      const isReasoningModel = (get().textModels || []).find(m => m.id === textModel)?.reasoning === true;
      if (get().scriptDeepThinking === true && isReasoningModel) {
        loading.setDescription('深度思考中，思考过程将逐行显示...');

        const thinking = createThinkingSink(loading.appendThinkingLine);
        // 用对象容器承接闭包内赋值（避免 TS 对闭包赋值的窄化误判为 never）
        const streamResult: { done?: { script: string; summary: string } } = {};
        let streamError: string | null = null;

        await workflowApi.generateScriptStreamApi(
          {
            topic: actualTopic,
            model: textModel,
            agentType,
            skills,
            subStyle,
            artStyle,
            isEnding,
            genre,
            creationMode: get().creationMode || undefined,
          },
          {
            onEvent: (ev) => {
              if (ev.type === 'reasoning') {
                thinking.push(ev.delta);
              } else if (ev.type === 'done') {
                streamResult.done = { script: ev.script, summary: ev.summary };
              } else if (ev.type === 'error') {
                streamError = ev.message;
              }
            },
            onError: (e) => {
              streamError = e.message || '网络异常';
            },
          },
        );
        thinking.flush();

        if (streamError) {
          failTask(taskId, streamError);
          message.error(`剧本生成失败: ${streamError}`);
          return false;
        }
        if (streamResult.done?.script) {
          const { script, summary: generatedSummary } = streamResult.done;
          // ===== 跨项目切换校验 =====
          const currentProjectId = get().currentProjectId;
          if (startedProjectId && startedProjectId !== currentProjectId) {
            console.warn(`[generateScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，不更新当前 workflowStore`);
            saveWorkflowStateToLocal(startedProjectId, startedEpisodeNumber, { ...get(), script, summary: generatedSummary });
            completeTask(taskId, { script, summary: generatedSummary });
            return true;
          }

          const state = get();
          const isSimplified = state.isSimplifiedMode;
          set({ script, summary: generatedSummary });
          saveWorkflowStateToLocal(startedProjectId || 'default', startedEpisodeNumber, { ...state, script, summary: generatedSummary });
          try {
            const synced = await saveToServer({ ...state, script, summary: generatedSummary });
            if (!synced) {
              // 保存被防线拦截或 409 重试耗尽（本地数据完好，但云端未更新），必须提示用户
              console.error('[generateScript] 云端同步未完成（saveToServer 返回 false）');
              message.warning('剧本已生成，但云端同步未完成，请勿刷新，稍后数据会自动重试保存');
            }
          } catch (e: any) {
            console.warn('[generateScript] 云端同步失败（非阻塞）:', e?.message || e);
            message.warning('剧本已生成，但云端同步失败，请勿刷新，稍后数据会自动重试保存');
          }
          if (!isSimplified) {
            set({ currentStep: 1 });
            notifyScriptGenerated();
          }
          message.success('剧本生成成功');
          completeTask(taskId, { script, summary: generatedSummary });
          saveGuard.clearResetMark();
          return true;
        }
        failTask(taskId, '流式连接中断');
        message.error('剧本生成失败: 流式连接中断，请重试');
        return false;
      }

      // ===== 普通模型：异步队列模式 =====
      const enqueueResponse = await workflowApi.generateScriptApi(
        actualTopic, textModel, agentType, skills, false, subStyle, artStyle, true, isEnding, genre || undefined, get().creationMode || undefined,
      );

      if (!enqueueResponse.success) {
        failTask(taskId, '提交生成任务失败');
        message.error('提交生成任务失败');
        return false;
      }

      const jobData = enqueueResponse.data as any;
      if (jobData?.jobId) {
        const jobId = jobData.jobId;
        message.info('剧本生成任务已提交，正在排队处理...');

        const pollResult = await workflowApi.pollJobStatus<{ script: string; summary?: string }>(jobId, {

          taskEntryId: taskId,
          interval: 2000,
          maxWaitTime: 10 * 60 * 1000,
          // 模型 ID：慢速模型（本机 oMLX 推理实测整集剧本 28 分钟）按后端声明的
          // requestTimeoutMs 预算放宽轮询上限，避免前端先放弃误报「任务轮询超时」
          model: textModel,
          onPoll: (attempt) => {
            incrementPollCount(taskId);
          },
        });

        if (!pollResult.success) {
          failTask(taskId, pollResult.error || '执行失败');
          message.error(`剧本生成失败: ${pollResult.error || '未知错误'}`);
          return false;
        }

        const script = pollResult.data?.script;
        const generatedSummary = pollResult.data?.summary || '';
        if (script) {
          // ===== 跨项目切换校验 =====
          const currentProjectId = get().currentProjectId;
          if (startedProjectId && startedProjectId !== currentProjectId) {
            console.warn(`[generateScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，不更新当前 workflowStore`);
            saveWorkflowStateToLocal(startedProjectId, startedEpisodeNumber, { ...get(), script, summary: generatedSummary });
            completeTask(taskId, { script, summary: generatedSummary });
            return true;
          }

          const state = get();
          const isSimplified = state.isSimplifiedMode;
          set({ script, summary: generatedSummary });
          // 手动触发持久化（v2 格式）- 先保存到 localStorage
          saveWorkflowStateToLocal(startedProjectId || 'default', startedEpisodeNumber, { ...state, script, summary: generatedSummary });
          // 关键修复：生成剧本后立即保存到后端，避免刷新后数据丢失
          // 必须 await 确保保存完成，否则用户快速刷新时请求可能被浏览器取消
          try {
            const synced = await saveToServer({ ...state, script, summary: generatedSummary });
            if (!synced) {
              // 保存被防线拦截或 409 重试耗尽（本地数据完好，但云端未更新），必须提示用户
              console.error('[generateScript] 云端同步未完成（saveToServer 返回 false）');
              message.warning('剧本已生成，但云端同步未完成，请勿刷新，稍后数据会自动重试保存');
            }
          } catch (e: any) {
            console.warn('[generateScript] 云端同步失败（非阻塞）:', e?.message || e);
            message.warning('剧本已生成，但云端同步失败，请勿刷新，稍后数据会自动重试保存');
          }
          if (!isSimplified) {
            set({ currentStep: 1 });
            notifyScriptGenerated();
          }
          message.success('剧本生成成功');
          completeTask(taskId, { script, summary: generatedSummary });
          // 数据已重新生成，清除 SaveGuard 的重置标记
          saveGuard.clearResetMark();
          return true;
        }
        failTask(taskId, '任务完成但未返回剧本');
        message.error('任务完成但未返回剧本');
        return false;
      } else {
        // 同步模式回退（Redis 未启用时）
        const script = (enqueueResponse.data as any)?.script;
        const generatedSummary = (enqueueResponse.data as any)?.summary || '';
        if (script) {
          // ===== 跨项目切换校验 =====
          const currentProjectId = get().currentProjectId;
          if (startedProjectId && startedProjectId !== currentProjectId) {
            console.warn(`[generateScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，不更新当前 workflowStore`);
            saveWorkflowStateToLocal(startedProjectId, startedEpisodeNumber, { ...get(), script, summary: generatedSummary });
            completeTask(taskId, { script, summary: generatedSummary });
            return true;
          }

          const state = get();
          const isSimplified = state.isSimplifiedMode;
          set({ script, summary: generatedSummary });
          // 手动触发持久化（v2 格式）- 先保存到 localStorage
          saveWorkflowStateToLocal(startedProjectId || 'default', startedEpisodeNumber, { ...state, script, summary: generatedSummary });
          // 关键修复：生成剧本后立即保存到后端，避免刷新后数据丢失
          // 必须 await 确保保存完成，否则用户快速刷新时请求可能被浏览器取消
          try {
            const synced = await saveToServer({ ...state, script, summary: generatedSummary });
            if (!synced) {
              // 保存被防线拦截或 409 重试耗尽（本地数据完好，但云端未更新），必须提示用户
              console.error('[generateScript] 云端同步未完成（saveToServer 返回 false）');
              message.warning('剧本已生成，但云端同步未完成，请勿刷新，稍后数据会自动重试保存');
            }
          } catch (e: any) {
            console.warn('[generateScript] 云端同步失败（非阻塞）:', e?.message || e);
            message.warning('剧本已生成，但云端同步失败，请勿刷新，稍后数据会自动重试保存');
          }
          if (!isSimplified) {
            set({ currentStep: 1 });
            notifyScriptGenerated();
          }
          message.success('剧本生成成功');
          completeTask(taskId, { script, summary: generatedSummary });
          // 数据已重新生成，清除 SaveGuard 的重置标记
          saveGuard.clearResetMark();
          return true;
        }
        failTask(taskId, '未返回剧本');
        message.error('未返回剧本');
        return false;
      }
    } catch (error: any) {
      failTask(taskId, error.message || '未知错误');
      console.error('[generateScript] 异步生成失败:', error);
      message.error(`生成失败: ${error.message || '未知错误'}`);
      return false;
    } finally {
      set({ isGeneratingScript: false });
      loading.hide();
      const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
      if (task && (task.status === 'running' || task.status === 'polling')) {
        removeTask(taskId);
      }
    }
  };

  if (shouldPreview()) {
    triggerPreview(
      {
        endpoint: '/api/creator/script/generate',
        body: { topic: actualTopic, model: textModel, agentType, skills, isEnding, genre },
      },
      doGenerate
    );
    return false;
  }

  return doGenerate();
},

reviewScript: async (
    mode: 'review' | 'modify' | 'audience-review',
    requirement?: string,
    audiences?: string[],
  ): Promise<
    | string
    | { report: string; characterSuggestions?: import('../api/scriptApi').CharacterRevisionSuggestions }
    | { script: string; summary?: string }
    | null
  > => {
  const { script, summary, textModel } = get();
  if (!script.trim()) {
    message.warning('剧本内容为空，无法校验或修改');
    return null;
  }
  if (mode === 'modify' && !requirement?.trim()) {
    message.warning('请输入修改要求');
    return null;
  }
  if (mode === 'audience-review' && !(audiences || []).some((a) => a?.trim())) {
    message.warning('请至少选择一个目标受众群体');
    return null;
  }

  // 角色清单引用：供审阅第 15 项「角色清单覆盖检测」（缺失角色 + 年龄段跨桶改名建议）
  const characterRefs = (get().characters || []).map((c: any) => ({
    name: c.name,
    age: c.age != null ? String(c.age) : undefined,
    gender: c.gender,
    description: c.description,
  }));

  // 记录当前项目ID，用于后续校验防止跨项目数据污染
  const startedProjectId = get().currentProjectId;
  const startedEpisodeNumber = get().currentEpisodeNumber ?? 1;
  const taskLabel =
    mode === 'modify' ? '修改剧本' : mode === 'audience-review' ? '观众审阅剧本' : '校验审阅剧本';

  set({ isReviewingScript: true });
  const loading = useLoadingStore.getState();
  const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
  const taskId = addTask({ type: 'script-review', name: taskLabel, status: 'running', prompt: requirement || summary?.substring(0, 200), modelVariant: textModel });
  try {
    // ===== 深度思考模型分流：流式校验/修改，loading 中逐行展示思考过程 =====
    const isReasoningModel = (get().textModels || []).find(m => m.id === textModel)?.reasoning === true;
    if (isReasoningModel) {
      loading.show({ title: `深度思考${taskLabel}...`, description: '思考过程将逐行显示...' });
      const thinking = createThinkingSink(loading.appendThinkingLine);
      const streamResult: {
        done?: Extract<ReviewStreamEvent, { type: 'done' }>;
      } = {};
      let streamError: string | null = null;

      await workflowApi.reviewScriptStreamApi(
        {
          script,
          summary: summary || undefined,
          mode,
          requirement,
          model: textModel,
          creationMode: get().creationMode || undefined,
          audiences,
          characters: mode === 'audience-review' ? undefined : characterRefs,
        },
        {
          onEvent: (ev) => {
            if (ev.type === 'reasoning') {
              thinking.push(ev.delta);
            } else if (ev.type === 'done') {
              streamResult.done = ev;
            } else if (ev.type === 'error') {
              streamError = ev.message;
            }
          },
          onError: (e) => {
            streamError = e.message || '网络异常';
          },
        },
      );
      thinking.flush();

      if (streamError) {
        failTask(taskId, streamError);
        message.error(`${taskLabel}失败: ${streamError}`);
        return null;
      }
      const done = streamResult.done;
      if (mode !== 'modify') {
        const report = done?.report || '';
        if (!report) {
          failTask(taskId, '任务完成但未返回审阅报告');
          message.error('任务完成但未返回审阅报告');
          return null;
        }
        const doneText = mode === 'audience-review' ? '观众审阅完成' : '校验审阅完成';
        message.success(doneText);
        completeTask(taskId, { text: doneText });
        return { report, characterSuggestions: done?.characterSuggestions };
      }
      const newScript = done?.script;
      if (!newScript) {
        failTask(taskId, '任务完成但未返回修改后的剧本');
        message.error('任务完成但未返回修改后的剧本');
        return null;
      }
      // ===== 跨项目切换校验（与队列路径一致）=====
      const currentProjectId = get().currentProjectId;
      if (startedProjectId && startedProjectId !== currentProjectId) {
        console.warn(`[reviewScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，放弃修改结果`);
        failTask(taskId, '项目已切换，修改结果已放弃');
        message.warning('项目已切换，修改结果未应用');
        return null;
      }
      const newSummary = done?.summary?.trim() || summary || '';
      completeTask(taskId, { script: newScript });
      return { script: newScript, summary: newSummary || undefined };
    }

    loading.show({ title: `正在${taskLabel}...`, description: '请稍候，这可能需要一分钟左右' });
    // 使用异步模式，将任务放入队列
    const enqueueResponse = await workflowApi.reviewScriptApi(
      script, summary || '', mode, requirement, textModel, true, get().creationMode || undefined,
      mode === 'audience-review' ? undefined : characterRefs, audiences,
    );

    if (!enqueueResponse.success) {
      failTask(taskId, '提交任务失败');
      message.error('提交任务失败');
      return null;
    }

    let resultData: ReviewScriptResponse | undefined;
    const jobData = enqueueResponse.data as any;
    if (jobData?.jobId) {
      message.info(`${taskLabel}任务已提交，正在排队处理...`);
      const pollResult = await workflowApi.pollJobStatus<ReviewScriptResponse>(jobData.jobId, {

        taskEntryId: taskId,
        interval: 2000,
        maxWaitTime: 10 * 60 * 1000,
        // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
        model: textModel,
        onPoll: () => {
          incrementPollCount(taskId);
        },
      });

      if (!pollResult.success) {
        failTask(taskId, pollResult.error || '执行失败');
        message.error(`${taskLabel}失败: ${pollResult.error || '未知错误'}`);
        return null;
      }
      resultData = pollResult.data;
    } else {
      // 同步模式回退（Redis 未启用时）
      resultData = jobData;
    }

    if (!resultData) {
      failTask(taskId, '任务完成但未返回结果');
      message.error('任务完成但未返回结果');
      return null;
    }

    // 校验审阅/观众审阅：直接返回审阅报告，由调用方展示
    if (mode !== 'modify') {
      const report = resultData.report || '';
      if (!report) {
        failTask(taskId, '任务完成但未返回审阅报告');
        message.error('任务完成但未返回审阅报告');
        return null;
      }
      const doneText = mode === 'audience-review' ? '观众审阅完成' : '校验审阅完成';
      message.success(doneText);
      completeTask(taskId, { text: doneText });
      return { report, characterSuggestions: resultData.characterSuggestions };
    }

    // 修改剧本：返回新剧本与同步修改的梗概，由调用方展示差异对比，
    // 确认后再调用 applyModifiedScript 应用（提取不到新梗概时回退原梗概）
    const newScript = resultData.script;
    if (!newScript) {
      failTask(taskId, '任务完成但未返回修改后的剧本');
      message.error('任务完成但未返回修改后的剧本');
      return null;
    }
    const newSummary =
      resultData.summary?.trim() || (mode === 'modify' ? summary : '') || '';

    // ===== 跨项目切换校验 =====
    const currentProjectId = get().currentProjectId;
    if (startedProjectId && startedProjectId !== currentProjectId) {
      console.warn(`[reviewScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，放弃修改结果`);
      failTask(taskId, '项目已切换，修改结果已放弃');
      message.warning('项目已切换，修改结果未应用');
      return null;
    }

    completeTask(taskId, { script: newScript });
    return { script: newScript, summary: newSummary || undefined };
  } catch (error: any) {
    failTask(taskId, error.message || '未知错误');
    console.error(`[reviewScript] ${taskLabel}失败:`, error);
    message.error(`${taskLabel}失败: ${error.message || '未知错误'}`);
    return null;
  } finally {
    set({ isReviewingScript: false });
    loading.hide();
    const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
    if (task && (task.status === 'running' || task.status === 'polling')) {
      removeTask(taskId);
    }
  }
},

/**
 * 确认应用修改后的剧本（差异对比弹窗确认按钮触发）
 * 更新当前剧本并立即持久化（localStorage + 云端）
 */
applyModifiedScript: async (newScript: string, newSummary?: string) => {
  const projectId = get().currentProjectId || 'default';
  const episodeNumber = get().currentEpisodeNumber ?? 1;
  const state = get();
  const nextSummary = newSummary?.trim() ? newSummary : state.summary;
  // 剧本与故事梗概同步应用（summary 是 EPISODE_DATA_FIELDS 字段，随分集数据持久化）
  set({ script: newScript, summary: nextSummary });
  const nextState = { ...state, script: newScript, summary: nextSummary };
  // 手动触发持久化（v2 格式）- 先保存到 localStorage
  saveWorkflowStateToLocal(projectId, episodeNumber, nextState);
  // 立即保存到后端，避免刷新后数据丢失
  try {
    await saveToServer(nextState);
  } catch (e: any) {
    console.warn('[applyModifiedScript] 云端同步失败（非阻塞）:', e?.message || e);
  }
  message.success('剧本修改已应用');
},

/**
 * 补充缺失角色（校验审阅报告的「补充缺失角色」按钮触发）：
 * 调 complete-characters 端点生成完整角色条目，追加到角色清单并立即持久化。
 * 返回补充成功的角色数；0 表示未补充（全部与现有角色重名）
 */
completeMissingCharacters: async (missing: MissingCharacterInput[]): Promise<number> => {
  const state = get();
  const { script, textModel } = state;
  if (!script.trim() || missing.length === 0) return 0;

  const response = await completeCharactersApi(script, missing, textModel);
  if (!response.success) {
    message.error(response.message || '补充缺失角色失败');
    return 0;
  }
  const newCharacters = (response.data?.characters || []).filter(
    (c: any) => c?.name && !(state.characters || []).some((existing: any) => existing.name === c.name),
  );
  if (newCharacters.length === 0) {
    message.info('补充结果与现有角色重名，未追加新角色');
    return 0;
  }

  const nextCharacters = [...(state.characters || []), ...newCharacters];
  set({ characters: nextCharacters });

  // 手动触发持久化（与 applyModifiedScript 同构：localStorage + 云端）
  const projectId = state.currentProjectId || 'default';
  const episodeNumber = state.currentEpisodeNumber ?? 1;
  const nextState = { ...get(), characters: nextCharacters };
  saveWorkflowStateToLocal(projectId, episodeNumber, nextState);
  try {
    await saveToServer(nextState);
  } catch (e: any) {
    console.warn('[completeMissingCharacters] 云端同步失败（非阻塞）:', e?.message || e);
  }
  message.success(`已补充 ${newCharacters.length} 个角色：${newCharacters.map((c: any) => c.name).join('、')}`);
  return newCharacters.length;
},

/**
 * 应用角色改名建议（校验审阅报告的「应用角色改名」按钮触发）：
 * 同步替换角色名、形象照名前缀与分集文本中的旧名（角色标签按 character-id 绑定，不受改名影响）。
 * 返回应用成功的改名数
 */
applyCharacterRenames: async (renames: Array<{ from: string; to: string; reason?: string }>): Promise<number> => {
  const state = get();
  const validRenames = (renames || []).filter(
    (r) => r?.from?.trim() && r?.to?.trim() && r.from !== r.to,
  );
  if (validRenames.length === 0) return 0;

  // 全量文本替换（角色名之间相互独立，逐个 replace 旧名→新名）
  const replaceNames = (text: string): string => {
    if (!text) return text;
    let result = text;
    for (const r of validRenames) {
      result = result.split(r.from).join(r.to);
    }
    return result;
  };

  const nextCharacters = (state.characters || []).map((c: any) => ({
    ...c,
    name: replaceNames(c.name),
    // 形象照/多视图名称以角色名为前缀，同步替换前缀（如「林小满-童年-幼儿园装」→「林小满-青年-幼儿园装」）
    fullBodyImages: (c.fullBodyImages || []).map((img: any) =>
      img?.name ? { ...img, name: replaceNames(img.name) } : img,
    ),
    multiViewImages: (c.multiViewImages || []).map((img: any) =>
      img?.name ? { ...img, name: replaceNames(img.name) } : img,
    ),
    avatarImages: (c.avatarImages || []).map((img: any) =>
      img?.name ? { ...img, name: replaceNames(img.name) } : img,
    ),
  }));

  // 分集数据：分镜提示词/对白/参考提示词中的角色名文本同步替换
  //（@<role character-id>标签按 id 绑定不受影响，仅替换标签内展示名与纯文本引用）
  const nextEpisodes = (state.episodes || []).map((ep: any) => ({
    ...ep,
    videoPrompt: replaceNames(ep.videoPrompt),
    rawVideoPrompt: replaceNames(ep.rawVideoPrompt),
    firstFramePrompt: replaceNames(ep.firstFramePrompt),
    lastFramePrompt: replaceNames(ep.lastFramePrompt),
    firstLastFrameVideoPrompt: replaceNames(ep.firstLastFrameVideoPrompt),
    firstFrameDialogue: replaceNames(ep.firstFrameDialogue),
    lastFrameDialogue: replaceNames(ep.lastFrameDialogue),
    shots: (ep.shots || []).map((shot: any) => ({
      ...shot,
      prompt: replaceNames(shot.prompt),
      referencePrompt: replaceNames(shot.referencePrompt),
      rawReferencePrompt: replaceNames(shot.rawReferencePrompt),
      dialogue: replaceNames(shot.dialogue),
    })),
  }));

  set({ characters: nextCharacters, episodes: nextEpisodes });

  const projectId = state.currentProjectId || 'default';
  const episodeNumber = state.currentEpisodeNumber ?? 1;
  const nextState = { ...get(), characters: nextCharacters, episodes: nextEpisodes };
  saveWorkflowStateToLocal(projectId, episodeNumber, nextState);
  try {
    await saveToServer(nextState);
  } catch (e: any) {
    console.warn('[applyCharacterRenames] 云端同步失败（非阻塞）:', e?.message || e);
  }
  message.success(`已应用 ${validRenames.length} 条角色改名`);
  return validRenames.length;
},

reviewAssetPrompts: async (mode: 'review' | 'modify', requirement?: string) => {
  const state = get();
  const { script, textModel } = state;
  if (!script.trim()) {
    message.warning('剧本内容为空，无法校验或修改');
    return null;
  }
  if (mode === 'modify' && !requirement?.trim()) {
    message.warning('请输入修改要求');
    return null;
  }

  // 只提交当前分集活跃的角色/场景，且仅保留提示词相关字段（避免图片等大字段撑爆请求体）
  const activeCharacters = state.activeCharacterIds?.length
    ? state.characters.filter((c: any) => state.activeCharacterIds.includes(c.id))
    : state.characters;
  const activeScenes = state.activeSceneIds?.length
    ? state.scenes.filter((s: any) => state.activeSceneIds.includes(s.id))
    : state.scenes;
  if (activeCharacters.length === 0 && activeScenes.length === 0) {
    message.warning('暂无分解产出的角色/场景，请先分解剧本');
    return null;
  }
  const characterPayload = activeCharacters.map((c: any) => ({
    name: c.name,
    gender: c.gender,
    age: c.age,
    description: c.description,
    imagePrompt: c.imagePrompt,
    avatarPrompt: c.avatarPrompt,
    voicePrompt: c.voicePrompt,
  }));
  const scenePayload = activeScenes.map((s: any) => ({
    name: s.name,
    description: s.description,
    location: s.location,
    timeOfDay: s.timeOfDay,
    season: s.season,
    weather: s.weather,
    imagePrompt: s.imagePrompt,
  }));

  // 记录当前项目ID，用于后续校验防止跨项目数据污染
  const startedProjectId = get().currentProjectId;
  const taskLabel = mode === 'modify' ? '修改资产提示词' : '校验审阅资产提示词';

  set({ isReviewingAssets: true });
  const loading = useLoadingStore.getState();
  loading.show({ title: `正在${taskLabel}...`, description: '请稍候，这可能需要一分钟左右' });
  const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
  const taskId = addTask({ type: 'asset-review', name: taskLabel, status: 'running', prompt: requirement || script.substring(0, 200), modelVariant: textModel });
  try {
    // 使用异步模式，将任务放入队列
    const enqueueResponse = await workflowApi.reviewAssetsApi(
      script, characterPayload, scenePayload, mode, requirement, textModel, true,
    );

    if (!enqueueResponse.success) {
      failTask(taskId, '提交任务失败');
      message.error('提交任务失败');
      return null;
    }

    let resultData: { mode: 'review' | 'modify'; report?: string; changes?: AssetPromptChanges } | undefined;
    const jobData = enqueueResponse.data as any;
    if (jobData?.jobId) {
      message.info(`${taskLabel}任务已提交，正在排队处理...`);
      const pollResult = await workflowApi.pollJobStatus<{ mode: 'review' | 'modify'; report?: string; changes?: AssetPromptChanges }>(jobData.jobId, {

        taskEntryId: taskId,
        interval: 2000,
        maxWaitTime: 10 * 60 * 1000,
        // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
        model: textModel,
        onPoll: () => {
          incrementPollCount(taskId);
        },
      });

      if (!pollResult.success) {
        failTask(taskId, pollResult.error || '执行失败');
        message.error(`${taskLabel}失败: ${pollResult.error || '未知错误'}`);
        return null;
      }
      resultData = pollResult.data;
    } else {
      // 同步模式回退（Redis 未启用时）
      resultData = jobData;
    }

    if (!resultData) {
      failTask(taskId, '任务完成但未返回结果');
      message.error('任务完成但未返回结果');
      return null;
    }

    // ===== 跨项目切换校验 =====
    const currentProjectId = get().currentProjectId;
    if (startedProjectId && startedProjectId !== currentProjectId) {
      console.warn(`[reviewAssetPrompts] 项目已切换(${startedProjectId} -> ${currentProjectId})，放弃结果`);
      failTask(taskId, '项目已切换，结果已放弃');
      message.warning('项目已切换，结果未应用');
      return null;
    }

    // 校验审阅：直接返回审阅报告，由调用方展示
    if (mode === 'review') {
      const report = resultData.report || '';
      if (!report) {
        failTask(taskId, '任务完成但未返回审阅报告');
        message.error('任务完成但未返回审阅报告');
        return null;
      }
      message.success('校验审阅完成');
      completeTask(taskId, { text: '校验审阅完成' });
      return report;
    }

    // 修改提示词：返回修改结果，由调用方展示勾选对比，确认后再调用 applyAssetPromptChanges 应用
    // changes 缺失不再静默当「空修改」成功（后端异常曾被误显示为"提示词无需修改"）
    if (!resultData.changes) {
      failTask(taskId, '任务完成但未返回修改内容');
      message.error('任务完成但未返回修改内容，请重试');
      return null;
    }
    const changes = resultData.changes;
    completeTask(taskId, { text: '修改结果已生成' });
    return changes;
  } catch (error: any) {
    failTask(taskId, error.message || '未知错误');
    console.error(`[reviewAssetPrompts] ${taskLabel}失败:`, error);
    message.error(`${taskLabel}失败: ${error.message || '未知错误'}`);
    return null;
  } finally {
    set({ isReviewingAssets: false });
    loading.hide();
    const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
    if (task && (task.status === 'running' || task.status === 'polling')) {
      removeTask(taskId);
    }
  }
},

/**
 * 应用勾选的资产提示词修改项（按名称匹配角色/场景），更新后立即持久化
 */
applyAssetPromptChanges: async (items: AssetPromptChangeItem[]) => {
  if (!items.length) return;
  const state = get();

  const characters = state.characters.map((c: any) => {
    const updates = items.filter((i) => i.assetType === 'character' && i.name === c.name);
    if (!updates.length) return c;
    const next = { ...c };
    for (const u of updates) {
      (next as any)[u.field] = u.newValue;
    }
    return next;
  });

  const scenes = state.scenes.map((s: any) => {
    const updates = items.filter((i) => i.assetType === 'scene' && i.name === s.name);
    if (!updates.length) return s;
    const next = { ...s };
    for (const u of updates) {
      (next as any)[u.field] = u.newValue;
    }
    return next;
  });

  set({ characters, scenes });

  // 立即持久化（localStorage + 云端），与 parseScript 的保存路径一致
  const projectId = get().currentProjectId || 'default';
  const episodeNumber = get().currentEpisodeNumber ?? 1;
  saveWorkflowStateToLocal(projectId, episodeNumber, { ...state, characters, scenes });
  try {
    await saveToServer({ ...state, characters, scenes }, episodeNumber);
  } catch (e: any) {
    console.warn('[applyAssetPromptChanges] 云端同步失败（非阻塞）:', e?.message || e);
  }
  message.success(`已应用 ${items.length} 条提示词修改`);
},

reviewEpisodePrompts: async (mode: 'review' | 'modify', requirement?: string) => {
  const state = get();
  const { script, textModel } = state;
  if (!script.trim()) {
    message.warning('剧本内容为空，无法校验或修改');
    return null;
  }
  if (mode === 'modify' && !requirement?.trim()) {
    message.warning('请输入修改要求');
    return null;
  }

  // 只提交未删除的片段，且仅保留提示词相关字段（避免图片/视频等大字段撑爆请求体）
  const activeEpisodes = (state.episodes || []).filter((e: any) => !e.deleted);
  if (activeEpisodes.length === 0) {
    message.warning('暂无片段数据，请先生成片段');
    return null;
  }
  const episodePayload = activeEpisodes.map((e: any) => ({
    id: e.id,
    title: e.title,
    description: e.description,
    videoPrompt: e.videoPrompt,
    firstFramePrompt: e.firstFramePrompt,
    lastFramePrompt: e.lastFramePrompt,
    firstLastFrameVideoPrompt: e.firstLastFrameVideoPrompt,
    // 衍生标记：供校验审阅核验相邻片段衍生状态与场景切换事实是否一致
    isDerivative: e.isDerivative === true,
    shots: (e.shots || []).map((shot: any) => ({
      id: shot.id,
      prompt: shot.prompt,
      referencePrompt: shot.referencePrompt,
      // 时长必须带上：核查链的「秒数差异化 / 总时长加总 / 台词占比」等核查项
      // 需要逐镜秒数，缺了它只能靠猜 ⇒ 时长类结论全是幻觉（2026-11-12 复核补上）
      duration: shot.duration,
    })),
  }));
  // 角色清单（名称 + id + 形象照名列表）：供后端校验/修正 @<portrait> 标签的 character-id 归属
  const characterPayload = (state.characters || []).map((c: any) => ({
    id: c.id,
    name: c.name,
    fullBodyImages: (c.fullBodyImages || []).map((img: any) => ({ name: img?.name })),
  }));

  // 记录当前项目ID，用于后续校验防止跨项目数据污染
  const startedProjectId = get().currentProjectId;
  const taskLabel = mode === 'modify' ? '修改片段提示词' : '校验审阅片段提示词';

  set({ isReviewingEpisodes: true });
  const loading = useLoadingStore.getState();
  loading.show({ title: `正在${taskLabel}...`, description: '请稍候，修改幅度较大时可能需要几分钟' });
  const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
  const taskId = addTask({ type: 'episode-review', name: taskLabel, status: 'running', prompt: requirement || script.substring(0, 200), modelVariant: textModel });
  try {
    // ===== 深度思考分流：用户开关开启且模型为 reasoning 变体时走流式校验/修改，
    // loading 中逐行展示思考过程 =====
    const isReasoningModel = (get().textModels || []).find(m => m.id === textModel)?.reasoning === true;
    // 决策链日志：定位"开关开了却没走流式/没显示思考"时分清是哪个条件不满足
    console.log(
      `[reviewEpisodes] 深度思考分流判定: episodeDeepThinking=${get().episodeDeepThinking === true}` +
      ` textModel=${textModel} model.reasoning=${isReasoningModel}` +
      ` → 走${get().episodeDeepThinking === true && isReasoningModel ? 'SSE 流式+思考行' : '普通轮询模式'}`,
    );
    if (get().episodeDeepThinking === true && isReasoningModel) {
      loading.show({ title: `深度思考${taskLabel}...`, description: '思考过程将逐行显示...' });
      const thinking = createThinkingSink(loading.appendThinkingLine);
      const streamResult: {
        done?: Extract<ReviewEpisodesStreamEvent, { type: 'done' }>;
      } = {};
      let streamError: string | null = null;

      await workflowApi.reviewEpisodesStreamApi(
        {
          script,
          episodes: episodePayload,
          characters: characterPayload,
          mode,
          requirement,
          model: textModel,
          // 创作模式：后端据此注入模式叠加层，审阅按本项目节奏核对秒数分配
          creationMode: get().creationMode || undefined,
        },
        {
          onEvent: (ev) => {
            if (ev.type === 'reasoning') {
              thinking.push(ev.delta);
            } else if (ev.type === 'done') {
              streamResult.done = ev;
            } else if (ev.type === 'error') {
              streamError = ev.message;
            }
          },
          onError: (e) => {
            streamError = e.message || '网络异常';
          },
        },
      );
      thinking.flush();

      if (streamError) {
        failTask(taskId, streamError);
        message.error(`${taskLabel}失败: ${streamError}`);
        return null;
      }

      // ===== 跨项目切换校验（与队列路径一致）=====
      const currentProjectId = get().currentProjectId;
      if (startedProjectId && startedProjectId !== currentProjectId) {
        console.warn(`[reviewEpisodePrompts] 项目已切换(${startedProjectId} -> ${currentProjectId})，放弃结果`);
        failTask(taskId, '项目已切换，结果已放弃');
        message.warning('项目已切换，结果未应用');
        return null;
      }

      const done = streamResult.done;
      if (mode === 'review') {
        const report = done?.report || '';
        if (!report) {
          failTask(taskId, '任务完成但未返回审阅报告');
          message.error('任务完成但未返回审阅报告');
          return null;
        }
        message.success('校验审阅完成');
        completeTask(taskId, { text: '校验审阅完成' });
        return report;
      }
      // modify：done/changes 缺失不再静默当「空修改」成功（流断/异常曾被误显示为"提示词无需修改"）
      if (!done || !done.changes) {
        failTask(taskId, '任务完成但未返回修改内容');
        message.error('任务完成但未返回修改内容，请重试');
        return null;
      }
      if (done.truncated) {
        message.warning('模型输出被截断，仅返回部分修改条目，请核对后应用');
      }
      const changes = done.changes;
      const episodeChanges = Array.isArray((changes as { episodes?: unknown[] }).episodes)
        ? (changes as { episodes: unknown[] }).episodes
        : [];
      if (episodeChanges.length === 0) {
        // 合法空结果（模型判断无需修改）不算失败，但明确提示而非无声通过
        completeTask(taskId, { text: '修改结果已生成' });
        message.info('模型未返回需要修改的条目');
        return changes;
      }
      completeTask(taskId, { text: '修改结果已生成' });
      return changes;
    }

    // 使用异步模式，将任务放入队列
    const enqueueResponse = await workflowApi.reviewEpisodesApi(
      script, episodePayload, characterPayload, mode, requirement, textModel, true,
      get().creationMode || undefined,
    );

    if (!enqueueResponse.success) {
      failTask(taskId, '提交任务失败');
      message.error('提交任务失败');
      return null;
    }

    let resultData: { mode: 'review' | 'modify'; report?: string; changes?: EpisodePromptChanges } | undefined;
    const jobData = enqueueResponse.data as any;
    if (jobData?.jobId) {
      message.info(`${taskLabel}任务已提交，正在排队处理...`);
      const pollResult = await workflowApi.pollJobStatus<{ mode: 'review' | 'modify'; report?: string; changes?: EpisodePromptChanges }>(jobData.jobId, {

        taskEntryId: taskId,
        interval: 2000,
        // 20 分钟：单次 LLM 调用可达 5 分钟以上，队列配置 attempts=3 自动重试，
        // 一次失败重试即需 ~10 分钟，10 分钟上限会导致前端先超时、任务后完成（结果丢失）
        maxWaitTime: 20 * 60 * 1000,
        // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
        model: textModel,
        onPoll: () => {
          incrementPollCount(taskId);
        },
      });

      if (!pollResult.success) {
        failTask(taskId, pollResult.error || '执行失败');
        message.error(`${taskLabel}失败: ${pollResult.error || '未知错误'}`);
        return null;
      }
      resultData = pollResult.data;
    } else {
      // 同步模式回退（Redis 未启用时）
      resultData = jobData;
    }

    if (!resultData) {
      failTask(taskId, '任务完成但未返回结果');
      message.error('任务完成但未返回结果');
      return null;
    }

    // ===== 跨项目切换校验 =====
    const currentProjectId = get().currentProjectId;
    if (startedProjectId && startedProjectId !== currentProjectId) {
      console.warn(`[reviewEpisodePrompts] 项目已切换(${startedProjectId} -> ${currentProjectId})，放弃结果`);
      failTask(taskId, '项目已切换，结果已放弃');
      message.warning('项目已切换，结果未应用');
      return null;
    }

    // 校验审阅：直接返回审阅报告，由调用方展示
    if (mode === 'review') {
      const report = resultData.report || '';
      if (!report) {
        failTask(taskId, '任务完成但未返回审阅报告');
        message.error('任务完成但未返回审阅报告');
        return null;
      }
      message.success('校验审阅完成');
      completeTask(taskId, { text: '校验审阅完成' });
      return report;
    }

    // 修改提示词：返回修改结果，由调用方展示勾选对比，确认后再调用 applyEpisodePromptChanges 应用
    // changes 缺失不再静默当「空修改」成功（后端异常曾被误显示为"提示词无需修改"）
    if (!resultData.changes) {
      failTask(taskId, '任务完成但未返回修改内容');
      message.error('任务完成但未返回修改内容，请重试');
      return null;
    }
    const changes = resultData.changes;
    const episodeChanges = Array.isArray((changes as { episodes?: unknown[] }).episodes)
      ? (changes as { episodes: unknown[] }).episodes
      : [];
    if (episodeChanges.length === 0) {
      completeTask(taskId, { text: '修改结果已生成' });
      message.info('模型未返回需要修改的条目');
      return changes;
    }
    completeTask(taskId, { text: '修改结果已生成' });
    return changes;
  } catch (error: any) {
    failTask(taskId, error.message || '未知错误');
    console.error(`[reviewEpisodePrompts] ${taskLabel}失败:`, error);
    message.error(`${taskLabel}失败: ${error.message || '未知错误'}`);
    return null;
  } finally {
    set({ isReviewingEpisodes: false });
    loading.hide();
    const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
    if (task && (task.status === 'running' || task.status === 'polling')) {
      removeTask(taskId);
    }
  }
},

/**
 * 应用勾选的片段提示词修改项（按片段/分镜 id 匹配），更新后立即持久化
 */
applyEpisodePromptChanges: async (items: EpisodePromptChangeItem[]) => {
  if (!items.length) return;
  const state = get();

  // 提示词落库前统一处理：机械注入形象照标记（兜底 LLM 修改时漏标/漏改）+ 转换为 HTML 标签，
  // 与生成路径（workflowStore.episode.ts）保持一致，防止修改后的提示词丢失形象照标注
  const characters = state.characters || [];
  const scenes = state.scenes || [];
  const props = state.props || [];
  const episodeNumber = state.currentEpisodeNumber ?? 1;
  const withPortrait = (text: string) => (text ? injectPortraitMarkers(text, characters, episodeNumber) : text);
  const toHtml = (text: string) => (text ? convertPromptToHtml(withPortrait(text), characters, scenes, props, episodeNumber) : '');

  // 新增/删除片段处理（action=add/delete）
  // 提取文本中首个【场景:X】标记的场景名,用于衍生判定的同场景兜底(与后端 enrichEpisodes 同规则)
  const extractSceneMarker = (text: string): string => {
    const m = /【\s*场景\s*[:：]\s*([^】\n]+)】/.exec(text || '');
    return m ? m[1].trim() : '';
  };
  const sceneOfEpisode = (ep: any): string =>
    extractSceneMarker(
      `${ep?.description || ''}\n` + (ep?.shots || []).map((s: any) => s?.rawPrompt || s?.prompt || '').join('\n'),
    );
  // 追加新片段时,首个新片段承接「当前最后一个未删除片段」;
  // 多个新增片段时,后一个承接前一个新增片段(按追加顺序)
  const addedEpisodes: any[] = [];
  const deletedEpisodeIds = new Set<string>();
  const itemDeletes = new Set(items.filter((i) => i.action === 'delete').map((i) => i.episodeId));
  let prevScene = sceneOfEpisode(
    [...(state.episodes || [])].filter((e: any) => !e.deleted && !itemDeletes.has(e.id)).pop(),
  );
  for (const item of items) {
    if (item.action === 'add' && item.episodeData) {
      const raw = item.episodeData as any;
      const rawShots = Array.isArray(raw.shots) ? raw.shots : [];
      const shotDurations = normalizeAddedShotDurations(rawShots, state.episodeMaxDuration || 15);
      const totalShotDuration = shotDurations.reduce((sum, d) => sum + d, 0);
      // 衍生标记(与后端 finalizeGeneratedEpisodes 同款三级判定,宁 false 勿 true):
      // ① LLM 输出 continuity 四项自检 → 全 true 才衍生(同场景只是必要条件:
      //    换人物组串脸/时间跳跃硬接/上段结尾收束无动作可承接均不可衍生)
      // ② continuity 缺失 → 回退 continuesFromPrevious(宽松解析布尔/字符串)
      // ③ 旧字段也缺失 → 机械兜底:同场景 + 末镜/首镜出镜角色有交集
      //    (【角色:X】标记提取;双方都无角色标记时退回纯同场景)
      const rawContinues = raw.continuesFromPrevious;
      const rawContinuity = raw.continuity;
      const looseBool = (v: any): boolean =>
        v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
      const newScene = extractSceneMarker(
        `${raw.description || ''}\n` + rawShots.map((s: any) => s?.prompt || '').join('\n'),
      );
      const prevEpisodeRaw = [...(state.episodes || [])].filter(
        (e: any) => !e.deleted && !itemDeletes.has(e.id),
      ).pop();
      const castOf = (text: string): string[] => {
        // 出镜角色提取：兼容两种标记形态
        // ① 老格式 `【角色:名】` ② 新契约令牌 `@角色:名(年龄,形象照名)@`
        // 缺 continuity 时的机械兜底靠它判断首末镜角色交集——新契约下 LLM 不再输出【角色:】，
        // 不补令牌识别会让交集恒空、兜底退化成「只看同场景」（2026-11-06 契约升级）
        const names = Array.from(
          text.matchAll(/【\s*角色\s*[:：]\s*([^】（]+)/g),
        ).map((m) => m[1].trim());
        names.push(
          ...Array.from(text.matchAll(/@角色[:：]([^@（()）]+)/g)).map((m) => m[1].trim()),
        );
        return Array.from(new Set(names.filter(Boolean)));
      };
      const prevEpisodeShots = (prevEpisodeRaw?.shots || []).map((s: any) => s?.rawPrompt || s?.prompt || '');
      const prevEpisodeCast = castOf(prevEpisodeShots[prevEpisodeShots.length - 1] || '');
      const curCast = castOf(rawShots.map((s: any) => s?.prompt || '')[0] || '');
      let isDerivative = false;
      let continuityOut: any;
      if (rawContinuity && typeof rawContinuity === 'object' && Object.keys(rawContinuity).length > 0) {
        const c = {
          sameScene: looseBool(rawContinuity.sameScene),
          sameCast: looseBool(rawContinuity.sameCast),
          timeContinuous: looseBool(rawContinuity.timeContinuous),
          anchorEnding: looseBool(rawContinuity.anchorEnding),
        };
        isDerivative = Object.values(c).every(Boolean);
        continuityOut = c;
        if (isDerivative !== looseBool(rawContinues)) {
          console.warn(
            `[applyEpisodePromptChanges] 新增片段「${raw.title || '新片段'}」continuity 与 continuesFromPrevious 矛盾 → 以 continuity 为准`,
          );
        }
      } else if (rawContinues === undefined || rawContinues === null) {
        const sameScene = !!prevScene && prevScene === newScene;
        let castOverlap: boolean | null = null;
        if (sameScene && prevEpisodeCast.length > 0 && curCast.length > 0) {
          castOverlap = prevEpisodeCast.some((c) => curCast.includes(c));
        }
        isDerivative = sameScene && castOverlap !== false;
        continuityOut = {
          sameScene,
          sameCast: castOverlap !== false,
          timeContinuous: sameScene,
          anchorEnding: sameScene,
        };
      } else {
        isDerivative = looseBool(rawContinues);
      }
      console.log(
        `[applyEpisodePromptChanges] 新增片段「${raw.title || '新片段'}」衍生判定: ` +
        `continuity=${JSON.stringify(continuityOut)} continuesFromPrevious=${JSON.stringify(rawContinues)} ` +
        `上场景=${prevScene || '(无)'} 本场景=${newScene || '(无)'} → isDerivative=${isDerivative}`,
      );
      // 本片段场景记入承接链,供下一个新增片段比对
      prevScene = newScene || prevScene;
      addedEpisodes.push({
        id: crypto.randomUUID(),
        title: raw.title || '新片段',
        description: raw.description || '',
        model: state.videoModel,
        // 与分镜合计时长保持一致（首尾帧模式按 videoDuration 请求视频时长）
        videoDuration: totalShotDuration || 5,
        videoGenerationMode: 'reference_image',
        deleted: false,
        isDerivative,
        continuity: continuityOut,
        videoPrompt: raw.videoPrompt || '',
        rawVideoPrompt: raw.videoPrompt || '',
        htmlPrompt: toHtml(raw.videoPrompt || ''),
        firstFramePrompt: toHtml(raw.firstFramePrompt || ''),
        lastFramePrompt: toHtml(raw.lastFramePrompt || ''),
        firstLastFrameVideoPrompt: stripPromptToText(raw.firstLastFrameVideoPrompt || ''),
        shots: rawShots.map((s: any, index: number) => ({
          id: crypto.randomUUID(),
          duration: shotDurations[index],
          cameraMovements: Array.isArray(s.cameraMovements) ? s.cameraMovements : ['static'],
          shotType: s.shotType || 'medium',
          cameraAngle: s.cameraAngle || 'eye_level',
          lighting: s.lighting || 'natural',
          mood: s.mood || 'bright',
          prompt: toHtml(s.prompt || ''),
          rawPrompt: withPortrait(s.prompt || ''),
          referencePrompt: s.referencePrompt ? toHtml(s.referencePrompt) : '',
          rawReferencePrompt: s.referencePrompt ? withPortrait(s.referencePrompt) : '',
        })),
      });
    } else if (item.action === 'delete') {
      deletedEpisodeIds.add(item.episodeId);
    }
  }

  const episodes = [
    ...state.episodes.map((ep: any) => {
      // 删除片段：软删除标记
      if (deletedEpisodeIds.has(ep.id)) return { ...ep, deleted: true };

      const epFieldUpdates = items.filter((i) => i.episodeId === ep.id && !i.shotId && (i.action === 'update' || !i.action));
      const shotUpdates = items.filter((i) => i.episodeId === ep.id && i.shotId && (i.action === 'update' || !i.action));
      if (!epFieldUpdates.length && !shotUpdates.length) return ep;

      const next = { ...ep };
      // videoPrompt 是 shots 的派生值（IR/视频提交读 videoPrompt，页面分镜列表读 shots）。
      // LLM 直接改 videoPrompt 字段时可能与 shots 分家（尤其分镜数/时长），故此处不直接采用
      // LLM 返回值，改由下方统一从 shots 重建，保证二者永远同源。
      const hasVideoPromptChange = epFieldUpdates.some((u) => u.field === 'videoPrompt');
      for (const u of epFieldUpdates) {
        if (u.field === 'videoPrompt') {
          // 跳过：videoPrompt 将在下方从 shots 重建（单一事实源），避免幽灵分镜
          continue;
        } else if (u.field === 'firstFramePrompt' || u.field === 'lastFramePrompt') {
          // 首尾帧提示词存标签化版本（与生成路径一致）
          next[u.field] = toHtml(u.newValue);
        } else if (u.field === 'firstLastFrameVideoPrompt') {
          // 首尾帧视频提示词为纯文本指导，禁止角色标记，仅剥离标签
          next.firstLastFrameVideoPrompt = stripPromptToText(u.newValue);
        } else {
          (next as any)[u.field] = u.newValue;
        }
      }
      if (shotUpdates.length && next.shots?.length) {
        next.shots = next.shots.map((shot: any) => {
          const updates = shotUpdates.filter((i) => i.shotId === shot.id);
          if (!updates.length) return shot;
          const nextShot = { ...shot };
          for (const u of updates) {
            if (u.field === 'prompt') {
              nextShot.prompt = toHtml(u.newValue);
              nextShot.rawPrompt = withPortrait(u.newValue);
            } else if (u.field === 'referencePrompt') {
              nextShot.referencePrompt = toHtml(u.newValue);
              nextShot.rawReferencePrompt = withPortrait(u.newValue);
            } else {
              (nextShot as any)[u.field] = u.newValue;
            }
          }
          return nextShot;
        });
      }
      // 分镜或 videoPrompt 字段变更后，统一从 shots 重建 videoPrompt/rawVideoPrompt/htmlPrompt，
      // 与 useShotEditor / regenerateEpisodeShotsByDescription 的重建方式对齐，让 videoPrompt
      // 永远是 shots 的派生值，杜绝「LLM 改 videoPrompt 却不同步 shots」导致的 IR 幽灵分镜
      if (hasVideoPromptChange || shotUpdates.length) {
        if (next.shots?.length) {
          next.videoPrompt = next.shots
            .map((s: any, i: number) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt(s)}`)
            .join('\n\n');
          next.rawVideoPrompt = next.shots
            .map((s: any, i: number) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt({ ...s, prompt: s.rawPrompt || s.prompt })}`)
            .join('\n\n');
          next.htmlPrompt = toHtml(next.videoPrompt);
        } else {
          next.videoPrompt = '';
          next.rawVideoPrompt = '';
          next.htmlPrompt = '';
        }
      }
      return next;
    }),
    // 新增片段追加到末尾
    ...addedEpisodes,
  ];

  set({ episodes });

  // H3 Context-IR 失效:修改/新增片段中的 H3 片段提示词已变更(set 直写不经 updateEpisode),
  // 重置其优化状态,下次生成重新优化;即使失败也有 adapter 侧快照比对兜底
  const h3TouchedIds = new Set<string>();
  for (const u of items) {
    if (u.action === 'update' || !u.action) h3TouchedIds.add(u.episodeId);
  }
  for (const ep of episodes) {
    if (!h3TouchedIds.has(ep.id)) continue;
    const model = get().videoModels.find((m) => m.id === (ep as any).model);
    if (model?.supports?.context_ir === true) {
      resetMinimaxH3IrApi(ep.id).catch(() => {});
      // 同步清除本会话预热登记(同 updateEpisode:不清除则下轮生成面板不出现 IR 条目)
      invalidateIrPrewarm(ep.id);
    }
  }

  // 立即持久化（localStorage + 云端）
  const projectId = get().currentProjectId || 'default';
  saveWorkflowStateToLocal(projectId, episodeNumber, { ...state, episodes });
  try {
    await saveToServer({ ...state, episodes }, episodeNumber);
  } catch (e: any) {
    console.warn('[applyEpisodePromptChanges] 云端同步失败（非阻塞）:', e?.message || e);
  }
  message.success(`已应用 ${items.length} 条提示词修改`);
},

parseScript: async (options?: { replace?: boolean; deepThinking?: boolean }) => {
  const { script, textModel, imageModel, scriptDeepThinking, textModels } = get();
  // 深度思考开关：显式传入优先，未传入时读取全局剧本深度思考开关（与剧本生成/重新分解共用）
  const useDeepThinking = options?.deepThinking !== undefined ? options.deepThinking : (scriptDeepThinking || false);
  const isReasoningModel = (textModels || []).find((m) => m.id === textModel)?.reasoning === true;

  const doGenerate = async () => {
    // 记录当前项目ID，用于后续校验防止跨项目数据污染
    const startedProjectId = get().currentProjectId;
    const startedEpisodeNumber = get().currentEpisodeNumber ?? 1;

    // 续集年龄基线：项目级角色清单（name+age）随解析请求传给后端，
    // 后端据此判定同名角色是否跨年龄桶（童年≤12/少年13-17/青年18-35/中年36-59/晚年≥60），
    // 跨桶则按「姓名-年龄段」拆分命名（如 6岁→19岁 = 李丝丝-青年），
    // 避免新年龄段角色与旧角色同名合并、复用旧形象（2026-10-10 事故：13年后剧本分解角色名未区分）
    const previousCharacters = (get().characters || [])
      .map((c: any) => ({
        name: c.name,
        age: c.age !== undefined && c.age !== null && String(c.age).trim() !== '' ? String(c.age) : undefined,
      }))
      .filter((c: any) => c.name);

    // 在 doGenerate 内部清空后续步骤数据，确保 preview dialog 提交后才执行
    //
    // ⚠️ 「重新分解剧本」（options.replace=true）必须同时置位 episodesClearRequest：
    //   后端把「episodes 为空数组」判为 keep（**保留**既有片段），只有显式
    //   episodesIntent:'clear' 才物理删除该集片段 ⇒ 不置位 ⇒ 旧片段与旧角色 id 复活
    //   （UI 承诺「重新分解剧本将清空已生成的片段数据」）。
    //   首次解析（replace 未传）不置位：那时本就没有片段，避免多发一个 clear 意图。
    //
    // ⚠️ 置位的同时**快照原 episodes**：解析失败时必须还原（见 catch 分支）——
    //   否则「解析失败 + episodes=[] + clear 意图」会让下一次自动保存把服务端
    //   **已有片段**清掉（用户看到「片段没了、剧本也没解析出来」，比不点更糟）。
    const episodesBeforeParse = [...(get().episodes || [])];
    set({
      isParsingScript: true,
      episodes: [],
      ...(options?.replace ? { episodesClearRequest: true } : {}),
    });
    const loading = useLoadingStore.getState();
    loading.show({ title: '正在分解剧本...', description: '请稍候，AI 正在解析角色和场景' });
    const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();
    const parsePrompt = script?.substring(0, 500) || '解析剧本';
    const taskId = addTask({ type: 'script-parse', name: '解析剧本', status: 'running', prompt: parsePrompt, modelVariant: textModel });
    try {
      let data: any;

      // ===== 深度思考分流：开关开启且模型为 reasoning 变体时走 SSE 流式解析，
      // loading 中逐行展示思考过程（重新分解剧本与解析剧本共用） =====
      if (useDeepThinking && isReasoningModel) {
        loading.setDescription('深度思考中，思考过程将逐行显示...');
        const thinking = createThinkingSink(loading.appendThinkingLine);
        const streamResult: { done?: any } = {};
        let streamError: string | null = null;

        await workflowApi.parseScriptStreamApi(
          {
            script,
            model: textModel,
            previousCharacters,
            // 风格三要素（step1 选择）：后端解析为 styleGuide 注入解析提示词
            agentType: get().agentType || undefined,
            subStyle: get().subStyle || undefined,
            artStyle: get().artStyle || undefined,
            // 创作模式 + 剧本类型（项目级）：后端注入解析提示词的
            // 剧集结构叠加层与题材指引块（与片段分解同源口径）
            creationMode: get().creationMode || undefined,
            genre: get().genre || undefined,
          },
          {
            onEvent: (ev) => {
              if (ev.type === 'reasoning') {
                thinking.push(ev.delta);
              } else if (ev.type === 'done') {
                streamResult.done = ev.data;
              } else if (ev.type === 'error') {
                streamError = ev.message;
              }
            },
            onError: (e) => {
              streamError = e.message || '网络异常';
            },
          },
        );
        thinking.flush();

        if (streamError) {
          failTask(taskId, streamError);
          message.error(`解析失败: ${streamError}`);
          return;
        }
        if (!streamResult.done) {
          failTask(taskId, '流式连接中断');
          message.error('解析失败: 流式连接中断，请重试');
          return;
        }
        data = streamResult.done;
      }

      // ===== 普通模型：异步队列 / 同步模式 =====
      if (!data) {
        const response = await workflowApi.parseScriptApi(script, textModel, undefined, true, previousCharacters);

        if (!response.success) {
          failTask(taskId, '提交失败');
          message.error('提交解析任务失败');
          return;
        }

        const jobData = response.data as any;

        if (jobData?.jobId) {
          const jobId = jobData.jobId;

          const pollResult = await workflowApi.pollJobStatus(jobId, {

            taskEntryId: taskId,
            interval: 3000,
            // 10 分钟：与后端 parseScript 的 600s 超时匹配（推理模型 maxTokens 36000 生成需 300-500s）
            maxWaitTime: 10 * 60 * 1000,
            // 模型 ID：慢速模型按后端声明的 requestTimeoutMs 预算放宽轮询上限
            model: textModel,
            onPoll: (attempt) => {
              incrementPollCount(taskId);
            },
          });

          if (!pollResult.success) {
            failTask(taskId, pollResult.error || '执行失败');
            message.error(`解析失败: ${pollResult.error || '未知错误'}`);
            return;
          }

          data = pollResult.data;
        } else {
          // 同步模式回退
          data = response.data as any;
        }
      }

      // ===== 续集资产兜底 =====
      // 续集（第2集+）分解时，store 中的项目级角色/场景/道具任一类为空
      // （新建分集未加载、状态被重置等时序问题），都会使下方合并复用失效：
      // 该类资产被全部当作新资产处理（isNew=true、已有图片不复用、
      // 道具在第2集误显示「新增」角标）。因此任一类为空都从服务器重新拉取并
      // 水合图片，且只补空缺的类别，避免覆盖本地未保存的编辑。
      {
        const probe = get();
        const isSequel =
          !!probe.previousEpisodeScript ||
          !!probe.previousEpisodeSummary ||
          (probe.currentEpisodeNumber ?? 1) > 1;
        const missingCharacters = probe.characters.length === 0;
        const missingScenes = probe.scenes.length === 0;
        const missingProps = (probe.props || []).length === 0;
        if (
          isSequel &&
          (missingCharacters || missingScenes || missingProps) &&
          probe.currentProjectId
        ) {
          try {
            const { loadWorkflowFromServer } = await import('./workflowStore.sync.load');
            const loaded = await loadWorkflowFromServer(
              probe.currentProjectId,
              'drama',
              probe.currentEpisodeNumber ?? 1,
            );
            if (loaded) {
              const patch: Record<string, any> = {};
              if (missingCharacters && loaded.characters.length > 0) {
                patch.characters = loaded.characters;
              }
              if (missingScenes && loaded.scenes.length > 0) {
                patch.scenes = loaded.scenes;
              }
              if (missingProps && (loaded.props || []).length > 0) {
                patch.props = loaded.props;
              }
              if (Object.keys(patch).length > 0) {
                set(patch);
                console.log(`[parseScript] 续集资产兜底加载完成: chars=${loaded.characters.length}, scenes=${loaded.scenes.length}, props=${loaded.props?.length || 0}, patch=${Object.keys(patch).join(',')}`);
              }
            }
          } catch (e) {
            console.warn('[parseScript] 续集资产兜底加载失败（按空资产继续）:', e);
          }
        }
      }

      const state = get();

      // 解析出的角色/场景 id 必须是 UUID，才能作为 creator_drama_project_assets 的主键。
      // 后端 LLM 返回的 id 通常是 char-xxx / scene-xxx，这里统一替换为前端生成的 UUID，
      // 同时更新关系网中的 character id 引用。
      const charIdMap = new Map<string, string>();
      data.characters = (data.characters || []).map((c: any) => {
        const newId = crypto.randomUUID();
        if (c?.id) charIdMap.set(c.id, newId);
        return { ...c, id: newId };
      });

      const sceneIdMap = new Map<string, string>();
      data.scenes = (data.scenes || []).map((s: any) => {
        const newId = crypto.randomUUID();
        if (s?.id) sceneIdMap.set(s.id, newId);
        return { ...s, id: newId };
      });

      // 道具 id 同样替换为 UUID（作为 creator_drama_project_assets 主键）
      data.props = (data.props || []).map((p: any) => ({
        ...p,
        id: crypto.randomUUID(),
      }));

      if (data.relationshipNetwork?.relationships) {
        data.relationshipNetwork.relationships = data.relationshipNetwork.relationships.map(
          (rel: any) => ({
            ...rel,
            fromCharacterId: charIdMap.get(rel.fromCharacterId) || rel.fromCharacterId,
            toCharacterId: charIdMap.get(rel.toCharacterId) || rel.toCharacterId,
          }),
        );
      }

      // 应用默认图片模型到角色，并自动生成音色提示词和推荐 TTS 音色
      const ttsVoices = get().ttsVoices || [];
      const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;
      let charactersWithModel = data.characters.map((c: any) => ({
        ...c,
        model: imageModel,
        voicePrompt: c.voicePrompt || generateVoicePromptFromDescription(c),
        ttsSpeakerId: c.ttsSpeakerId,
      }));

      // 关键修复：LLM 解析结果可能仍把多视图（isPortrait=false）放在 fullBodyImages 中，
      // 需要拆分到 multiViewImages，确保形象照列表只包含 isPortrait=true 的形象照。
      charactersWithModel = charactersWithModel.map((c: any) => {
        const fullBodyImages = c.fullBodyImages || [];
        const existingMultiViews = c.multiViewImages || [];
        const portraits = fullBodyImages.filter((img: any) => img.isPortrait !== false);
        const extraMultiViews = fullBodyImages.filter((img: any) => img.isPortrait === false);
        if (portraits.length === 0 && extraMultiViews.length === 0 && existingMultiViews.length === 0) return c;
        return {
          ...c,
          fullBodyImages: portraits.map((img: any) => ({
            ...img,
            // 形象照名统一补角色名前缀（LLM 续集常漏加，导致跨角色重名/分镜引用错角色）
            name: ensurePortraitNamePrefix(c.name, img.name),
            episodeNumber: img.episodeNumber ?? currentEpisodeNumber,
          })),
          multiViewImages: [...existingMultiViews, ...extraMultiViews],
        };
      });

      // 应用默认图片模型到场景
      let scenesWithModel = data.scenes.map((s: any) => ({
        ...s,
        model: imageModel,
      }));
      // 应用默认图片模型到道具
      let propsWithModel = (data.props || []).map((p: any) => ({
        ...p,
        model: imageModel,
      }));
      // 应用默认图片模型到故事背景
      let eraWithModel = data.era ? {
        ...data.era,
        model: imageModel,
      } : null;

      // ===== 跨项目切换校验 =====
      // 如果用户在此期间切换了项目，不更新当前 workflowStore，避免污染新项目
      const currentProjectId = get().currentProjectId;
      if (startedProjectId && startedProjectId !== currentProjectId) {
        console.warn(`[parseScript] 项目已切换(${startedProjectId} -> ${currentProjectId})，不更新当前 workflowStore`);
        // 将数据保存到原项目的 localStorage，方便用户返回时查看
        const activeCharacterIds = charactersWithModel.map((c: any) => c.id);
        const activeSceneIds = scenesWithModel.map((s: any) => s.id);
        saveWorkflowStateToLocal(startedProjectId, startedEpisodeNumber, {
          characters: charactersWithModel,
          scenes: scenesWithModel,
          era: eraWithModel,
          relationshipNetwork: data.relationshipNetwork || null,
          activeCharacterIds,
          activeSceneIds,
        });
        completeTask(taskId, { text: `剧本解析完成（已保存到原项目）` });
        return;
      }

      // 如果存在上一集数据（previousEpisodeScript 非空 或已有角色数据），进行智能合并。
      // replace 为 true 时表示重新分解：剧本结构/关系网以新解析结果为准，但角色/场景/道具
      // 是项目级跨集共享资产（episode_number=0），仍必须按名称合并——同名复用旧 id 与已生成图片，
      // 并保留新剧本未出现的旧资产（置为非活跃）。否则后续保存的载荷会缺失这些资产，
      // 后端 bulkSaveProjectAssets 的权威删除会把它们软删，导致其他分集的图片"丢失"
      //（2026-10-09 事故：第2集重新分解后第1集角色/场景/道具行被软删）。
      let mergedRelationshipNetwork = state.relationshipNetwork;
      const nextCurrentStep = get().isSimplifiedMode ? 1 : 2;
      if (state.previousEpisodeScript || state.characters.length > 0) {
        // ===== 角色合并 =====
        // 上一集角色 Map（按名称匹配）
        const prevCharacterMap = new Map(state.characters.map(c => [c.name, c]));

        // 合并：新旧都有的保留并复用上一集已生成的资源，只保留新剧本中存在的，新增新剧本中的
        // 关键修复：characters/scenes 已统一为项目级资产（episode_number=0），跨集共享。
        // 新剧本中未出现的旧角色/场景也必须保留，否则其他分集的 activeCharacterIds/activeSceneIds
        // 会指向已不存在的资产，导致返回旧分集时角色/场景丢失。
        const newCharacterNames = new Set(charactersWithModel.map((c: any) => c.name));
        const mergedCharacters = [
          ...charactersWithModel.map((newChar: any) => {
            const prevChar = prevCharacterMap.get(newChar.name);
            if (prevChar) {
              // 合并形象照：按 name + episodeNumber 去重，保留上一集已有图片，新剧本新增的追加
              // 关键修复：多视图不应进入 fullBodyImages，这里过滤掉 isPortrait=false 的历史数据
              const prevImages = (prevChar.fullBodyImages || []).filter((img: any) => img.isPortrait !== false);
              const newImages = (newChar.fullBodyImages || []).filter((img: any) => img.isPortrait !== false);
              const prevImageMap = new Map(prevImages.map((img: any) => [`${img.name}::${img.episodeNumber ?? 0}`, img]));
              const mergedImages = [...prevImages];
              for (const newImg of newImages) {
                const key = `${newImg.name}::${newImg.episodeNumber ?? 0}`;
                if (!prevImageMap.has(key)) {
                  mergedImages.push(newImg);
                  prevImageMap.set(key, newImg);
                }
              }
              // 按【分集】封顶，而不是对跨集合并后的整条数组做 slice(-9)：
              // fullBodyImages 是跨分集共享的一条数组（槽位用 episodeNumber 标记归属），
              // 9 张上限是**每集**口径；整体截断会把前面几集的形象照挤掉
              // （2026-11-19 事故：第 1~9 集形象照被逐集挤空，只剩最后 9 集）。
              const mergedImagesCapped = trimPortraitsToEpisodeQuota(
                mergedImages,
                currentEpisodeNumber,
                MAX_PORTRAITS_PER_CHARACTER,
              );
              // 角色名称相同：复用上一集已生成的图片资源和 ID，确保跨集 activeCharacterIds 匹配
              // 多视图属于项目级资产，跨集共享，优先保留上一集已生成的多视图
              return {
                ...newChar,
                id: prevChar.id,
                avatarImages: prevChar.avatarImages,
                multiViewImages: prevChar.multiViewImages?.length ? prevChar.multiViewImages : newChar.multiViewImages,
                fullBodyImages: mergedImagesCapped,
                currentAvatarIndex: prevChar.currentAvatarIndex,
                voicePrompt: newChar.voicePrompt || prevChar.voicePrompt || generateVoicePromptFromDescription(newChar),
                ttsSpeakerId: prevChar.ttsSpeakerId || newChar.ttsSpeakerId,
                model: prevChar.model || newChar.model,
                // 分用途图片模型（头像=文生图, 形象照/多视图=图生图编辑）跨集保留
                avatarModel: prevChar.avatarModel || newChar.avatarModel,
                portraitModel: prevChar.portraitModel || newChar.portraitModel,
                viewsModel: prevChar.viewsModel || newChar.viewsModel,
                isGeneratingAvatar: false,
                isGeneratingViews: false,
                isNew: false,
              };
            }
            return {
              ...newChar,
              voicePrompt: newChar.voicePrompt || generateVoicePromptFromDescription(newChar),
              ttsSpeakerId: newChar.ttsSpeakerId,
              isNew: true,
            };
          }),
          // 保留上一集中未在新剧本出现的角色（项目级资产跨集共享）
          ...state.characters.filter((prevChar: any) => !newCharacterNames.has(prevChar.name)),
        ];

        // ===== 场景合并 =====
        const prevSceneMap = new Map(state.scenes.map(s => [s.name, s]));
        const newSceneNames = new Set(scenesWithModel.map((s: any) => s.name));
        const mergedScenes = [
          ...scenesWithModel.map((newScene: any) => {
            const prevScene = prevSceneMap.get(newScene.name);
            if (prevScene) {
              // 场景名称相同：复用上一集已生成的图片资源和 ID
              // 关键：imageAssetIds 也必须复用——场景图可能只有 assetId（imageUrls 为空时
              // 前端通过 assetId 解析出 URL），漏掉会导致合并后图片为空
              return {
                ...newScene,
                id: prevScene.id,
                imageUrls: prevScene.imageUrls?.length ? prevScene.imageUrls : newScene.imageUrls,
                imageAssetIds: prevScene.imageAssetIds?.length ? prevScene.imageAssetIds : newScene.imageAssetIds,
                isDerived: prevScene.isDerived ?? newScene.isDerived,
                imagePrompt: prevScene.imagePrompt || newScene.imagePrompt,
                model: prevScene.model || newScene.model,
                isGenerating: false,
                isNew: false,
              };
            }
            return { ...newScene, isNew: true };
          }),
          // 保留上一集中未在新剧本出现的场景（项目级资产跨集共享）
          ...state.scenes.filter((prevScene: any) => !newSceneNames.has(prevScene.name)),
        ];

        // ===== 道具合并 =====（与场景同为项目级资产，同名复用上一集已生成的图片和 ID）
        const prevPropMap = new Map((state.props || []).map((p) => [p.name, p]));
        const newPropNames = new Set(propsWithModel.map((p: any) => p.name));
        const mergedProps = [
          ...propsWithModel.map((newProp: any) => {
            const prevProp = prevPropMap.get(newProp.name);
            if (prevProp) {
              return {
                ...newProp,
                id: prevProp.id,
                imageUrls: prevProp.imageUrls?.length ? prevProp.imageUrls : newProp.imageUrls,
                imageAssetIds: prevProp.imageAssetIds?.length ? prevProp.imageAssetIds : newProp.imageAssetIds,
                imagePrompt: prevProp.imagePrompt || newProp.imagePrompt,
                model: prevProp.model || newProp.model,
                isGenerating: false,
                isNew: false,
              };
            }
            return { ...newProp, isNew: true };
          }),
          // 保留上一集中未在新剧本出现的道具（项目级资产跨集共享）
          ...(state.props || []).filter((prevProp: any) => !newPropNames.has(prevProp.name)),
        ];

        // ===== 关系网合并 =====
        if (data.relationshipNetwork && state.relationshipNetwork) {
          // 获取新剧本中存在的角色名称集合（名称是跨集匹配的可靠键）
          const newCharacterNames = new Set(charactersWithModel.map((c: any) => c.name));

          // 以新剧本的关系网为基础，合并上一集的关系数据
          const newRelationships = (data.relationshipNetwork?.relationships || []);
          const prevRelationships = (state.relationshipNetwork.relationships || [])
            .filter(rel => newCharacterNames.has(rel.fromCharacterName) && newCharacterNames.has(rel.toCharacterName));

          // 用 Map 合并：保留所有涉及当前角色的关系，新剧本中的关系优先（更新描述）
          const relMap = new Map<string, any>();

          // 先加入上一集仍然有效的关系
          for (const rel of prevRelationships) {
            relMap.set(`${rel.fromCharacterName}::${rel.toCharacterName}`, rel);
          }

          // 再用新剧本中的关系更新/补充
          for (const rel of newRelationships) {
            const key = `${rel.fromCharacterName}::${rel.toCharacterName}`;
            if (relMap.has(key)) {
              const existing = relMap.get(key);
              relMap.set(key, { ...existing, description: rel.description || existing.description });
            } else if (newCharacterNames.has(rel.fromCharacterName) && newCharacterNames.has(rel.toCharacterName)) {
              relMap.set(key, rel);
            }
          }

          mergedRelationshipNetwork = {
            ...state.relationshipNetwork,
            description: data.relationshipNetwork?.description || state.relationshipNetwork.description,
            relationships: Array.from(relMap.values()),
          };
        } else if (data.relationshipNetwork) {
          // 上一集没有关系网，直接使用新剧本的
          mergedRelationshipNetwork = data.relationshipNetwork;
        }
        // 否则保留上一集的关系网（mergedRelationshipNetwork 已在开头设为 state.relationshipNetwork）

        // ===== 故事背景：保持与上一集一致 =====
        if (state.era) {
          eraWithModel = state.era;
        }

        charactersWithModel = mergedCharacters;
        scenesWithModel = mergedScenes;
        propsWithModel = mergedProps;

        // active IDs 只包含新剧本中出现的角色/场景
        // 旧角色保留在 characters 数组（项目级跨集共享），但不是当前分集的活跃角色
        const activeCharIds = mergedCharacters
          .filter((c: any) => newCharacterNames.has(c.name))
          .map((c: any) => c.id);
        const activeScIds = mergedScenes
          .filter((s: any) => newSceneNames.has(s.name))
          .map((s: any) => s.id);
        // 道具同理：旧道具保留在 props 数组（项目级跨集共享），活跃 IDs 只含新剧本出现的道具
        const activePropIds = mergedProps
          .filter((p: any) => newPropNames.has(p.name))
          .map((p: any) => p.id);

        // 关键修复：合并后角色 id 可能复用上一集旧 id（同名），
        // 但 relationshipNetwork 中仍引用 parseScript 生成的新 UUID，
        // 导致关系网中的 from/to id 与 activeCharacterIds 不一致。
        // 这里按角色名称重新映射关系引用，确保 id 与合并后的角色一致。
        if (mergedRelationshipNetwork?.relationships) {
          const charIdByName = new Map(mergedCharacters.map((c: any) => [c.name, c.id]));
          mergedRelationshipNetwork = {
            ...mergedRelationshipNetwork,
            relationships: mergedRelationshipNetwork.relationships.map((rel: any) => ({
              ...rel,
              fromCharacterId: charIdByName.get(rel.fromCharacterName) || rel.fromCharacterId,
              toCharacterId: charIdByName.get(rel.toCharacterName) || rel.toCharacterId,
            })),
          };
        }

        // 在合并分支内直接执行 setState，避免变量作用域问题
        set({
          characters: charactersWithModel,
          scenes: scenesWithModel,
          props: propsWithModel,
          era: eraWithModel,
          relationshipNetwork: mergedRelationshipNetwork,
          episodeOutlines: Array.isArray(data.episodeOutlines) ? data.episodeOutlines : [],
          activeCharacterIds: activeCharIds,
          activeSceneIds: activeScIds,
          activePropIds,
          currentStep: nextCurrentStep,
        });
      } else {
        set({
          characters: charactersWithModel,
          scenes: scenesWithModel,
          props: propsWithModel,
          era: eraWithModel,
          relationshipNetwork: data.relationshipNetwork || null,
          episodeOutlines: Array.isArray(data.episodeOutlines) ? data.episodeOutlines : [],
          activeCharacterIds: charactersWithModel.map((c: any) => c.id),
          activeSceneIds: scenesWithModel.map((s: any) => s.id),
          activePropIds: propsWithModel.map((p: any) => p.id),
          currentStep: nextCurrentStep,
        });
      }
      // 手动触发持久化，确保分解数据立即保存
      let projectId = get().currentProjectId;
      if (!projectId) {
        projectId = 'default';
      }
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      // 从 store 读取正确的 active IDs（合并分支已按新剧本过滤，只含当前剧本角色）
      const stateAfterSet = get();
      const activeCharacterIds = stateAfterSet.activeCharacterIds;
      const activeSceneIds = stateAfterSet.activeSceneIds;
      const activePropIds = stateAfterSet.activePropIds;
      console.log('[DEBUG parseScript] saving episode', episodeNumber, 'activeCharacterIds:', activeCharacterIds, 'activeSceneIds:', activeSceneIds, 'activePropIds:', activePropIds, 'chars:', charactersWithModel.length, 'scenes:', scenesWithModel.length, 'props:', propsWithModel.length);
      saveWorkflowStateToLocal(projectId, episodeNumber, {
        ...state,
        characters: charactersWithModel,
        scenes: scenesWithModel,
        props: propsWithModel,
        era: eraWithModel,
        activeCharacterIds,
        activeSceneIds,
        activePropIds,
      });
      completeTask(taskId, { text: `剧本解析完成：${charactersWithModel.length} 个角色，${scenesWithModel.length} 个场景，${propsWithModel.length} 个道具` });
      // 关键修复：parseScript 仅 saveWorkflowStateToLocal 写入本地，缺少云端持久化
      // 导致 creator_drama_project_assets 表中 characters/scenes 为空，跨设备/重载后数据丢失
      // 显式触发云端同步：先 persistWorkflowState（双写 localStorage + 立即 saveToServer）
      if (projectId !== 'default') {
        const stateAfter = get();
        persistWorkflowState(projectId, episodeNumber, {
          ...stateAfter,
          characters: charactersWithModel,
          scenes: scenesWithModel,
          props: propsWithModel,
          era: eraWithModel,
          activeCharacterIds,
          activeSceneIds,
        });
        // 数据已重新生成，清除 SaveGuard 的重置标记（允许后续保存）
        saveGuard.clearResetMark();
        // 立即保存到云端，避免依赖 1s 防抖窗口
        // force：此时 isParsingScript 仍为 true（finally 中才复位），显式保存需绕过进行中拦截
        saveToServer({
          ...stateAfter,
          characters: charactersWithModel,
          scenes: scenesWithModel,
          props: propsWithModel,
          era: eraWithModel,
          activeCharacterIds,
          activeSceneIds,
        }, episodeNumber, { force: true }).catch((e) => {
          console.warn('[parseScript] 云端同步失败:', e);
        });
      }
    } catch (error: any) {
      failTask(taskId, error.message || '解析失败');
      console.error('[parseScript] 解析失败:', error);
      message.error(error?.message || '解析剧本失败，请稍后重试');
      // ⚠️ 解析失败 ⇒ 撤销「主动清空」意图并**还原片段**（2026-11-21 复审 R1/S3）：
      //   否则残留的「episodes=[] + episodesClearRequest=true」会被下一次自动保存
      //   发成 episodesIntent:'clear' ⇒ 服务端**已有片段被物理删除**，
      //   而用户这次什么都没得到（比不点重新分解更糟）。
      //   片段快照还原 ⇒ 界面继续显示原有片段（服务端也没被清）。
      if (get().episodesClearRequest) {
        set({ episodesClearRequest: false, episodes: episodesBeforeParse });
      }
    } finally {
      set({ isParsingScript: false });
      loading.hide();
      const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
      if (task && (task.status === 'running' || task.status === 'polling')) {
        removeTask(taskId);
      }
    }
  };

  if (shouldPreview()) {
    return new Promise<void>((resolve, reject) => {
      triggerPreview(
        {
          endpoint: '/api/creator/script/parse',
          body: { script, model: textModel },
        },
        async () => {
          try {
            await doGenerate();
            resolve();
          } catch (e) {
            reject(e);
          }
        }
      );
    });
  }

  await doGenerate();
},
  };
}
