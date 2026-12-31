/**
 * opencli browser protocol — shared types between daemon, extension, and CLI.
 *
 * Page actions use leases; chrome-call/chrome-describe manage native browser resources.
 */

export type Action =
  | 'chrome-call'
  | 'chrome-describe'
  | 'exec'
  | 'navigate'
  | 'tabs'
  | 'cookies'
  | 'screenshot'
  | 'close-window'
  | 'close-owned-tab'
  | 'sessions'
  | 'set-file-input'
  | 'insert-text'
  | 'bind'
  | 'network-capture-start'
  | 'network-capture-read'
  | 'wait-download'
  | 'cdp'
  | 'frames'
  | 'interact'
  | 'console'
  | 'dialog'
  | 'finish';

export type TabsOp = 'list' | 'new' | 'new-fresh' | 'close' | 'select';

export type InteractOp =
  | 'click'
  | 'hover'
  | 'dblclick'
  | 'resolve'
  | 'focus'
  | 'fill'
  | 'type'
  | 'press'
  | 'check'
  | 'uncheck'
  | 'select-option'
  | 'wait';

export type WaitState = 'visible' | 'hidden' | 'attached' | 'detached';

export interface ProtocolLocator {
  css?: string;
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  testid?: string;
  placeholder?: string;
  alt?: string;
  title?: string;
  exact?: boolean;
  nth?: number;
  ref?: string;
  hasText?: string;
  hasNotText?: string;
  nameRegex?: { source: string; flags: string };
  textRegex?: { source: string; flags: string };
  chain?: Array<Record<string, unknown>>;
}

export interface PageMeta {
  url?: string;
  title?: string;
  dialog?: { type: string; open: true; message?: string } | null;
}

export interface Command {
  /** Unique request ID */
  id: string;
  /** Action type */
  action: Action;
  /** Keep in-flight network capture entries for a later completed read. */
  retainIncomplete?: boolean;
  /** Target page identity (targetId). Cross-layer contract with the daemon. */
  page?: string;
  /** JS code to evaluate in page context (exec action) */
  code?: string;
  /** Internal idempotent setup after a confirmed navigate. Never set for user scripts. */
  navigationSettle?: boolean;
  chromeMethod?: string;
  chromeArgs?: unknown[];
  /** Browser session name for tab/page continuity. */
  session?: string;
  /** Runtime surface selecting owned container policy. */
  surface?: 'browser' | 'adapter';
  /** Adapter site session lifecycle. Persistent site sessions do not idle-expire. */
  siteSession?: 'ephemeral' | 'persistent';
  /** URL to navigate to (navigate action), or of the one tab to bind (bind action) */
  url?: string;
  /** Sub-operation for tabs, interact, or console */
  op?: TabsOp | InteractOp;
  /** Tab index for tabs select/close */
  index?: number;
  /** Cookie domain filter */
  domain?: string;
  /** Expected adapter target domain/host for fail-closed host verification before page execution */
  expectedDomain?: string;
  /** Screenshot format: png (default) or jpeg */
  format?: 'png' | 'jpeg';
  /** JPEG quality (0-100), only for jpeg format */
  quality?: number;
  /** Whether to capture full page (not just viewport) */
  fullPage?: boolean;
  /** Override viewport width in CSS pixels for screenshot (0 / undefined = use current) */
  width?: number;
  /** Override viewport height in CSS pixels for screenshot (0 / undefined = use current; ignored when fullPage) */
  height?: number;
  /** Local file paths for set-file-input action */
  files?: string[];
  /** CSS selector for file input element (set-file-input action) */
  selector?: string;
  /** Raw text payload for insert-text action */
  text?: string;
  /** Single value payload for interact fill / type / select-option */
  value?: string;
  /** Multi-value payload for interact select-option */
  values?: string[];
  /** Key or chord name for interact press (e.g. 'Enter', 'Control+a') */
  key?: string;
  /** Inter-keystroke delay in ms for interact type */
  delayMs?: number;
  /** Target wait state for interact wait */
  state?: WaitState;
  /** Dialog sub-action for action: 'dialog' */
  dialogAction?: 'status' | 'accept' | 'dismiss';
  /** Optional prompt text when accepting a prompt() dialog */
  promptText?: string;
  /** Console message level filter for action: 'console' */
  level?: string;
  /** Session completion mode for action: 'finish' */
  finishMode?: 'close' | 'handoff';
  /** Page targetIds to keep via handoff when finishMode === 'close' */
  keepPages?: string[];
  /** Explicit Chrome tabId to bind without window focus */
  bindTabId?: number;
  /** Explicit URL or substring pattern to bind without window focus */
  bindUrl?: string;
  /** URL substring filter pattern for network capture actions */
  pattern?: string;
  /** Download / locator wait timeout in milliseconds */
  timeoutMs?: number;
  /** CDP method name for 'cdp' action (e.g. 'Accessibility.getFullAXTree') */
  cdpMethod?: string;
  /** CDP method params for 'cdp' action */
  cdpParams?: Record<string, unknown>;
  /** Window foreground/background policy for owned Browser Bridge containers. */
  windowMode?: 'foreground' | 'background';
  /** Custom idle timeout in seconds for this session. Overrides the default. */
  idleTimeout?: number;
  /** Frame index for cross-frame operations (0-based, from 'frames' action) */
  frameIndex?: number;
  /** Structured locator for `interact` (Playwright-aligned atomic locator). */
  locator?: ProtocolLocator;
  /** Browser profile/context REQUIRED by the CLI (--profile / env). Used by the daemon for strict routing. */
  contextId?: string;
  /**
   * Browser profile/context PREFERRED by the CLI (persisted config default).
   * Daemon-only routing hint: used when connected, otherwise the daemon falls
   * back to the only connected profile. The extension ignores this field.
   */
  preferredContextId?: string;
  /**
   * Daemon-side command timeout in seconds, set by the CLI transport. The
   * extension derives its CDP deadline from this so it fails just before the
   * daemon timer and its (more specific) error wins.
   * Kept alongside `deadlineAt` for older daemons; new code prefers deadlineAt.
   */
  timeout?: number;
  /**
   * Absolute command deadline (epoch ms), set by the CLI transport. All hops
   * run on the same machine, so every layer derives its remaining budget as
   * `deadlineAt - Date.now()` — queueing and service-worker wake latency are
   * absorbed instead of silently shrinking the innermost budget.
   */
  deadlineAt?: number;
}

