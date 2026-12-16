import { SETTINGS_PAGES, type SettingsPage } from './types';

// Preserve every historical localStorage key so existing users upgrade seamlessly.
export const STORAGE_KEYS = {
  wizardDismissed: 'wizardDismissed',
  theme: 'theme',
  palette: 'palette',
  language: 'language',
  settingsPage: 'settingsPage',
  capabilitiesExpanded: 'settings.sidebar.capabilities.expanded',
  recentCommands: 'settings.commandCollection.recent',
  hiddenSites: 'settings.commandCollection.hiddenSites',
  catalogTab: 'settings.commandCollection.tab',
} as const;

export function readJsonStringArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function writeJsonStringArray(key: string, items: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Best-effort storage write
  }
}

export function readStoredSettingsPage(): SettingsPage {
  const stored = localStorage.getItem(STORAGE_KEYS.settingsPage);
  return stored && (SETTINGS_PAGES as readonly string[]).includes(stored)
    ? (stored as SettingsPage)
    : 'overview';
}
