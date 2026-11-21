/**
 * 导入数据时的 ID 重映射工具
 *
 * 解决跨账号导入项目数据时的 ID 冲突问题：
 * 为 characters、scenes、shots 生成新 UUID，替换所有 prompt 中的标签引用，
 * 清空 episodeIdMap（后端 episode 需重新创建）。
 */
import type { PortraitOverrideSpec } from '@/shared/types/index';

function generateId(): string {
  return crypto.randomUUID();
}

/** 替换 prompt 字符串中的 character-id / scene-id 属性值 */
/**
 * 重映射前置提示词模板里的参考图占位符 id（2026-11-11）
 *
 * 前置提示词用 `{{ref:char:{角色id}:face}}` 这类占位符记录参考图身份，
 * 导入时角色/场景/道具都会**生成新 UUID** —— 不重映射的话占位符指向不存在的角色，
 * 渲染时该引用被丢弃 → 前缀丢 [图N] → 那张图变成「提交了却没被引用」的孤儿图
 * → H3 IR 判劣稿拒收重试。
 */
function remapSubjectPrefixIds(
  prefix: string,
  charIdMap: Map<string, string>,
  sceneIdMap: Map<string, string>,
  propIdMap?: Map<string, string>,
): string {
  if (!prefix) return prefix;
  return prefix.replace(
    /\{\{ref:(char|scene|prop):([^:}]+):([^}]+)\}\}/g,
    (_match, kind: string, oldId: string, role: string) => {
      const map = kind === 'char' ? charIdMap : kind === 'scene' ? sceneIdMap : propIdMap;
      const newId = map?.get(oldId);
      return newId ? `{{ref:${kind}:${newId}:${role}}}` : _match;
    },
  );
}

function remapPromptIds(prompt: string, charIdMap: Map<string, string>, sceneIdMap: Map<string, string>): string {
  if (!prompt) return prompt;

  let result = prompt;

  // 替换 @<role character-id="old"> 为 @<role character-id="new">
  result = result.replace(/@<role\s+character-id="([^"]+)">/g, (_match, oldId) => {
    const newId = charIdMap.get(oldId);
    return newId ? `@<role character-id="${newId}">` : _match;
  });

  // 替换 #<scene scene-id="old"> 和 @<scene scene-id="old">
  result = result.replace(/([#@])<scene\s+scene-id="([^"]+)">/g, (_match, prefix, oldId) => {
    const newId = sceneIdMap.get(oldId);
    return newId ? `${prefix}<scene scene-id="${newId}">` : _match;
  });

  // 替换 @<portrait character-id="old" ...> 为新 id（2026-11-06 修复）
  //
  // 为什么必须补这一条：形象照标签里的 character-id 指的是**这张形象照属于哪个角色**，
  // 视频提交端（buildUniversalReferenceRequest）按它去角色列表里取 fullBodyImages[portrait-index]。
  // 漏重映射 → 导入后该 id 指向旧项目的角色 → 在新项目里查不到 →
  // **这张形象照压根不会作为参考图提交** → 画面里的角色装束与提示词写的不一致。
  // 实测：真人版项目（从 3D 动漫版导入）的分镜提示词里，角色标签是新项目的 id，
  // 形象照标签却还是旧项目的 id。
  result = result.replace(/@<portrait\s+character-id="([^"]+)"/g, (_match, oldId) => {
    const newId = charIdMap.get(oldId);
    return newId ? `@<portrait character-id="${newId}"` : _match;
  });

  return result;
}

