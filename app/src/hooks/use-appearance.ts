import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { detectSystemLanguage, isLanguage } from '@/lib/i18n';
import {
  type AppearanceMode,
  type ColorPalette,
  getPalette,
  isColorPalette,
  snapModeToPalette,
} from '@/lib/palettes';
import { STORAGE_KEYS } from '@/lib/storage';
import { isTauriRuntime } from '@/lib/tauri';
import {
  type Language,
  SETTINGS_CHANGED_EVENT,
  type SettingsChangedPayload,
  type ThemeMode,
} from '@/lib/types';

function coerceThemeForPalette(palette: ColorPalette, theme: ThemeMode): ThemeMode {
  if (theme === 'system') return 'system';
  const p = getPalette(palette);
  if (theme === 'light' && !p.supportsLight) return 'dark';
  if (theme === 'dark' && !p.supportsDark) return 'light';
  return theme;
}

function coercePaletteForTheme(palette: ColorPalette, theme: ThemeMode): ColorPalette {
  if (theme === 'system') return palette;
  const p = getPalette(palette);
  if (theme === 'light' && !p.supportsLight) return 'default';
  if (theme === 'dark' && !p.supportsDark) return 'default';
  return palette;
}

function isThemeMode(v: string | null): v is ThemeMode {
  return v === 'system' || v === 'light' || v === 'dark';
}

export function readStoredTheme(): ThemeMode {
  const stored = localStorage.getItem(STORAGE_KEYS.theme);
  return isThemeMode(stored) ? stored : 'system';
}

export function readStoredPalette(): ColorPalette {
  const stored = localStorage.getItem(STORAGE_KEYS.palette);
  return isColorPalette(stored) ? stored : 'default';
}

export function readStoredLanguage(osLocale?: string | null): Language {
  const stored = localStorage.getItem(STORAGE_KEYS.language);
  if (isLanguage(stored)) return stored;
  return detectSystemLanguage(osLocale);
}

function resolveMode(mode: ThemeMode): AppearanceMode {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyAppearance(mode: ThemeMode, palette: ColorPalette): AppearanceMode {
  const root = document.documentElement;
  const resolved = resolveMode(mode);
  const snapped = snapModeToPalette(palette, resolved);
  root.classList.remove('light', 'dark');
  root.classList.add(snapped);
  root.dataset.theme = mode;
  root.dataset.palette = palette;
  root.style.colorScheme = snapped;
  return snapped;
}

// Synchronously apply before React renders to prevent any un-themed frame.
applyAppearance(readStoredTheme(), readStoredPalette());

// Per-window token so async Tauri event self-echoes never revert rapid local toggles.
const WINDOW_EVENT_SOURCE_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

type TaggedSettingsChangedPayload = SettingsChangedPayload & { sourceId?: string };

function emitSettingsChanged(next: SettingsChangedPayload) {
  const tagged: TaggedSettingsChangedPayload = { ...next, sourceId: WINDOW_EVENT_SOURCE_ID };
  if (isTauriRuntime()) {
    void emit(SETTINGS_CHANGED_EVENT, tagged).catch(() => {});
  }
  window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: tagged }));
}

function subscribeSettingsChanged(handler: (payload: SettingsChangedPayload) => void): () => void {
  const onDom = (e: Event) => {
    const payload = (e as CustomEvent<TaggedSettingsChangedPayload>).detail;
    if (payload) handler(payload);
  };
  window.addEventListener(SETTINGS_CHANGED_EVENT, onDom);

  let cancelled = false;
  let unlistenTauri: (() => void) | null = null;
  if (isTauriRuntime()) {
    void listen<TaggedSettingsChangedPayload>(SETTINGS_CHANGED_EVENT, (event) => {
      const payload = event.payload;
      if (!payload || payload.sourceId === WINDOW_EVENT_SOURCE_ID) return;
      handler(payload);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenTauri = fn;
      })
      .catch(() => {});
  }

  return () => {
    cancelled = true;
    window.removeEventListener(SETTINGS_CHANGED_EVENT, onDom);
    unlistenTauri?.();
  };
}

