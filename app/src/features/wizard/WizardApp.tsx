import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ExternalLink,
  Globe,
  Languages,
  Play,
  Puzzle,
  RefreshCw,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { toast } from 'sonner';
import { AppMark } from '@/components/shared/app-mark';
import { StatusDot } from '@/components/shared/status-dot';
import { WindowDragBar } from '@/components/shared/window-drag-bar';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { CliTakeoverDialog } from '@/features/settings/overview/CliTakeoverDialog';
import { useLanguage, usePalette, useTheme } from '@/hooks/use-appearance';
import { useStatus } from '@/hooks/use-status';
import { useVisibilityInterval } from '@/hooks/use-tauri-listen';
import { makeT } from '@/lib/i18n';
import { deriveReadiness } from '@/lib/status';
import { formatError, tauri } from '@/lib/tauri';
import type { SkillsStatus } from '@/lib/types';

function CheckRow({ ok, okText, badText }: { ok: boolean; okText: string; badText: string }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <StatusDot tone={ok ? 'success' : 'warning'} />
      <span className="text-[13px] text-foreground">{ok ? okText : badText}</span>
    </div>
  );
}

function LiveHint({ label }: { label: string }) {
  return (
    <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
      <span
        className="inline-block size-2 rounded-full bg-primary shadow-[0_0_6px_var(--primary)]"
        aria-hidden="true"
      />
      <span>{label}</span>
    </p>
  );
}

