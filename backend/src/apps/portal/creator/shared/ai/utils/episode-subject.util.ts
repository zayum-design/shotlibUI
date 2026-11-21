/**
 * episode-subject.util.ts — 片段主体清单提取（后端）
 *
 * ## 为什么有这层
 * 片段生成（IR）产出的分镜提示词里，主体信息是**散落在文本中**的：
 *   - 角色：`@角色:名(年龄,形象照名)@`（新契约）或 `【角色:名】（年龄，【形象照:名】）`（老格式）
 *   - 场景：`【场景:名】`
 *   - 道具：`【道具:名】`
 * 前端要生成「前置提示词」（主体描述 + 参考图绑定），若靠**从分镜文本里反向解析**，
 * 就会有一堆隐式约定（标签形态、括注位置、别名匹配…），极易与解析链漂移。
 *
 * 本模块把主体清单**在 IR 产出时一次性确定**（数据随片段一起落库/下发），
 * 前端直接消费 —— 主体是谁、用了哪张形象照，由 IR 的解析结果说了算，不再二次反解。
 *
 * ## 契约
 * `EpisodeSubjectSpec` 与前端 `app/creator/src/shared/types/index.ts` 的
 * `EpisodeSubjectSpec` 一一对应（kind/id/name/age/portraitName），
 * 改一处必须同步另一处。
 */
import { parseCharacterTokenBody, stripAgeStageSuffix, normalizeSubjectMarkerColons } from './character-token.util';

/** 主体类型（同时是主体 key 的前缀：char:{id} / scene:{id} / prop:{id}） */
export type SubjectKind = 'char' | 'scene' | 'prop';

/** 片段主体清单条目 */
export interface EpisodeSubjectSpec {
  kind: SubjectKind;
  /** 角色/场景/道具 id（IR 清单里能对上时给出；临时角色给空串） */
  id: string;
  /** 主体名（逐字取自清单；临时角色为 LLM 自造名） */
  name: string;
  /** 角色年龄（如「29岁」「年龄未知」）；场景/道具无此字段 */
  age?: string;
  /** 该角色在本片段使用的形象照名（逐字取自清单）；无则空 */
  portraitName?: string;
}

/** 名称 → 主体 id 的最小映射项 */
export interface SubjectNameEntry {
  id: string;
  name: string;
}

/** 名称 → 主体 id 的最小映射 */
export type SubjectNameMap = Map<string, SubjectNameEntry>;

/** 收集入参 */
export interface CollectEpisodeSubjectsInput {
  /** 本片段的文本集合（分镜原文 + 首尾帧提示词等），按出现顺序扫描 */
  texts: string[];
  characterMap: SubjectNameMap;
  sceneMap: SubjectNameMap;
  propMap: SubjectNameMap;
}

/** 角色令牌（`@角色:名(年龄,形象照名)@`） */
const CHARACTER_TOKEN_RE = /@角色[:：]([^@]{1,200}?)@/g;
/** 中文方括号标记：角色 / 场景 / 道具 */
const BRACKET_MARKER_RE = /【(角色|场景|道具):([^】]*)】/g;

/**
 * 从片段文本中提取主体清单（去重 + 保持首次出现顺序）。
 *
 * - 角色：优先走新令牌 `@角色:名(年龄,形象照名)@`（能拿到年龄与形象照名）；
 *   老格式 `【角色:名】（年龄，【形象照:名】）` 作为兜底。
 * - 场景/道具：走 `【场景:名】` / `【道具:名】`。
 * - 同一个主体多次出现只保留一条；角色的**首次**形象照名生效（与「片段内形象照只标一次」的既有契约一致）。
 */
export function collectEpisodeSubjects(
  input: CollectEpisodeSubjectsInput,
): EpisodeSubjectSpec[] {
  const { texts, characterMap, sceneMap, propMap } = input;
  const out: EpisodeSubjectSpec[] = [];
  const seen = new Set<string>();

  const push = (spec: EpisodeSubjectSpec) => {
    const key = `${spec.kind}:${spec.id || spec.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(spec);
  };

  // 名字查找带**基名兜底**：IR 可能给清单里没有年龄阶段的角色擅自加「-青年」等后缀
  // （实测：清单里是「村妇甲」，IR 写成「村妇甲-青年」）→ 精确匹配失败会让该角色
  // 拿不到 id → 前端无法绑定头像/形象照 → 参考图不提交。
  const findByName = (map: SubjectNameMap, name: string) => {
    const direct = map.get(name) || map.get(name.trim());
    if (direct) return direct;
    const base = stripAgeStageSuffix(name);
    if (base !== name) {
      const hit = map.get(base) || map.get(base.trim());
      if (hit) return hit;
    }
    return undefined;
  };

  for (const rawText of texts) {
    if (!rawText) continue;
    // 主体标记的冒号归一（LLM 常写全角「：」→ 解析链只认半角 ⇒ 道具/场景/角色整个收不到）
    const text = normalizeSubjectMarkerColons(rawText);

    // ① 角色令牌（新契约）：能同时拿到年龄与形象照名
    for (const m of text.matchAll(CHARACTER_TOKEN_RE)) {
      const parsed = parseCharacterTokenBody(m[1]);
      if (!parsed || !parsed.name) continue;
      const hit = findByName(characterMap, parsed.name);
      push({
        kind: 'char',
        id: hit?.id || '',
        name: parsed.name,
        age: parsed.age || undefined,
        portraitName: parsed.portraitName || undefined,
      });
    }

    // ② 中文方括号标记：角色（老格式）/ 场景 / 道具
    for (const m of text.matchAll(BRACKET_MARKER_RE)) {
      const kind = m[1];
      const rawName = (m[2] || '').trim();
      if (!rawName) continue;
      // 【角色:@<role character-id="x">名</role>】这类混合形态：取标签内的纯名字
      const name = (rawName.replace(/<[^>]*>/g, '').replace(/^[@#]/, '').trim() || rawName);

      if (kind === '角色') {
        // 混合形态【角色:@<role character-id="x">名</role>】:标签里已带 id,直接取
        const embeddedId = rawName.match(/character-id="([^"]+)"/)?.[1] || '';
        const hit = findByName(characterMap, name);
        push({
          kind: 'char',
          id: embeddedId || hit?.id || '',
          name: hit?.name || name,
        });
        continue;
      }
      if (kind === '场景') {
        const hit = findByName(sceneMap, name);
        push({ kind: 'scene', id: hit?.id || '', name: hit?.name || name });
        continue;
      }
      const hit = findByName(propMap, name);
      push({ kind: 'prop', id: hit?.id || '', name: hit?.name || name });
    }
  }

  return out;
}
