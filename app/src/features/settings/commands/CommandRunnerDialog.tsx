import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Play, Square, Terminal } from 'lucide-react';
import { toast } from 'sonner';
import { SiteLogo } from '@/components/shared/site-logo';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useTauriListen } from '@/hooks/use-tauri-listen';
import {
  appendCommandOutput,
  buildCommandDraftFromValues,
  defaultCommandDraft,
  initialArgValues,
  isBoolArg,
  makeRunId,
  parseCommandDraft,
} from '@/lib/command-draft';
import type { TranslationKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { formatError, tauri } from '@/lib/tauri';
import {
  OPENCLI_COMMAND_DONE_EVENT,
  OPENCLI_COMMAND_OUTPUT_EVENT,
  type OpenCLICommandCatalogEntry,
  type OpenCLICommandDoneEvent,
  type OpenCLICommandOutputEvent,
} from '@/lib/types';

type T = (key: TranslationKey) => string;

const EMPTY_CHOICE_VALUE = '__empty__';

export function CommandRunnerDialog({
  entry,
  onClose,
  onExecuted,
  t,
}: {
  entry: OpenCLICommandCatalogEntry | null;
  onClose: () => void;
  onExecuted: (entry: OpenCLICommandCatalogEntry) => void;
  t: T;
}) {
  const [argValues, setArgValues] = useState<Record<string, string | boolean>>({});
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState('');
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState('');
  const [doneMeta, setDoneMeta] = useState<OpenCLICommandDoneEvent | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedOut, setCopiedOut] = useState(false);
  const activeRunIdRef = useRef<string | null>(null);
  const outputEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // Cancel any previous run if entry switches (e.g. via Cmd+K) before reset.
    if (activeRunIdRef.current) {
      const prevRunId = activeRunIdRef.current;
      activeRunIdRef.current = null;
      void tauri.opencliCommandCancel(prevRunId).catch(() => {});
    }
    if (!entry) return;
    const initVals = initialArgValues(entry);
    setArgValues(initVals);
    setDraft(
      entry.args && entry.args.length > 0
        ? buildCommandDraftFromValues(entry, initVals)
        : defaultCommandDraft(entry),
    );
    setDraftError('');
    setRunning(false);
    setOutput('');
    setDoneMeta(null);
  }, [entry]);

  useEffect(() => {
    return () => {
      if (activeRunIdRef.current) {
        const activeId = activeRunIdRef.current;
        activeRunIdRef.current = null;
        void tauri.opencliCommandCancel(activeId).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    outputEndRef.current?.scrollIntoView({ block: 'end' });
  }, [output]);

  useTauriListen<OpenCLICommandOutputEvent>(OPENCLI_COMMAND_OUTPUT_EVENT, (payload) => {
    if (!activeRunIdRef.current || payload.runId !== activeRunIdRef.current) return;
    setOutput((prev) => appendCommandOutput(prev, payload.chunk));
  });

  useTauriListen<OpenCLICommandDoneEvent>(OPENCLI_COMMAND_DONE_EVENT, (payload) => {
    if (!activeRunIdRef.current || payload.runId !== activeRunIdRef.current) return;
    activeRunIdRef.current = null;
    setRunning(false);
    setDoneMeta(payload);
  });

  function updateArg(name: string, value: string | boolean) {
    if (!entry) return;
    const next = { ...argValues, [name]: value };
    setArgValues(next);
    setDraft(buildCommandDraftFromValues(entry, next));
    setDraftError('');
  }

  async function handleRun() {
    if (!entry || running) return;
    let parsedArgs: string[];
    try {
      parsedArgs = parseCommandDraft(entry, draft, t);
    } catch (error) {
      setDraftError(formatError(error));
      return;
    }

    setDraftError('');
    setOutput('');
    setDoneMeta(null);
    const runId = makeRunId('cmd');
    activeRunIdRef.current = runId;
    setRunning(true);
    onExecuted(entry);

    try {
      await tauri.opencliCommandStart({
        site: entry.site,
        command: entry.name,
        args: parsedArgs,
        runId,
      });
      if (activeRunIdRef.current !== runId) {
        // Entry switched or dialog unmounted before start resolved: cancel orphan run.
        void tauri.opencliCommandCancel(runId).catch(() => {});
      }
    } catch (error) {
      if (activeRunIdRef.current !== runId) return;
      activeRunIdRef.current = null;
      setRunning(false);
      setDraftError(formatError(error));
    }
  }

  async function handleCancel() {
    const runId = activeRunIdRef.current;
    if (!runId) return;
    try {
      await tauri.opencliCommandCancel(runId);
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(draft);
      setCopiedCmd(true);
      toast.success(t('commandCopied'));
      window.setTimeout(() => setCopiedCmd(false), 1400);
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  async function copyOutput() {
    if (!output) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopiedOut(true);
      toast.success(t('commandOutputCopied'));
      window.setTimeout(() => setCopiedOut(false), 1400);
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  const originBadge =
    entry?.origin === 'user'
      ? t('commandOriginUser')
      : entry?.origin === 'override'
        ? t('commandOriginOverride')
        : entry?.origin === 'plugin'
          ? t('commandOriginPlugin')
          : null;

  return (
    <Dialog
      open={Boolean(entry)}
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <DialogContent
        className="w-[min(94vw,680px)] max-h-[88vh]"
        closeDisabled={running}
        closeLabel={t('commandClose')}
      >
        {entry && (
          <>
            <DialogHeader>
              <div className="flex items-center gap-2.5 flex-wrap">
                <SiteLogo site={entry.site} size="sm" />
                <DialogTitle className="font-mono text-[14.5px]">
                  opencli {entry.site} {entry.name}
                </DialogTitle>
                <Badge variant={entry.access === 'write' ? 'warning' : 'secondary'}>
                  {entry.access || 'read'}
                </Badge>
                {entry.browser && <Badge variant="outline">{t('commandBadgeBrowser')}</Badge>}
                {originBadge && <Badge variant="accent">{originBadge}</Badge>}
              </div>
              {entry.description && <DialogDescription>{entry.description}</DialogDescription>}
            </DialogHeader>

            <DialogBody className="space-y-4">
              {/* Structured parameters from catalog */}
              {entry.args && entry.args.length > 0 && (
                <div className="space-y-2.5 rounded-lg border border-border/80 bg-muted/30 p-3.5">
                  <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                    {t('commandParamsTitle')}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {entry.args.map((arg) => {
                      const val = argValues[arg.name];
                      if (isBoolArg(arg)) {
                        return (
                          <div
                            key={arg.name}
                            className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-card/60 px-3 py-2 sm:col-span-2"
                          >
                            <div className="min-w-0">
                              <div className="font-mono text-xs text-foreground">
                                --{arg.name}
                              </div>
                              {arg.help && (
                                <p className="text-[11px] text-muted-foreground">{arg.help}</p>
                              )}
                            </div>
                            <Switch
                              checked={Boolean(val)}
                              disabled={running}
                              onCheckedChange={(checked) => updateArg(arg.name, checked)}
                              aria-label={arg.name}
                            />
                          </div>
                        );
                      }

                      if (arg.choices && arg.choices.length > 0) {
                        const strVal = typeof val === 'string' && val ? val : EMPTY_CHOICE_VALUE;
                        return (
                          <div key={arg.name} className="space-y-1">
                            <Label className="font-mono text-xs">
                              {arg.positional ? arg.name : `--${arg.name}`}
                              {arg.required && <span className="ml-0.5 text-danger">*</span>}
                            </Label>
                            <Select
                              value={strVal}
                              disabled={running}
                              onValueChange={(next) =>
                                updateArg(
                                  arg.name,
                                  !next || next === EMPTY_CHOICE_VALUE ? '' : next,
                                )
                              }
                            >
                              <SelectTrigger className="w-full h-8 text-xs">
                                <SelectValue>
                                  {(selected: string | null) =>
                                    !selected || selected === EMPTY_CHOICE_VALUE
                                      ? '—'
                                      : selected
                                  }
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {!arg.required && (
                                  <SelectItem value={EMPTY_CHOICE_VALUE}>—</SelectItem>
                                )}
                                {arg.choices.map((choice) => (
                                  <SelectItem key={choice} value={choice}>
                                    {choice}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {arg.help && (
                              <p className="text-[11px] text-muted-foreground leading-snug">
                                {arg.help}
                              </p>
                            )}
                          </div>
                        );
                      }

                      return (
                        <div key={arg.name} className="space-y-1">
                          <Label className="font-mono text-xs">
                            {arg.positional ? arg.name : `--${arg.name}`}
                            {arg.required && <span className="ml-0.5 text-danger">*</span>}
                          </Label>
                          <Input
                            value={typeof val === 'string' ? val : ''}
                            disabled={running}
                            placeholder={
                              arg.default !== undefined && arg.default !== null
                                ? String(arg.default)
                                : arg.type || ''
                            }
                            onChange={(e) => updateArg(arg.name, e.target.value)}
                            className="h-8 text-xs font-mono"
                          />
                          {arg.help && (
                            <p className="text-[11px] text-muted-foreground leading-snug">
                              {arg.help}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Editable command draft */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label>{t('commandDraftLabel')}</Label>
                  <Button variant="ghost" size="xs" onClick={() => void copyDraft()}>
                    {copiedCmd ? <Check className="size-3" /> : <Copy className="size-3" />}
                    {t('commandCopy')}
                  </Button>
                </div>
                <Textarea
                  value={draft}
                  disabled={running}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setDraftError('');
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void handleRun();
                    }
                  }}
                  rows={2}
                  className="min-h-[60px] font-mono text-xs leading-relaxed"
                />
                {draftError && <Alert variant="danger">{draftError}</Alert>}
              </div>

              {/* Streaming terminal output */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal className="size-3.5 text-muted-foreground" />
                    <Label>{t('commandOutput')}</Label>
                    {doneMeta && (
                      <div className="flex items-center gap-1.5">
                        <Badge
                          variant={
                            doneMeta.canceled
                              ? 'secondary'
                              : doneMeta.timedOut || doneMeta.exitCode !== 0
                                ? 'danger'
                                : 'success'
                          }
                          className="tabular font-mono text-[10.5px]"
                        >
                          {doneMeta.canceled
                            ? t('commandCanceled')
                            : doneMeta.timedOut
                              ? t('commandTimedOut')
                              : `${t('commandExitCode')} ${doneMeta.exitCode}`}
                        </Badge>
                        <span className="text-[11px] text-muted-foreground font-mono tabular">
                          {doneMeta.durationMs}ms
                        </span>
                      </div>
                    )}
                  </div>
                  {output && (
                    <Button variant="ghost" size="xs" onClick={() => void copyOutput()}>
                      {copiedOut ? <Check className="size-3" /> : <Copy className="size-3" />}
                      {t('commandCopyOutput')}
                    </Button>
                  )}
                </div>
                <ScrollArea className="h-56 rounded-lg border border-border/80 bg-muted/40">
                  <pre
                    className={cn(
                      'p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground selectable',
                      running && 'oc-terminal-running',
                    )}
                  >
                    {output || (
                      <span className="text-muted-foreground">{t('commandIdleOutput')}</span>
                    )}
                  </pre>
                  <div ref={outputEndRef} />
                </ScrollArea>
              </div>
            </DialogBody>

            <DialogFooter>
              <Button variant="outline" size="sm" disabled={running} onClick={onClose}>
                {t('commandClose')}
              </Button>
              {running ? (
                <Button variant="destructive-soft" size="sm" onClick={() => void handleCancel()}>
                  <Square className="size-3 fill-current" />
                  {t('commandCancel')}
                </Button>
              ) : (
                <Button size="sm" onClick={() => void handleRun()}>
                  <Play className="size-3.5 fill-current" />
                  {t('commandRun')}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
