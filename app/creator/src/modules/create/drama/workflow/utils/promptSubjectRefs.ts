/**
 * promptSubjectRefs.ts —— 从提示词里解析「被 @/#/! 引用到的主体」
 *
 * 背景(为什么需要这个模块):
 *   片段的「主体清单」(episode.subjects)是**参考图收集的权威名单**。
 *   装配层(buildUniversalReferenceRequest)在 **IR 路径**下只收集清单里的主体:
 *     · 清单外的角色 → 不提交头像/形象照 → 角色没有锁脸参考(串脸/形象漂移)
 *     · 清单外的道具 → `!<ref>` 标签被当成普通分镜附件 → 道具退化成正文里的一个图号,
 *       前置提示词里没有「道具:参考 [图N]」这一行 → 模型不知道那个道具长什么样
 *   用户在分镜提示词里手写 `@`/`#`/`!` 引用(本平台提供的下拉插入)时,
 *   引用的是**全局角色/场景/道具清单**里的条目,它们很可能不在本片段的主体清单里
 *   ⇒ 保存时必须把「引用到但清单里没有」的主体补进清单。
 *
 * 身份口径(**必须与装配层一致**,否则补了也不生效):
 *   · 角色:提示词标签带 character-id → 以 id 为准(名字可能带「-青年」等后缀)
 *   · 场景:提示词标签带 scene-id → 以 id 为准
 *   · 道具:标签只有 url + 名称 → **名字是稳定身份**(道具图重新生成后 url 就变了),
 *     故先按 url 命中、miss 再按名字兜底
 *
 * 本模块是**纯函数**(无副作用、不含厂商标识),供前端保存路径调用。
 */
import type { Character, Scene, Prop, EpisodeSubjectSpec } from '@/shared/types/index';

/** 主体类型(与 SubjectKind 同口径:char / scene / prop) */
export type PromptSubjectKind = 'char' | 'scene' | 'prop';

/** 提示词里引用到的一个主体 */
export interface PromptSubjectRef {
  kind: PromptSubjectKind;
  /** 全局清单里的 id;清单外的临时角色为空串 */
  id: string;
  name: string;
  /** 角色:提示词里显式引用的形象照名(可空) */
  portraitName?: string;
}

/** 解析入参:全局角色/场景/道具清单 */
export interface PromptSubjectRefContext {
  characters: Character[];
  scenes: Scene[];
  props: Prop[];
}

/** 去掉标签内嵌的 html 标签,只留纯文本 */
const stripInnerTags = (s: string): string => (s || '').replace(/<[^>]*>/g, '').trim();

/**
 * 从一段提示词里解析出所有被引用到的主体。
 *
 * 支持的标记(与编辑器插入的形态一一对应):
 * - `@<role character-id="X">名字</role>` / `@<role>名字</role>` → 角色
 * - `@<portrait character-id="X" portrait-index="N">照名</portrait>` → 角色(带形象照名)
 * - `#<scene scene-id="Y">名字</scene>` / `#<scene>名字</scene>` → 场景
 * - `!<ref url="..." type="image">名字</ref>` → 道具(命中道具清单时;否则是分镜附件,忽略)
 *
 * @param prompt 提示词文本(可为空)
 * @param ctx 全局角色/场景/道具清单
 */
