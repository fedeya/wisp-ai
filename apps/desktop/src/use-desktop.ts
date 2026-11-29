// @effect-migrated
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { desktopStore } from './desktop-controller';

export function useDesktop<T>(select: (state: ReturnType<typeof desktopStore.getState>) => T) {
  return useStore(desktopStore, useShallow(select));
}

export function useDesktopActions() {
  return useDesktop((state) => state.actions);
}

/**
 * Runs an Effect on the store's runtime, with `DesktopSession` provided. It
 * lives as long as the desktop session, so a write finishes after the
 * component that started it unmounts.
 */
export function useDesktopRun() {
  return useDesktop((state) => state.actions.run);
}
