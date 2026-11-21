/**
 * 同项目多标签页协同守卫
 *
 * 问题:同一浏览器打开两个相同项目的 workflow 页面时,后端仅对分集数据
 * (episode_data)有 expectedVersion 乐观锁,项目级数据(角色/场景/道具/
 * 关系网/模型)与剧本资产行没有版本控制——旧标签页驻留的内存数据会在
 * 任意保存时机(防抖/切换/visibilitychange)静默覆盖新标签页的修改。
 *
 * 机制(BroadcastChannel,同源同浏览器;不支持的浏览器静默降级为无守卫):
 * - hello/ack:进入页面时握手,检测到同项目多开立即双向提示
 * - saved:任一标签页保存成功后广播,其他标签页据此静默刷新到最新数据
 *   (自身无未保存修改时)或弹窗警告(有未保存修改,可能与新数据冲突)
 * - 本页保存成功的信号通过 window 事件 'shotlib:project-saved' 传入
 *   (由保存链路 dispatch,避免守卫与 store 直接耦合)
 */

export interface ProjectTabGuardOptions {
  /** 收到其他标签页的保存广播(本页数据已过期) */
  onRemoteSaved: () => void;
  /** 检测到同项目多开 */
  onDuplicateDetected: () => void;
  /** 收到其他标签页的「分集已删除」广播 */
  onRemoteEpisodeDeleted?: (episodeNumber: number) => void;
  /** 收到其他标签页的「分集已新建」广播（刷新本页的分集清单） */
  onRemoteEpisodeCreated?: (episodeNumber: number) => void;
}

export interface ProjectTabGuard {
  /** 释放守卫(页面卸载/项目切换时调用) */
  destroy: () => void;
}

export function createProjectTabGuard(
  projectId: string,
  options: ProjectTabGuardOptions,
): ProjectTabGuard {
  const tabId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let channel: BroadcastChannel | null = null;
  let onWindowSaved: ((e: Event) => void) | null = null;
  let onWindowEpisodeDeleted: ((e: Event) => void) | null = null;
  let onWindowEpisodeCreated: ((e: Event) => void) | null = null;

  try {
    channel = new BroadcastChannel(`shotlib-wf-tab-${projectId}`);
  } catch {
    // 浏览器不支持 BroadcastChannel:静默降级(无多开保护,不影响功能)
    channel = null;
  }

  if (channel) {
    channel.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type: string; id: string; episodeNumber?: number };
      if (!msg || msg.id === tabId) return; // 忽略自己的消息
      if (msg.type === 'hello') {
        // 已有标签页在编辑同一项目:回应 ack 并提示本页用户
        channel?.postMessage({ type: 'ack', id: tabId });
        options.onDuplicateDetected();
      } else if (msg.type === 'ack') {
        options.onDuplicateDetected();
      } else if (msg.type === 'saved') {
        options.onRemoteSaved();
      } else if (msg.type === 'episode-deleted') {
        // 其他标签页删了分集:本页清缓存 + 切走(否则本页的保存会把分集重建出来)
        if (typeof msg.episodeNumber === 'number') {
          options.onRemoteEpisodeDeleted?.(msg.episodeNumber);
        }
      } else if (msg.type === 'episode-created') {
        // 其他标签页新建了分集:本页刷新分集清单(否则 tab 栏缺集,
        // 且本页后续保存会用旧清单覆盖缓存,把新集抹掉)
        if (typeof msg.episodeNumber === 'number') {
          options.onRemoteEpisodeCreated?.(msg.episodeNumber);
        }
      }
    };
    // 进入握手:已打开的同项目页面会回 ack
    channel.postMessage({ type: 'hello', id: tabId });
  }

  // 本页保存成功(window 事件桥接自保存链路)→ 广播给其他标签页
  onWindowSaved = (e: Event) => {
    const detail = (e as CustomEvent).detail as { projectId?: string } | undefined;
    if (detail?.projectId !== projectId) return;
    channel?.postMessage({ type: 'saved', id: tabId });
  };
  window.addEventListener('shotlib:project-saved', onWindowSaved);

  // 本页删了分集(window 事件桥接自删除链路)→ 广播给其他标签页。
  // 注意:window 事件只在当前 document 派发,跨标签页必须走 BroadcastChannel。
  onWindowEpisodeDeleted = (e: Event) => {
    const detail = (e as CustomEvent).detail as
      | { projectId?: string; episodeNumber?: number }
      | undefined;
    if (detail?.projectId !== projectId) return;
    if (typeof detail?.episodeNumber !== 'number') return;
    channel?.postMessage({
      type: 'episode-deleted',
      id: tabId,
      episodeNumber: detail.episodeNumber,
    });
  };
  window.addEventListener('shotlib:episode-deleted', onWindowEpisodeDeleted);

  // 本页新建了分集(window 事件桥接自新建流程)→ 广播给其他标签页
  onWindowEpisodeCreated = (e: Event) => {
    const detail = (e as CustomEvent).detail as
      | { projectId?: string; episodeNumber?: number }
      | undefined;
    if (detail?.projectId !== projectId) return;
    if (typeof detail?.episodeNumber !== 'number') return;
    channel?.postMessage({
      type: 'episode-created',
      id: tabId,
      episodeNumber: detail.episodeNumber,
    });
  };
  window.addEventListener('shotlib:episode-created', onWindowEpisodeCreated);

  return {
    destroy: () => {
      if (onWindowSaved) {
        window.removeEventListener('shotlib:project-saved', onWindowSaved);
      }
      if (onWindowEpisodeDeleted) {
        window.removeEventListener('shotlib:episode-deleted', onWindowEpisodeDeleted);
      }
      if (onWindowEpisodeCreated) {
        window.removeEventListener('shotlib:episode-created', onWindowEpisodeCreated);
      }
      try {
        channel?.close();
      } catch { /* ignore */ }
      channel = null;
    },
  };
}
