import { useEffect, useRef, useState } from 'react';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Globe,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/empty-state';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useTauriListen } from '@/hooks/use-tauri-listen';
import { cn } from '@/lib/cn';
import { COMMAND_OUTPUT_LIMIT, filenameFromUrl, makeRunId } from '@/lib/command-draft';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import {
  WEB_MARKDOWN_DONE_EVENT,
  WEB_MARKDOWN_OUTPUT_EVENT,
  type WebMarkdownDoneEvent,
  type WebMarkdownOutputEvent,
} from '@/lib/types';

type T = (key: TranslationKey) => string;

const WEB_MARKDOWN_OUTPUT_LIMIT = 2_000_000;

const DOMPURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [
    'style',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'iframe',
    'object',
    'embed',
    'video',
    'audio',
    'source',
    'track',
    'picture',
  ],
  FORBID_ATTR: ['style'],
  ALLOW_DATA_ATTR: false,
};

function sanitizeMarkdownHtml(rawHtml: string, baseUrl: string): string {
  const clean = DOMPurify.sanitize(rawHtml, DOMPURIFY_CONFIG);
  // Enforce privacy & lazy loading on external images and neutralize live <a href>
  // attributes so middle-click, Cmd-click, drag, or context-menu "Open Link" can
  // never navigate the Settings WebView away from tauri://localhost.
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, 'text/html');
  for (const img of doc.querySelectorAll('img')) {
    img.setAttribute('referrerpolicy', 'no-referrer');
    img.setAttribute('loading', 'lazy');
  }
  for (const anchor of doc.querySelectorAll('a[href]')) {
    const rawHref = anchor.getAttribute('href')?.trim() ?? '';
    anchor.removeAttribute('href');
    if (rawHref.startsWith('#') && rawHref.length > 1) {
      anchor.setAttribute('data-opencli-anchor', rawHref.slice(1));
      anchor.setAttribute('role', 'link');
      anchor.setAttribute('tabindex', '0');
      continue;
    }
    try {
      const resolved = baseUrl ? new URL(rawHref, baseUrl) : new URL(rawHref);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        anchor.setAttribute('data-opencli-href', resolved.href);
        anchor.setAttribute('title', resolved.href);
        anchor.setAttribute('role', 'link');
        anchor.setAttribute('tabindex', '0');
      }
    } catch {
      // Drop malformed or non-http(s) links cleanly.
    }
  }
  return doc.body.innerHTML;
}

