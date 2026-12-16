import { useEffect, useRef, useState } from 'react';
import {
  Copy,
  EyeOff,
  Globe,
  Moon,
  Play,
  Puzzle,
  RefreshCw,
  Settings,
  Terminal,
} from 'lucide-react';
import { toast } from 'sonner';
import { AppMark } from '@/components/shared/app-mark';
import { StatusDot } from '@/components/shared/status-dot';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useLanguage, usePalette, useTheme } from '@/hooks/use-appearance';
import { useStatus } from '@/hooks/use-status';
import { makeT } from '@/lib/i18n';
import { activeBrowserDisplayName, browserBridgeLabel, deriveReadiness } from '@/lib/status';
import { formatError, tauri } from '@/lib/tauri';

function PopoverRow({
  icon,
  label,
  value,
  ok,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  ok: boolean;
}) {
  return (
    <div className="flex min-h-9 items-center gap-2.5 px-3 py-1.5">
      <span className="text-muted-foreground shrink-0">{icon}</span>
      <span className="text-[13px] flex-1 min-w-0 truncate text-foreground">{label}</span>
      <span
        className="text-xs font-mono tabular text-muted-foreground truncate max-w-[165px]"
        title={value}
      >
        {value}
      </span>
      <StatusDot tone={ok ? 'success' : 'warning'} />
    </div>
  );
}

