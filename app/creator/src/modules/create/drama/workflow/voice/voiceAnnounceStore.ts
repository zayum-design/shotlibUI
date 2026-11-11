/**
 * voiceAnnounceStore.ts — 批量生成「语音播报」开关
 *
 * 为什么单独一个 store（不塞进 workflowStore）：
 * - 开关的写入方在 UI（批量操作栏的 Checkbox），读取方在批量队列
 *   （workflowStore.batchVideoQueue.ts，跑在 store 里、没有 React 上下文），
 *   两边必须共享同一个来源，故用独立小 store 承接。
 *
 * 为什么持久化到 localStorage：
 * - 批量队列本身会持久化并支持「刷新后自动续跑」，若开关不持久化，
 *   刷新续跑时播报会静默失效（用户以为勾了却听不到声音）。
 */
import { create } from 'zustand';

const ENABLED_KEY = 'shotlib:voice-announce-enabled';
const SPEAKER_KEY = 'shotlib:voice-announce-speaker';

/** 读取本地持久化的开关值（隐私模式等异常场景降级为关闭） */
function readBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** 读取本地持久化的音色覆盖值 */
function readSpeaker(): string {
  try {
    return localStorage.getItem(SPEAKER_KEY) || '';
  } catch {
    return '';
  }
}

interface VoiceAnnounceState {
  /** 是否开启语音播报 */
  enabled: boolean;
  /** 播报音色覆盖（speaker_id）；为空 = 自动挑选「视频配音」分类音色 */
  speakerId: string;
  setEnabled: (enabled: boolean) => void;
  setSpeakerId: (speakerId: string) => void;
}

export const useVoiceAnnounceStore = create<VoiceAnnounceState>((set) => ({
  enabled: readBool(ENABLED_KEY),
  speakerId: readSpeaker(),

  setEnabled: (enabled: boolean) => {
    set({ enabled });
    try {
      localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
    } catch {
      // 持久化失败不影响本次会话内的开关行为
    }
  },

  setSpeakerId: (speakerId: string) => {
    set({ speakerId });
    try {
      if (speakerId) localStorage.setItem(SPEAKER_KEY, speakerId);
      else localStorage.removeItem(SPEAKER_KEY);
    } catch {
      // 同上：忽略持久化异常
    }
  },
}));
