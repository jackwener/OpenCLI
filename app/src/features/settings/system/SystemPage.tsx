import { useState } from 'react';
import {
  Check,
  ChevronRight,
  ClipboardCopy,
  Download,
  ExternalLink,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Progress } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useStatus } from '@/hooks/use-status';
import { cn } from '@/lib/cn';
import { formatBytes } from '@/lib/command-draft';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import type { UpdateCheckResult, UpdateDownloadProgress } from '@/lib/types';
import { FeedbackDialog } from './FeedbackDialog';
import { UninstallDialog } from './UninstallDialog';
import { UpdateConfirmDialog } from './UpdateConfirmDialog';

type T = (key: TranslationKey) => string;

const GITHUB_ISSUES_URL = 'https://github.com/jackwener/OpenCLI/issues';

export function SystemPage({
  updateStatus,
  updateProgress,
  checkingUpdates,
  updating,
  pendingUpdateConfirm,
  setPendingUpdateConfirm,
  onCheckUpdates,
  onInstallUpdate,
  feedbackOpen,
  setFeedbackOpen,
  onResetWizard,
  t,
}: {
  updateStatus: UpdateCheckResult | null;
  updateProgress: UpdateDownloadProgress | null;
  checkingUpdates: boolean;
  updating: boolean;
  pendingUpdateConfirm: UpdateCheckResult | null;
  setPendingUpdateConfirm: (value: UpdateCheckResult | null) => void;
  onCheckUpdates: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
  feedbackOpen: boolean;
  setFeedbackOpen: (open: boolean) => void;
  onResetWizard: () => void;
  t: T;
}) {
  const { status } = useStatus();
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [diagnosticsText, setDiagnosticsText] = useState('');
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [copiedDiagnostics, setCopiedDiagnostics] = useState(false);

  async function copyDiagnostics() {
    setLoadingDiagnostics(true);
    try {
      const report = await tauri.copyDiagnostics();
      setDiagnosticsText(report);
      await navigator.clipboard.writeText(report);
      setCopiedDiagnostics(true);
      toast.success(t('diagnosticsCopied'));
      window.setTimeout(() => setCopiedDiagnostics(false), 1500);
    } catch (error) {
      toast.error(`${t('copyDiagnostics')}: ${formatError(error)}`);
    } finally {
      setLoadingDiagnostics(false);
    }
  }

  async function toggleDiagnostics(open: boolean) {
    setDiagnosticsOpen(open);
    if (open && !diagnosticsText) {
      setLoadingDiagnostics(true);
      try {
        setDiagnosticsText(await tauri.copyDiagnostics());
      } catch (error) {
        toast.error(formatError(error));
      } finally {
        setLoadingDiagnostics(false);
      }
    }
  }

  async function openTarget(target: string, label: string) {
    try {
      await tauri.openBridgeTarget(target);
    } catch (error) {
      toast.error(`${label}: ${formatError(error)}`);
    }
  }

  const updateAvailable = updateStatus?.status === 'update_available';

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-[19px] font-semibold tracking-[-0.024em]">{t('sysSection')}</h1>
              {status?.appVersion && (
                <Badge variant="secondary" className="font-mono tabular">
                  OpenCLIApp v{status.appVersion}
                </Badge>
              )}
              {status?.runtime.opencliVersion && (
                <Badge variant="outline" className="font-mono tabular">
                  CLI v{status.runtime.opencliVersion}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">{t('heroSystem')}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={checkingUpdates}
            disabled={updating}
            onClick={() => void onCheckUpdates()}
          >
            {!checkingUpdates && <RefreshCw className="size-3.5" />}
            {checkingUpdates ? t('checkingUpdates') : t('checkUpdates')}
          </Button>
        </div>
      </div>

      {/* Update Banner / Progress */}
      {(updateAvailable || updating || updateStatus?.status === 'error') && (
        <Card className="border-[var(--primary-soft-border)]">
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold text-foreground">
                    {updating
                      ? updateProgress?.status === 'downloaded'
                        ? t('downloadedUpdate')
                        : t('downloadingUpdate')
                      : updateAvailable
                        ? `${t('updateAvailable')}${updateStatus?.targetVersion ? ` · v${updateStatus.targetVersion}` : ''}`
                        : t('checkUpdates')}
                  </span>
                </div>
                {updateStatus?.message && (
                  <p className="text-xs text-muted-foreground">{updateStatus.message}</p>
                )}
              </div>
              {updateAvailable && !updating && (
                <Button size="sm" onClick={() => setPendingUpdateConfirm(updateStatus)}>
                  <Download className="size-3.5" />
                  {t('installUpdateNow')}
                </Button>
              )}
            </div>

            {updating && (
              <div className="space-y-1.5">
                <Progress
                  value={updateProgress?.percent ?? null}
                  aria-label={t('downloadingUpdate')}
                />
                <div className="flex items-center justify-between text-[11px] font-mono tabular text-muted-foreground">
                  <span>
                    {updateProgress
                      ? updateProgress.total
                        ? `${formatBytes(updateProgress.downloaded)} / ${formatBytes(updateProgress.total)}`
                        : formatBytes(updateProgress.downloaded)
                      : t('updateDownloadPreparing')}
                  </span>
                  {updateProgress?.percent !== null && updateProgress?.percent !== undefined && (
                    <span>{Math.round(updateProgress.percent)}%</span>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Diagnostics */}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <CardTitle>{t('diagnostics')}</CardTitle>
            <CardDescription>{t('copyDiagnosticsHint')}</CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={loadingDiagnostics}
            onClick={() => void copyDiagnostics()}
          >
            {!loadingDiagnostics &&
              (copiedDiagnostics ? (
                <Check className="size-3.5" />
              ) : (
                <ClipboardCopy className="size-3.5" />
              ))}
            {t('copyDiagnostics')}
          </Button>
        </CardHeader>
        <CardContent className="pt-1">
          <Collapsible open={diagnosticsOpen} onOpenChange={(open) => void toggleDiagnostics(open)}>
            <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
              <ChevronRight
                className={cn(
                  'size-3.5 transition-transform duration-150',
                  diagnosticsOpen && 'rotate-90',
                )}
              />
              <span>{t('diagnostics')}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ScrollArea className="mt-2.5 h-52 rounded-lg border border-border/80 bg-muted/40">
                <pre className="p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground selectable">
                  {diagnosticsText || t('loading')}
                </pre>
              </ScrollArea>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>

      {/* Feedback & Links */}
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <CardTitle>{t('feedbackTitle')}</CardTitle>
            <CardDescription>{t('feedbackSummary')}</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => setFeedbackOpen(true)}>
            <MessageSquarePlus className="size-3.5" />
            {t('feedbackOpenIssue')}
          </Button>
        </CardHeader>
        <CardContent className="pt-1 flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              void tauri
                .openExternalUrl(GITHUB_ISSUES_URL)
                .catch((err) => toast.error(formatError(err)))
            }
          >
            <ExternalLink className="size-3" />
            {t('openGithubIssues')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void openTarget('opencli-releases', t('openReleases'))}
          >
            <ExternalLink className="size-3" />
            {t('openReleases')}
          </Button>
          <Button variant="ghost" size="xs" onClick={onResetWizard}>
            <RotateCcw className="size-3" />
            {t('resetWizard')}
          </Button>
        </CardContent>
      </Card>

      {/* Danger Zone: Uninstall */}
      <Card className="border-danger/25">
        <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
          <div className="space-y-1 min-w-0">
            <CardTitle className="text-danger">{t('uninstallOpenCLIApp')}</CardTitle>
            <CardDescription>{t('uninstallOpenCLIAppSummary')}</CardDescription>
          </div>
          <Button
            variant="destructive-soft"
            size="sm"
            disabled={!status || !status.environment.capabilities.privilegedUninstall}
            onClick={() => setUninstallOpen(true)}
          >
            <Trash2 className="size-3.5" />
            {t('uninstallConfirmAction')}
          </Button>
        </CardHeader>
        {status?.environment.capabilities.privilegedUninstall === false && (
          <CardContent className="pt-1">
            <Alert variant="warning">{t('uninstallUnsupported')}</Alert>
          </CardContent>
        )}
      </Card>

      <UpdateConfirmDialog
        update={pendingUpdateConfirm}
        busy={updating}
        onClose={() => setPendingUpdateConfirm(null)}
        onInstall={async () => {
          setPendingUpdateConfirm(null);
          await onInstallUpdate();
        }}
        t={t}
      />

      <FeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        status={status}
        t={t}
      />

      <UninstallDialog open={uninstallOpen} onOpenChange={setUninstallOpen} t={t} />
    </div>
  );
}
