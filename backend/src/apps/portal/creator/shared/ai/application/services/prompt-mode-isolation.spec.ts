/**
 * prompt-mode-isolation.spec.ts — 三种创作模式系统提示词「完全隔离」守卫（2026-11-29）
 *
 * 背景：三种创作模式（drama 付费短剧 / story 电影叙事 / mood 氛围影像）的提示词
 *      从「付费短剧基座 + 薄叠加层」改为各自独立目录（drama / cinema / atmosphere），
 *      代码层按 creationMode 路由（prompt-type.registry.ts 的 resolvePromptType）。
 *
 * 本文件守四件事：
 * 1. **付费短剧不变**：各链路最终渲染产物 + 代码里硬编码的自检指令/时长规则，
 *    与「改造前」采集的 sha256 基线逐一相等（模板文件一个字没动、代码路径逐字未变）。
 *    基线夹具：__fixtures__/prompt-drama-baseline.json。
 *    ⚠️ 有意修改付费短剧提示词时才更新基线：
 *       cd backend && UPDATE_DRAMA_BASELINE=1 npx jest <本文件路径>
 *       更新前必须先逐项确认差异确实是有意的。
 * 2. **隔离生效**：story/mood 的渲染产物来自 cinema/ atmosphere/，不含付费短剧基座
 *    与旧叠加层的任何口径；两个新目录里不出现付费短剧口径词；旧叠加层文件已不存在。
 * 3. **系统契约未破**：新模板仍带着下游解析依赖的契约锚点（剧本四章格式、分镜 JSON 形状、
 *    令牌、字段枚举、易崩锚点、分集纲要的 JSON 键）。
 * 4. **范文自身合规**：新分镜模板里的 JSON 范文可解析、逐项符合契约，并能**无损通过真实的
 *    后端后处理管线**（beats 合成 / 对白归属修正 / 令牌替换 / 衍生判定 / 主体清单）——
 *    范文是模型逐字模仿的对象，它自己违约就是灾难。
 *
 * 注：loader 用「只读 src」的子类——结果只取决于 src 提示词与代码，
 *     与本机 dist 的新旧状态无关（共享模板/题材预设运行时是 dist 优先）。
 */

import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';
import {
  resolvePromptType,
  resolvePresetRoot,
  resolvePresetPath,
  SCRIPT_MODE_OVERLAYS,
  EPISODE_MODE_OVERLAYS,
  MODE_CRAFT_GUIDES,
  PROMPT_TYPE_REGISTRY,
} from '../../prompt-type.registry';
import { parseScriptDialogueSpeakers } from '../../utils/script-dialogue.util';

const PROMPTS_ROOT = path.resolve(__dirname, '../../../../../../../assets/prompts');
const PRESETS_ROOT = path.resolve(PROMPTS_ROOT, '../presets');
const FIXTURE_DIR = path.join(__dirname, '__fixtures__');
const DRAMA_BASELINE_FILE = path.join(FIXTURE_DIR, 'prompt-drama-baseline.json');

/** 新模式的 10 条链路（与 drama 同构） */
const CHAINS = [
  'script-generation',
  'script-parsing',
  'script-review',
  'script-modify',
  'script-audience-review',
  'episode-generation',
  'episode-shots-regeneration',
  'episode-synopsis-generation',
  'episode-prompt-review',
  'episode-prompt-modify',
];

/** 付费短剧口径词：story/mood 的任何渲染产物、cinema/ atmosphere/ 的任何文件里都不得出现 */
const DRAMA_ONLY_PHRASES = [
  '短剧',
  '爽点',
  '钩子',
  '追更',
  '落点留钩',
  '台词占比',
  '创作模式叠加层',
  '场次发动机',
  '关键设定必须台词化',
  '默认是对白拍',
  '默认形态 = 对白拍',
  '悬念定格',
  '黄金三秒',
  '对白拍',
];

/** 只读 src 的 loader：共享模板与题材预设都不碰 dist */
class SrcOnlyPromptLoader extends PromptLoaderService {
  constructor() {
    super();
    // getGenresFromCache 是 private（运行时可覆盖）：题材预设只读 src
    (this as any).getGenresFromCache = (creationMode?: string): any[] =>
      JSON.parse(
        fs.readFileSync(
          path.join(PRESETS_ROOT, resolvePresetRoot(creationMode), 'workflow', 'genres.json'),
          'utf-8',
        ),
      );
  }

  protected sharedTemplateCandidates(relativePath: string): string[] {
    return [path.join(PROMPTS_ROOT, `${relativePath}.md`)];
  }
}

const sha256 = (text: string): string =>
  crypto.createHash('sha256').update(text, 'utf-8').digest('hex');

/** 静音 console（只在本 spec 内），并返回「被静音的 warn 日志」供断言 */
function silenceConsole(): { restore: () => void; warns: string[] } {
  const warns: string[] = [];
  const spies = [
    jest.spyOn(console, 'log').mockImplementation(() => {}),
    jest.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    }),
    jest.spyOn(console, 'error').mockImplementation(() => {}),
  ];
  return { restore: () => spies.forEach((s) => s.mockRestore()), warns };
}

// ===== 固定入参（基线只在入参相同时才可比）=====
const GENRE_GUIDE =
  '【指定类型：都市甜宠】\n核心受众：18-30岁女性。\n典型爽点：心动暴击。';
const GENRE_HOOKS = '【钩子设计】测试工艺库文本。';
const CHARACTERS = [
  { id: 'c1', name: '程晨', description: '测试角色' },
  { id: 'c2', name: '林晚', age: '29', description: '测试角色二' },
];
const SCENES = [{ id: 's1', name: '林家客厅（深夜暖灯）', description: '测试场景' }];
const PROPS = [{ id: 'p1', name: '黄铜怀表', description: '测试道具' }];
const EPISODE_REVIEW_OPTIONS = {
  script: '测试剧本',
  episodes: [{ id: 'ep1', title: '片段1', shots: [] }],
  characters: [{ id: 'c1', name: '程晨' }],
};

/**
 * 采集付费短剧各链路的最终文本（改造前后各跑一次，哈希必须相等）
 */
function collectDramaBaseline(service: AIModelService): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: string, text: string) => {
    out[key] = sha256(text);
  };
  const mode = (label: string): string | undefined =>
    label === 'nomode' ? undefined : label;

  const scriptOptions = (label: string, isEnding = false) => ({
    topic: '测试话题',
    agentType: 'realism',
    skills: ['dialogue'],
    isEnding,
    genreGuide: GENRE_GUIDE,
    genreHooks: GENRE_HOOKS,
    styleGuide: '电影风格：写实',
    creationMode: mode(label),
  });

  // ---- 剧本生成 ----
  put(
    'script-gen|drama|normal',
    service.buildScriptGenerationPrompt('deepseek', scriptOptions('drama') as any),
  );
  put(
    'script-gen|drama|ending',
    service.buildScriptGenerationPrompt(
      'deepseek',
      scriptOptions('drama', true) as any,
    ),
  );
  put(
    'script-gen|nomode|normal',
    service.buildScriptGenerationPrompt('deepseek', scriptOptions('nomode') as any),
  );

  // ---- 剧本分解 ----
  for (const label of ['drama', 'nomode']) {
    put(
      `script-parse|${label}`,
      service.buildScriptParsingPrompt('deepseek', {
        script: '测试剧本',
        previousCharacters: [{ name: '程晨', age: '30' }],
        styleGuide: '电影风格：写实',
        styleAssets: { avatar: '头像画风要求文本', scene: '场景画风要求文本' },
        genre: 'urban-sweet',
        creationMode: mode(label),
      } as any),
    );
  }

  // ---- 剧本审阅 / 修改 / 观众审阅 ----
  const reviewScript = (kind: 'review' | 'modify' | 'audience-review', label: string) =>
    service.buildScriptReviewPrompt('deepseek', kind, {
      script: '测试剧本',
      summary: '测试梗概',
      requirement: '把第二场改一下',
      audiences: ['都市女性'],
      characters: [{ name: '程晨', age: '30', gender: '男', description: '测试' }],
      creationMode: mode(label),
    } as any).systemPrompt;
  put('script-review|drama', reviewScript('review', 'drama'));
  put('script-modify|drama', reviewScript('modify', 'drama'));
  put('script-audience|drama', reviewScript('audience-review', 'drama'));
  put('script-review|nomode', reviewScript('review', 'nomode'));
  put('script-modify|nomode', reviewScript('modify', 'nomode'));

  // ---- 片段分镜生成（整集）----
  const episodeOptions = (label: string, maxEpisodeDuration?: number) => ({
    script: '测试剧本',
    characters: CHARACTERS,
    scenes: SCENES,
    props: PROPS,
    previousEndingState: '上集结尾定格：程晨站在门口',
    eventBuckets: 'thisEpisode（本集可演事件）:\n- 事件A',
    maxEpisodeDuration,
    creationMode: mode(label),
    genre: 'urban-sweet',
    styleGuide: '电影风格：写实',
    aspectRatio: '16:9',
  });
  put(
    'episode-gen|drama|15',
    service.buildEpisodeGenerationPrompt('deepseek', episodeOptions('drama', 15) as any),
  );
  put(
    'episode-gen|drama|30',
    service.buildEpisodeGenerationPrompt('deepseek', episodeOptions('drama', 30) as any),
  );
  put(
    'episode-gen|nomode|15',
    service.buildEpisodeGenerationPrompt('deepseek', episodeOptions('nomode', 15) as any),
  );

  // ---- 单片段按简介重新生成 ----
  const regenOptions = (label: string, maxEpisodeDuration?: number) => ({
    title: '片段1：测试',
    description: '一段描述',
    episodeIndex: 2,
    characters: CHARACTERS,
    scenes: SCENES,
    props: PROPS,
    eventBuckets: 'thisEpisode（本集可演事件）:\n- 事件A',
    anchorPrevious: '上一片段结尾定格',
    anchorNext: '下一片段首帧定格',
    maxEpisodeDuration,
    creationMode: mode(label),
    genre: 'urban-sweet',
    styleGuide: '电影风格：写实',
    aspectRatio: '16:9',
  });
  put(
    'episode-regen|drama|15',
    service.buildEpisodeShotsRegenerationPrompt('deepseek', regenOptions('drama', 15) as any),
  );
  put(
    'episode-regen|drama|30',
    service.buildEpisodeShotsRegenerationPrompt('deepseek', regenOptions('drama', 30) as any),
  );
  put(
    'episode-regen|nomode',
    service.buildEpisodeShotsRegenerationPrompt('deepseek', regenOptions('nomode') as any),
  );

  // ---- 片段提示词审阅 / 修改 ----
  const reviewEpisode = (kind: 'review' | 'modify', label: string) =>
    service.buildEpisodeReviewPrompt('deepseek', kind, {
      ...EPISODE_REVIEW_OPTIONS,
      requirement: '把视线错位修掉',
      creationMode: mode(label),
    } as any).systemPrompt;
  put('episode-review|drama', reviewEpisode('review', 'drama'));
  put('episode-modify|drama', reviewEpisode('modify', 'drama'));
  put('episode-review|nomode', reviewEpisode('review', 'nomode'));

  // ---- 片段简介（模板渲染；不传模式 = drama）----
  const loader = (service as any).promptLoader as PromptLoaderService;
  put(
    'episode-synopsis|nomode',
    loader.renderTemplate(
      loader.loadPromptTemplate('deepseek', resolvePromptType('drama/episode-synopsis-generation')),
      { scenes: '- 林家客厅（深夜暖灯）: 测试场景', characters: '- 程晨 [年龄: 30]: 测试角色' },
    ),
  );

  // ---- 代码里硬编码的深度思考自检指令 ----
  put('think-script|drama', service.buildThinkingSelfCheckInstruction('drama'));
  put('think-script|nomode', service.buildThinkingSelfCheckInstruction());
  for (const m of [
    'review',
    'modify',
    'audience-review',
    'episode-review',
    'episode-modify',
  ] as const) {
    put(`think-script-review|${m}`, service.buildReviewThinkingInstruction(m));
  }
  put('think-episode|nomode', service.buildEpisodeThinkingInstruction());
  put('think-parse|nomode', service.buildParseThinkingInstruction());

  // ---- 代码里硬编码的片段时长规则后缀 ----
  const anyService = service as any;
  put('duration-rule|15', anyService.buildEpisodeDurationRule(15));
  put('duration-rule|30', anyService.buildEpisodeDurationRule(30));

  return out;
}

