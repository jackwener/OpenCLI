import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Chrome,
  ExternalLink,
  FolderOpen,
  Play,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Terminal,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import { StatusDot } from '@/components/shared/status-dot';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { useStatus } from '@/hooks/use-status';
import type { TranslationKey } from '@/lib/i18n';
import { activeBrowserDisplayName, browserBridgeLabel, deriveReadiness } from '@/lib/status';
import { formatError, tauri } from '@/lib/tauri';
import { CliTakeoverDialog } from './CliTakeoverDialog';

type T = (key: TranslationKey) => string;

const AUTO_BROWSER_VALUE = '__auto__';

export function OverviewPage({ t }: { t: T }) {
  const { status, statusError, browserPrefs, refresh, updateBrowserPrefs } = useStatus();
  const [refreshing, setRefreshing] = useState(false);
  const [installingCli, setInstallingCli] = useState(false);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [startingDaemon, setStartingDaemon] = useState(false);
  const [savingBrowser, setSavingBrowser] = useState(false);
  const [customPathDraft, setCustomPathDraft] = useState(browserPrefs?.customBrowserPath ?? '');

  useEffect(() => {
    setCustomPathDraft(browserPrefs?.customBrowserPath ?? '');
  }, [browserPrefs?.customBrowserPath]);

  const readiness = deriveReadiness(status, t);
  const browsers = status?.browserBridge.detectedBrowsers ?? [];
  const activeBrowserName = activeBrowserDisplayName(status, t);
  const selectedBrowserValue = browserPrefs?.selectedBrowserId || AUTO_BROWSER_VALUE;

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await refresh({ force: true });
    } finally {
      setRefreshing(false);
    }
  }

  async function handleInstallCli() {
    if (status?.cli.takeoverRequired) {
      setTakeoverOpen(true);
      return;
    }
    setInstallingCli(true);
    try {
      const result = await tauri.installCliShim(false);
      if (result.kind === 'takeoverConfirmationRequired') {
        setTakeoverOpen(true);
        return;
      }
      toast.success(result.message);
      await refresh({ force: true });
    } catch (error) {
      toast.error(`${t('installCli')}: ${formatError(error)}`);
    } finally {
      setInstallingCli(false);
    }
  }

  async function handleEnsureDaemon(forceRestart = false) {
    setStartingDaemon(true);
    try {
      const bridge = await tauri.ensureOpencliDaemon(forceRestart);
      await refresh({ force: false });
      if (bridge.daemonRunning) {
        toast.success(forceRestart ? t('daemonRestarted') : t('daemonStarted'));
      } else {
        toast.error(bridge.daemonStartError || t('daemonStartFailed'));
      }
    } catch (error) {
      toast.error(`${t('daemonStartFailed')}: ${formatError(error)}`);
    } finally {
      setStartingDaemon(false);
    }
  }

  async function handleBrowserChange(nextValue: string | null) {
    const selectedBrowserId = !nextValue || nextValue === AUTO_BROWSER_VALUE ? null : nextValue;
    setSavingBrowser(true);
    try {
      await updateBrowserPrefs({ selectedBrowserId });
      await refresh({ force: true });
      toast.success(t('browserPreferenceSaved'));
    } catch (error) {
      toast.error(formatError(error));
    } finally {
      setSavingBrowser(false);
    }
  }

  async function handleSaveCustomPath(nextPath: string | null) {
    const normalized = nextPath?.trim() ? nextPath.trim() : null;
    setSavingBrowser(true);
    try {
      await updateBrowserPrefs({ customBrowserPath: normalized });
      await refresh({ force: true });
      toast.success(t('browserPreferenceSaved'));
    } catch (error) {
      toast.error(formatError(error));
    } finally {
      setSavingBrowser(false);
    }
  }

  async function openTarget(target: string, label: string) {
    try {
      const res = await tauri.openBridgeTarget(target);
      if (res && res.status === 'error') {
        toast.error(`${label}: ${res.message}`);
      }
    } catch (error) {
      toast.error(`${label}: ${formatError(error)}`);
    }
  }

  const cliTone = readiness.cliClean
    ? 'success'
    : readiness.cliReady
      ? 'warning'
      : 'danger';
  const runtimeTone = readiness.runtimeReady ? 'success' : 'danger';
  const daemonTone = readiness.daemonRunning ? 'success' : 'warning';
  const extensionTone = readiness.extensionReady ? 'success' : 'warning';

  return (
    <div className="space-y-5">
      {/* Page Hero */}
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-[19px] font-semibold tracking-[-0.024em] text-foreground">
                {t('overview')}
              </h1>
              <Badge variant={readiness.allReady ? 'success' : 'warning'}>
                <StatusDot tone={readiness.tone} pulse={readiness.allReady} />
                {readiness.label}
              </Badge>
              {status?.runtime.opencliVersion && (
                <Badge variant="outline" className="font-mono tabular">
                  {t('runtimeVersionLabel').replace('{version}', status.runtime.opencliVersion)}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {readiness.allReady ? t('heroOverview') : readiness.hint}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              loading={refreshing}
              onClick={() => void handleRefresh()}
            >
              {!refreshing && <RefreshCw className="size-3.5" />}
              {t('refresh')}
            </Button>
            {!readiness.daemonRunning && (
              <Button
                size="sm"
                loading={startingDaemon}
                onClick={() => void handleEnsureDaemon(false)}
              >
                {!startingDaemon && <Play className="size-3.5" />}
                {startingDaemon ? t('startingDaemon') : t('startDaemon')}
              </Button>
            )}
          </div>
        </div>

        {/* At-a-glance status strip */}
        <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <MetricTile
            label={t('cli')}
            tone={cliTone}
            value={
              readiness.cliClean
                ? t('cliReadyShort')
                : readiness.cliReady
                  ? t('cliTakeoverShort')
                  : t('cliMissingShort')
            }
          />
          <MetricTile
            label={t('runtime')}
            tone={runtimeTone}
            value={
              status?.runtime.opencliVersion
                ? `v${status.runtime.opencliVersion}`
                : readiness.runtimeReady
                  ? t('ready')
                  : t('actionNeeded')
            }
          />
          <MetricTile
            label={t('daemon')}
            tone={daemonTone}
            value={
              readiness.daemonRunning
                ? status?.browserBridge.daemonVersion
                  ? `v${status.browserBridge.daemonVersion}`
                  : t('daemonOnline')
                : t('daemonOffline')
            }
          />
          <MetricTile
            label={t('extension')}
            tone={extensionTone}
            value={browserBridgeLabel(status, t)}
          />
        </div>
      </div>

      {statusError && (
        <Alert variant="danger">
          <div className="font-medium">{t('statusLoadFailed')}</div>
          <div className="mt-0.5 text-muted-foreground break-words">{statusError}</div>
        </Alert>
      )}

      {/* CLI & Bundled Runtime Card */}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Terminal className="size-4 text-primary shrink-0" />
              <CardTitle>
                {t('cli')} &amp; {t('runtime')}
              </CardTitle>
            </div>
            <CardDescription>
              {status?.cli.expectedPath
                ? status.cli.expectedPath
                : t('cliMissing')}
            </CardDescription>
          </div>
          <Button
            variant={readiness.cliClean ? 'outline' : 'default'}
            size="sm"
            loading={installingCli}
            onClick={() => void handleInstallCli()}
          >
            {!installingCli && <Wrench className="size-3.5" />}
            {t('installCli')}
          </Button>
        </CardHeader>

        <CardContent className="pt-1 space-y-2.5 text-xs">
          <DetailRow
            label={t('cli')}
            value={
              <span className="inline-flex items-center gap-1.5">
                <StatusDot tone={cliTone} />
                <span className="font-mono text-[11.5px] truncate">
                  {status?.cli.activePath ?? t('cliMissingShort')}
                </span>
                {status?.cli.activeKind && (
                  <Badge variant="secondary" className="text-[10.5px]">
                    {status.cli.activeKind}
                  </Badge>
                )}
              </span>
            }
          />
          <Separator />
          <DetailRow
            label={t('runtime')}
            value={
              <span className="inline-flex items-center gap-1.5">
                <StatusDot tone={runtimeTone} />
                <span className="font-mono text-[11.5px] tabular">
                  {status?.runtime.opencliVersion ? `v${status.runtime.opencliVersion}` : '—'}
                </span>
                {status?.runtime.runtimeKind && (
                  <Badge variant="outline" className="text-[10.5px]">
                    {status.runtime.runtimeKind}
                  </Badge>
                )}
              </span>
            }
          />
          <Separator />
          <DetailRow
            label={t('server')}
            value={
              <span className="inline-flex items-center gap-1.5">
                <StatusDot tone={status?.server.status === 'running' ? 'success' : 'warning'} />
                <span className="font-mono text-[11.5px] tabular">
                  {status?.server.status ?? '—'}
                  {status?.server.pid ? ` · pid ${status.server.pid}` : ''}
                </span>
              </span>
            }
          />
          {status?.cli.duplicatePaths && status.cli.duplicatePaths.length > 0 && (
            <Alert variant="warning" className="mt-2">
              <div className="font-medium">{t('cliDuplicatesHeading')}</div>
              <div className="mt-1 space-y-0.5 font-mono text-[11px] text-muted-foreground break-all">
                {status.cli.duplicatePaths.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </div>
            </Alert>
          )}
          {status?.runtime.lastError && (
            <Alert variant="danger" className="mt-2">
              {status.runtime.lastError}
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Browser Bridge Card */}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Chrome className="size-4 text-primary shrink-0" />
              <CardTitle>{t('browserBridge')}</CardTitle>
            </div>
            <CardDescription>{t('browserSelectHint')}</CardDescription>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant={readiness.daemonRunning ? 'outline' : 'default'}
              size="sm"
              loading={startingDaemon}
              onClick={() => void handleEnsureDaemon(readiness.daemonRunning)}
            >
              {!startingDaemon &&
                (readiness.daemonRunning ? (
                  <RotateCcw className="size-3.5" />
                ) : (
                  <Play className="size-3.5" />
                ))}
              {startingDaemon
                ? t('startingDaemon')
                : readiness.daemonRunning
                  ? t('restartDaemon')
                  : t('startDaemon')}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="pt-1 space-y-4">
          {status?.browserBridge.daemonStartError && (
            <Alert variant="danger">
              <div className="font-medium">{t('daemonStartFailed')}</div>
              <div className="mt-0.5 text-muted-foreground break-words">
                {status.browserBridge.daemonStartError}
              </div>
            </Alert>
          )}

          {/* Browser selector */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>{t('browserSelectLabel')}</Label>
              <Select
                value={selectedBrowserValue}
                disabled={savingBrowser}
                onValueChange={(value) => void handleBrowserChange(value)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue>
                    {(val: string | null) => {
                      if (!val || val === AUTO_BROWSER_VALUE) {
                        return `${t('browserAuto')} (${activeBrowserName})`;
                      }
                      const found = browsers.find((b) => b.id === val);
                      return found ? found.name : val;
                    }}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={AUTO_BROWSER_VALUE}>
                    {t('browserAuto')} ({activeBrowserName})
                  </SelectItem>
                  {browsers.map((browser) => (
                    <SelectItem key={browser.id} value={browser.id}>
                      {browser.name}
                      {browser.version ? ` (${browser.version})` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>{t('browserCustomPathLabel')}</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  value={customPathDraft}
                  onChange={(e) => setCustomPathDraft(e.target.value)}
                  placeholder={t('browserCustomPathPlaceholder')}
                  disabled={savingBrowser}
                  className="font-mono text-xs"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSaveCustomPath(customPathDraft);
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={savingBrowser || customPathDraft === (browserPrefs?.customBrowserPath ?? '')}
                  onClick={() => void handleSaveCustomPath(customPathDraft)}
                >
                  {t('browserCustomPathSave')}
                </Button>
                {browserPrefs?.customBrowserPath && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={savingBrowser}
                    onClick={() => {
                      setCustomPathDraft('');
                      void handleSaveCustomPath(null);
                    }}
                  >
                    {t('browserCustomPathClear')}
                  </Button>
                )}
              </div>
            </div>
          </div>

          <Separator />

          {/* Bridge live metrics */}
          <div className="space-y-2.5 text-xs">
            <DetailRow
              label={activeBrowserName}
              value={
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <StatusDot tone={readiness.browserReady ? 'success' : 'warning'} />
                  <span className="font-mono text-[11.5px] tabular truncate">
                    {status?.browserBridge.chromeVersion
                      ? `v${status.browserBridge.chromeVersion}`
                      : readiness.browserReady
                        ? t('ready')
                        : t('actionNeeded')}
                  </span>
                </span>
              }
            />
            {status?.browserBridge.chromePath && (
              <div className="flex items-center gap-1.5 text-[11px] font-mono text-muted-foreground break-all pl-0.5">
                <FolderOpen className="size-3 shrink-0 opacity-70" />
                {status.browserBridge.chromePath}
              </div>
            )}
            <Separator />
            <DetailRow
              label={t('daemon')}
              value={
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone={daemonTone} pulse={readiness.daemonRunning} />
                  <span className="font-mono text-[11.5px] tabular">
                    {readiness.daemonRunning ? t('daemonOnline') : t('daemonOffline')}
                    {status?.browserBridge.daemonVersion ? ` · v${status.browserBridge.daemonVersion}` : ''}
                    {status?.browserBridge.daemonPort
                      ? ` · ${t('daemonPortLabel').replace('{port}', String(status.browserBridge.daemonPort))}`
                      : ''}
                  </span>
                </span>
              }
            />
            <Separator />
            <DetailRow
              label={t('extension')}
              value={
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone={extensionTone} />
                  <span className="tabular">{browserBridgeLabel(status, t)}</span>
                  {(status?.browserBridge.profilesConnected ?? 0) > 0 && (
                    <Badge variant="success" className="tabular text-[10.5px]">
                      <CheckCircle2 className="size-3" />
                      {status?.browserBridge.profilesConnected} {t('profiles')}
                    </Badge>
                  )}
                </span>
              }
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void openTarget('browser-extensions', t('openBrowserExtensions'))}
            >
              <Puzzle className="size-3.5" />
              {t('openBrowserExtensions')}
              {status?.browserBridge.activeExtensionsUrl && (
                <span className="text-[11px] text-muted-foreground font-mono">
                  ({status.browserBridge.activeExtensionsUrl.split('://')[0]}://)
                </span>
              )}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void openTarget('web-store', t('openWebStore'))}
            >
              <ExternalLink className="size-3.5" />
              {t('openWebStore')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <CliTakeoverDialog
        open={takeoverOpen}
        onOpenChange={setTakeoverOpen}
        status={status}
        busy={installingCli}
        setBusy={setInstallingCli}
        onCompleted={() => refresh({ force: true })}
        t={t}
      />
    </div>
  );
}

function MetricTile({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
}) {
  return (
    <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-center gap-1.5 text-xs font-medium text-foreground truncate tabular">
        <StatusDot tone={tone} />
        <span className="truncate">{value}</span>
      </div>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-0.5">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <div className="min-w-0 text-right">{value}</div>
    </div>
  );
}
