import { create } from 'zustand';
import { projectSyncApi } from '../services/projectSync.service';

export type RemoteStorageProvider = 'amazon' | 'aliyun' | null;

interface SettingsState {
  remoteStorage: RemoteStorageProvider;
  isLoaded: boolean;
  setRemoteStorage: (provider: RemoteStorageProvider) => void;
  loadFromServer: () => Promise<void>;
  saveToServer: () => Promise<void>;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  remoteStorage: null,
  isLoaded: false,

  setRemoteStorage: (provider) => {
    set({ remoteStorage: provider });
    // 自动保存到后端
    get().saveToServer();
  },

  loadFromServer: async () => {
    try {
      const response = await projectSyncApi.getUserPreference();
      if (response.success && response.data?.settings) {
        const settings = response.data.settings;
        set({
          remoteStorage: settings.remoteStorage || null,
          isLoaded: true,
        });
      } else {
        set({ isLoaded: true });
      }
    } catch (e) {
      console.error('[settingsStore] load failed:', e);
      set({ isLoaded: true });
    }
  },

  saveToServer: async () => {
    const { remoteStorage } = get();
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('cc_settings_fallback', JSON.stringify({ remoteStorage }));
    }
    try {
      await projectSyncApi.saveUserPreference({
        settings: { remoteStorage },
      });
    } catch (e) {
      console.error('[settingsStore] save failed:', e);
    }
  },
}));
