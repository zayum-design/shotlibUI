import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type PanelPosition = 'left' | 'right';

interface PanelPositionState {
  position: PanelPosition;
  setPosition: (position: PanelPosition) => void;
}

export const usePanelPositionStore = create<PanelPositionState>()(
  persist(
    (set) => ({
      position: 'left',
      setPosition: (position) => set({ position }),
    }),
    {
      name: 'shotlib_panel_position',
      partialize: (state) => ({ position: state.position }),
    },
  ),
);