/** 重映射 relationshipNetwork 中的节点和边引用 */
function remapRelationshipNetwork(network: any, charIdMap: Map<string, string>): any {
  if (!network || typeof network !== 'object') return network;

  const result: any = { ...network };

  // 处理 nodes 数组（如果存在）
  if (Array.isArray(result.nodes)) {
    result.nodes = result.nodes.map((node: any) => {
      if (!node || typeof node !== 'object') return node;
      const newNode = { ...node };
      if (newNode.id && charIdMap.has(newNode.id)) {
        newNode.id = charIdMap.get(newNode.id)!;
      }
      return newNode;
    });
  }

  // 处理 edges 数组（如果存在）
  if (Array.isArray(result.edges)) {
    result.edges = result.edges.map((edge: any) => {
      if (!edge || typeof edge !== 'object') return edge;
      const newEdge = { ...edge };
      if (newEdge.source && charIdMap.has(newEdge.source)) {
        newEdge.source = charIdMap.get(newEdge.source)!;
      }
      if (newEdge.target && charIdMap.has(newEdge.target)) {
        newEdge.target = charIdMap.get(newEdge.target)!;
      }
      return newEdge;
    });
  }

  // 处理 relationships 数组（实际导出的数据结构）
  if (Array.isArray(result.relationships)) {
    result.relationships = result.relationships.map((rel: any) => {
      if (!rel || typeof rel !== 'object') return rel;
      const newRel = { ...rel };
      if (newRel.fromCharacterId && charIdMap.has(newRel.fromCharacterId)) {
        newRel.fromCharacterId = charIdMap.get(newRel.fromCharacterId)!;
      }
      if (newRel.toCharacterId && charIdMap.has(newRel.toCharacterId)) {
        newRel.toCharacterId = charIdMap.get(newRel.toCharacterId)!;
      }
      return newRel;
    });
  }

  return result;
}