export function WebMarkdownPage({ t }: { t: T }) {
  const [url, setUrl] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [waitSec, setWaitSec] = useState('');
  const [waitFor, setWaitFor] = useState('');
  const [frames, setFrames] = useState(false);

  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState('');
  const [stderr, setStderr] = useState('');
  const [renderedHtml, setRenderedHtml] = useState('');
  const [viewTab, setViewTab] = useState<'preview' | 'raw'>('preview');
  const [doneMeta, setDoneMeta] = useState<WebMarkdownDoneEvent | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [copied, setCopied] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const lastConvertedUrlRef = useRef<string>('');
  const previewContainerRef = useRef<HTMLDivElement | null>(null);

  // Cancel any in-flight conversion when unmounting so Rust's 2-slot limit is never leaked.
  useEffect(() => {
    return () => {
      const activeRunId = activeRunIdRef.current;
      if (activeRunId) {
        activeRunIdRef.current = null;
        void tauri.webMarkdownCancel(activeRunId).catch(() => {});
      }
    };
  }, []);

  // Debounced Markdown -> sanitized HTML rendering so streaming chunks stay snappy.
  useEffect(() => {
    if (!output) {
      setRenderedHtml('');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        void (async () => {
          try {
            const raw = await marked.parse(output, { async: true });
            if (!cancelled) {
              setRenderedHtml(sanitizeMarkdownHtml(raw, lastConvertedUrlRef.current));
            }
          } catch {
            // Keep prior render on partial markdown chunk
          }
        })();
      },
      running ? 160 : 20,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [output, running]);

  useTauriListen<WebMarkdownOutputEvent>(WEB_MARKDOWN_OUTPUT_EVENT, (payload) => {
    if (!activeRunIdRef.current || payload.runId !== activeRunIdRef.current) return;
    if (payload.stream === 'stdout') {
      setOutput((prev) => {
        if (prev.length >= WEB_MARKDOWN_OUTPUT_LIMIT) return prev;
        const next = prev + payload.chunk;
        return next.length > WEB_MARKDOWN_OUTPUT_LIMIT
          ? next.slice(0, WEB_MARKDOWN_OUTPUT_LIMIT)
          : next;
      });
    } else {
      setStderr((prev) => {
        const next = prev + payload.chunk;
        return next.length > COMMAND_OUTPUT_LIMIT ? next.slice(-COMMAND_OUTPUT_LIMIT) : next;
      });
    }
  });

  useTauriListen<WebMarkdownDoneEvent>(WEB_MARKDOWN_DONE_EVENT, (payload) => {
    if (!activeRunIdRef.current || payload.runId !== activeRunIdRef.current) return;
    activeRunIdRef.current = null;
    setRunning(false);
    setDoneMeta(payload);
    if (payload.canceled) {
      toast.info(t('webMarkdownCanceled'));
    } else if (payload.timedOut) {
      setErrorMsg(t('webMarkdownTimedOut'));
    } else if (payload.exitCode !== 0) {
      setErrorMsg(t('webMarkdownFailed'));
    }
  });

  async function convert() {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      toast.warning(t('webMarkdownUrlInvalid'));
      return;
    }
    const normalizedUrl = trimmed.replace(/^https?:\/\//i, (match) => match.toLowerCase());
    let wait: number | undefined;
    if (waitSec.trim()) {
      const parsedWait = Number(waitSec.trim());
      if (!Number.isFinite(parsedWait) || parsedWait < 0) {
        setWaitSec('0');
        wait = 0;
      } else {
        wait = Math.min(60, Math.round(parsedWait));
        if (String(wait) !== waitSec.trim()) {
          setWaitSec(String(wait));
        }
      }
    }

    lastConvertedUrlRef.current = normalizedUrl;
    setOutput('');
    setStderr('');
    setRenderedHtml('');
    setErrorMsg('');
    setDoneMeta(null);

    const runId = makeRunId('web-md');
    activeRunIdRef.current = runId;
    setRunning(true);

    try {
      await tauri.webMarkdownConvert({
        runId,
        url: normalizedUrl,
        wait,
        waitFor: waitFor.trim() || undefined,
        frames: frames || undefined,
      });
      if (activeRunIdRef.current !== runId) {
        // Component unmounted or user started a newer run before start resolved.
        void tauri.webMarkdownCancel(runId).catch(() => {});
      }
    } catch (error) {
      if (activeRunIdRef.current !== runId) return;
      activeRunIdRef.current = null;
      setRunning(false);
      setErrorMsg(formatError(error));
    }
  }

  function handlePreviewLinkActivation(target: EventTarget | null) {
    const anchor = (target as HTMLElement | null)?.closest<HTMLElement>(
      'a[data-opencli-href], a[data-opencli-anchor]',
    );
    if (!anchor) return false;
    const anchorId = anchor.getAttribute('data-opencli-anchor');
    if (anchorId && previewContainerRef.current) {
      const dest = previewContainerRef.current.querySelector(
        `[id="${CSS.escape(anchorId)}"], a[name="${CSS.escape(anchorId)}"]`,
      );
      dest?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
    const href = anchor.getAttribute('data-opencli-href')?.trim() ?? '';
    if (/^https?:\/\//i.test(href)) {
      void tauri.openExternalUrl(href).catch((err) => toast.error(formatError(err)));
      return true;
    }
    return false;
  }

  async function cancel() {
    const runId = activeRunIdRef.current;
    if (!runId) return;
    try {
      await tauri.webMarkdownCancel(runId);
    } catch (error) {
      toast.error(formatError(error));
    }
  }

  async function copyMarkdown() {
    if (!output) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopied(true);
      toast.success(t('webMarkdownCopied'));
      window.setTimeout(() => setCopied(false), 1400);
    } catch (error) {
      toast.error(`${t('webMarkdownCopy')}: ${formatError(error)}`);
    }
  }

  async function downloadMarkdown() {
    if (!output) return;
    try {
      const path = await save({
        defaultPath: filenameFromUrl(url),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (!path) return;
      await writeTextFile(path, output);
      toast.success(t('webMarkdownDownloaded').replace('{path}', path));
    } catch (error) {
      toast.error(`${t('webMarkdownDownload')}: ${formatError(error)}`);
    }
  }

  return (
    <div className="space-y-5">
      <div className="oc-hero-surface rounded-xl border border-border/80 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
        <h1 className="text-[19px] font-semibold tracking-[-0.024em]">
          {t('capabilitiesWebMarkdown')}
        </h1>
        <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
          {t('heroCapabilitiesWebMarkdown')}
        </p>
      </div>

      {/* URL & options */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="space-y-1.5">
            <Label>{t('webMarkdownUrlLabel')}</Label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Globe className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                <Input
                  type="url"
                  value={url}
                  disabled={running}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={t('webMarkdownUrlPlaceholder')}
                  className="pl-8.5 font-mono text-xs"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void convert();
                  }}
                />
              </div>
              {running ? (
                <Button variant="destructive-soft" size="sm" onClick={() => void cancel()}>
                  <Square className="size-3 fill-current" />
                  {t('webMarkdownCancel')}
                </Button>
              ) : (
                <Button size="sm" disabled={!url.trim()} onClick={() => void convert()}>
                  {t('webMarkdownConvert')}
                </Button>
              )}
            </div>
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
              <ChevronRight
                className={cn(
                  'size-3.5 transition-transform duration-150',
                  advancedOpen && 'rotate-90',
                )}
              />
              <SlidersHorizontal className="size-3" />
              <span>{t('webMarkdownAdvanced')}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-3 grid gap-3 rounded-lg border border-border/75 bg-muted/35 p-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label>{t('webMarkdownWaitLabel')}</Label>
                  <Input
                    type="number"
                    min={0}
                    max={60}
                    step={1}
                    value={waitSec}
                    disabled={running}
                    onChange={(e) => setWaitSec(e.target.value)}
                    placeholder="0"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t('webMarkdownWaitForLabel')}</Label>
                  <Input
                    value={waitFor}
                    disabled={running}
                    onChange={(e) => setWaitFor(e.target.value)}
                    placeholder={t('webMarkdownWaitForPlaceholder')}
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-foreground sm:col-span-2 cursor-pointer">
                  <Checkbox
                    checked={frames}
                    disabled={running}
                    onCheckedChange={(checked) => setFrames(Boolean(checked))}
                  />
                  <span>{t('webMarkdownFramesLabel')}</span>
                </label>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>

      {(errorMsg || stderr.trim()) && (
        <Alert variant="danger">
          {errorMsg && <div className="font-medium">{errorMsg}</div>}
          {stderr.trim() && (
            <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground selectable">
              {stderr.trim()}
            </pre>
          )}
        </Alert>
      )}

      {/* Output viewer */}
      {running && !output ? (
        <Card className="flex items-center justify-center gap-2.5 py-12 text-xs text-muted-foreground">
          <Spinner size="sm" />
          <span>{t('webMarkdownWaitingChunk')}</span>
        </Card>
      ) : !output ? (
        <EmptyState
          icon={<FileText className="size-5" />}
          title={t('webMarkdownEmptyTitle')}
          description={t('webMarkdownEmptyBody')}
        />
      ) : (
        <Card className="overflow-hidden">
          <Tabs
            value={viewTab}
            onValueChange={(next) => {
              if (next === 'preview' || next === 'raw') setViewTab(next);
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-3.5 py-2.5 bg-muted/25">
              <div className="flex items-center gap-2">
                <TabsList>
                  <TabsTrigger value="preview">{t('webMarkdownPreviewTab')}</TabsTrigger>
                  <TabsTrigger value="raw">{t('webMarkdownRawTab')}</TabsTrigger>
                </TabsList>
                {running && <Spinner size="xs" />}
                {doneMeta && !running && (
                  <Badge variant="outline" className="font-mono tabular text-[10.5px]">
                    {doneMeta.durationMs}ms
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="outline" size="xs" onClick={() => void copyMarkdown()}>
                  {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                  {t('webMarkdownCopy')}
                </Button>
                <Button variant="outline" size="xs" onClick={() => void downloadMarkdown()}>
                  <Download className="size-3" />
                  {t('webMarkdownDownload')}
                </Button>
              </div>
            </div>

            <TabsContent value="preview">
              <ScrollArea className="h-[460px]">
                <div
                  ref={previewContainerRef}
                  className="oc-md-preview p-5 selectable"
                  onClick={(event) => {
                    if (handlePreviewLinkActivation(event.target)) {
                      event.preventDefault();
                    }
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1 && handlePreviewLinkActivation(event.target)) {
                      event.preventDefault();
                    }
                  }}
                  onKeyDown={(event) => {
                    if (
                      (event.key === 'Enter' || event.key === ' ') &&
                      handlePreviewLinkActivation(event.target)
                    ) {
                      event.preventDefault();
                    }
                  }}
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
              </ScrollArea>
            </TabsContent>

            <TabsContent value="raw">
              <ScrollArea className="h-[460px]">
                <pre className="p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground selectable">
                  {output}
                </pre>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </Card>
      )}
    </div>
  );
}
