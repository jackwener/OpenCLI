import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { formatError, tauri } from '@/lib/tauri';
import type {
  AppEnvironment,
  AppStatus,
  AuthRefreshSnapshot,
  BrowserPreferences,
  KeepAwakeSnapshot,
} from '@/lib/types';

export type StatusContextValue = {
  environment: AppEnvironment | null;
  status: AppStatus | null;
  statusError: string;
  browserPrefs: BrowserPreferences | null;
  authRefresh: AuthRefreshSnapshot | null;
  keepAwake: KeepAwakeSnapshot | null;
  loaded: boolean;
  refresh: (opts?: { force?: boolean }) => Promise<void>;
  refetchAuthRefresh: () => Promise<void>;
  refetchKeepAwake: () => Promise<void>;
  refetchBrowserPrefs: () => Promise<void>;
  updateBrowserPrefs: (patch: Partial<BrowserPreferences>) => Promise<BrowserPreferences>;
};

const StatusContext = createContext<StatusContextValue | null>(null);

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('timed out')), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function useStatusValue(): StatusContextValue {
  const [environment, setEnvironment] = useState<AppEnvironment | null>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [browserPrefs, setBrowserPrefs] = useState<BrowserPreferences | null>(null);
  const [authRefresh, setAuthRefresh] = useState<AuthRefreshSnapshot | null>(null);
  const [keepAwake, setKeepAwake] = useState<KeepAwakeSnapshot | null>(null);
  const [statusError, setStatusError] = useState('');
  const [loaded, setLoaded] = useState(false);

  const inFlight = useRef(false);
  const pendingForce = useRef(false);

  const refresh = useCallback(async (opts: { force?: boolean } = {}) => {
    if (inFlight.current) {
      // Never silently drop a manual force refresh if a background poll is in flight.
      if (opts.force) pendingForce.current = true;
      return;
    }
    inFlight.current = true;
    try {
      if (opts.force) {
        try {
          await withTimeout(tauri.refreshBrowserBridge(), 1800);
        } catch {
          // Fall back to cached probe
        }
      }

      const [statusRes, prefsRes, authRes, awakeRes] = await Promise.allSettled([
        tauri.appStatus(),
        tauri.browserPreferences(),
        tauri.authRefreshStatus(),
        tauri.keepAwakeStatus(),
      ]);

      if (statusRes.status === 'fulfilled') {
        setStatus(statusRes.value);
        setEnvironment(statusRes.value.environment);
        setStatusError('');
      } else {
        const statusMsg = formatError(statusRes.reason);
        setStatusError(statusMsg);
        try {
          setEnvironment(await tauri.appEnvironment());
        } catch (envErr) {
          setStatusError(`${statusMsg}; ${formatError(envErr)}`);
        }
      }

      if (prefsRes.status === 'fulfilled') setBrowserPrefs(prefsRes.value);
      if (authRes.status === 'fulfilled') setAuthRefresh(authRes.value);
      if (awakeRes.status === 'fulfilled') setKeepAwake(awakeRes.value);
      setLoaded(true);
    } finally {
      inFlight.current = false;
      if (pendingForce.current) {
        pendingForce.current = false;
        void refresh({ force: true });
      }
    }
  }, []);

  useEffect(() => {
    void refresh({ force: true });
  }, [refresh]);

  const refetchAuthRefresh = useCallback(async () => {
    try {
      setAuthRefresh(await tauri.authRefreshStatus());
    } catch {
      /* keep last */
    }
  }, []);

  const refetchKeepAwake = useCallback(async () => {
    try {
      setKeepAwake(await tauri.keepAwakeStatus());
    } catch {
      /* keep last */
    }
  }, []);

  const refetchBrowserPrefs = useCallback(async () => {
    try {
      setBrowserPrefs(await tauri.browserPreferences());
    } catch {
      /* keep last */
    }
  }, []);

  const updateBrowserPrefs = useCallback(
    async (patch: Partial<BrowserPreferences>) => {
      const base: BrowserPreferences = browserPrefs ?? {
        selectedBrowserId: status?.browserBridge.selectedBrowserId ?? null,
        customBrowserPath: status?.browserBridge.customBrowserPath ?? null,
        windowMode: 'default',
        closeOwnedTab: false,
      };
      const saved = await tauri.setBrowserPreferences({ ...base, ...patch });
      setBrowserPrefs(saved);
      void refresh({ force: false });
      return saved;
    },
    [browserPrefs, status, refresh],
  );

  return {
    environment,
    status,
    statusError,
    browserPrefs,
    authRefresh,
    keepAwake,
    loaded,
    refresh,
    refetchAuthRefresh,
    refetchKeepAwake,
    refetchBrowserPrefs,
    updateBrowserPrefs,
  };
}

export function StatusProvider({ children }: { children: React.ReactNode }) {
  const value = useStatusValue();
  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>;
}

export function useStatus(): StatusContextValue {
  const value = useContext(StatusContext);
  if (!value) {
    throw new Error('useStatus must be used inside <StatusProvider>');
  }
  return value;
}
