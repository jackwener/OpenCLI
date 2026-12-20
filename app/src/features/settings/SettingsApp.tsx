import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { WindowDragBar } from '@/components/shared/window-drag-bar';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useLanguage, usePalette, useTheme } from '@/hooks/use-appearance';
import { useStatus } from '@/hooks/use-status';
import { useTauriListen, useVisibilityInterval } from '@/hooks/use-tauri-listen';
import { makeT } from '@/lib/i18n';
import { readStoredSettingsPage, STORAGE_KEYS } from '@/lib/storage';
import { formatError, tauri } from '@/lib/tauri';
import {
  SETTINGS_OPEN_FEEDBACK_EVENT,
  UPDATE_PROGRESS_EVENT,
  type OpenCLICommandCatalogEntry,
  type SettingsPage,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
} from '@/lib/types';
import { AccountArchivePage } from './account-archive/AccountArchivePage';
import { AppearancePage } from './appearance/AppearancePage';
import { CommandPaletteDialog } from './CommandPaletteDialog';
import { CommandsPage } from './commands/CommandsPage';
import { FeaturesPage } from './features/FeaturesPage';
import { KeepalivePage } from './keepalive/KeepalivePage';
import { OverviewPage } from './overview/OverviewPage';
import { SidebarNav } from './SidebarNav';
import { SystemPage } from './system/SystemPage';
import { WebMarkdownPage } from './web-markdown/WebMarkdownPage';

const SYSTEM_UPDATE_THROTTLE_MS = 300_000;

function readCapabilitiesExpanded(): boolean {
  const raw = localStorage.getItem(STORAGE_KEYS.capabilitiesExpanded);
  return raw !== 'false';
}

