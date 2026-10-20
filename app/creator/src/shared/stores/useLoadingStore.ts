import { create } from 'zustand';

interface LoadingState {
  isOpen: boolean;
  title: string;
  description: string;
  progress: number;
  showProgress: boolean;
  /** 深度思考过程行（流式生成时逐行追加显示） */
  thinkingLines: string[];
}

interface LoadingActions {
  show: (options?: { title?: string; description?: string; showProgress?: boolean }) => void;
  hide: () => void;
  setProgress: (progress: number) => void;
  setDescription: (description: string) => void;
  /** 追加一行思考过程（超上限时丢弃最早行，保留最近 80 行） */
  appendThinkingLine: (line: string) => void;
  clearThinking: () => void;
}

const MAX_THINKING_LINES = 80;

export const useLoadingStore = create<LoadingState & LoadingActions>((set) => ({
  isOpen: false,
  title: '处理中...',
  description: '',
  progress: 0,
  showProgress: false,
  thinkingLines: [],

  show: (options) =>
    set({
      isOpen: true,
      title: options?.title ?? '处理中...',
      description: options?.description ?? '',
      progress: 0,
      showProgress: options?.showProgress ?? false,
      // 新弹窗必须清空上一轮的深度思考行，防跨任务串显
      thinkingLines: [],
    }),

  hide: () =>
    set({
      isOpen: false,
      title: '处理中...',
      description: '',
      progress: 0,
      showProgress: false,
      thinkingLines: [],
    }),

  setProgress: (progress) => set({ progress: Math.min(100, Math.max(0, progress)) }),
  setDescription: (description) => set({ description }),

  appendThinkingLine: (line) =>
    set((state) => {
      const next = [...state.thinkingLines, line];
      return { thinkingLines: next.length > MAX_THINKING_LINES ? next.slice(next.length - MAX_THINKING_LINES) : next };
    }),

  clearThinking: () => set({ thinkingLines: [] }),
}));
