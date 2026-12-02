/**
 * 创作模式展示信息（2026-11-29 三种创作模式的系统提示词完全隔离）
 *
 * 模式 id 与后端 `ScriptCreationMode`（prompt-type.registry.ts）对齐：
 *   drama  付费短剧  → 提示词集 drama/
 *   story  电影叙事  → 提示词集 cinema/      （原「故事短片」，id 不变）
 *   mood   氛围影像  → 提示词集 atmosphere/  （原「氛围情绪短片」，id 不变）
 *
 * 前端凡是要显示模式名称 / 示例文案的地方一律从这里取，不在组件里各写一份
 * （名称散落多处必然漂移）。缺省 / 未知模式一律按 drama 展示，与后端路由的回落规则一致。
 */

export type ScriptCreationModeId = 'drama' | 'story' | 'mood';

export interface CreationModeMeta {
  /** 展示名 */
  name: string;
  icon: string;
  /** Step1 模式卡片的一句话描述 */
  desc: string;
  /** 话题输入框的示例（首集 / 非续集） */
  placeholder: string;
  /** 话题输入框的示例（续集 / 继承上一集配置时） */
  inheritedPlaceholder: string;
}

export const CREATION_MODE_META: Record<ScriptCreationModeId, CreationModeMeta> = {
  drama: {
    name: '付费短剧',
    icon: '🎬',
    desc: '黄金三秒钩子、反转爽点、集末悬念留钩，驱动付费追更',
    placeholder: '例如：一位年轻女记者与成功企业家之间的悬疑爱情故事...',
    inheritedPlaceholder: '例如：上一集结尾的悬念揭晓，主角面临新的挑战...',
  },
  story: {
    name: '电影叙事',
    icon: '🎞️',
    desc: '画面先于语言：一拍一个转变，对白克制、有潜台词；一集是影片的一个段落',
    placeholder: '例如：末班地铁上，一个丢了钱包的姑娘和一个一路不说话的司机...',
    inheritedPlaceholder: '例如：承接上一段结尾——天亮后，两人约好在同一个站台再见...',
  },
  mood: {
    name: '氛围影像',
    icon: '🌙',
    desc: '以光、材质、运动与声音承载情绪，默认无对白，可全片无人',
    placeholder: '例如：台风过境后的清晨，海边小渔村的码头慢慢亮起来...',
    inheritedPlaceholder: '例如：承接上一段的雨夜——第二天屋檐开始化水，巷子慢慢干了...',
  },
};

/** Step1 模式卡片的展示顺序（固定：付费短剧 / 电影叙事 / 氛围影像） */
export const CREATION_MODE_ORDER: ScriptCreationModeId[] = ['drama', 'story', 'mood'];

/** 规范化创作模式：缺省 / 未知一律回落 drama（与后端 resolvePromptType 的回落规则一致） */
export function normalizeCreationMode(mode?: string | null): ScriptCreationModeId {
  return mode === 'story' || mode === 'mood' ? mode : 'drama';
}

/** 取模式的展示信息 */
export function getCreationModeMeta(mode?: string | null): CreationModeMeta {
  return CREATION_MODE_META[normalizeCreationMode(mode)];
}

/** 取模式的展示名（音乐提示词等只需要名称的地方用） */
export function getCreationModeName(mode?: string | null): string {
  return getCreationModeMeta(mode).name;
}
