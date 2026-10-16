import { create } from 'zustand';
import { projectSyncApi } from '../services/projectSync.service';

type Theme = 'dark' | 'light';

interface ThemeState {
  theme: Theme;
  isLoaded: boolean;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  loadFromServer: () => Promise<void>;
  saveToServer: () => Promise<void>;
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: 'dark',
  isLoaded: false,

  toggleTheme: () => {
    const newTheme = get().theme === 'dark' ? 'light' : 'dark';
    set({ theme: newTheme });
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', newTheme);
    }
    // 自动保存到后端 + localStorage
    get().saveToServer();
  },

  setTheme: (theme) => {
    set({ theme });
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
    // 自动保存到后端
    get().saveToServer();
  },

  loadFromServer: async () => {
    try {
      const response = await projectSyncApi.getUserPreference();
      if (response.success && response.data) {
        const theme = response.data.theme as Theme;
        set({ theme, isLoaded: true });
        if (typeof document !== 'undefined') {
          document.documentElement.setAttribute('data-theme', theme);
          localStorage.setItem('cc_theme_fallback', theme);
        }
      } else {
        // 后端无记录：首次访问，保存默认主题到后端 + localStorage
        const currentTheme = get().theme;
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('cc_theme_fallback', currentTheme);
        }
        get().saveToServer();
        set({ isLoaded: true });
        if (typeof document !== 'undefined') {
          document.documentElement.setAttribute('data-theme', currentTheme);
        }
      }
    } catch (e) {
      console.error('[themeStore] load failed:', e);
      set({ isLoaded: true });
    }
  },

  saveToServer: async () => {
    const { theme } = get();
    // 同时保存到 localStorage 作为 fallback（未登录/加载前使用）
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('cc_theme_fallback', theme);
    }
    try {
      await projectSyncApi.saveUserPreference({ theme });
    } catch (e) {
      console.error('[themeStore] save failed:', e);
    }
  },
}));