/** 渲染 story/mood 的全部 20 条链路，返回 { 链路名: 文本 } */
function collectModeOutputs(
  service: AIModelService,
  mode: 'story' | 'mood',
): Record<string, string> {
  const out: Record<string, string> = {};
  out['script-gen'] = service.buildScriptGenerationPrompt('deepseek', {
    topic: '测试话题',
    isEnding: false,
    styleGuide: '电影风格：写实',
    creationMode: mode,
  } as any);
  out['script-gen(ending)'] = service.buildScriptGenerationPrompt('deepseek', {
    topic: '测试话题',
    isEnding: true,
    creationMode: mode,
  } as any);
  out['script-parse'] = service.buildScriptParsingPrompt('deepseek', {
    script: '测试剧本',
    styleGuide: '电影风格：写实',
    styleAssets: { avatar: 'a', views: 'v', portrait: 'p', scene: 's', prop: 'q' },
    genre: mode === 'story' ? 'f-romance' : 'a-snow',
    previousCharacters: [{ name: '甲', age: '30' }],
    creationMode: mode,
  } as any);
  out['script-review'] = service.buildScriptReviewPrompt('deepseek', 'review', {
    script: '测试剧本', summary: '测试梗概', creationMode: mode, characters: [{ name: '甲' }],
  } as any).systemPrompt;
  out['script-modify'] = service.buildScriptReviewPrompt('deepseek', 'modify', {
    script: '测试剧本', summary: '测试梗概', requirement: '改一下', creationMode: mode,
  } as any).systemPrompt;
  out['script-audience-review'] = service.buildScriptReviewPrompt('deepseek', 'audience-review', {
    script: '测试剧本', summary: '测试梗概', audiences: ['观众'], creationMode: mode,
  } as any).systemPrompt;
  const episodeOptions = (maxEpisodeDuration?: number, aspectRatio = '16:9') => ({
    script: '测试剧本',
    characters: CHARACTERS,
    scenes: SCENES,
    props: PROPS,
    previousEndingState: '上一段结尾状态',
    eventBuckets: 'thisEpisode（本集可演事件）:\n- 事件A',
    maxEpisodeDuration,
    genre: mode === 'story' ? 'f-romance' : 'a-snow',
    styleGuide: '电影风格：写实',
    aspectRatio,
    creationMode: mode,
  });
  out['episode-gen(15s,16:9)'] = service.buildEpisodeGenerationPrompt(
    'deepseek', episodeOptions(15, '16:9') as any,
  );
  out['episode-gen(30s,9:16)'] = service.buildEpisodeGenerationPrompt(
    'deepseek', episodeOptions(30, '9:16') as any,
  );
  out['episode-gen(21:9)'] = service.buildEpisodeGenerationPrompt(
    'deepseek', episodeOptions(undefined, '21:9') as any,
  );
  out['episode-gen(1:1)'] = service.buildEpisodeGenerationPrompt(
    'deepseek', episodeOptions(undefined, '1:1') as any,
  );
  out['episode-shots-regeneration'] = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
    title: '片段1：测试', description: '一段描述', episodeIndex: 1,
    characters: CHARACTERS, scenes: SCENES, props: PROPS,
    anchorPrevious: '上一片段结尾定格', anchorNext: '下一片段首帧定格',
    aspectRatio: '16:9', creationMode: mode,
  } as any);
  out['episode-synopsis-generation'] = (service as any).promptLoader.renderTemplate(
    (service as any).promptLoader.loadPromptTemplate(
      'deepseek', resolvePromptType('drama/episode-synopsis-generation', mode),
    ),
    { scenes: '- 场景甲: 测试场景', characters: '- 角色甲 [年龄: 30]: 测试角色' },
  );
  out['episode-prompt-review'] = service.buildEpisodeReviewPrompt('deepseek', 'review', {
    ...EPISODE_REVIEW_OPTIONS, creationMode: mode,
  } as any).systemPrompt;
  out['episode-prompt-modify'] = service.buildEpisodeReviewPrompt('deepseek', 'modify', {
    ...EPISODE_REVIEW_OPTIONS, requirement: '改一下', creationMode: mode,
  } as any).systemPrompt;
  out['think:script-self-check'] = service.buildThinkingSelfCheckInstruction(mode);
  for (const m of ['review', 'modify', 'audience-review', 'episode-review', 'episode-modify'] as const) {
    out[`think:${m}`] = service.buildReviewThinkingInstruction(m, mode);
  }
  out['think:episode-generate'] = service.buildEpisodeThinkingInstruction(mode);
  out['think:script-parse'] = service.buildParseThinkingInstruction(mode);
  out['duration-rule(15)'] = (service as any).buildEpisodeDurationRule(15, mode);
  out['duration-rule(30)'] = (service as any).buildEpisodeDurationRule(30, mode);
  return out;
}

/** 各链路「确实来自本模式模板」的标志句（与付费短剧模板不同的自述） */
const MODE_MARKERS: Record<'story' | 'mood', Record<string, string>> = {
  story: {
    'script-gen': '电影叙事·剧本生成',
    'script-parse': '本片创作模式：电影叙事',
    'script-review': '你是一位电影剧本医生',
    'script-modify': '你是一位电影剧本编辑',
    'script-audience-review': '你是一位电影观众研究主持人',
    'episode-gen(15s,16:9)': '电影叙事·片段分镜生成',
    'episode-shots-regeneration': '电影叙事·单片段分镜重新生成',
    'episode-synopsis-generation': '电影叙事·一句话 → 片段简介',
    'episode-prompt-review': '你是一位电影导演兼分镜审片人',
    'episode-prompt-modify': '你是一位电影导演兼分镜编辑',
    'think:script-self-check': '你是一次性产出终稿的电影编剧',
    'think:episode-generate': '先当导演再写镜头',
    'duration-rule(15)': '节奏不设固定模板',
  },
  mood: {
    'script-gen': '氛围影像·剧本生成',
    'script-parse': '本片创作模式：氛围影像',
    'script-review': '你是一位氛围影像的审片人',
    'script-modify': '你是一位氛围影像的剧本编辑',
    'script-audience-review': '你是一位影像观众研究主持人',
    'episode-gen(15s,16:9)': '氛围影像·片段分镜生成',
    'episode-shots-regeneration': '氛围影像·单片段分镜重新生成',
    'episode-synopsis-generation': '氛围影像·一句话 → 片段简介',
    'episode-prompt-review': '你是一位氛围影像的导演兼分镜审片人',
    'episode-prompt-modify': '你是一位氛围影像的导演兼分镜编辑',
    'think:script-self-check': '你是一次性产出终稿的影像作者',
    'think:episode-generate': '长镜优先',
    'duration-rule(15)': '长镜优先',
  },
};

/** 递归收集目录下所有 .md 的 { 相对路径: 内容 } */
function collectMd(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) collectMd(full, out);
    else if (name.endsWith('.md')) out[path.relative(PROMPTS_ROOT, full)] = fs.readFileSync(full, 'utf-8');
  }
  return out;
}

// ===== 分镜模板范文的契约校验 =====
const VALID = {
  shotType: ['extreme_close_up', 'close_up', 'medium_close_up', 'medium', 'medium_long', 'long', 'extreme_long'],
  cameraMovements: ['static', 'push_in', 'pull_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down', 'track', 'dolly', 'crane_up', 'crane_down', 'rotate', 'zoom', 'handheld', 'rack_focus'],
  cameraAngle: ['eye_level', 'low_angle', 'high_angle', 'bird_eye', 'worm_eye', 'dutch_angle'],
  lighting: ['natural', 'soft', 'hard', 'rembrandt', 'backlight', 'rim', 'practical', 'cinematic'],
  mood: ['bright', 'dark', 'warm', 'cool', 'moody', 'ethereal', 'noir', 'vibrant'],
};
/** 与后端 beat-prompt.util.ts 的 ANCHOR_SUFFIXES 逐字一致（含全角逗号）——不一致则锚点不会被挪到正文最后 */
const SYSTEM_ANCHORS = [
  '保持面部特征稳定一致',
  '手部结构正常，五指分明',
  '道具位置与形态固定',
  '两人位置关系固定，左右不互换',
  '运动模糊自然，肢体不扭曲',
];
/** 2026-12-01 契约升级：放在谁身上都成立的「万能反应」——一个 episode 里同一个至多出现一次（防词表化表演） */
const UNIVERSAL_REACTIONS = ['喉结', '呼吸屏住', '呼吸变浅', '呼吸放缓', '下颌绷', '指节发白', '指节泛白', '瞳孔收紧'];
/** 简介里不允许出现的镜头词（简介会被单独拿去重新设计分镜，带镜头词会把旧机位抄回来） */
const DESCRIPTION_CAMERA_WORDS = ['过肩', '推近', '横移', '反打', '定格', '景别', '运镜', '构图', '镜头'];
const ROLE_TOKEN = /@角色[:：]([^@（）()]+)(?:[（(][^@]*?[）)])?@/g;
const PRONOUNS = ['她', '他', '它', '咱们', '他们', '她们', '此人', '对方', '那人', '这人', '人家'];

/** 取模板里的代码块：{ lang, body } */
function codeBlocks(md: string): { lang: string; body: string }[] {
  return [...md.matchAll(/```([a-zA-Z]*)\n([\s\S]*?)\n```/g)].map((m) => ({
    lang: m[1],
    body: m[2],
  }));
}

/** 分镜模板里的完整范文：带 shots 且标题不是「片段N：」占位的 JSON 块 */
function fullEpisodeExamples(md: string): any[] {
  return codeBlocks(md)
    .filter((b) => b.lang === 'json')
    .map((b) => JSON.parse(b.body))
    .filter(
      (p) =>
        Array.isArray(p?.episodes) &&
        p.episodes.length > 0 &&
        Array.isArray(p.episodes[0].shots) &&
        p.episodes[0].shots.length > 0 &&
        Array.isArray(p.episodes[0].shots[0].beats) &&
        !p.episodes[0].title.startsWith('片段N'),
    );
}

function plainLen(text: string): number {
  return text
    .replace(/【[^】]*】/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/@角色[^@]*@/g, '')
    .replace(/[\s，。；、,.;:：（）()]/g, '').length;
}