export function collectPromptSubjectRefs(
  prompt: string,
  ctx: PromptSubjectRefContext,
): PromptSubjectRef[] {
  const refs = new Map<string, PromptSubjectRef>();
  if (!prompt) return [];

  const { characters = [], scenes = [], props = [] } = ctx;

  /** 登记一个主体(同名同 id 去重;重复时补齐形象照名) */
  const put = (ref: PromptSubjectRef) => {
    if (!ref.name && !ref.id) return;
    const key = `${ref.kind}:${ref.id || ref.name}`;
    const exist = refs.get(key);
    if (exist) {
      if (!exist.portraitName && ref.portraitName) exist.portraitName = ref.portraitName;
      return;
    }
    refs.set(key, ref);
  };

  /* ── 角色 ─────────────────────────────────────────────────────────── */
  for (const m of prompt.matchAll(/@<role(\s[^>]*)?>([\s\S]*?)<\/role>/g)) {
    const attrs = m[1] || '';
    const innerName = stripInnerTags(m[2] || '');
    const idMatch = attrs.match(/character-id="([^"]+)"/);
    if (idMatch) {
      // 有 id → 以 id 为准(角色可能已被删除,查不到就跳过:没有图,进了清单也是空条目)
      const char = characters.find((c) => c.id === idMatch[1]);
      if (char) put({ kind: 'char', id: char.id, name: char.name });
      continue;
    }
    // 无 id → 按名字回查;查不到的是「清单外临时角色」(IR 清单里允许 id 为空)
    const char = characters.find((c) => c.name === innerName);
    put({ kind: 'char', id: char?.id || '', name: char?.name || innerName });
  }

  for (const m of prompt.matchAll(/@<portrait(\s[^>]*)?>([\s\S]*?)<\/portrait>/g)) {
    const attrs = m[1] || '';
    const idMatch = attrs.match(/character-id="([^"]+)"/);
    if (!idMatch) continue;
    const char = characters.find((c) => c.id === idMatch[1]);
    if (!char) continue;
    put({
      kind: 'char',
      id: char.id,
      name: char.name,
      portraitName: stripInnerTags(m[2] || '') || undefined,
    });
  }

  /* ── 场景 ─────────────────────────────────────────────────────────── */
  for (const m of prompt.matchAll(/[#@]<scene(\s[^>]*)?>([\s\S]*?)<\/scene>/g)) {
    const attrs = m[1] || '';
    const innerName = stripInnerTags(m[2] || '');
    const idMatch = attrs.match(/scene-id="([^"]+)"/);
    const scene = idMatch
      ? scenes.find((s) => s.id === idMatch[1])
      : scenes.find((s) => s.name === innerName);
    // 场景查不到 → 跳过(没有场景图,进了清单也拿不到参考图)
    if (!scene) continue;
    // 衍生场景(isDerived)的图不作为参考图提交(装配层会跳过)→ 不进清单,免得面板出现「无图」条目
    if (scene.isDerived) continue;
    put({ kind: 'scene', id: scene.id, name: scene.name });
  }

  /* ── 道具 ─────────────────────────────────────────────────────────── */
  for (const m of prompt.matchAll(/!<ref(\s[^>]*)?>([\s\S]*?)<\/ref>/g)) {
    const attrs = m[1] || '';
    const innerName = stripInnerTags(m[2] || '');
    const url = (attrs.match(/url="([^"]*)"/) || [])[1] || '';
    const type = (attrs.match(/type="([^"]*)"/) || [])[1] || 'image';
    // 视频/音频附件不是主体(图/音编号留在正文)
    if (type !== 'image') continue;
    // 先按 url 命中(分镜引用的正是该道具现有的一张图),miss 再按**名字**兜底
    // (道具图重新生成过 → url 失效,但名字仍是稳定身份)
    let prop = url
      ? props.find(
          (p) =>
            (p.imageUrls || []).includes(url) ||
            (p.resolvedImageUrls || []).includes(url),
        )
      : undefined;
    if (!prop) prop = props.find((p) => p.name === innerName);
    // 命中不了 → 是用户在分镜里上传的参考附件(不是主体),不进清单
    if (!prop) continue;
    put({ kind: 'prop', id: prop.id, name: prop.name });
  }

  return Array.from(refs.values());
}

/**
 * 主体清单补全:把「提示词里引用到、但清单里没有」的主体补进清单。
 *
 * 去重口径:
 * - 同 kind + 同 id → 已存在(只补形象照名,不重复添加)
 * - 同 kind + 同名字(即便 id 不同)→ 已存在(避免道具换 id 后出现两条同名条目)
 *
 * @param specs 现有主体清单(不会被修改)
 * @param refs 提示词里引用到的主体
 * @returns 补全后的清单 + 本次新增的条目
 */
export function mergeSubjectSpecs(
  specs: EpisodeSubjectSpec[],
  refs: PromptSubjectRef[],
): { specs: EpisodeSubjectSpec[]; added: PromptSubjectRef[] } {
  const out: EpisodeSubjectSpec[] = (specs || []).map((s) => ({ ...s }));
  const added: PromptSubjectRef[] = [];

  const findExisting = (ref: PromptSubjectRef): EpisodeSubjectSpec | undefined =>
    out.find(
      (s) =>
        s.kind === ref.kind &&
        ((ref.id && s.id === ref.id) || (!!ref.name && s.name === ref.name)),
    );

  for (const ref of refs) {
    const exist = findExisting(ref);
    if (exist) {
      // 清单里已有该主体 → 只补齐「提示词里显式引用的形象照名」
      // (IR 清单里的 portraitName 决定该角色在本片段用哪张形象照)
      if (!exist.portraitName && ref.portraitName) exist.portraitName = ref.portraitName;
      continue;
    }
    const spec: EpisodeSubjectSpec = { kind: ref.kind, id: ref.id, name: ref.name };
    if (ref.portraitName) spec.portraitName = ref.portraitName;
    out.push(spec);
    added.push(ref);
  }

  return { specs: out, added };
}
