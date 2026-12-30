/**
 * Unified browser error classification.
 *
 * All transient error detection lives here — daemon-client, pipeline executor,
 * and page retry logic all use this single system instead of maintaining
 * separate pattern lists.
 */

import { SessionBusyError } from '../errors.js';

export const SELECT_TAB = '`opencli browser tab select <page>`';
export const HIDDEN_PAGE_HINT = `For an inactive OpenCLI tab, run ${SELECT_TAB} in the same session. If already selected, check whether its window is minimized or covered.`;

/** Error category — determines which layer should retry. */
export type BrowserErrorKind =
  | 'extension-transient'   // daemon/extension hiccup — daemon-client retries
  | 'target-navigation'     // CDP target invalidated by SPA nav — page-level settle retry
  | 'non-retryable';        // permanent error — no retry

/** How the caller should handle the error. */
export interface RetryAdvice {
  /** Error category — callers use this to decide whether *they* should retry. */
  kind: BrowserErrorKind;
  /** Whether the error is transient and worth retrying. */
  retryable: boolean;
  /** Suggested delay before retry (ms). */
  delayMs: number;
}

/**
 * Extension/daemon transient patterns — service worker restarts, attach races,
 * tab closure, daemon hiccups. These warrant a longer retry delay (~1500ms)
 * because the extension needs time to recover.
 */
const EXTENSION_TRANSIENT_PATTERNS = [
  'Extension disconnected',
  'Extension not connected',
  'attach failed',
  'Detached while handling command',
  'Debugger is not attached to the tab',
  'no longer exists',
  'No tab with id',
  'CDP connection',
  'Daemon command failed',
  'No window with id',
] as const;

/**
 * CDP target navigation patterns — SPA client-side redirects can invalidate the
 * CDP target after chrome.tabs reports 'complete'. These warrant a shorter retry
 * delay (~200ms) because the new document is usually available quickly.
 */
const TARGET_NAVIGATION_PATTERNS = [
  'Inspected target navigated or closed',
] as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Error codes meaning the executor's outcome is genuinely unknown — never auto-retry. */
const UNKNOWN_OUTCOME_CODES = new Set(['command_result_unknown', 'command_lost', 'result_evicted', 'detached_mid_command', 'cdp_timeout', 'chrome_call_timeout', 'outcome_unknown']);

/**
 * True when a thrown error carries an unknown-outcome code — the browser-side
 * command may still be running even though the client gave up. Callers use this
 * to decide whether it is safe to release a persistent site-session lease: it is
 * not, because the still-running command keeps mutating the tab. Walks the cause
 * chain so a wrapped `BrowserCommandError` is still recognized.
 */
export function isUnknownOutcomeError(err: unknown): boolean {
  return findBrowserErrorCode(err, UNKNOWN_OUTCOME_CODES) !== undefined;
}

const PRESERVE_PAGE_CODES = new Set([
  ...UNKNOWN_OUTCOME_CODES, 'target_navigated', 'javascript_dialog_open', 'tab_discarded', 'attach_restricted',
  'bind_identity_mismatch', 'bound_tab_mismatch', 'bound_tab_gone', 'bound_tab_not_debuggable', 'stale_page',
]);

/** A pending decision or interrupted action needs the original page for verification. */
export function shouldPreservePage(err: unknown): boolean {
  return findBrowserErrorCode(err, PRESERVE_PAGE_CODES) !== undefined;
}

/** Optional probes may fail on older targets. An interrupted command must stop the action. */
export function recoverProbe(err: unknown): null {
  if (shouldPreservePage(err) || err instanceof SessionBusyError) throw err;
  return null;
}

// Return only a known lifetime signal, never transport diagnostics. An inner
// unknown outcome still owns the lease even if a wrapper mentions navigation.
export function pageLifetimeCode(err: unknown): string | undefined {
  return findBrowserErrorCode(err, UNKNOWN_OUTCOME_CODES) ?? findBrowserErrorCode(err, PRESERVE_PAGE_CODES);
}

function findBrowserErrorCode(err: unknown, codes: ReadonlySet<string>): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const { code, outcome } = current as { code?: unknown; outcome?: unknown };
    if (typeof code === 'string' && codes.has(code)) return code;
    if (outcome === 'unknown' && codes.has('outcome_unknown')) return 'outcome_unknown';
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Machine-readable error codes set by the extension at the failure site.
 * These are authoritative — the message-pattern tables below are only a
 * fallback for extensions that predate error codes.
 *
 * Mid-command detach, CDP and Chrome call timeouts are non-retryable:
 * the action may still have taken effect. Legacy message matching is only
 * advice for replay-safe callers, never permission to dispatch a write again.
 */
const ERROR_CODE_ADVICE: Record<string, RetryAdvice> = {
  attach_failed: { kind: 'extension-transient', retryable: true, delayMs: 1500 },
  tab_gone: { kind: 'extension-transient', retryable: true, delayMs: 1500 },
  target_navigated: { kind: 'target-navigation', retryable: true, delayMs: 200 },
};

/**
 * Classify a browser error and return retry advice.
 *
 * Single source of truth for "is this error transient?" across all layers.
 * Prefers the machine-readable `code` carried by BrowserCommandError; falls
 * back to message patterns for legacy extensions.
 */
export function classifyBrowserError(err: unknown): RetryAdvice {
  if (isUnknownOutcomeError(err)) return { kind: 'non-retryable', retryable: false, delayMs: 0 };
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code) {
    // Unknown machine codes fail closed. A page exception may itself mention
    // navigation or debugger errors, but its text is never retry authority.
    return Object.hasOwn(ERROR_CODE_ADVICE, code) ? ERROR_CODE_ADVICE[code]
      : { kind: 'non-retryable', retryable: false, delayMs: 0 };
  }

  const msg = errorMessage(err);

  // Extension/daemon transient errors — longer recovery time
  if (EXTENSION_TRANSIENT_PATTERNS.some(p => msg.includes(p))) {
    return { kind: 'extension-transient', retryable: true, delayMs: 1500 };
  }

  // CDP target navigation errors — shorter recovery time
  if (TARGET_NAVIGATION_PATTERNS.some(p => msg.includes(p))) {
    return { kind: 'target-navigation', retryable: true, delayMs: 200 };
  }

  // CDP protocol error with target/context invalidation (e.g., -32000 "target closed" or
  // -32000 "Cannot find default execution context" — both indicate the inspected target
  // went away and a fresh attach should recover).
  if (msg.includes('-32000') && /target|context/i.test(msg)) {
    return { kind: 'target-navigation', retryable: true, delayMs: 200 };
  }

  return { kind: 'non-retryable', retryable: false, delayMs: 0 };
}

/**
 * Check if an error is a transient browser error worth retrying.
 * Convenience wrapper around classifyBrowserError().
 */
export function isTransientBrowserError(err: unknown): boolean {
  return classifyBrowserError(err).retryable;
}