/** 逐 episode 校验范文契约，返回问题列表 */
function checkEpisodeExample(ep: any, epIndex: number, label: string): string[] {
  const errs: string[] = [];
  const tag = `${label} ep${epIndex + 1}`;
  for (const k of ['title', 'description', 'continuesFromPrevious', 'continuity', 'shots',
    'firstFramePrompt', 'lastFramePrompt', 'firstLastFrameVideoPrompt', 'firstFrameDialogue', 'lastFrameDialogue']) {
    if (!(k in ep)) errs.push(`${tag} 缺字段 ${k}`);
  }
  if (!/^片段\d+[：:]/.test(ep.title)) errs.push(`${tag} title 前缀不合规: ${ep.title}`);
  const shots = ep.shots || [];
  if (shots.length < 2 || shots.length > 5) errs.push(`${tag} shot 数 ${shots.length} 不在 2-5`);
  const total = shots.reduce((sum: number, s: any) => sum + (s.duration || 0), 0);
  if (total > 15) errs.push(`${tag} 时长合计 ${total} > 15`);
  const c = ep.continuity || {};
  const allTrue = ['sameScene', 'sameCast', 'timeContinuous', 'anchorEnding'].every((k) => c[k] === true);
  const allFalse = ['sameScene', 'sameCast', 'timeContinuous', 'anchorEnding'].every((k) => c[k] === false);
  if (!allTrue && !allFalse) errs.push(`${tag} continuity 非二值: ${JSON.stringify(c)}`);
  if ((ep.continuesFromPrevious === true) !== allTrue) errs.push(`${tag} continuesFromPrevious 与 continuity 不一致`);
  if (epIndex === 0 && ep.continuesFromPrevious !== false) errs.push(`${tag} 首片段应为 false`);
  if (!String(shots[0]?.beats?.[0]?.text || '').includes('【场景:')) errs.push(`${tag} 第一个 shot 首段缺场景标记`);
  let dialogueChars = 0;
  shots.forEach((sh: any, si: number) => {
    const stag = `${tag} shot${si + 1}`;
    for (const k of ['duration', 'cameraMovements', 'shotType', 'cameraAngle', 'lighting', 'mood', 'layers', 'beats', 'dialogue', 'referencePrompt']) {
      if (!(k in sh)) errs.push(`${stag} 缺字段 ${k}`);
    }
    if ('prompt' in sh) errs.push(`${stag} 不应含 prompt 字段（正文由 beats 合成）`);
    if ('emotionWord' in sh) errs.push(`${stag} 不应含 emotionWord 字段（情绪词槽位已取消：表演直接写在正文里）`);
    if (sh.duration < 3 || sh.duration > 8) errs.push(`${stag} duration ${sh.duration} 不在 3-8`);
    for (const [field, values] of Object.entries(VALID)) {
      const v = sh[field];
      const list = Array.isArray(v) ? v : [v];
      list.forEach((x) => { if (!values.includes(x)) errs.push(`${stag} ${field} 枚举非法: ${x}`); });
    }
    if (!Array.isArray(sh.cameraMovements) || sh.cameraMovements.length !== 1) errs.push(`${stag} 运镜应单选`);
    if (!sh.layers?.background?.trim()) errs.push(`${stag} layers.background 为空`);
    if (!('foreground' in (sh.layers || {}))) errs.push(`${stag} layers 缺 foreground 键`);
    const beats = sh.beats || [];
    if (beats.length === 0) errs.push(`${stag} beats 为空`);
    beats.forEach((b: any, bi: number) => {
      if (typeof b.text !== 'string' || !b.text.trim()) errs.push(`${stag} 段${bi + 1} text 为空`);
      if (typeof b.scriptLine !== 'string' || !b.scriptLine.trim()) errs.push(`${stag} 段${bi + 1} 缺 scriptLine`);
      if (bi === 0 && !/(固定|推近|拉远|摇|移|跟|升|降|手持|变焦|旋转|切换)/.test(b.camera || '')) {
        errs.push(`${stag} 首段 camera 应为景别+运镜: ${b.camera}`);
      }
      if (/\d+\s*s|秒|镜头\d/.test(b.camera || '')) errs.push(`${stag} 段${bi + 1} camera 写了秒数/序号`);
      // 对白归属：{} 之前最近的令牌必须是说话人，且 {} 之前不得出现第二个角色名
      const text: string = b.text;
      for (const m of text.matchAll(/\{([^{}]*)\}/g)) {
        const before = text.slice(0, m.index);
        const names = [...before.matchAll(ROLE_TOKEN)].map((x) => x[1].trim());
        const speaker = names[names.length - 1];
        if (!speaker) errs.push(`${stag} 段${bi + 1} 对白前没有说话者令牌`);
        // 说话者令牌之后、对白之前不得再出现别的角色令牌（「{对白} 之前只许有说话者一个角色名」）
        const speakerTokenStart = before.lastIndexOf('@角色');
        if (names.slice(0, -1).some((n) => before.slice(speakerTokenStart).includes(n))) {
          errs.push(`${stag} 段${bi + 1} 对白之前在说话者令牌之后又出现了别的角色名`);
        }
        dialogueChars += m[1].length;
        if (!text.slice(m.index! + m[0].length).startsWith('（')) errs.push(`${stag} 段${bi + 1} 对白后未紧跟声音状态`);
      }
      // 画面描述（{} 与令牌之外）不得有代词
      const outside = text.replace(/\{[^}]*\}/g, '').replace(/@角色[^@]*@/g, '').replace(/【[^】]*】/g, '');
      PRONOUNS.filter((p) => outside.includes(p)).forEach((p) => errs.push(`${stag} 段${bi + 1} 画面描述含代词「${p}」`));
      if (/前景[:：]|后景[:：]/.test(text)) errs.push(`${stag} 段${bi + 1} 正文里重复写了前景/后景`);
    });
    const textAll = beats.map((b: any) => b.text).join('');
    const plain = plainLen(textAll);
    if (plain < 80) errs.push(`${stag} 正文净字数 ${plain} < 80`);
    // —— 2026-12-01 契约升级（两种新模式）：槽位做减法，范文必须自己达标 ——
    if (plain > 200) errs.push(`${stag} 正文净字数 ${plain} > 200（一个镜头只装一件事）`);
    const firstCam = String(beats[0]?.camera || '').replace(/[：:]\s*$/, '').trim();
    const firstText = String(beats[0]?.text || '').replace(/【[^】]*】/g, '').replace(/@角色[^@]*@/g, '').trim();
    if (firstCam && firstText.startsWith(firstCam)) errs.push(`${stag} text 以机位开头（机位已写在 camera 里，系统会拼在正文最前）`);
    const outsideAll = textAll.replace(/\{[^}]*\}/g, '').replace(/@角色[^@]*@/g, '').replace(/【[^】]*】/g, '');
    if (/年龄未知|不适用/.test(outsideAll)) errs.push(`${stag} 正文含占位词（年龄未知 / 不适用）`);
    for (const t of ['三分线', '轴线', '主镜头', '机位段']) {
      if (outsideAll.includes(t)) errs.push(`${stag} 正文含术语「${t}」（术语不进正文）`);
    }
    const lastText: string = beats[beats.length - 1]?.text || '';
    const anchorCount = SYSTEM_ANCHORS.filter((a) => lastText.includes(a)).length;
    if (anchorCount > 1) errs.push(`${stag} 末段含 ${anchorCount} 条易崩锚点（一个镜头只写一条）`);
    if (!SYSTEM_ANCHORS.some((a) => lastText.trim().endsWith(a))) errs.push(`${stag} 末段末尾缺系统白名单内的易崩锚点`);
    const dialogues = [...textAll.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
    if (dialogues.length) {
      if (dialogues.some((d: string) => !String(sh.dialogue).includes(d))) errs.push(`${stag} dialogue 与 {} 内对白不一致`);
      const need = dialogues.reduce((s: number, d: string) => s + d.length, 0) / 6 + 1;
      if (need > sh.duration + 1e-6) errs.push(`${stag} 对白需 ${need.toFixed(1)}s > duration ${sh.duration}`);
    } else if (String(sh.dialogue).trim()) errs.push(`${stag} 无 {} 对白但 dialogue 非空`);
    for (const w of ['走来', '转身', '坐下', '推门', '跑', '跳', '落', '流', '飘', '摇', '晃', '闪', '动', '变', '转', '换', '移']) {
      if (String(sh.referencePrompt).includes(w)) errs.push(`${stag} referencePrompt 含动态词「${w}」`);
    }
  });
  if (dialogueChars > 60) errs.push(`${tag} 对白总量 ${dialogueChars} > 60`);
  // —— 2026-12-01 契约升级（episode 级）——
  // 前景：过肩镜头之外，一个 episode 至多一个镜头写前景；特写 / 近景不写（前景会挡脸）
  const isOTS = (sh: any) => sh.beats.some((b: any) => /过肩/.test(b.camera || '') || /^\s*越过前景/.test(b.text || ''));
  const fgShots = shots.filter((sh: any) => String(sh.layers?.foreground || '').trim());
  const nonOtsFg = fgShots.filter((sh: any) => !isOTS(sh));
  if (nonOtsFg.length > 1) errs.push(`${tag} 过肩之外有 ${nonOtsFg.length} 个镜头写了前景（至多一个）`);
  if (fgShots.some((sh: any) => ['close_up', 'extreme_close_up'].includes(sh.shotType))) errs.push(`${tag} 特写 / 近景镜头写了前景`);
  // 万能反应：同一个在一个 episode 里至多一次
  const epText = shots.map((sh: any) => sh.beats.map((b: any) => b.text).join('')).join('');
  for (const w of UNIVERSAL_REACTIONS) {
    const n = epText.split(w).length - 1;
    if (n > 1) errs.push(`${tag} 万能反应「${w}」出现 ${n} 次（一个 episode 同一个至多一次）`);
  }
  // 简介只写戏、不带镜头词
  for (const w of DESCRIPTION_CAMERA_WORDS) {
    if (String(ep.description).includes(w)) errs.push(`${tag} 简介含镜头词「${w}」（简介会被单独拿去重新设计分镜）`);
  }
  for (const k of ['firstFramePrompt', 'lastFramePrompt']) {
    const fp: string = ep[k] || '';
    if (/\{/.test(fp)) errs.push(`${tag} ${k} 含对白`);
    if (!fp.includes('【场景:')) errs.push(`${tag} ${k} 缺场景标记`);
    for (const w of ['走来', '转身', '坐下', '推门', '跑', '跳', '落', '流', '飘', '摇', '晃', '闪', '动', '变', '转', '换', '移', '爬', '挪', '升', '降', '涨', '退', '塌', '坠', '滑', '化']) {
      if (fp.includes(w)) errs.push(`${tag} ${k} 含动态词「${w}」`);
    }
  }
  const fv: string = ep.firstLastFrameVideoPrompt || '';
  if (/@角色|【场景|【道具/.test(fv)) errs.push(`${tag} 首尾帧视频提示词含令牌/标记`);
  const fvOut = fv.replace(/\{[^}]*\}/g, '');
  ['她', '他', '它', '我', '你'].filter((p) => fvOut.includes(p)).forEach((p) => errs.push(`${tag} 首尾帧视频提示词 {} 外含代词「${p}」`));
  return errs;
}