export function PopoverApp() {
  const {
    environment,
    status,
    statusError,
    browserPrefs,
    keepAwake,
    refresh,
    refetchKeepAwake,
    updateBrowserPrefs,
    loaded,
  } = useStatus();
  useTheme();
  usePalette();
  const [language] = useLanguage(environment?.systemLocale);
  const t = makeT(language);

  const [refreshing, setRefreshing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [openingSettings, setOpeningSettings] = useState(false);
  const [startingDaemon, setStartingDaemon] = useState(false);
  const [togglingQuiet, setTogglingQuiet] = useState(false);
  const [togglingAwake, setTogglingAwake] = useState(false);

  const lastFocusRefreshAtRef = useRef(0);

  // Refresh whenever the tray popover is re-focused or becomes visible,
  // coalescing back-to-back focus + visibilitychange events on tray click.
  useEffect(() => {
    const triggerRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < 500) return;
      lastFocusRefreshAtRef.current = now;
      void refresh({ force: true });
    };
    const onFocus = () => triggerRefresh();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerRefresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);

  if (!loaded) {
    return (
      <div className="oc-popover-shell grid h-dvh w-screen place-items-center">
        <Spinner />
      </div>
    );
  }

  const s = deriveReadiness(status, t);
  const quietMode = browserPrefs?.windowMode === 'background';
  const keepAwakeSupported = environment?.capabilities.keepAwake !== false;
  const keepAwakeHelperInstalled = keepAwake?.helperInstalled ?? false;
  const keepAwakeEnabled = keepAwake?.config.enabled ?? false;
  const browserName = activeBrowserDisplayName(status, t);
  const browserVal = status?.browserBridge.chromeVersion
    ? `v${status.browserBridge.chromeVersion}`
    : status?.browserBridge.chromeDetected
      ? t('ready')
      : '—';

  async function handleStartDaemon() {
    setStartingDaemon(true);
    try {
      await tauri.ensureOpencliDaemon();
      await refresh({ force: true });
      toast.success(t('daemonStarted'));
    } catch (error) {
      toast.error(`${t('daemonStartFailed')}: ${formatError(error)}`);
      await refresh({ force: false });
    } finally {
      setStartingDaemon(false);
    }
  }

  return (
    <TooltipProvider delay={300}>
      <div className="oc-popover-shell flex h-dvh w-screen flex-col gap-2.5 p-3 overflow-hidden text-foreground">
        {/* Header */}
        <header className="flex items-center justify-between gap-2 px-1 pt-0.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <AppMark size="sm" />
            <div className="min-w-0">
              <div className="text-[13px] font-semibold leading-tight tracking-[-0.012em] truncate">
                {t('title')}
              </div>
              <div className="text-[11px] font-mono tabular text-muted-foreground leading-tight mt-0.5">
                {status?.appVersion ? `v${status.appVersion}` : ''}
                {status?.runtime.opencliVersion ? ` · CLI v${status.runtime.opencliVersion}` : ''}
              </div>
            </div>
          </div>
          <Button
            size="xs"
            variant="outline"
            loading={openingSettings}
            onClick={async () => {
              setOpeningSettings(true);
              try {
                await tauri.showSettingsWindow();
              } catch (error) {
                toast.error(`${t('settings')}: ${formatError(error)}`);
              } finally {
                setOpeningSettings(false);
              }
            }}
          >
            <Settings className="size-3.5" />
            {t('settings')}
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto space-y-2.5 pr-0.5">
        {statusError && (
          <Alert variant="danger" className="py-2 px-2.5 text-[11.5px]">
            {statusError}
          </Alert>
        )}

        {/* Hero readiness summary */}
        <Card className="oc-hero-surface px-3 py-2.5">
          <div className="flex items-center gap-2.5">
            <StatusDot tone={s.tone} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold leading-tight">{s.label}</div>
              <div className="mt-0.5 truncate font-mono text-[11.5px] text-muted-foreground" title={s.hint}>
                {s.hint}
              </div>
            </div>
            {!s.daemonRunning && (
              <Button size="xs" loading={startingDaemon} onClick={() => void handleStartDaemon()}>
                {!startingDaemon && <Play className="size-3" />}
                {startingDaemon ? t('startingDaemon') : t('startDaemon')}
              </Button>
            )}
          </div>
        </Card>

        {/* Core status rows */}
        <Card className="divide-y divide-border/70">
          <PopoverRow
            icon={<Terminal className="size-3.5" />}
            label={t('cli')}
            value={
              s.cliClean
                ? t('cliReadyShort')
                : s.cliReady
                  ? t('cliTakeoverShort')
                  : t('cliMissingShort')
            }
            ok={s.cliClean}
          />
          <PopoverRow
            icon={<Globe className="size-3.5" />}
            label={browserName}
            value={browserVal}
            ok={s.browserReady}
          />
          <PopoverRow
            icon={<Puzzle className="size-3.5" />}
            label={t('extension')}
            value={browserBridgeLabel(status, t)}
            ok={s.extensionReady}
          />
        </Card>

        {/* Quick toggles: Quiet browser mode + Keep computer awake */}
        <Card className="divide-y divide-border/70">
          <div className="flex items-center gap-2.5 px-3 py-2">
            <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--primary-soft)] text-primary">
              <EyeOff className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium leading-tight">{t('quietBrowserTitle')}</div>
              <div className="text-[11px] text-muted-foreground truncate">
                {quietMode ? t('quietBrowserShortOn') : t('quietBrowserShortOff')}
              </div>
            </div>
            <Switch
              checked={quietMode}
              disabled={togglingQuiet || !browserPrefs}
              aria-label={t('quietBrowserTitle')}
              onCheckedChange={async (checked) => {
                setTogglingQuiet(true);
                try {
                  await updateBrowserPrefs({ windowMode: checked ? 'background' : 'default' });
                } catch (error) {
                  toast.error(`${t('quietBrowserTitle')}: ${formatError(error)}`);
                } finally {
                  setTogglingQuiet(false);
                }
              }}
            />
          </div>

          {keepAwakeSupported && (
            <div className="flex items-center gap-2.5 px-3 py-2">
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--primary-soft)] text-primary">
                <Moon className="size-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium leading-tight">{t('keepAwake')}</div>
                <div
                  className="text-[11px] text-muted-foreground truncate"
                  title={
                    !keepAwakeHelperInstalled
                      ? t('keepAwakeHelperMissing')
                      : keepAwakeEnabled
                        ? t('keepAwakeOn')
                        : t('keepAwakeOff')
                  }
                >
                  {!keepAwakeHelperInstalled
                    ? t('keepAwakeHelperMissing')
                    : keepAwakeEnabled
                      ? t('keepAwakeOn')
                      : t('keepAwakeOff')}
                </div>
              </div>
              {keepAwakeHelperInstalled ? (
                <Switch
                  checked={keepAwakeEnabled}
                  disabled={togglingAwake || !keepAwake}
                  aria-label={t('keepAwake')}
                  onCheckedChange={async (checked) => {
                    setTogglingAwake(true);
                    try {
                      await tauri.keepAwakeSetEnabled(checked);
                      await refetchKeepAwake();
                    } catch (error) {
                      toast.error(`${t('keepAwake')}: ${formatError(error)}`);
                    } finally {
                      setTogglingAwake(false);
                    }
                  }}
                />
              ) : (
                <StatusDot tone="warning" />
              )}
            </div>
          )}
        </Card>
        </div>

        <div className="mt-auto">
          <Separator className="mb-2" />
          <div className="flex items-center justify-between gap-2">
            <Button
              size="xs"
              variant="ghost"
              loading={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await refresh({ force: true });
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              {!refreshing && <RefreshCw className="size-3" />}
              {t('refresh')}
            </Button>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={copying}
                    onClick={async () => {
                      setCopying(true);
                      try {
                        const text = await tauri.copyDiagnostics();
                        await navigator.clipboard.writeText(text);
                        toast.success(t('diagnosticsCopied'));
                      } catch (error) {
                        toast.error(`${t('copyDiagnostics')}: ${formatError(error)}`);
                      } finally {
                        setCopying(false);
                      }
                    }}
                  />
                }
              >
                {!copying && <Copy className="size-3" />}
                {t('copyDiagnostics')}
              </TooltipTrigger>
              <TooltipContent>{t('copyDiagnosticsHint')}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