/** 重映射单集 episode 内部的所有 ID */
export function remapEpisodeIds(
  episodeData: any,
  charIdMap: Map<string, string>,
  sceneIdMap: Map<string, string>,
  propIdMap?: Map<string, string>,
  shotIdMap?: Map<string, string>,
): any {
  if (!episodeData || typeof episodeData !== 'object') return episodeData;

  const result = JSON.parse(JSON.stringify(episodeData));

  // 重映射 episodes 数组中每个 episode 的 shots
  if (Array.isArray(result.episodes)) {
    result.episodes = result.episodes.map((episode: any) => {
      if (!episode || typeof episode !== 'object') return episode;
      const newEpisode = { ...episode };

      // 为 episode 本身生成新 id
      // 记录旧→新映射(2026-11-06):IR 优化内容按**片段 id** 索引
      // (后端 minimaxh3_prompt_cache.episode_id 即此 id),导入时片段 id 换新,
      // 必须靠此映射把导出的 IR 行迁到新片段 id 上,否则 IR 行全部成孤儿。
      //
      // ⚠️ 已存在则不覆盖(2026-11-06 审阅修复):currentEpisodeData 是
      // episodesData[currentEpisode] 的深拷贝(片段 id 相同),remapImportedIds 里
      // episodesData 与 currentEpisodeData 各调一次 remapEpisodeIds,两次都 set
      // 同一 oldId → 后写覆盖 → 映射指向 currentEpisodeData 那份的新 id,
      // 而 IR 迁移是在 episodesData 那份里找片段 → 永远找不到 → IR 行全丢。
      // 这里"先到先得",保证映射始终指向 episodesData(IR 查找的那一份)。
      if (newEpisode.id) {
        const oldId = newEpisode.id;
        newEpisode.id = generateId();
        if (!shotIdMap?.has(oldId)) shotIdMap?.set(oldId, newEpisode.id);
      }

      // 重映射 shots
      if (Array.isArray(newEpisode.shots)) {
        newEpisode.shots = newEpisode.shots.map((shot: any) => {
          if (!shot || typeof shot !== 'object') return shot;
          const newShot = { ...shot };
          if (newShot.id) {
            newShot.id = generateId();
          }
          // 替换 shot prompt 中的标签引用
          newShot.prompt = remapPromptIds(newShot.prompt, charIdMap, sceneIdMap);
          newShot.rawPrompt = remapPromptIds(newShot.rawPrompt, charIdMap, sceneIdMap);
          newShot.referencePrompt = remapPromptIds(newShot.referencePrompt, charIdMap, sceneIdMap);
          newShot.rawReferencePrompt = remapPromptIds(newShot.rawReferencePrompt, charIdMap, sceneIdMap);
          return newShot;
        });
      }

      // 替换 episode 级别的 prompt
      newEpisode.prompt = remapPromptIds(newEpisode.prompt, charIdMap, sceneIdMap);
      newEpisode.rawPrompt = remapPromptIds(newEpisode.rawPrompt, charIdMap, sceneIdMap);

      // 前置提示词模板里的参考图占位符同样要重映射 id（角色/场景/道具导入后都是新 UUID）
      if (newEpisode.subjectPrefix) {
        newEpisode.subjectPrefix = remapSubjectPrefixIds(
          newEpisode.subjectPrefix,
          charIdMap,
          sceneIdMap,
          propIdMap,
        );
      }

      // 形象照覆盖表（characterId → {name, episodeNumber}）的 key 也是角色 id，
      // 导入后必须跟着重映射，否则覆盖指向旧项目的角色 → 新项目里查不到 →
      // 用户的「改用这张形象照」静默失效
      if (newEpisode.portraitOverrides && typeof newEpisode.portraitOverrides === 'object') {
        const remapped: Record<string, PortraitOverrideSpec> = {};
        for (const [oldCharId, spec] of Object.entries(
          newEpisode.portraitOverrides as Record<string, PortraitOverrideSpec>,
        )) {
          const newCharId = charIdMap.get(oldCharId);
          // 角色 id 映射不上的（旧数据/临时角色）→ 丢弃该覆盖，回落到系统自动选择
          if (newCharId) remapped[newCharId] = spec;
        }
        newEpisode.portraitOverrides = remapped;
      }

      return newEpisode;
    });
  }

  // 重映射 activeCharacterIds / activeSceneIds
  if (Array.isArray(result.activeCharacterIds)) {
    result.activeCharacterIds = result.activeCharacterIds
      .map((id: string) => charIdMap.get(id) || id)
      .filter(Boolean);
  }
  if (Array.isArray(result.activeSceneIds)) {
    result.activeSceneIds = result.activeSceneIds
      .map((id: string) => sceneIdMap.get(id) || id)
      .filter(Boolean);
  }

  // 关键修复：重映射 activePropIds——道具 id 已重映射为新 UUID，
  // 若 activePropIds 保留旧 id，导入后 filterEpisodeProps 按 id 过滤会全部
  // 匹配失败，分集道具列表显示为空（prompt 中的名称引用不受影响）
  if (Array.isArray(result.activePropIds) && propIdMap && propIdMap.size > 0) {
    result.activePropIds = result.activePropIds
      .map((id: string) => propIdMap.get(id) || id)
      .filter(Boolean);
  }

  // 关键修复：重映射分集内 characters 数组本身的 id
  // projectAssets.characters 已在 remapImportedIds 中重映射并建立 charIdMap，
  // 但每集 characters 副本若不重映射，会导致 characters[].id（旧 UUID）与
  // activeCharacterIds（新 UUID）不匹配，UI 按 active 过滤时显示为 0
  if (Array.isArray(result.characters)) {
    result.characters = result.characters.map((char: any) => {
      if (!char || typeof char !== 'object') return char;
      const newChar = { ...char };
      if (newChar.id && charIdMap.has(newChar.id)) {
        newChar.id = charIdMap.get(newChar.id)!;
      }
      return newChar;
    });
  }

  // 关键修复：重映射分集内 scenes 数组本身的 id（同上原因）
  if (Array.isArray(result.scenes)) {
    result.scenes = result.scenes.map((scene: any) => {
      if (!scene || typeof scene !== 'object') return scene;
      const newScene = { ...scene };
      if (newScene.id && sceneIdMap.has(newScene.id)) {
        newScene.id = sceneIdMap.get(newScene.id)!;
      }
      return newScene;
    });
  }

  // 重映射 era 和 relationshipNetwork（这些字段也可能存在于分集数据中）
  if (result.relationshipNetwork) {
    result.relationshipNetwork = remapRelationshipNetwork(result.relationshipNetwork, charIdMap);
  }

  return result;
}

export interface RemappedImportData {
  assets: any;
  episodesData: Record<number, any>;
  episodeIdMap: Record<number, string>;
  currentEpisodeData: any;
  charIdMap: Map<string, string>;
  sceneIdMap: Map<string, string>;
  propIdMap: Map<string, string>;
  /**
   * 片段 id 重映射(旧 id → 新 id,2026-11-06 新增)
   *
   * IR 优化内容按片段 id 索引(后端 minimaxh3_prompt_cache.episode_id 即片段 id),
   * 导入时片段 id 被重新生成 → 靠此映射把导出的 IR 行迁到新片段 id 上。
   */
  shotIdMap: Map<string, string>;
}