describe('付费短剧不变：各链路渲染产物与改造前基线逐一相等', () => {
  let restore: () => void;
  let service: AIModelService;
  beforeAll(() => {
    restore = silenceConsole().restore;
    service = new AIModelService(null as any, new SrcOnlyPromptLoader(), null as any);
  });
  afterAll(() => restore());

  it('基线项与夹具逐一相等（有意修改付费短剧提示词时才更新基线）', () => {
    const current = collectDramaBaseline(service);
    if (process.env.UPDATE_DRAMA_BASELINE === '1') {
      fs.mkdirSync(FIXTURE_DIR, { recursive: true });
      fs.writeFileSync(
        DRAMA_BASELINE_FILE,
        `${JSON.stringify(current, null, 2)}\n`,
        'utf-8',
      );
    }
    expect(fs.existsSync(DRAMA_BASELINE_FILE)).toBe(true);
    const baseline: Record<string, string> = JSON.parse(
      fs.readFileSync(DRAMA_BASELINE_FILE, 'utf-8'),
    );
    const baselineKeys = Object.keys(baseline).sort();
    const currentKeys = Object.keys(current).sort();
    expect(currentKeys).toEqual(baselineKeys);
    const changed = baselineKeys.filter((k) => current[k] !== baseline[k]);
    // 逐项列出变化的键，避免只报一个模糊的 toEqual 失败
    expect(changed).toEqual([]);
    expect(currentKeys.length).toBeGreaterThanOrEqual(30);
  });

  it('付费短剧目录里与链路相关的模板文件一个没动（改造前后 sha256 逐一比对）', () => {
    // 基线夹具只覆盖「渲染产物」；这里再锁文件本身（删除的 4 个旧叠加层除外，见下面的用例）
    const frozen: Record<string, string> = JSON.parse(
      fs.readFileSync(path.join(FIXTURE_DIR, 'drama-prompt-files.json'), 'utf-8'),
    );
    const current = collectMd(path.join(PROMPTS_ROOT, 'drama'));
    for (const [rel, hash] of Object.entries(frozen)) {
      expect(current[rel]).toBeDefined();
      expect(sha256(current[rel])).toBe(hash);
    }
    // 不得新增与链路相关的文件（art-styles 画风素材不在冻结范围内）
    const newFiles = Object.keys(current).filter(
      (rel) => !(rel in frozen) && !rel.includes('/art-styles/'), // 画风素材不在冻结范围
    );
    expect(newFiles).toEqual([]);
  });
});

describe('路由：resolvePromptType / 预设根 / 叠加层登记', () => {
  it('story → cinema，mood → atmosphere，其余（含缺省、未知、非 drama 前缀）原样返回', () => {
    for (const chain of CHAINS) {
      expect(resolvePromptType(`drama/${chain}`, 'story')).toBe(`cinema/${chain}`);
      expect(resolvePromptType(`drama/${chain}`, 'mood')).toBe(`atmosphere/${chain}`);
      expect(resolvePromptType(`drama/${chain}`, 'drama')).toBe(`drama/${chain}`);
      expect(resolvePromptType(`drama/${chain}`)).toBe(`drama/${chain}`);
      expect(resolvePromptType(`drama/${chain}`, '')).toBe(`drama/${chain}`);
      expect(resolvePromptType(`drama/${chain}`, 'unknown-mode')).toBe(`drama/${chain}`);
    }
    // 无创作口径的通用件不被路由（即使传了 story/mood）
    for (const chain of ['asset-prompt-review', 'asset-prompt-modify', 'asset-prompt-rewrite', 'complete-characters', 'fuse-style', 'video-negatives', 'video-audio-directive']) {
      expect(resolvePromptType(`drama/${chain}`, 'story')).toBe(`drama/${chain}`);
    }
    // 非 drama 前缀原样
    expect(resolvePromptType('music/lyrics-generation', 'story')).toBe('music/lyrics-generation');
  });

  it('三套提示词集的每条链路都已在注册表登记，且 sharedVars 指向各自的 shared 目录（不串用）', () => {
    for (const root of ['drama', 'cinema', 'atmosphere']) {
      for (const chain of CHAINS) {
        const entry = PROMPT_TYPE_REGISTRY[`${root}/${chain}`];
        expect(entry).toBeDefined();
        for (const rel of Object.values(entry.sharedVars || {})) {
          expect(rel.startsWith(`${root}/shared/`)).toBe(true);
          expect(fs.existsSync(path.join(PROMPTS_ROOT, `${rel}.md`))).toBe(true);
        }
      }
    }
  });

  it('叠加层只剩付费短剧：story/mood 显式登记为 null（空串），非法模式仍回退 drama', () => {
    // null = 显式登记「本模式没有叠加层」；未登记的非法值保持改造前「回退 drama」的存量行为
    expect(SCRIPT_MODE_OVERLAYS).toEqual({
      drama: 'drama/workflow/modes/SHORT_DRAMA',
      story: null,
      mood: null,
    });
    expect(EPISODE_MODE_OVERLAYS).toEqual({
      drama: 'drama/workflow/modes/episode/EPISODE_DRAMA',
      story: null,
      mood: null,
    });
    expect(MODE_CRAFT_GUIDES.story).toEqual([]);
    expect(MODE_CRAFT_GUIDES.mood).toEqual([]);
    expect(MODE_CRAFT_GUIDES.drama).toEqual([
      'short-drama-hook', 'short-drama-opening', 'short-drama-rhythm', 'short-drama-satisfaction',
    ]);
    const { restore } = silenceConsole();
    try {
      const loader = new SrcOnlyPromptLoader();
      expect(loader.loadScriptModeOverlay('story')).toBe('');
      expect(loader.loadScriptModeOverlay('mood')).toBe('');
      expect(loader.loadEpisodeModeOverlay('story')).toBe('');
      expect(loader.loadEpisodeModeOverlay('mood')).toBe('');
      // 缺省仍回退 drama（存量行为）
      expect(loader.loadScriptModeOverlay(undefined)).toContain('创作模式：付费短剧');
      expect(loader.loadEpisodeModeOverlay(undefined)).toContain('商业短剧');
    } finally {
      restore();
    }
  });

  it('预设根：story → cinema，mood → atmosphere，其余 → drama（白名单映射，无路径穿越面）', () => {
    expect(resolvePresetRoot('story')).toBe('cinema');
    expect(resolvePresetRoot('mood')).toBe('atmosphere');
    expect(resolvePresetRoot('drama')).toBe('drama');
    expect(resolvePresetRoot(undefined)).toBe('drama');
    expect(resolvePresetRoot('../../etc')).toBe('drama');
    expect(resolvePresetPath('workflow/genres.json', 'story')).toBe('cinema/workflow/genres.json');
  });
});

describe('隔离生效：story/mood 的渲染产物来自各自的提示词集，不含付费短剧口径', () => {
  let restore: () => void;
  let service: AIModelService;
  beforeAll(() => {
    restore = silenceConsole().restore;
    service = new AIModelService(null as any, new SrcOnlyPromptLoader(), null as any);
  });
  afterAll(() => restore());

  const outputs: Record<'story' | 'mood', Record<string, string>> = { story: {}, mood: {} };
  beforeAll(() => {
    outputs.story = collectModeOutputs(service, 'story');
    outputs.mood = collectModeOutputs(service, 'mood');
  });

  it('先证明这套判据有判别力：付费短剧产物确实含这些口径词', () => {
    const { restore: r } = silenceConsole();
    try {
      const dramaScript = service.buildScriptGenerationPrompt('deepseek', { topic: 't', creationMode: 'drama' } as any);
      const dramaEpisode = service.buildEpisodeGenerationPrompt('deepseek', {
        script: 's', scenes: [{ id: 's1', name: 'x' }], creationMode: 'drama',
      } as any);
      expect(dramaScript).toContain('短剧');
      expect(dramaScript).toContain('钩子');
      expect(dramaScript).toContain('场次发动机');
      expect(dramaEpisode).toContain('短剧分镜生成系统提示词');
      expect(dramaEpisode).toContain('落点留钩');
      expect(dramaEpisode).toContain('台词占比');
    } finally {
      r();
    }
  });

  for (const mode of ['story', 'mood'] as const) {
    it(`${mode}：全部链路都有产物、无占位符残留`, () => {
      const outs = outputs[mode];
      expect(Object.keys(outs).length).toBe(24);
      for (const [chain, text] of Object.entries(outs)) {
        expect(typeof text).toBe('string');
        expect(text.length).toBeGreaterThan(100);
        expect(text).not.toContain('{{');
        expect(text).not.toContain('}}');
        void chain;
      }
    });

    it(`${mode}：全部链路都不含付费短剧口径词`, () => {
      for (const [chain, text] of Object.entries(outputs[mode])) {
        for (const phrase of DRAMA_ONLY_PHRASES) {
          if (text.includes(phrase)) {
            throw new Error(`${mode} 的「${chain}」含付费短剧口径词「${phrase}」`);
          }
        }
      }
    });

    it(`${mode}：每条链路都带着本模式模板的标志句（证明确实路由到了新模板，而不是空模板/兜底模板）`, () => {
      for (const [chain, marker] of Object.entries(MODE_MARKERS[mode])) {
        expect(outputs[mode][chain]).toContain(marker);
      }
    });

    it(`${mode}：物理约束仍在——台词装不下就拆、不许压语速（由注入的导演守则与时长规则后缀提供）`, () => {
      expect(outputs[mode]['episode-gen(15s,16:9)']).toMatch(/禁止压语速|不要压语速/);
      expect(outputs[mode]['script-gen']).toMatch(/禁止压语速|不要压语速/);
      expect(outputs[mode]['episode-shots-regeneration']).toMatch(/禁止压语速|不要压语速/);
    });

    it(`${mode}：story 与 mood 的产物互不相同（两种新模式也互相隔离）`, () => {
      for (const chain of Object.keys(outputs.story)) {
        expect(outputs.story[chain]).not.toBe(outputs.mood[chain]);
      }
    });

    it(`${mode}：画幅合同按模式取（同一画幅在两个模式下的措辞不同）`, () => {
      // cinema 的 16:9 节里有「留白是氛围影像的内容」吗？——不应有；atmosphere 的才有
      expect(outputs.story['episode-gen(15s,16:9)']).toContain('本片画幅：16:9');
      expect(outputs.mood['episode-gen(15s,16:9)']).toContain('本片画幅：16:9');
      expect(outputs.story['episode-gen(30s,9:16)']).toContain('本片画幅：9:16');
      expect(outputs.story['episode-gen(30s,9:16)']).toContain('≤ 10 秒'); // 长片段模型：外置时长规则的 maxShot
      expect(outputs.story['episode-gen(15s,16:9)']).toContain('≤ 8 秒');
      expect(outputs.mood['episode-gen(21:9)']).toContain('本片画幅：21:9');
      expect(outputs.mood['episode-gen(1:1)']).toContain('本片画幅：1:1');
      const s169 = outputs.story['episode-gen(15s,16:9)'];
      const m169 = outputs.mood['episode-gen(15s,16:9)'];
      expect(s169).not.toBe(m169);
    });
  }

  it('外置的片段时长规则：story/mood 用各自的版本，并正确替换时长变量', () => {
    const outs = collectModeOutputs(service, 'story');
    expect(outs['duration-rule(15)']).toContain('严禁超过 15 秒');
    expect(outs['duration-rule(15)']).toContain('≤ 8 秒');
    expect(outs['duration-rule(30)']).toContain('严禁超过 30 秒');
    expect(outs['duration-rule(30)']).toContain('≤ 10 秒');
    // 外置规则是整集提示词的结尾后缀，必须真的被拼进去了
    expect(outs['episode-gen(15s,16:9)'].endsWith(outs['duration-rule(15)'])).toBe(true);
    expect(outs['episode-gen(30s,9:16)'].endsWith(outs['duration-rule(30)'])).toBe(true);
    const outsMood = collectModeOutputs(service, 'mood');
    expect(outsMood['episode-gen(15s,16:9)'].endsWith(outsMood['duration-rule(15)'])).toBe(true);
  });

  it('零角色探测：氛围影像以空角色清单渲染时无占位符残留，并带着「清单为空时不得出现人物」的规则', () => {
    const { restore: r } = silenceConsole();
    try {
      const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
        script: '【片段节拍1】一束阳光停在窗台上。',
        characters: [],
        scenes: [{ id: 's1', name: '老屋厨房' }],
        props: [],
        aspectRatio: '16:9',
        creationMode: 'mood',
      } as any);
      expect(prompt).not.toContain('{{');
      expect(prompt).toContain('暂无角色信息');
      expect(prompt).toContain('角色清单为空');
      expect(prompt).toContain('任何人物都不得入画');
      const regen = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
        title: '片段1：光', description: '一束光停在窗台上。', episodeIndex: 0,
        characters: [], scenes: [{ id: 's1', name: '老屋厨房' }], creationMode: 'mood',
      } as any);
      expect(regen).not.toContain('{{');
      expect(regen).toContain('任何人物都不得入画');
      const synopsis = (service as any).promptLoader.renderTemplate(
        (service as any).promptLoader.loadPromptTemplate('deepseek', 'atmosphere/episode-synopsis-generation'),
        { scenes: '- 老屋厨房: x', characters: '暂无角色信息（按用户描述中出现的人名保留，不编造身份）' },
      );
      expect(synopsis).not.toContain('{{');
      expect(synopsis).toContain('角色清单为空时');
      const parse = service.buildScriptParsingPrompt('deepseek', {
        script: 's', previousCharacters: [], creationMode: 'mood',
      } as any);
      expect(parse).not.toContain('{{');
      expect(parse).toContain('没有入画人物时，characters 返回空数组');
    } finally {
      r();
    }
  });
});