export interface Result {
  /** Matching request ID */
  id: string;
  /** Whether the command succeeded */
  ok: boolean;
  /** Result data on success */
  data?: unknown;
  /** Error message on failure */
  error?: string;
  /** Stable machine-readable error code on failure */
  /** command_expired precedes dispatch. evaluation_failed denotes a page exception
   * whose message must never be interpreted as a transport retry signal. */
  errorCode?: string;
  /** Optional recovery hint for agent-facing CLI output */
  errorHint?: string;
  /** Page identity (targetId) — present only on page-scoped command responses */
  page?: string;
  /** Compact post-action page metadata on interact responses */
  pageMeta?: PageMeta;
}

/** Default daemon port */
export const DAEMON_PORT = 19825;
/**
 * Must equal DAEMON_HOST in src/constants.ts (the address the daemon binds).
 * Never `localhost`: IPv6-preferring hosts (notably Windows) resolve it to
 * ::1 first, so the ping and WebSocket can miss the daemon (#2690, #2762).
 */
export const DAEMON_HOST = '127.0.0.1';
export const DAEMON_WS_URL = `ws://${DAEMON_HOST}:${DAEMON_PORT}/ext`;
/** Lightweight health-check endpoint — probed before each WebSocket attempt. */
export const DAEMON_PING_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}/ping`;

/** Base reconnect delay for extension WebSocket (ms) */
export const WS_RECONNECT_BASE_DELAY = 2000;
/** Max reconnect delay (ms) — kept short since daemon is long-lived */
export const WS_RECONNECT_MAX_DELAY = 5000;

export class CommandFailure extends Error {
  constructor(readonly code: string, message: string, readonly hint?: string) {
    super(message);
    this.name = 'CommandFailure';
  }
}
