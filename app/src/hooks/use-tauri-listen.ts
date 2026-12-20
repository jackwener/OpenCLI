import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isTauriRuntime } from '@/lib/tauri';

export function useTauriListen<T>(eventName: string, handler: (payload: T) => void): void {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<T>(eventName, (event) => {
      handlerRef.current(event.payload);
    })
      .then((cleanup) => {
        if (cancelled) cleanup();
        else unlisten = cleanup;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [eventName]);
}

/**
 * Interval hook that automatically pauses while the window is hidden
 * (`document.visibilityState === 'hidden'`), preventing background IPC churn
 * when the desktop Settings window is closed to the tray (#2804).
 */
export function useVisibilityInterval(
  callback: () => void,
  delayMs: number | null,
  { runOnVisible = false }: { runOnVisible?: boolean } = {},
) {
  const savedCallback = useRef(callback);
  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  useEffect(() => {
    if (delayMs === null) return;

    const tick = () => {
      if (document.visibilityState === 'hidden') return;
      savedCallback.current();
    };

    const id = window.setInterval(tick, delayMs);

    const onVisibility = () => {
      if (runOnVisible && document.visibilityState === 'visible') {
        savedCallback.current();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [delayMs, runOnVisible]);
}