describe('目录隔离：两个新模式提示词集自身干净、结构完整', () => {
  const dirs = { cinema: collectMd(path.join(PROMPTS_ROOT, 'cinema')), atmosphere: collectMd(path.join(PROMPTS_ROOT, 'atmosphere')) };

  for (const root of ['cinema', 'atmosphere'] as const) {
    it(`${root}：17 个文件齐全（10 链路 + 4 共享 + 3 directives）`, () => {
      const files = Object.keys(dirs[root]);
      expect(files.length).toBe(17);
      for (const chain of CHAINS) expect(files).toContain(`${root}/workflow/${chain.toUpperCase().replace(/-/g, '_')}.md`);
      for (const sh of ['DIRECTING_CORE', 'SCRIPT_CRAFT', 'SHOT_LANGUAGE', 'ASPECT_RATIO_GUIDE']) expect(files).toContain(`${root}/shared/${sh}.md`);
      expect(files).toContain(`${root}/directives/THINKING_GUIDES.md`);
      expect(files).toContain(`${root}/directives/EPISODE_DURATION_RULE.md`);
      expect(files).toContain(`${root}/directives/REWRITE_RULES.md`);
    });

    it(`${root}：任何文件都不含付费短剧口径词，也不引用别的模式的文件`, () => {
      for (const [rel, text] of Object.entries(dirs[root])) {
        for (const phrase of DRAMA_ONLY_PHRASES) {
          if (text.includes(phrase)) throw new Error(`${rel} 含付费短剧口径词「${phrase}」`);
        }
        // 不混用：不得引用 drama/ 或另一个新模式目录
        const other = root === 'cinema' ? 'atmosphere' : 'cinema';
        for (const m of text.matchAll(/(?:drama|cinema|atmosphere)\/[a-z\-]+(?:\/[A-Za-z_\-]+)*/g)) {
          expect(m[0].startsWith(`${root}/`)).toBe(true);
          expect(m[0].startsWith(`${other}/`)).toBe(false);
        }
        // 参考仓库的人名不得回流（用户此前明确要求不要照搬）
        for (const name of ['岑予', '岑放', '叶澄', '齐曼', '葛晴', '游森']) {
          expect(text).not.toContain(name);
        }
      }
    });

    it(`${root}：深度思考自检按 8 条链路分节，每节都有内容`, () => {
      const tg = dirs[root][`${root}/directives/THINKING_GUIDES.md`];
      const sections = [...tg.matchAll(/^## (\S+)\s*$/gm)].map((m) => m[1]);
      expect(sections).toEqual([
        'script-self-check', 'script-review', 'script-modify', 'script-audience-review',
        'script-parse', 'episode-generate', 'episode-review', 'episode-modify',
      ]);
      expect(tg).not.toContain('{{');
      for (const sec of sections) {
        const { restore } = silenceConsole();
        let body: string | null = null;
        try {
          body = new SrcOnlyPromptLoader().getModeThinkingGuide(root === 'cinema' ? 'story' : 'mood', sec);
        } finally {
          restore();
        }
        expect(body).toBeTruthy();
        expect(body!.length).toBeGreaterThan(150);
        expect(body).toContain('【深度思考与自检要求】');
      }
      // 未登记模式（drama / 缺省 / 未知）返回 null ⇒ 调用方走原硬编码（付费短剧路径不变）
      const { restore } = silenceConsole();
      try {
        const loader = new SrcOnlyPromptLoader();
        expect(loader.getModeThinkingGuide('drama', 'script-review')).toBeNull();
        expect(loader.getModeThinkingGuide(undefined, 'script-review')).toBeNull();
        expect(loader.getModeThinkingGuide('story', 'no-such-section')).toBeNull();
        expect(loader.getModeDurationRule('drama', 15)).toBeNull();
      } finally {
        restore();
      }
    });

    it(`${root}：AI 改写契约（REWRITE_RULES）按四类字段分节，且不含付费短剧的视线/表演口径`, () => {
      const { restore } = silenceConsole();
      try {
        const loader = new SrcOnlyPromptLoader();
        const mode = root === 'cinema' ? 'story' : 'mood';
        for (const kind of ['shot', 'firstFrame', 'lastFrame', 'firstLastFrameVideo']) {
          const rule = loader.getModeRewriteRule(mode, kind);
          expect(rule).toBeTruthy();
          expect(rule!.length).toBeGreaterThan(200);
          // 系统契约保留：结构化标签红线（firstLastFrameVideo 讲的是 {} 外禁姓名与代词）
          if (kind === 'firstLastFrameVideo') {
            expect(rule).toContain('严禁出现角色姓名与人称代词');
            expect(rule).toContain('{台词}');
          } else {
            expect(rule).toContain('结构化标签');
          }
        }
        // 资产类字段与缺省模式返回 null（走硬编码）
        for (const kind of ['avatar', 'fullbody', 'voice', 'scene', 'prop', 'global', 'portrait']) {
          expect(loader.getModeRewriteRule(mode, kind)).toBeNull();
        }
        expect(loader.getModeRewriteRule('drama', 'shot')).toBeNull();
        expect(loader.getModeRewriteRule(undefined, 'shot')).toBeNull();
        // 两套模式的改写契约互不相同
        expect(loader.getModeRewriteRule('story', 'shot')).not.toBe(loader.getModeRewriteRule('mood', 'shot'));
        // 付费短剧口径不得混入：付费短剧的 shot 契约要求「锚点是台词接收者」——
        // 电影叙事允许视线落在物上（回避式表演），氛围影像不查表情
        expect(loader.getModeRewriteRule('story', 'shot')).toContain('视线落点保持原样');
        expect(loader.getModeRewriteRule('mood', 'shot')).toContain('有没有人物');
      } finally {
        restore();
      }
    });

    it(`${root}：画幅合同按五个画幅分节，每节都有实质内容`, () => {
      const { restore } = silenceConsole();
      try {
        const loader = new SrcOnlyPromptLoader();
        const mode = root === 'cinema' ? 'story' : 'mood';
        for (const ratio of ['9:16', '16:9', '1:1', '21:9']) {
          const guide = loader.loadAspectRatioGuide(ratio, mode);
          expect(guide).toContain(`本片画幅：${ratio}`);
          expect(guide.length).toBeGreaterThan(600);
          expect(guide).not.toContain('{{');
        }
        expect(loader.loadAspectRatioGuide('4:3', mode)).toContain('本片画幅：通用');
        expect(loader.loadAspectRatioGuide(undefined, mode)).toBe('');
      } finally {
        restore();
      }
    });
  }

  it('旧的 story/mood 叠加层文件已删除（不再有「付费短剧基座 + 薄叠加层」形态）', () => {
    for (const rel of [
      'drama/workflow/modes/STORY.md',
      'drama/workflow/modes/MOOD.md',
      'drama/workflow/modes/episode/EPISODE_STORY.md',
      'drama/workflow/modes/episode/EPISODE_MOOD.md',
    ]) {
      expect(fs.existsSync(path.join(PROMPTS_ROOT, rel))).toBe(false);
    }
    // 付费短剧自己的两个叠加层仍在
    expect(fs.existsSync(path.join(PROMPTS_ROOT, 'drama/workflow/modes/SHORT_DRAMA.md'))).toBe(true);
    expect(fs.existsSync(path.join(PROMPTS_ROOT, 'drama/workflow/modes/episode/EPISODE_DRAMA.md'))).toBe(true);
  });
});

describe('系统契约未破：新模板仍带着下游解析依赖的契约锚点', () => {
  const read = (root: string, rel: string) => fs.readFileSync(path.join(PROMPTS_ROOT, root, rel), 'utf-8');
  for (const root of ['cinema', 'atmosphere'] as const) {
    it(`${root} 剧本生成：四章结构 / 节拍标记 / 台词一句一行 / 形象照命名契约`, () => {
      const md = read(root, 'workflow/SCRIPT_GENERATION.md');
      for (const anchor of [
        '# 故事梗概', '# 时代背景', '# 人物关系', '# 剧本正文',
        '【片段节拍1】', '### 场 1：', '- 场景形象照：', '角色名-年龄段-场景装照',
        '单独一行', '直角引号',
      ]) {
        expect(md).toContain(anchor);
      }
      // 形象照描述必须含鞋履（生图契约）
      expect(md).toContain('鞋履或赤脚');
      // 人物关系每个角色只有一行（前端把该段任何「- x:y」都当成角色）
      expect(md).toContain('每个角色只有一行');
    });

    it(`${root} 剧本分解：JSON 键全部保留（下游 enrich 按键取值，缺键即丢数据）`, () => {
      const md = read(root, 'workflow/SCRIPT_PARSING.md');
      for (const key of [
        // characters
        'name:', 'characterType:', 'gender:', 'age:', 'description:', 'visualSignature:', 'imagePrompt:', 'avatarPrompt:', 'voicePrompt:', 'model:',
        // scenes（timeOfDay：2026-12-01 起由模板声明，前端 enrich 读它；此前三模式模板都没写 ⇒ 恒为「未知」）
        'location:', 'timeOfDay:', 'season:', 'weather:',
        // era
        'socialBackground:', 'culturalFeatures:', 'visualStyle:', 'globalPrompt:', 'sceneStylePrompt:',
        // relationshipNetwork
        'fromCharacterName:', 'toCharacterName:', 'relationship:', 'intensity:',
        // portraits
        'characterName:', 'prompt:',
        // episodeOutlines
        'episodeNumber:', 'dramaticFunction:', 'emotionalArc:', 'eventBuckets:', 'thisEpisode:', 'reservedForLater:', 'doNotShowYet:', 'cliffhanger:', 'endingState:',
      ]) {
        expect(md).toContain(key);
      }
      expect(md).toContain('"introduce"'); // dramaticFunction 枚举契约
      expect(md).toContain('条数 == 剧本的片段节拍数'); // thisEpisode 逐拍覆盖是下游的拍摄授权清单
      expect(md).toContain('previousCharacters'); // 续集年龄基线（跨年龄桶拆分命名）
    });

    it(`${root} 剧本分解：人形非人类 / 道具按初态 / 场景主镜头 / 描述去评论化（2026-12-01 实测修复）`, () => {
      const md = read(root, 'workflow/SCRIPT_PARSING.md');
      for (const anchor of [
        '人形非人类角色', // 狐仙、妖、鬼、精：characterType 仍是 creature，但性别年龄有值、头像全身按人类规则写
        '不写半边脸在暗影里、不写黑气与浮肿', // 现身时的异变不进头像
        '按本段第一次出场时的状态画', // 会被摔碎的道具，图是完好的一件
        '不写象征', // 道具简介只写看得见的
        '主镜头', // 场景左右关系的基准
        root === 'cinema' ? '不写进来**：想要什么、怕失去什么、隐瞒着什么' : '**不写欲望、冲突、隐瞒、弧光**', // 角色描述去弧光填表句（氛围影像原本就不写，只是补了视觉签名）
        '剧本的形象照描述把人裹住或遮住时', // 形象照要能认出人
      ]) {
        expect(md).toContain(anchor);
      }
      for (const gone of [
        '② **想要什么、怕失去什么**',
        '**非人类贯穿角色填 "不适用"**，不要编造人类年龄',
        '**非人类贯穿角色：性别概念不适用，统一填 "不适用"**',
        '方位一律用固定的朝向来写',
      ]) {
        expect(md).not.toContain(gone);
      }
    });

    it(`${root} 分镜链路：槽位做减法的新口径在位，旧口径（情绪词槽位 / 年龄必填 / 每片段标志性镜头 / 简介带镜头词）不回流`, () => {
      const gen = read(root, 'workflow/EPISODE_GENERATION.md');
      const regen = read(root, 'workflow/EPISODE_SHOTS_REGENERATION.md');
      const shotLang = read(root, 'shared/SHOT_LANGUAGE.md');
      const aspect = read(root, 'shared/ASPECT_RATIO_GUIDE.md');
      const tg = read(root, 'directives/THINKING_GUIDES.md');
      const review = read(root, 'workflow/EPISODE_PROMPT_REVIEW.md');
      const modify = read(root, 'workflow/EPISODE_PROMPT_MODIFY.md');
      const rewrite = read(root, 'directives/REWRITE_RULES.md');
      for (const md of [gen, regen]) {
        for (const gone of ['"emotionWord"', '不少于 80 字', '年龄必填', '结尾定格画面']) {
          expect(md).not.toContain(gone);
        }
        for (const anchor of ['一个 episode 至多一个镜头写前景', '万能反应', '只闻其声的画外说话者', '不以机头开头'.replace('机头', '机位')]) {
          expect(md).toContain(anchor);
        }
        // 说话的人必须带令牌（只闻其声的不带形象照）：后端 fixDialogueSpeakers 按 {对白} 前最近的令牌判说话人，
        // 漏写会自动补——清单外的说话者补了之后名字会在正文里重复（2026-12-01 管线实测）
        for (const gone of ['**不写角色令牌**', '**画外说话的人不标令牌**', '正文里只写名字，`dialogue`']) {
          expect(md).not.toContain(gone);
        }
        expect(md).toContain('不带形象照的令牌');
      }
      for (const md of [shotLang, gen, regen, review, modify, tg, aspect, rewrite]) {
        expect(md).not.toContain('情绪落点词');
        expect(md).not.toContain('每个片段至少 1 个');
      }
      // 表演写在正文里，不再从固定词表挑词；锚点一镜一条
      expect(shotLang).toContain('一个镜头只写一条');
      // 表演 / 变化直接写进正文，不再从固定词表挑词（两种模式的节名不同）
      expect(shotLang).toContain(root === 'cinema' ? '表演的落点从哪里找' : '每一镜的变化落在什么上');
      expect(tg).not.toContain('`emotionWord` 出现在正文里');
      expect(review).not.toContain('`emotionWord`');
      // 简介只写戏：整集生成讲明「不写镜头」（它是「按简介重新生成分镜」的输入）
      expect(gen).toContain(root === 'cinema' ? '只写戏、不写镜头' : '只写画面、不写镜头');
      // 时长不再每拍贴上限
      expect(read(root, 'directives/EPISODE_DURATION_RULE.md')).toContain('不要每一拍都贴着上限');
      if (root === 'cinema') {
        // 对话戏：过肩从硬规则降为重音；同一场戏先给建立镜头
        expect(shotLang).toContain('观众此刻需要看清什么');
        expect(shotLang).not.toContain('必须切成**过肩正反打两段**');
        expect(gen).not.toContain('条件式硬规则');
        expect(regen).not.toContain('条件式硬规则');
        expect(gen).toContain('建立镜头');
        expect(gen).toContain('同一场戏的第一个片段');
      } else {
        // 氛围影像：前景也是稀着用的（画幅合同同样不再「每个片段至少 1 个」）
        expect(shotLang).toContain('一个 episode 至多一个镜头写前景');
        expect(gen).toContain('前景是稀着用的');
      }
    });

    it(`${root} 分镜模板：令牌 / 标记 / JSON 形状 / 字段枚举 / 易崩锚点 全部保留`, () => {
      for (const rel of ['workflow/EPISODE_GENERATION.md', 'workflow/EPISODE_SHOTS_REGENERATION.md']) {
        const md = read(root, rel);
        for (const anchor of [
          '@角色:角色名(年龄,形象照名)@', '【场景:场景名】', '【道具:道具名】', '{对白}', '{完整对白',
          '片段N：', 'continuesFromPrevious', 'sameScene', 'sameCast', 'timeContinuous', 'anchorEnding',
          '"beats"', '"scriptLine"', '"camera"', '"layers"', '"foreground"', '"background"',
          '"dialogue"', '"referencePrompt"', '"duration"', '"cameraMovements"', '"shotType"', '"cameraAngle"', '"lighting"', '"mood"',
          'firstFramePrompt', 'lastFramePrompt', 'firstLastFrameVideoPrompt', 'firstFrameDialogue', 'lastFrameDialogue',
          ...VALID.shotType, ...VALID.cameraMovements, ...VALID.cameraAngle, ...VALID.lighting, ...VALID.mood,
          '多视图', '硬约束',
          // 2026-12-01 契约升级：令牌无年龄不写占位词 / 画外说话者不标令牌 / 首尾帧用视觉签名 / 左右以主镜头为准 / 正文 80-200 字 / 前景默认留空
          '省略年龄这一项', '只闻其声的画外说话者', '逐字取用', '主镜头', '80-200 字', '默认留空',
        ]) {
          expect(md).toContain(anchor);
        }
        // 场景标记硬约束：每个片段（episode）都必须自带——单片段重生成模板讲的是「本片段」
        expect(md).toMatch(/每个 episode 至少一处场景标记|在本片段第一个 shot[^\n]{0,80}场景/);
        // 对白归属两条硬规则（后端 fixDialogueSpeakers 与前端配音绑定都依赖）
        expect(md).toContain('紧贴');
        expect(md).toContain('人称代词');
      }
      // 系统按原文识别的易崩锚点，必须一字不差地出现在镜头语言合同的锚点表里
      // （2026-12-01 起两份分镜模板只引用这张表，不再各自罗列）
      const shotLang = read(root, 'shared/SHOT_LANGUAGE.md');
      for (const anchor of SYSTEM_ANCHORS) expect(shotLang).toContain(anchor);
    });

    it(`${root} 审阅/修改模板：输出契约保留（报告小节结构、角色清单修订建议的 json 块）`, () => {
      const review = read(root, 'workflow/SCRIPT_REVIEW.md');
      for (const anchor of ['## 审阅结论', '## 逐项检查结果', '## 问题清单', '## 修改建议', '## 角色清单修订建议', '"missingCharacters"', '"renames"', '```json']) {
        expect(review).toContain(anchor);
      }
      // 报告全文只允许一个 ```json 块（后端取第一个 json 块提取角色修订建议）
      expect(review.match(/```json/g)?.length).toBe(1);
      const audience = read(root, 'workflow/SCRIPT_AUDIENCE_REVIEW.md');
      for (const anchor of ['## 观众群体画像', '## 观众观剧反馈', '## 观众反馈汇总', '## 修改建议']) {
        expect(audience).toContain(anchor);
      }
      const modify = read(root, 'workflow/EPISODE_PROMPT_MODIFY.md');
      // 标签属性里的双引号在 JSON 字符串内必须转义（示例里演示了这一点）
      expect(modify).toContain('__new__');
      expect(modify).toContain('"deleted": true');
      expect(modify).toContain('continuesFromPrevious');
      expect(modify).toContain('镜头N：');
      expect(modify).toContain('character-id=\\"c1\\"');
    });
  }
});

describe('范文自身合规：新分镜模板里的 JSON 范文符合契约，并能无损通过真实的后端后处理管线', () => {
  let service: AIModelService;
  let restore: () => void;
  let warns: string[] = [];
  beforeAll(() => {
    const silenced = silenceConsole();
    restore = silenced.restore;
    warns = silenced.warns;
    service = new AIModelService(null as any, new SrcOnlyPromptLoader(), null as any);
  });
  afterAll(() => restore());

  /** 范文对应的清单（与模板里「范文对应的剧本节拍与清单」一致） */
  const CASTS = {
    cinema: [
      { id: 'c-shenyu', name: '沈玉' },
      { id: 'c-shenchuan', name: '沈川' },
      { id: 'c-zhou', name: '周师傅' }, // 范文三：第三个角色（无形象照，令牌只带年龄）
    ],
    atmosphere: [{ id: 'c-liang', name: '梁阿婆' }],
  };
  const SCENE_LISTS = {
    cinema: [
      { id: 's-tangwu', name: '老屋堂屋' },
      { id: 's-yuanba', name: '老屋院坝' }, // 范文三
    ],
    atmosphere: [
      { id: 's-chufang', name: '老屋厨房' },
      { id: 's-yuan', name: '老院' },
    ],
  };
  const PROP_LISTS = {
    cinema: [{ id: 'p-muchi', name: '木尺' }, { id: 'p-gang', name: '搪瓷缸' }],
    atmosphere: [{ id: 'p-shuihu', name: '搪瓷水壶' }, { id: 'p-pen', name: '搪瓷盆' }],
  };
  /** 期望的衍生（延续）序列：与范文声明的 continuity 一致 */
  const EXPECT_DERIVATIVE = {
    cinema: [
      [false, true, false], // 范文一（以画面推进）
      [false, true], // 范文二（对白戏：片段2 接片段1）
      [false, false], // 范文三（三个人在场 + 画外事件：片段2 以新机位开场）
    ],
    atmosphere: [
      [false, false, false], // 范文一（无人物）
      [false, true], // 范文二（有人物：片段2 接片段1）
    ],
  };

  for (const root of ['cinema', 'atmosphere'] as const) {
    const md = fs.readFileSync(path.join(PROMPTS_ROOT, root, 'workflow/EPISODE_GENERATION.md'), 'utf-8');
    const scripts = codeBlocks(md).filter((b) => !b.lang && b.body.includes('【片段节拍')).map((b) => b.body);
    const examples = fullEpisodeExamples(md);

    it(`${root}：范文数量与「对应的剧本节拍」数量对得上`, () => {
      expect(examples.length).toBeGreaterThanOrEqual(1);
      expect(scripts.length).toBe(examples.length);
    });

    examples.forEach((example, idx) => {
      it(`${root} 范文 ${idx + 1}：逐 episode 符合契约（时长 / 字段 / 枚举 / 对白归属 / 代词 / 字数 / 前景 / 万能反应 / 锚点 / 简介无镜头词 / 静态帧）`, () => {
        const errs: string[] = [];
        example.episodes.forEach((ep: any, i: number) => {
          errs.push(...checkEpisodeExample(ep, i, `${root} 范文${idx + 1}`));
        });
        expect(errs).toEqual([]);
      });

      it(`${root} 范文 ${idx + 1}：范文里的台词逐字来自「对应的剧本节拍」（对白归属修正的权威来源）`, () => {
        const speakers = parseScriptDialogueSpeakers(scripts[idx]);
        const lines = [...scripts[idx].matchAll(/^\s*([^\s：「'"“‘【#·（(]{1,14})\s*[：:]\s*[「]([^」\n]+)[」]/gm)];
        // 有台词的范文：剧本节拍里确实有台词行；无人物范文可以一句台词都没有
        const exampleDialogueCount = example.episodes.reduce(
          (n: number, ep: any) => n + ep.shots.reduce((m: number, sh: any) => m + (sh.dialogue ? 1 : 0), 0), 0);
        expect(lines.length > 0).toBe(exampleDialogueCount > 0);
        for (const ep of example.episodes) {
          for (const shot of ep.shots) {
            for (const m of shot.beats.map((b: any) => b.text).join('').matchAll(/\{([^{}]*)\}/g)) {
              const key = m[1].replace(/\s+/g, '').replace(/[，。！？、；：…—\-~,.!?;:"'“”‘’「」『』（）()]+$/, '');
              expect(speakers.has(key)).toBe(true); // 每句台词都能在剧本里找到说话人
            }
          }
        }
      });

      it(`${root} 范文 ${idx + 1}：无损通过真实的后端后处理管线（beats 合成 / 令牌替换 / 对白归属 / 衍生判定 / 主体清单）`, () => {
        warns.length = 0;
        const speakers = parseScriptDialogueSpeakers(scripts[idx]);
        const characters = CASTS[root].map((c) => ({ id: c.id, name: c.name, description: '' }));
        const scenes = SCENE_LISTS[root].map((s) => ({ id: s.id, name: s.name, description: '' }));
        const props = PROP_LISTS[root];
        const raw = JSON.parse(JSON.stringify(example.episodes));
        const enriched = (service as any).enrichEpisodes(
          raw, 1700000000000, characters, scenes, 15, props, speakers,
        ) as any[];

        // 没有任何「令牌未匹配到清单角色」之类的降级告警
        const degradeWarns = warns.filter((w) => /未匹配|未匹配到|降级|未找到|缺失/.test(w));
        expect(degradeWarns).toEqual([]);

        expect(enriched.length).toBe(example.episodes.length);
        const derivativeSeq = enriched.map((ep) => ep.isDerivative === true);
        expect(derivativeSeq).toEqual(EXPECT_DERIVATIVE[root][idx]);

        enriched.forEach((ep, i: number) => {
          const src = example.episodes[i];
          expect(ep.title).toBe(src.title);
          expect(ep.shots.length).toBe(src.shots.length);
          // 时长未被压缩（总和本就 ≤ 15）
          expect(ep.shots.reduce((s: number, x: any) => s + x.duration, 0)).toBe(
            src.shots.reduce((s: number, x: any) => s + x.duration, 0),
          );
          ep.shots.forEach((shot: any, si: number) => {
            const srcShot = src.shots[si];
            const p: string = shot.prompt;
            // 正文由 beats 合成：以「镜头N：」开头
            expect(p.startsWith(`镜头${si + 1}：`)).toBe(true);
            // 不再残留任何未还原的令牌
            expect(p).not.toContain('@角色');
            expect(p).not.toContain('{{');
            // 后景被合成进正文（layers.background 每镜必写）
            expect(p).toContain('后景：');
            // 情绪词槽位已取消：合成正文里没有占位词、没有「保持，」残片
            expect('emotionWord' in srcShot).toBe(false);
            expect(p).not.toMatch(/年龄未知|不适用|保持，/);
            // 对白字段原样保留
            expect(shot.dialogue).toBe(srcShot.dialogue);
            // dialogue 里的每句台词都能在正文里找到，且其前面最近的角色标签就是说话人
            for (const m of p.matchAll(/\{([^{}]*)\}/g)) {
              const before = p.slice(0, m.index);
              const roles = [...before.matchAll(/<role character-id="([^"]+)">([^<]+)<\/role>/g)];
              const lastRole = roles[roles.length - 1];
              expect(lastRole).toBeDefined();
              const speaker = speakers.get(
                m[1].replace(/\s+/g, '').replace(/[，。！？、；：…—\-~,.!?;:"'“”‘’「」『』（）()]+$/, ''),
              );
              expect(speaker).toBeDefined(); // 剧本里有这句台词
              expect(lastRole![2]).toBe(speaker);
            }
          });
          // 场景标记匹配成功：每个 episode 第一个 shot 的正文里出现了带 scene-id 的场景标签
          expect(ep.shots[0].prompt).toContain(`#<scene scene-id="`);
          // 易崩锚点保持在正文最后一段的末尾（后景之后）
          const lastShot = ep.shots[ep.shots.length - 1];
          expect(SYSTEM_ANCHORS.some((a) => lastShot.prompt.endsWith(a))).toBe(true);
          // 衍生标记与范文声明一致；continuity 对象透传（后端对第 1 个片段不设置 continuity——既有行为）
          if (i > 0) expect(ep.continuity).toEqual(src.continuity);
          // 首尾帧里的角色令牌也被还原（不残留 @角色）
          for (const k of ['firstFramePrompt', 'lastFramePrompt', 'firstLastFrameVideoPrompt']) {
            expect(String(ep[k])).not.toContain('@角色');
            expect(String(ep[k])).not.toContain('{{');
          }
          // 主体清单：角色 / 场景 / 道具都从令牌与标记里解析出来了
          const kinds = new Set((ep.subjects || []).map((s: any) => s.kind));
          expect(kinds.has('scene')).toBe(true);
          if (root === 'atmosphere' && idx === 0) {
            expect(kinds.has('char')).toBe(false); // 无人物范文：不得解析出任何角色
          } else {
            expect(kinds.has('char')).toBe(true);
          }
        });
      });
    });
  }

  it('单片段重生成模板的输出格式块也能被后端解析（字段齐全、枚举合法）', () => {
    for (const root of ['cinema', 'atmosphere'] as const) {
      const md = fs.readFileSync(path.join(PROMPTS_ROOT, root, 'workflow/EPISODE_SHOTS_REGENERATION.md'), 'utf-8');
      const blocks = codeBlocks(md).filter((b) => b.lang === 'json');
      expect(blocks.length).toBe(1);
      const parsed = JSON.parse(blocks[0].body);
      const ep = parsed.episodes[0];
      for (const k of ['title', 'description', 'continuesFromPrevious', 'continuity', 'shots', 'firstFramePrompt', 'lastFramePrompt', 'firstLastFrameVideoPrompt', 'firstFrameDialogue', 'lastFrameDialogue']) {
        expect(k in ep).toBe(true);
      }
      const shot = ep.shots[0];
      for (const k of Object.keys(VALID)) {
        const value = shot[k];
        expect(VALID[k as keyof typeof VALID]).toContain(Array.isArray(value) ? value[0] : value);
      }
      for (const k of ['duration', 'layers', 'beats', 'dialogue', 'referencePrompt']) {
        expect(k in shot).toBe(true);
      }
      expect('prompt' in shot).toBe(false);
      expect('emotionWord' in shot).toBe(false); // 情绪词槽位已取消
    }
  });
});

