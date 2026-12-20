import { useState } from 'react';
import { toast } from 'sonner';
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
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/cn';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import type { AppStatus } from '@/lib/types';

type T = (key: TranslationKey) => string;

// Optional release-build feedback API endpoint. Open-source self-builds omit
// VITE_FEEDBACK_ENDPOINT and route feedback transparently to GitHub Issues.
const FEEDBACK_ENDPOINT_URL: string = (import.meta.env.VITE_FEEDBACK_ENDPOINT ?? '').trim();
const GITHUB_NEW_ISSUE_URL = 'https://github.com/jackwener/OpenCLI/issues/new';
const GITHUB_ISSUE_URL_MAX_BYTES = 4000;

function buildFeedbackEnvironment(status: AppStatus | null) {
  if (!status) return null;
  return {
    appVersion: status.appVersion,
    platform: status.environment.platform,
    cli: {
      installed: status.cli.installed,
      managed: status.cli.managed,
      activeKind: status.cli.activeKind,
    },
    runtime: {
      available: status.runtime.available,
      opencliVersion: status.runtime.opencliVersion,
      runtimeKind: status.runtime.runtimeKind,
    },
    browserBridge: {
      chromeDetected: status.browserBridge.chromeDetected,
      chromeVersion: status.browserBridge.chromeVersion,
      activeBrowserId: status.browserBridge.activeBrowserId,
      daemonRunning: status.browserBridge.daemonRunning,
      extensionConnected: status.browserBridge.extensionConnected,
      extensionVersion: status.browserBridge.extensionVersion,
      profilesConnected: status.browserBridge.profilesConnected,
    },
  };
}

export function FeedbackDialog({
  open,
  onOpenChange,
  status,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: AppStatus | null;
  t: T;
}) {
  const [title, setTitle] = useState('');
  const [contact, setContact] = useState('');
  const [body, setBody] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    const trimmedBody = body.trim();
    const trimmedTitle = title.trim();
    const trimmedContact = contact.trim();

    if (!trimmedBody) {
      toast.warning(t('feedbackBodyRequired'));
      return;
    }
    if (trimmedBody.length < 5) {
      toast.warning(t('feedbackMessageTooShort'));
      return;
    }
    if (trimmedBody.length > 3000) {
      toast.warning(t('feedbackMessageTooLong'));
      return;
    }
    if (trimmedTitle.length > 120) {
      toast.warning(t('feedbackTitleTooLong'));
      return;
    }
    if (trimmedContact.length > 160) {
      toast.warning(t('feedbackContactTooLong'));
      return;
    }

    setSubmitting(true);
    try {
      if (!FEEDBACK_ENDPOINT_URL) {
        const envBlock = status
          ? `\n\n---\n**Environment**\n- OpenCLIApp: v${status.appVersion} (${status.environment.platform})\n- Runtime: OpenCLI v${status.runtime.opencliVersion ?? 'unknown'}\n- Browser: ${status.browserBridge.activeBrowserName ?? 'none'} ${status.browserBridge.chromeVersion ?? ''}\n- Extension: ${status.browserBridge.extensionConnected ? `v${status.browserBridge.extensionVersion ?? 'connected'}` : 'not connected'}`
          : '';
        const issueTitle = trimmedTitle || '[OpenCLIApp] Feedback';
        const fullIssueBody = `${trimmedBody}${trimmedContact ? `\n\nContact: ${trimmedContact}` : ''}${envBlock}`;
        const fullParams = new URLSearchParams({
          title: issueTitle,
          body: fullIssueBody,
        });
        const fullUrl = `${GITHUB_NEW_ISSUE_URL}?${fullParams.toString()}`;
        if (fullUrl.length <= GITHUB_ISSUE_URL_MAX_BYTES) {
          await tauri.openExternalUrl(fullUrl);
          toast.success(t('openGithubIssues'));
        } else {
          // CJK or long feedback percent-encodes past safe OS/GitHub URL limits;
          // copy the full markdown body to clipboard and open a clean issue page.
          await navigator.clipboard.writeText(fullIssueBody).catch(() => {});
          const fallbackParams = new URLSearchParams({
            title: issueTitle,
            body: `<!-- Full feedback details were copied to your clipboard — paste here (Cmd/Ctrl+V) -->${envBlock}`,
          });
          await tauri.openExternalUrl(`${GITHUB_NEW_ISSUE_URL}?${fallbackParams.toString()}`);
          toast.info(t('feedbackBodyCopiedNotice'));
        }
        setTitle('');
        setContact('');
        setBody('');
        onOpenChange(false);
        return;
      }

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 15_000);
      let response: Response;
      try {
        response = await fetch(FEEDBACK_ENDPOINT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            title: trimmedTitle,
            message: trimmedBody,
            contact: trimmedContact,
            app: buildFeedbackEnvironment(status),
          }),
        });
      } finally {
        window.clearTimeout(timeoutId);
      }
      const result: { ok?: boolean; error?: string } = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true) {
        throw new Error(result.error || `HTTP ${response.status}`);
      }
      toast.success(t('feedbackIssueCreated'));
      setTitle('');
      setContact('');
      setBody('');
      onOpenChange(false);
    } catch (error) {
      if (!FEEDBACK_ENDPOINT_URL) {
        toast.error(formatError(error));
        return;
      }
      const code = error instanceof Error ? error.message : '';
      const labelKey: TranslationKey | null =
        code === 'message_too_short'
          ? 'feedbackMessageTooShort'
          : code === 'message_too_long'
            ? 'feedbackMessageTooLong'
            : code === 'title_too_long'
              ? 'feedbackTitleTooLong'
              : code === 'contact_too_long'
                ? 'feedbackContactTooLong'
                : code === 'rate_limited'
                  ? 'feedbackRateLimited'
                  : null;
      toast.error(t(labelKey ?? 'feedbackSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent closeDisabled={submitting}>
        <DialogHeader>
          <DialogTitle>{t('feedbackModalTitle')}</DialogTitle>
          <DialogDescription>
            {FEEDBACK_ENDPOINT_URL ? t('feedbackModalBody') : t('feedbackOpenGithubHint')}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3.5">
          <div className="space-y-1.5">
            <Label>{t('feedbackIssueTitleLabel')}</Label>
            <Input
              value={title}
              disabled={submitting}
              maxLength={120}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('feedbackIssueTitlePlaceholder')}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t('feedbackContactLabel')}</Label>
            <Input
              value={contact}
              disabled={submitting}
              maxLength={160}
              onChange={(e) => setContact(e.target.value)}
              placeholder={t('feedbackContactPlaceholder')}
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label>{t('feedbackIssueBodyLabel')}</Label>
              <span
                className={cn(
                  'text-[11px] font-mono tabular text-muted-foreground',
                  body.length >= 2400 && 'text-warning',
                )}
              >
                {body.length} / 3000
              </span>
            </div>
            <Textarea
              value={body}
              disabled={submitting}
              maxLength={3000}
              rows={5}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t('feedbackIssueBodyPlaceholder')}
            />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
            {t('feedbackCancel')}
          </Button>
          <Button
            size="sm"
            loading={submitting}
            disabled={!body.trim()}
            onClick={() => void submit()}
          >
            {t('feedbackIssueSubmit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
