import { useCallback, useRef, useSyncExternalStore } from "react";
import { musicSession } from "./musicSession.ts";
import type { MusicSessionState } from "./musicSession.ts";

export function useMusicSession() {
  return useSyncExternalStore(musicSession.subscribe, musicSession.getSnapshot, musicSession.getSnapshot);
}

export function useMusicSessionSelector<T>(
  selector: (state: MusicSessionState) => T,
  isEqual: (previous: T, next: T) => boolean = Object.is,
): T {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({ hasValue: false, value: undefined as T });
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  const getSelection = useCallback(() => {
    const next = selectorRef.current(musicSession.getSnapshot());
    if (cacheRef.current.hasValue && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { hasValue: true, value: next };
    return next;
  }, []);
  return useSyncExternalStore(musicSession.subscribe, getSelection, getSelection);
}