describe('预设隔离：三套题材库与发展方向预设互不相交', () => {
  const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(PRESETS_ROOT, rel), 'utf-8'));
  const genres = {
    drama: readJson('drama/workflow/genres.json') as any[],
    cinema: readJson('cinema/workflow/genres.json') as any[],
    atmosphere: readJson('atmosphere/workflow/genres.json') as any[],
  };

  it('三套题材库结构一致（id/name/icon/description/promptGuide），数量与 id 空间互不相交', () => {
    expect(genres.drama.length).toBe(23);
    expect(genres.cinema.length).toBe(14);
    expect(genres.atmosphere.length).toBe(12);
    for (const [root, list] of Object.entries(genres)) {
      const ids = list.map((g) => g.id);
      expect(new Set(ids).size).toBe(list.length); // 库内不重复
      for (const g of list) {
        expect(Object.keys(g).sort()).toEqual(['description', 'icon', 'id', 'name', 'promptGuide']);
        expect(g.promptGuide.length).toBeGreaterThan(150);
        void root;
      }
    }
    const inter = (a: any[], b: any[]) => a.map((g) => g.id).filter((id) => b.some((g) => g.id === id));
    expect(inter(genres.drama, genres.cinema)).toEqual([]);
    expect(inter(genres.drama, genres.atmosphere)).toEqual([]);
    expect(inter(genres.cinema, genres.atmosphere)).toEqual([]);
  });

  it('电影 / 氛围题材指引不含付费短剧口径；按模式解析到各自的库', () => {
    for (const list of [genres.cinema, genres.atmosphere]) {
      const text = JSON.stringify(list);
      for (const phrase of ['爽点', '钩子', '追更', '付费', '悬念', '黄金三秒', '霸总', '战神']) {
        expect(text).not.toContain(phrase);
      }
    }
    const { restore } = silenceConsole();
    try {
      const loader = new SrcOnlyPromptLoader();
      expect(loader.loadGenreGuide('f-romance', 'story')).toContain('观影期待');
      expect(loader.loadGenreGuide('a-snow', 'mood')).toContain('核心情绪');
      // 不串库：付费短剧的 id 在新模式库里查不到（返回空），新库的 id 在付费短剧库里也查不到
      expect(loader.loadGenreGuide('urban-sweet', 'story')).toBe('');
      expect(loader.loadGenreGuide('urban-sweet', 'mood')).toBe('');
      expect(loader.loadGenreGuide('f-romance')).toBe('');
      expect(loader.loadGenreGuide('a-snow', 'drama')).toBe('');
      // 付费短剧库照旧
      expect(loader.loadGenreGuide('urban-sweet')).toContain('都市甜宠');
      expect(loader.loadGenreGuide('urban-sweet', 'drama')).toContain('都市甜宠');
      // 新库指引里的花括号被中和（不会参与模板条件块解析）
      expect(loader.loadGenreGuide('f-romance', 'story')).not.toMatch(/\{\{|\}\}/);
    } finally {
      restore();
    }
  });

  it('三套发展方向预设结构一致、id 互不相交、都带终章项', () => {
    const dirs = {
      drama: readJson('drama/development-directions.json'),
      cinema: readJson('cinema/development-directions.json'),
      atmosphere: readJson('atmosphere/development-directions.json'),
    };
    const allIds: string[] = [];
    for (const data of Object.values(dirs)) {
      expect(data.version).toBeTruthy();
      for (const c of data.categories) {
        for (const d of c.directions) {
          expect(Object.keys(d).sort()).toEqual(['id', 'isEnding', 'name']);
          allIds.push(d.id);
        }
      }
    }
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const root of ['cinema', 'atmosphere'] as const) {
      const text = JSON.stringify(dirs[root]);
      for (const phrase of ['爽点', '钩子', '追更', '付费', '悬念', '反派', '霸总']) {
        expect(text).not.toContain(phrase);
      }
      expect(dirs[root].categories.some((c: any) => c.directions.some((d: any) => d.isEnding === true))).toBe(true);
    }
    // 预设文件都在
    for (const rel of ['cinema/development-directions.json', 'atmosphere/development-directions.json', 'cinema/workflow/genres.json', 'atmosphere/workflow/genres.json']) {
      expect(fs.existsSync(path.join(PRESETS_ROOT, rel))).toBe(true);
    }
  });
});