export function SettingsApp({ onResetWizard }: { onResetWizard?: () => void }) {
  const { status, environment, browserPrefs, refresh, updateBrowserPrefs } = useStatus();
  const [language, setLanguage] = useLanguage(environment?.systemLocale);
  const [theme, setTheme] = useTheme();
  const [palette, setPalette] = usePalette();
  const t = useMemo(() => makeT(language), [language]);

  const [page, setPageState] = useState<SettingsPage>(readStoredSettingsPage);
  const [capabilitiesOpen, setCapabilitiesOpen] = useState<boolean>(readCapabilitiesExpanded);
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Command catalog snapshot shared with Cmd+K Command Palette
  const [catalogCommands, setCatalogCommands] = useState<OpenCLICommandCatalogEntry[]>([]);
  const [externalCommand, setExternalCommand] = useState<OpenCLICommandCatalogEntry | null>(null);

  // Updater & Feedback state
  const [updateStatus, setUpdateStatus] = useState<UpdateCheckResult | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateDownloadProgress | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [pendingUpdateConfirm, setPendingUpdateConfirm] = useState<UpdateCheckResult | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  const lastUpdateCheckAtRef = useRef(0);
  const updateCheckInFlightRef = useRef(false);

  const setPage = useCallback((next: SettingsPage) => {
    setPageState(next);
    try {
      localStorage.setItem(STORAGE_KEYS.settingsPage, next);
    } catch {
      /* ignore */
    }
  }, []);

  const handleCapabilitiesToggle = useCallback((open: boolean) => {
    setCapabilitiesOpen(open);
    try {
      localStorage.setItem(STORAGE_KEYS.capabilitiesExpanded, String(open));
    } catch {
      /* ignore */
    }
  }, []);

  // Poll status smoothly while Settings is visible; automatically pauses when hidden (#2804).
  useVisibilityInterval(() => void refresh({ force: false }), 15_000, { runOnVisible: true });

  // Global Cmd+K / Ctrl+K shortcut for Command Palette.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Warm command catalog once for Command Palette search
  useEffect(() => {
    let cancelled = false;
    void tauri
      .opencliCommandCatalog(false)
      .then((res) => {
        if (!cancelled && res?.commands) setCatalogCommands(res.commands);
      })
      .catch(() => {
        /* CommandsPage handles visible error state */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Read cached update status on startup
  useEffect(() => {
    void tauri
      .updateStatus()
      .then((res) => {
        if (res) setUpdateStatus(res);
      })
      .catch(() => {
        /* ignore */
      });
  }, []);

  useTauriListen<UpdateDownloadProgress>(UPDATE_PROGRESS_EVENT, (payload) => {
    setUpdateProgress(payload);
  });

  useTauriListen<void>(SETTINGS_OPEN_FEEDBACK_EVENT, () => {
    setPage('system');
    setFeedbackOpen(true);
  });

  const runUpdateCheck = useCallback(
    async (opts: { force: boolean; promptOnAvailable: boolean; notifyResult: boolean }) => {
      if (updating || checkingUpdates || updateCheckInFlightRef.current) return;
      if (!opts.force) {
        const now = Date.now();
        if (now - lastUpdateCheckAtRef.current < SYSTEM_UPDATE_THROTTLE_MS) return;
        lastUpdateCheckAtRef.current = now;
      }
      updateCheckInFlightRef.current = true;
      setCheckingUpdates(true);
      try {
        const result = await tauri.checkUpdates();
        setUpdateStatus(result);
        if (result.status === 'up_to_date' && opts.notifyResult) {
          toast.success(result.message);
        } else if (result.status === 'update_available' && opts.promptOnAvailable) {
          setPendingUpdateConfirm(result);
        } else if (result.status === 'not_configured' && opts.notifyResult) {
          toast.warning(result.message);
          await tauri.openBridgeTarget('download');
        } else if (result.status === 'error' && opts.notifyResult) {
          toast.error(result.message);
        }
      } catch (error) {
        const message = `${t('checkUpdates')}: ${formatError(error)}`;
        if (opts.notifyResult) {
          toast.error(message);
        } else {
          setUpdateStatus({
            status: 'error',
            currentVersion: status?.appVersion ?? '',
            targetVersion: null,
            message,
          });
        }
      } finally {
        if (opts.force) lastUpdateCheckAtRef.current = Date.now();
        updateCheckInFlightRef.current = false;
        setCheckingUpdates(false);
      }
    },
    [checkingUpdates, updating, status?.appVersion, t],
  );

  // Opportunistic throttled update check when opening System page
  useEffect(() => {
    if (page === 'system') {
      void runUpdateCheck({ force: false, promptOnAvailable: false, notifyResult: false });
    }
  }, [page, runUpdateCheck]);

  const handleInstallUpdate = useCallback(async () => {
    if (updating) return;
    setUpdating(true);
    setUpdateProgress(null);
    try {
      const result = await tauri.installUpdate();
      setUpdateStatus(result);
      if (result.status === 'installed' || result.status === 'up_to_date') {
        toast.success(result.message);
      } else if (result.status === 'not_configured') {
        toast.warning(result.message);
        await tauri.openBridgeTarget('download');
      } else {
        toast.error(result.message);
        setUpdateProgress(null);
      }
    } catch (error) {
      toast.error(`${t('installingUpdate')}: ${formatError(error)}`);
      setUpdateProgress(null);
    } finally {
      setUpdating(false);
    }
  }, [updating, t]);

  function handleResetWizard() {
    localStorage.removeItem(STORAGE_KEYS.wizardDismissed);
    if (onResetWizard) {
      onResetWizard();
    } else {
      window.location.reload();
    }
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      <SidebarNav
        page={page}
        onSelectPage={setPage}
        capabilitiesOpen={capabilitiesOpen}
        onCapabilitiesOpenChange={handleCapabilitiesToggle}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        status={status}
        hasUpdate={updateStatus?.status === 'update_available'}
        t={t}
      />

      <main className="relative flex flex-1 min-w-0 flex-col overflow-hidden bg-background">
        <WindowDragBar inFlow />
        <ScrollArea className="flex-1 min-h-0">
          <div className="mx-auto w-full max-w-[780px] px-6 pt-2 pb-12">
            {page === 'overview' && <OverviewPage t={t} />}
            {page === 'capabilities-login' && <KeepalivePage language={language} t={t} />}
            {page === 'capabilities-commands' && (
              <CommandsPage
                t={t}
                externalCommand={externalCommand}
                onClearExternalCommand={() => setExternalCommand(null)}
                onCatalogLoaded={setCatalogCommands}
              />
            )}
            {page === 'capabilities-web-markdown' && <WebMarkdownPage t={t} />}
            {page === 'capabilities-account-archive' && (
              <AccountArchivePage language={language} t={t} />
            )}
            {page === 'features' && <FeaturesPage language={language} t={t} />}
            {page === 'appearance' && (
              <AppearancePage
                language={language}
                setLanguage={setLanguage}
                theme={theme}
                setTheme={setTheme}
                palette={palette}
                setPalette={setPalette}
                t={t}
              />
            )}
            {page === 'system' && (
              <SystemPage
                updateStatus={updateStatus}
                updateProgress={updateProgress}
                checkingUpdates={checkingUpdates}
                updating={updating}
                pendingUpdateConfirm={pendingUpdateConfirm}
                setPendingUpdateConfirm={setPendingUpdateConfirm}
                onCheckUpdates={() =>
                  runUpdateCheck({ force: true, promptOnAvailable: true, notifyResult: true })
                }
                onInstallUpdate={handleInstallUpdate}
                feedbackOpen={feedbackOpen}
                setFeedbackOpen={setFeedbackOpen}
                onResetWizard={handleResetWizard}
                t={t}
              />
            )}
          </div>
        </ScrollArea>
      </main>

      <CommandPaletteDialog
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        commands={catalogCommands}
        onNavigate={setPage}
        onSelectCommand={(cmd) => {
          setPage('capabilities-commands');
          setExternalCommand(cmd);
        }}
        onRefreshStatus={() => {
          void refresh({ force: true });
          toast.success(t('refresh'));
        }}
        onEnsureDaemon={() => {
          void tauri
            .ensureOpencliDaemon()
            .then((bridge) => {
              void refresh({ force: false });
              if (bridge.daemonRunning) toast.success(t('daemonStarted'));
              else toast.error(bridge.daemonStartError || t('daemonStartFailed'));
            })
            .catch((err) => toast.error(formatError(err)));
        }}
        onCopyDiagnostics={() => {
          void tauri
            .copyDiagnostics()
            .then((report) => navigator.clipboard.writeText(report))
            .then(() => toast.success(t('diagnosticsCopied')))
            .catch((err) => toast.error(formatError(err)));
        }}
        onToggleQuietMode={() => {
          const next = browserPrefs?.windowMode === 'background' ? 'default' : 'background';
          void updateBrowserPrefs({ windowMode: next })
            .then(() =>
              toast.success(
                next === 'background' ? t('quietBrowserShortOn') : t('quietBrowserShortOff'),
              ),
            )
            .catch((err) => toast.error(formatError(err)));
        }}
        onToggleTheme={() => {
          const isDarkNow = document.documentElement.classList.contains('dark');
          setTheme(isDarkNow ? 'light' : 'dark');
        }}
        onOpenFeedback={() => {
          setPage('system');
          setFeedbackOpen(true);
        }}
        onCheckUpdates={() => {
          setPage('system');
          void runUpdateCheck({ force: true, promptOnAvailable: true, notifyResult: true });
        }}
        t={t}
      />
    </div>
  );
}

export default SettingsApp;