/**
 * 对导入的项目数据进行 ID 重映射
 *
 * @param assets projectAssets 对象
 * @param episodesData 分集数据映射
 * @param existingEpisodeIdMap 当前项目已有的 episodeIdMap（可选，保留当前用户已有分集）
 * @param currentEpisodeData 当前分集数据（可选，与 episodesData 一同重映射，确保回退路径 ID 一致）
 * @returns 处理后的数据
 */
export function remapImportedIds(
  assets: any,
  episodesData: Record<number, any>,
  existingEpisodeIdMap?: Record<number, string>,
  currentEpisodeData?: any,
): RemappedImportData {
  const charIdMap = new Map<string, string>();
  const sceneIdMap = new Map<string, string>();
  /** 片段 id 映射(旧→新):IR 优化内容按片段 id 索引,导入时据此迁移(2026-11-06) */
  const shotIdMap = new Map<string, string>();

  // 1. 为 characters 生成新 ID
  const newAssets = JSON.parse(JSON.stringify(assets || {}));
  if (Array.isArray(newAssets.characters)) {
    newAssets.characters = newAssets.characters.map((char: any) => {
      if (!char || typeof char !== 'object') return char;
      const newChar = { ...char };
      const oldId = newChar.id;
      if (oldId) {
        const newId = generateId();
        charIdMap.set(oldId, newId);
        newChar.id = newId;
      }
      return newChar;
    });
  }

  // 2. 为 scenes 生成新 ID
  if (Array.isArray(newAssets.scenes)) {
    newAssets.scenes = newAssets.scenes.map((scene: any) => {
      if (!scene || typeof scene !== 'object') return scene;
      const newScene = { ...scene };
      const oldId = newScene.id;
      if (oldId) {
        const newId = generateId();
        sceneIdMap.set(oldId, newId);
        newScene.id = newId;
      }
      return newScene;
    });
  }

  // 2.5 为 props 生成新 ID（并建立 propIdMap——activePropIds 需同步重映射，
  // 否则导入后分集道具按 id 过滤全部失配，道具列表显示为空）
  const propIdMap = new Map<string, string>();
  if (Array.isArray(newAssets.props)) {
    newAssets.props = newAssets.props.map((prop: any) => {
      if (!prop || typeof prop !== 'object') return prop;
      const newProp = { ...prop };
      if (newProp.id) {
        const newId = generateId();
        propIdMap.set(newProp.id, newId);
        newProp.id = newId;
      }
      return newProp;
    });
  }

  // 3. 重映射 relationshipNetwork
  if (newAssets.relationshipNetwork) {
    newAssets.relationshipNetwork = remapRelationshipNetwork(newAssets.relationshipNetwork, charIdMap);
  }

  // 4. 重映射所有分集数据中的 shots 和 prompt
  // shotIdMap 一并累积:IR 优化内容按片段 id 索引,导入时靠它把 IR 行迁到新片段 id
  const newEpisodesData: Record<number, any> = {};
  for (const [epNum, epData] of Object.entries(episodesData || {})) {
    newEpisodesData[Number(epNum)] = remapEpisodeIds(epData, charIdMap, sceneIdMap, propIdMap, shotIdMap);
  }

  // 4.1 重映射 currentEpisodeData（与 episodesData 使用同一套 charIdMap/sceneIdMap，确保回退路径 ID 一致）
  const newCurrentEpisodeData = currentEpisodeData
    ? remapEpisodeIds(currentEpisodeData, charIdMap, sceneIdMap, propIdMap, shotIdMap)
    : {};

  // 5. 清空 episodeIdMap（后端 episode 需重新创建），但保留当前用户已有的映射
  const newEpisodeIdMap: Record<number, string> = existingEpisodeIdMap ? { ...existingEpisodeIdMap } : {};

  return {
    assets: newAssets,
    episodesData: newEpisodesData,
    episodeIdMap: newEpisodeIdMap,
    currentEpisodeData: newCurrentEpisodeData,
    charIdMap,
    sceneIdMap,
    propIdMap,
    shotIdMap,
  };
}