export function WizardApp({ onDismiss }: { onDismiss: () => void }) {
  const ctx = useStatus();
  useTheme();
  usePalette();
  const [language, setLanguage] = useLanguage(ctx.environment?.systemLocale);
  const t = makeT(language);

  const [step, setStep] = useState<0 | 1 | 2 | 3>(0);
  const [installingCli, setInstallingCli] = useState(false);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [uninstallingNpmCli, setUninstallingNpmCli] = useState(false);
  const [cliInstallError, setCliInstallError] = useState<string | null>(null);
  const [startingDaemon, setStartingDaemon] = useState(false);
  const [daemonStartError, setDaemonStartError] = useState<string | null>(null);
  const [skillsStatus, setSkillsStatus] = useState<SkillsStatus | null>(null);
  const [installingSkills, setInstallingSkills] = useState(false);
  const [skillsInstallError, setSkillsInstallError] = useState<string | null>(null);

  // Poll only while wizard window is visible.
  useVisibilityInterval(() => void ctx.refresh({ force: true }), 4000, { runOnVisible: true });

  useEffect(() => {
    void tauri
      .skillsStatus()
      .then(setSkillsStatus)
      .catch(() => {});
  }, [step]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || takeoverOpen) return;
      // Do not dismiss the entire wizard when Escape closes an open Select/Dialog popup.
      if (document.querySelector('[role="listbox"], [role="dialog"]')) return;
      event.preventDefault();
      onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss, takeoverOpen]);

  async function handleInstallCli() {
    setInstallingCli(true);
    setCliInstallError(null);
    try {
      const res = await tauri.installCliShim(false);
      if (res.kind === 'takeoverConfirmationRequired') {
        setTakeoverOpen(true);
        return;
      }
      await ctx.refresh({ force: true });
    } catch (error) {
      setCliInstallError(formatError(error));
    } finally {
      setInstallingCli(false);
    }
  }

  async function handleUninstallNpmCli() {
    setUninstallingNpmCli(true);
    setCliInstallError(null);
    try {
      await tauri.uninstallNpmOpencli();
      await ctx.refresh({ force: true });
    } catch (error) {
      setCliInstallError(formatError(error));
    } finally {
      setUninstallingNpmCli(false);
    }
  }

  async function handleEnsureDaemon() {
    setStartingDaemon(true);
    setDaemonStartError(null);
    try {
      await tauri.ensureOpencliDaemon();
      await ctx.refresh({ force: true });
    } catch (error) {
      setDaemonStartError(formatError(error));
      await ctx.refresh({ force: false });
    } finally {
      setStartingDaemon(false);
    }
  }

  async function handleInstallExtension() {
    try {
      await tauri.openBridgeTarget('web-store');
    } catch (error) {
      toast.error(`${t('wizardInstallExtension')}: ${formatError(error)}`);
    }
  }

  async function handleOpenExtensions() {
    try {
      await tauri.openBridgeTarget('browser-extensions');
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  async function handleInstallSkills() {
    setInstallingSkills(true);
    setSkillsInstallError(null);
    try {
      const result = await tauri.installOpencliSkills('both');
      if (result.status === 'installed') {
        toast.success(result.message || t('opencliSkillsInstalled'));
        setSkillsStatus(await tauri.skillsStatus().catch(() => null));
      } else if (result.status === 'not_available') {
        setSkillsInstallError(t('opencliSkillsUnavailable'));
        toast.warning(t('opencliSkillsUnavailable'));
      } else {
        setSkillsInstallError(result.message);
        toast.error(result.message);
      }
    } catch (error) {
      setSkillsInstallError(formatError(error));
    } finally {
      setInstallingSkills(false);
    }
  }

  if (!ctx.loaded) {
    return (
      <div className="grid h-dvh w-screen place-items-center bg-background">
        <Spinner />
      </div>
    );
  }

  const current = ctx.status;
  const s = deriveReadiness(current, t);
  const npmCliDetected =
    current?.cli.activeKind === 'npm-global' || current?.cli.expectedKind === 'npm-global';
  const skillsInstalled = skillsStatus?.anyInstalled ?? false;
  const detectedBrowsers = current?.browserBridge.detectedBrowsers ?? [];
  const selectedBrowserValue = ctx.browserPrefs?.selectedBrowserId ?? 'auto';
  const totalSteps = 4;

  let body: React.ReactNode = null;
  let actions: React.ReactNode = null;

  switch (step) {
    case 0:
      body = (
        <div className="flex flex-col items-center text-center">
          <div className="mb-6">
            <AppMark size="xl" />
          </div>
          <h1 className="text-[26px] font-semibold tracking-[-0.03em] leading-[1.15] max-w-lg">
            {t('wizardWelcomeTitle')}
          </h1>
          <p className="mt-3 max-w-md text-[13.5px] leading-relaxed text-muted-foreground">
            {t('wizardWelcomeBody')}
          </p>
          {current?.runtime.opencliVersion && (
            <Badge variant="accent" className="mt-5 font-mono">
              {t('runtimeVersionLabel').replace('{version}', current.runtime.opencliVersion)}
            </Badge>
          )}
        </div>
      );
      actions = (
        <>
          <Button variant="ghost" onClick={onDismiss}>
            {t('wizardSkip')}
          </Button>
          <Button onClick={() => setStep(1)}>
            {t('wizardNext')}
            <ArrowRight />
          </Button>
        </>
      );
      break;

    case 1:
      body = (
        <>
          <div className="flex items-center gap-3">
            <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-primary">
              <Terminal className="size-5" />
            </span>
            <div>
              <h2 className="text-base font-semibold tracking-[-0.02em]">{t('wizardCliTitle')}</h2>
              {current?.runtime.opencliVersion && (
                <p className="text-xs font-mono text-muted-foreground">
                  OpenCLI v{current.runtime.opencliVersion}
                </p>
              )}
            </div>
          </div>

          <Card className="mt-4 divide-y divide-border/70">
            <CheckRow
              ok={s.cliClean}
              okText={t('wizardCliInstalled')}
              badText={t('wizardCliMissing')}
            />
            <CheckRow
              ok={s.runtimeReady}
              okText={t('wizardRuntimeReady')}
              badText={t('wizardRuntimeMissing')}
            />
          </Card>

          {npmCliDetected && (
            <Alert variant="warning" className="mt-4">
              <p>{t('wizardCliNpmDetected')}</p>
              <div className="mt-2.5 flex items-center justify-between gap-3">
                <code className="truncate rounded bg-background/80 px-2 py-0.5 font-mono text-[11.5px]">
                  {current?.cli.activePath ?? current?.cli.expectedPath}
                </code>
                <Button
                  size="xs"
                  variant="outline"
                  loading={uninstallingNpmCli}
                  disabled={installingCli}
                  onClick={() => void handleUninstallNpmCli()}
                >
                  {uninstallingNpmCli ? t('wizardCliNpmUninstalling') : t('wizardCliNpmUninstall')}
                </Button>
              </div>
            </Alert>
          )}

          {!s.cliClean && (
            <div className="mt-4 flex items-center justify-between gap-3">
              <LiveHint label={t('wizardLiveChecking')} />
              <Button
                size="sm"
                loading={installingCli}
                disabled={uninstallingNpmCli}
                onClick={() => void handleInstallCli()}
              >
                {installingCli ? t('installing') : t('installCli')}
              </Button>
            </div>
          )}

          {cliInstallError && (
            <Alert variant="danger" className="mt-3">
              {cliInstallError}
            </Alert>
          )}

          {!npmCliDetected && (
            <div className="mt-5 rounded-lg border border-border/75 bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground leading-relaxed">
              {t('wizardCliNpmHintLead')}{' '}
              <code className="rounded bg-card px-1.5 py-0.5 font-mono text-foreground border border-border/60">
                npm uninstall -g @jackwener/opencli
              </code>{' '}
              {t('wizardCliNpmHintTail')}
            </div>
          )}
        </>
      );
      actions = (
        <>
          <Button variant="ghost" onClick={() => setStep(0)}>
            <ArrowLeft />
            {t('wizardBack')}
          </Button>
          <Button onClick={() => setStep(2)}>
            {t('wizardNext')}
            <ArrowRight />
          </Button>
        </>
      );
      break;

    case 2:
      body = (
        <>
          <div className="flex items-center gap-3">
            <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-primary">
              <Sparkles className="size-5" />
            </span>
            <h2 className="text-base font-semibold tracking-[-0.02em]">{t('wizardSkillsTitle')}</h2>
          </div>
          <p className="mt-3 text-[13px] text-muted-foreground leading-relaxed">
            {t('wizardSkillsBody')}
          </p>
          <p className="mt-1.5 text-xs text-muted-foreground/85">{t('wizardSkillsOptional')}</p>

          <Card className="mt-4 divide-y divide-border/70">
            <CheckRow
              ok={skillsInstalled}
              okText={t('wizardSkillsInstalled')}
              badText={t('wizardSkillsMissing')}
            />
            {skillsStatus && skillsStatus.targets.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-xs text-muted-foreground">
                {skillsStatus.targets.map((target) => {
                  const totalManaged = target.installed.length + target.linked.length;
                  const hasConflict = target.unmanaged.length > 0;
                  return (
                    <Badge
                      key={target.target}
                      variant={hasConflict ? 'warning' : totalManaged > 0 ? 'success' : 'outline'}
                    >
                      {target.target === 'claude' ? t('skillsTargetClaude') : t('skillsTargetAgents')}
                      {' · '}
                      {hasConflict
                        ? t('skillsStatusConflict').replace('{count}', String(target.unmanaged.length))
                        : target.linked.length > 0 && target.installed.length === 0
                          ? t('skillsStatusLinked').replace('{count}', String(target.linked.length))
                          : totalManaged > 0
                            ? t('skillsStatusInstalled').replace('{count}', String(totalManaged))
                            : t('skillsStatusMissing').replace('{count}', String(target.missing.length))}
                    </Badge>
                  );
                })}
              </div>
            )}
          </Card>

          <div className="mt-4 flex items-center justify-between gap-3">
            <span className="text-xs font-mono text-muted-foreground">
              {t('skillsTargetClaude')} · {t('skillsTargetAgents')}
            </span>
            <Button size="sm" loading={installingSkills} onClick={() => void handleInstallSkills()}>
              {!installingSkills && <Sparkles />}
              {installingSkills ? t('installing') : t('wizardSkillsInstall')}
            </Button>
          </div>

          {skillsInstallError && (
            <Alert variant="danger" className="mt-3">
              {skillsInstallError}
            </Alert>
          )}
        </>
      );
      actions = (
        <>
          <Button variant="ghost" onClick={() => setStep(1)}>
            <ArrowLeft />
            {t('wizardBack')}
          </Button>
          <Button onClick={() => setStep(3)}>
            {skillsInstalled ? t('wizardNext') : t('wizardSkillsSkip')}
            <ArrowRight />
          </Button>
        </>
      );
      break;

    case 3: {
      const checks: { ok: boolean; okText: string; badText: string }[] = [];
      if (!s.browserReady) {
        checks.push({ ok: false, okText: t('wizardBridgeReady'), badText: t('wizardBridgeChrome') });
      }
      if (!s.daemonRunning) {
        checks.push({ ok: false, okText: t('wizardBridgeReady'), badText: t('wizardBridgeDaemon') });
      }
      if (!s.extensionReady) {
        checks.push({
          ok: false,
          okText: t('wizardBridgeReady'),
          badText: t('wizardBridgeExtension'),
        });
      }
      const bridgeOk = checks.length === 0;
      if (bridgeOk) {
        checks.push({ ok: true, okText: t('wizardBridgeReady'), badText: '' });
      }

      body = (
        <>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-primary">
                <Puzzle className="size-5" />
              </span>
              <h2 className="text-base font-semibold tracking-[-0.02em]">{t('wizardBridgeTitle')}</h2>
            </div>

            {detectedBrowsers.length > 0 && (
              <Select
                value={selectedBrowserValue}
                onValueChange={async (val) => {
                  try {
                    await ctx.updateBrowserPrefs({
                      selectedBrowserId: val === 'auto' || !val ? null : String(val),
                    });
                    toast.success(t('browserPreferenceSaved'));
                  } catch (error) {
                    toast.error(formatError(error));
                  }
                }}
              >
                <SelectTrigger className="min-w-[180px]" aria-label={t('browserSelectLabel')}>
                  <Globe className="size-3.5 text-muted-foreground mr-1.5 inline" />
                  <SelectValue placeholder={t('browserAuto')}>
                    {(val) =>
                      val === 'auto'
                        ? t('browserAuto')
                        : detectedBrowsers.find((b) => b.id === val)?.name ?? String(val)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t('browserAuto')}</SelectItem>
                  {detectedBrowsers.map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name} {b.version ? `(${b.version.split('.')[0]})` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <Card className="mt-4 divide-y divide-border/70">
            {checks.map((c, idx) => (
              <CheckRow key={idx} {...c} />
            ))}
          </Card>

          {!bridgeOk && (
            <>
              <LiveHint label={t('wizardLiveChecking')} />
              <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                {!s.daemonRunning && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={startingDaemon}
                    onClick={() => void handleEnsureDaemon()}
                  >
                    {!startingDaemon && <Play />}
                    {startingDaemon ? t('wizardStartingDaemon') : t('wizardStartDaemon')}
                  </Button>
                )}
                {!s.extensionReady && (
                  <>
                    <Button size="sm" variant="outline" onClick={() => void handleOpenExtensions()}>
                      <ExternalLink />
                      {t('openBrowserExtensions')}
                    </Button>
                    <Button size="sm" onClick={() => void handleInstallExtension()}>
                      <ExternalLink />
                      {t('wizardInstallExtension')}
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void ctx.refresh({ force: true })}
                >
                  <RefreshCw />
                  {t('wizardRefreshStatus')}
                </Button>
              </div>
              {daemonStartError && (
                <Alert variant="danger" className="mt-3">
                  {daemonStartError}
                </Alert>
              )}
            </>
          )}
        </>
      );
      actions = (
        <>
          <Button variant="ghost" onClick={() => setStep(2)}>
            <ArrowLeft />
            {t('wizardBack')}
          </Button>
          <Button onClick={onDismiss}>
            <Check />
            {t('wizardDone')}
          </Button>
        </>
      );
      break;
    }
  }

  return (
    <div className="flex h-dvh w-screen flex-col bg-background text-foreground">
      <WindowDragBar inFlow />
      <main className="grid min-h-0 flex-1 grid-rows-[auto_1fr_auto] gap-6 px-10 pt-3 pb-8">
        <header className="flex items-center gap-3">
          <AppMark size="md" />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold leading-tight">{t('wizardTitle')}</div>
            <div className="text-xs text-muted-foreground tabular">
              {t('wizardStep')} {step + 1}
              {t('wizardOf')}
              {totalSteps}
            </div>
          </div>

          {/* Instant EN / 中文 switcher during first-run setup (#2171) */}
          <Button
            size="xs"
            variant="outline"
            onClick={() => setLanguage(language === 'en' ? 'zh-CN' : 'en')}
            aria-label={t('language')}
          >
            <Languages className="size-3.5" />
            {language === 'en' ? '中文' : 'English'}
          </Button>

          <div className="flex items-center gap-1.5 ml-2" aria-hidden="true">
            {Array.from({ length: totalSteps }, (_, i) => (
              <span
                key={i}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  i === step
                    ? 'w-6 bg-primary'
                    : i < step
                      ? 'w-2 bg-primary/65'
                      : 'w-2 bg-border'
                }`}
              />
            ))}
          </div>
        </header>

        <section className="mx-auto w-full max-w-xl self-center">
          {ctx.statusError && (
            <Alert variant="danger" className="mb-4">
              {ctx.statusError}
            </Alert>
          )}
          {body}
        </section>

        <footer className="flex items-center justify-end gap-2.5">{actions}</footer>
      </main>

      <CliTakeoverDialog
        open={takeoverOpen}
        onOpenChange={setTakeoverOpen}
        status={current}
        busy={installingCli}
        setBusy={setInstallingCli}
        onCompleted={async () => {
          await ctx.refresh({ force: true });
        }}
        t={t}
      />
    </div>
  );
}