export function useTheme() {
  const [theme, setThemeState] = useState<ThemeMode>(() => readStoredTheme());

  useLayoutEffect(() => {
    applyAppearance(theme, readStoredPalette());
  }, [theme]);

  const setTheme = useCallback((next: ThemeMode) => {
    const currentPalette = readStoredPalette();
    const coercedPalette = coercePaletteForTheme(currentPalette, next);
    setThemeState(next);
    localStorage.setItem(STORAGE_KEYS.theme, next);
    if (coercedPalette !== currentPalette) {
      localStorage.setItem(STORAGE_KEYS.palette, coercedPalette);
      emitSettingsChanged({ theme: next, palette: coercedPalette });
    } else {
      emitSettingsChanged({ theme: next });
    }
  }, []);

  useEffect(() => {
    return subscribeSettingsChanged((next) => {
      if (!next.theme || !isThemeMode(next.theme)) return;
      setThemeState((prev) => (prev === next.theme ? prev : next.theme!));
    });
  }, []);

  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyAppearance('system', readStoredPalette());
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  return [theme, setTheme] as const;
}

export function usePalette() {
  const [palette, setPaletteState] = useState<ColorPalette>(() => readStoredPalette());

  useLayoutEffect(() => {
    applyAppearance(readStoredTheme(), palette);
  }, [palette]);

  const setPalette = useCallback((next: ColorPalette) => {
    const safeTheme = readStoredTheme();
    const coercedTheme = coerceThemeForPalette(next, safeTheme);
    setPaletteState(next);
    localStorage.setItem(STORAGE_KEYS.palette, next);
    if (coercedTheme !== safeTheme) {
      localStorage.setItem(STORAGE_KEYS.theme, coercedTheme);
      emitSettingsChanged({ palette: next, theme: coercedTheme });
    } else {
      emitSettingsChanged({ palette: next });
    }
  }, []);

  useEffect(() => {
    return subscribeSettingsChanged((next) => {
      if (!next.palette || !isColorPalette(next.palette)) return;
      setPaletteState((prev) => (prev === next.palette ? prev : next.palette!));
    });
  }, []);

  return [palette, setPalette] as const;
}

/** Reactive resolved appearance mode (`'light' | 'dark'`) for portals like Sonner `<Toaster>`. */
export function useResolvedAppearanceMode(): AppearanceMode {
  const [resolved, setResolved] = useState<AppearanceMode>(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? 'dark'
      : 'light',
  );

  useEffect(() => {
    const sync = () => {
      const next: AppearanceMode = document.documentElement.classList.contains('dark')
        ? 'dark'
        : 'light';
      setResolved((prev) => (prev === next ? prev : next));
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-palette', 'data-theme'],
    });
    sync();
    return () => observer.disconnect();
  }, []);

  return resolved;
}

export function useLanguage(osLocale?: string | null) {
  const [language, setLanguageState] = useState<Language>(() => readStoredLanguage(osLocale));

  // If the user has not explicitly picked a language yet and OS locale arrives from Rust,
  // align automatically so fresh installs follow macOS/Windows system language (#2171).
  useEffect(() => {
    if (!osLocale) return;
    if (isLanguage(localStorage.getItem(STORAGE_KEYS.language))) return;
    const detected = detectSystemLanguage(osLocale);
    setLanguageState((prev) => (prev === detected ? prev : detected));
  }, [osLocale]);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  const setLanguage = useCallback((next: Language) => {
    setLanguageState(next);
    localStorage.setItem(STORAGE_KEYS.language, next);
    emitSettingsChanged({ language: next });
  }, []);

  useEffect(() => {
    return subscribeSettingsChanged((next) => {
      if (!next.language || !isLanguage(next.language)) return;
      setLanguageState((prev) => (prev === next.language ? prev : next.language!));
    });
  }, []);

  return [language, setLanguage] as const;
}