/**
 * 2026-11-30 二次升级（基于高 star 开源 skill 的调研）的落地守卫：
 * 1) 借鉴来源登记在 THIRD_PARTY_SOURCES.md，覆盖全部采纳来源，CC-BY 来源已署名，且它不会被任何链路渲染进产物；
 * 2) 新增的规则确实进了各链路的渲染产物（不是只写在模板里却被别的层盖掉）；
 * 3) 范文三（三个人在场 + 画外事件）的形状。
 */
describe('二次升级落地：借鉴来源登记、新规则进了渲染产物、范文三', () => {
  let restore: () => void;
  let service: AIModelService;
  const outputs: Record<'story' | 'mood', Record<string, string>> = { story: {}, mood: {} };
  beforeAll(() => {
    restore = silenceConsole().restore;
    service = new AIModelService(null as any, new SrcOnlyPromptLoader(), null as any);
    outputs.story = collectModeOutputs(service, 'story');
    outputs.mood = collectModeOutputs(service, 'mood');
  });
  afterAll(() => restore());

  it('借鉴来源登记文件存在、覆盖全部采纳来源、CC-BY 来源已署名、许可不兼容的仓库列为未采用', () => {
    const file = path.join(PROMPTS_ROOT, 'THIRD_PARTY_SOURCES.md');
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf-8');
    for (const repo of [
      'wuwangzhang1216/DirectorSKILL', 'zenstory-ai/drama-skills', 'eternityspring/shuohao-skills',
      'jtydhr88/screenwriting-skills', 'Shanyin-ai/shanyin-screenwriting-master', 'Shanyin-ai/shanyin-director-master',
      'smixs/visual-skills', 'HBAI-Ltd/Toonflow-app', 'lixiaoxiao9888-create/manju-laoli-skill',
      '62656456/ai-film-skills', 'adoria111/emma-screenwriting-skills', 'HKUDS/ViMax',
    ]) {
      expect(text).toContain(repo);
    }
    // CC BY 4.0 要求署名
    expect(text).toContain('Serge Shima');
    expect(text).toContain('CC BY 4.0');
    // 登记文件本身不是模板：两种模式的任何渲染产物都不带它的标题
    for (const mode of ['story', 'mood'] as const) {
      for (const out of Object.values(outputs[mode])) {
        expect(out).not.toContain('借鉴了方法的仓库');
      }
    }
  });

  /** 新规则 → 它应当出现在哪条链路的最终渲染产物里 */
  const NEW_RULE_MARKERS: Record<'story' | 'mood', Record<string, string>> = {
    story: {
      'script-gen': '克制不等于匀速',
      'script-gen(ending)': '故事从中间开始',
      'script-parse': '一致性锚点 3-5 处',
      'script-review': '逐句判断贡献',
      'script-modify': '说话的人手上在干一件具体的事',
      'episode-gen(15s,16:9)': '距离就是台词',
      'episode-gen(30s,9:16)': '已经完成的事不再演一遍',
      'episode-gen(21:9)': 'AI 视频拍得动什么',
      'episode-gen(1:1)': '只让一个人做大的动作',
      'episode-shots-regeneration': '可生成性',
      'episode-prompt-review': '已经完成的事有没有再演一遍',
      'episode-prompt-modify': '走位与可生成性',
      'think:script-self-check': '开场与节奏',
      'think:script-parse': '可核对的锚点',
      'think:episode-generate': '走位与状态',
      'duration-rule(15)': '留气口',
      'duration-rule(30)': '留气口',
    },
    mood: {
      'script-gen': '三个锚',
      'script-gen(ending)': '克制不等于匀速',
      'script-parse': '一致性锚点 3-5 处',
      'script-review': '每拍的变化与节奏',
      'script-modify': '落到一个具体的表面上',
      'episode-gen(15s,16:9)': '空间决定景别与运镜',
      'episode-gen(30s,9:16)': '体积光的双检',
      'episode-gen(21:9)': '每镜至少两样东西在变',
      'episode-gen(1:1)': '人走之后',
      'episode-shots-regeneration': '可生成性',
      'episode-prompt-review': '已经完成的变化有没有再演一遍',
      'episode-prompt-modify': '走位与可生成性',
      'think:script-self-check': '节奏与手法',
      'think:script-parse': '可核对的锚点',
      'think:episode-generate': '两样东西在变',
      'duration-rule(15)': '慢不等于匀速',
      'duration-rule(30)': '时长配得上运动',
    },
  };

  for (const mode of ['story', 'mood'] as const) {
    it(`${mode}：本轮新增的规则确实进了各链路的最终渲染产物`, () => {
      for (const [chain, marker] of Object.entries(NEW_RULE_MARKERS[mode])) {
        expect(typeof outputs[mode][chain]).toBe('string');
        expect(outputs[mode][chain]).toContain(marker);
      }
    });
  }

  it('两种模式的深度思考自检各节都带上了对应的新规则', () => {
    const sectionOf = (text: string, name: string): string => {
      const m = text.match(new RegExp(`^## ${name}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
      return m ? m[1] : '';
    };
    const cinema = fs.readFileSync(path.join(PROMPTS_ROOT, 'cinema/directives/THINKING_GUIDES.md'), 'utf-8');
    for (const [section, marker] of [
      ['script-review', '节奏——第一拍是不是从中间开始的'],
      ['script-modify', '说话的人手上有没有活'],
      ['episode-review', '走位与可生成性'],
      ['episode-modify', '已达成的状态'],
    ] as const) {
      expect(sectionOf(cinema, section)).toContain(marker);
    }
    const atmosphere = fs.readFileSync(path.join(PROMPTS_ROOT, 'atmosphere/directives/THINKING_GUIDES.md'), 'utf-8');
    for (const [section, marker] of [
      ['script-review', '匀速的段落'],
      ['script-modify', '具体的表面上'],
      ['episode-review', '可生成性'],
      ['episode-modify', '已完成的变化'],
    ] as const) {
      expect(sectionOf(atmosphere, section)).toContain(marker);
    }
  });

  it('AI 改写契约：两种模式都要求保持原分镜的走位 / 运动与状态事实', () => {
    // 电影叙事的条目名是「走位事实」，氛围影像是「运动与状态事实」（氛围影像可以没有人）
    const cinema = fs.readFileSync(path.join(PROMPTS_ROOT, 'cinema/directives/REWRITE_RULES.md'), 'utf-8');
    expect(cinema).toContain('保持原分镜的走位事实');
    expect(cinema).toContain('已完成的状态');
    const atmosphere = fs.readFileSync(path.join(PROMPTS_ROOT, 'atmosphere/directives/REWRITE_RULES.md'), 'utf-8');
    expect(atmosphere).toContain('保持原分镜的运动与状态事实');
    expect(atmosphere).toContain('已完成的状态');
  });

  it('范文三的形状：电影叙事第三份范文是三个人在场、最重的两个字落在听者身上、片段二没有一句台词', () => {
    const md = fs.readFileSync(path.join(PROMPTS_ROOT, 'cinema/workflow/EPISODE_GENERATION.md'), 'utf-8');
    const examples = fullEpisodeExamples(md);
    expect(examples.length).toBe(3);
    const third = examples[2].episodes;
    expect(third.length).toBe(2);
    // 片段 1：三个镜头分别落在周师傅 / 沈玉 / 沈川与周师傅；台词只有两句，共 9 个字
    const texts1 = third[0].shots.map((s: any) => s.beats.map((b: any) => b.text).join(''));
    expect(texts1[0]).toContain('周师傅');
    expect(texts1[1]).toContain('沈玉');
    expect(texts1[2]).toContain('沈川');
    expect(third[0].firstFrameDialogue).toBe('周师傅：缝纫机出吗？');
    expect(third[0].lastFrameDialogue).toBe('沈川：不卖。');
    // 片段 2：没有对白；含出画、空画框停留（院门外只剩车辙印）
    const text2 = third[1].shots.map((s: any) => s.beats.map((b: any) => b.text).join('')).join('');
    expect(text2).not.toContain('{');
    expect(text2).toContain('从画面右缘离开');
    expect(text2).toContain('车辙印');
  });

  it('两种模式的提示词集不混用对方的范文人物与道具（示例、规则、范文都算）', () => {
    // 各自范文里的专有人名与标志性物件
    const owned = {
      cinema: ['沈玉', '沈川', '周师傅', '木尺', '搪瓷缸', '木梳', '樟木箱', '缝纫机', '老屋院坝'],
      atmosphere: ['梁阿婆', '搪瓷水壶', '石榴', '老屋厨房'],
    } as const;
    for (const [mine, other] of [['cinema', 'atmosphere'], ['atmosphere', 'cinema']] as const) {
      for (const [rel, text] of Object.entries(collectMd(path.join(PROMPTS_ROOT, mine)))) {
        for (const word of owned[other]) {
          if (text.includes(word)) {
            throw new Error(`${rel}（${mine}）出现了另一种模式（${other}）的范文专有词「${word}」`);
          }
        }
      }
    }
  });

  /**
   * 新规则与存量规则 / 存量范文调和之后定下的口径。调和只做了部分写法时，另一些写法的旧措辞
   * 留在了深度思考自检、片段审阅 / 修改模板里（2026-11-30 生成改动附录时才发现）——这条守卫
   * 让任何变体的旧措辞都过不去。
   */
  it('两种模式的提示词集里不再出现已废弃的写法（新规则与存量规则调和后的口径，含所有变体）', () => {
    const retired: Array<[RegExp, string]> = [
      [/只让一个人动(?!做)/, '应写成「只让一个人做大的动作」（其余的人可以有细微反应）'],
      [/(两|三)层运动|也算一层/, '与「一镜一个主体动作 / 一种运动」字面冲突，应写成「两样东西在变」或「主体之外还有东西在动」'],
      [/同时在动/, '应写成「同时在做大的动作」'],
      [/连续四个同景别/, '同景别连排统一为「连续三个」'],
      [/有人物的(分镜|镜头)[^。；]{0,8}写(明|没写)?画内/, '画内人数只在「背景有可走动的纵深」时要求（存量范文没有逐镜写人数）'],
      [/可以不在画面里发生|需不需要拍出来/, '画外事件已限定为「剧本只写了声音、或只写了前后」，不能让剧本写了的动作被漏拍'],
      [/只写与画面同步的声音/, '`<>` 里的声音应与画面或剧本里的动作对得上，不是「只写同步的」（存量范文里远处的声音也放在 `<>` 里）'],
      [/呼吸必写|呼吸始终要写/, '静止时的生命迹象由《表演》一节管，不要求每镜写呼吸'],
      [/（2-4 秒）/, '低于单镜 3 秒下限'],
      [/数钱/, '「数」是存量规则里认可的手上的活，不能列为拍不稳的精细活'],
      [/按顺序写：/, '「反应有先后」不是让一个镜头把四步演完'],
    ];
    for (const root of ['cinema', 'atmosphere'] as const) {
      for (const [rel, text] of Object.entries(collectMd(path.join(PROMPTS_ROOT, root)))) {
        for (const [pattern, why] of retired) {
          const hit = text.match(pattern);
          if (hit) {
            const at = hit.index || 0;
            throw new Error(`${rel} 出现已废弃的写法「${hit[0]}」：${why}；上下文：…${text.slice(Math.max(0, at - 18), at + hit[0].length + 18).replace(/\n/g, ' ')}…`);
          }
        }
        // 「不被遮挡」只针对这一镜里还要用到的道具（AI 改写契约里「原本全程…保持原样」是保留条款，不算）
        const scope = /(关键道具|被反复拍的物|被反复拍的那件物)(原本)?全程(?:留在画内|在画内)/g;
        for (const m of text.matchAll(scope)) {
          const before = text.slice(Math.max(0, (m.index || 0) - 14), m.index || 0);
          if (!m[2] && !before.includes('这一镜里还要用到的')) {
            const at = m.index || 0;
            throw new Error(`${rel} 的「${m[0]}」前面没有「这一镜里还要用到的」：不被遮挡只针对这一镜里还要用到的道具；上下文：…${text.slice(Math.max(0, at - 18), at + m[0].length + 18).replace(/\n/g, ' ')}…`);
          }
        }
      }
    }
  });
});
