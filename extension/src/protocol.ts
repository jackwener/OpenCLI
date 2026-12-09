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
  | 'interact';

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
  chromeMethod?: string;
  chromeArgs?: unknown[];
  /** Browser session name for tab/page continuity. */
  session?: string;
  /** Runtime surface selecting owned container policy. */
  surface?: 'browser' | 'adapter';
  /** Adapter site session lifecycle. Persistent site sessions do not idle-expire. */
  siteSession?: 'ephemeral' | 'persistent';
  /** URL to navigate to (navigate action) */
  url?: string;
  /** Sub-operation for tabs or interact: list/new/close/select or click/hover/dblclick/resolve */
  op?: 'list' | 'new' | 'close' | 'select' | 'click' | 'hover' | 'dblclick' | 'resolve';
  /** Tab index for tabs select/close */
  index?: number;
  /** Cookie domain filter */
  domain?: string;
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
  /** URL substring filter pattern for network capture actions */
  pattern?: string;
  /** Download wait timeout in milliseconds */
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
  /** Structured locator for `interact` (Codex playwright_locator_* equivalent). */
  locator?: {
    css?: string;
    role?: string;
    name?: string;
    label?: string;
    text?: string;
    testid?: string;
  };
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
  errorCode?: string;
  /** Optional recovery hint for agent-facing CLI output */
  errorHint?: string;
  /** Page identity (targetId) — present only on page-scoped command responses */
  page?: string;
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

export const DAEMON_URL_STORAGE_KEY = 'opencli_daemon_url_v1';
export const DAEMON_TOKEN_STORAGE_KEY = 'opencli_daemon_token_v1';

export interface DaemonEndpoints {
  baseUrl: string;
  pingUrl: string;
  statusUrl: string;
  wsUrl: string;
  token?: string;
}

/**
 * Build daemon HTTP and WebSocket endpoints from optional user-configured URL
 * and bearer token, falling back to the default loopback daemon address.
 */
export function buildDaemonEndpoints(rawUrl?: string, rawToken?: string): DaemonEndpoints {
  const token = rawToken?.trim() || undefined;
  const trimmedUrl = rawUrl?.trim();
  const normalizedInput = !trimmedUrl
    ? `http://${DAEMON_HOST}:${DAEMON_PORT}`
    : (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmedUrl) ? trimmedUrl : `http://${trimmedUrl}`);

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    parsed = new URL(`http://${DAEMON_HOST}:${DAEMON_PORT}`);
  }

  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const httpProto = isSecure ? 'https:' : 'http:';
  const wsProto = isSecure ? 'wss:' : 'ws:';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${httpProto}//${parsed.host}${cleanPath}`;
  const wsBase = `${wsProto}//${parsed.host}${cleanPath}/ext`;
  const wsUrl = token ? `${wsBase}?token=${encodeURIComponent(token)}` : wsBase;

  return {
    baseUrl,
    pingUrl: `${baseUrl}/ping`,
    statusUrl: `${baseUrl}/status`,
    wsUrl,
    ...(token ? { token } : {}),
  };
}

/** Base reconnect delay for extension WebSocket (ms) */
export const WS_RECONNECT_BASE_DELAY = 2000;
/** Max reconnect delay (ms) — kept short since daemon is long-lived */
export const WS_RECONNECT_MAX_DELAY = 5000;
