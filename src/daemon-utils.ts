import { CHROME_EXTENSION_ID_RE } from './constants.js';

export const COMMAND_RESULT_UNKNOWN_CODE = 'command_result_unknown';

export const COMMAND_RESULT_UNKNOWN_HINT =
  'Inspect the browser/session state before retrying. Do not blindly retry write commands such as navigate, click, type, or eval.';

export const PROFILE_DISCONNECTED_HINT =
  'Open that Chrome profile and make sure the OpenCLI extension is enabled, or choose another profile with opencli profile use <name>.';

export type DaemonFailureContract = {
  message: string;
  errorCode: string;
  errorHint: string;
  status: number;
  countAsCommandResultUnknown: boolean;
};

export function commandResultUnknownMessage(action: string): string {
  return `Browser connection dropped after the ${action} command was dispatched; it may have completed.`;
}

export function buildExtensionDisconnectFailure(input: {
  contextId: string;
  action: string;
  dispatched: boolean;
}): DaemonFailureContract {
  if (input.dispatched) {
    return {
      message: commandResultUnknownMessage(input.action),
      errorCode: COMMAND_RESULT_UNKNOWN_CODE,
      errorHint: COMMAND_RESULT_UNKNOWN_HINT,
      status: 503,
      countAsCommandResultUnknown: true,
    };
  }
  return buildCommandDispatchFailure(input.contextId);
}

export type ProfileRouteInput = {
  /** Hard requirement (--profile / OPENCLI_PROFILE) — never falls back. */
  requestedContextId?: string;
  /** Soft preference (config defaultContextId) — arbitrated against live state. */
  preferredContextId?: string;
  /** contextIds of currently connected extension profiles. */
  connectedContextIds: string[];
};

export type ProfileRouteResult =
  | { ok: true; contextId: string; /** set when a stale preference was overridden by the only live profile */ fallbackFrom?: string }
  | { ok: false; errorCode: 'profile_disconnected' | 'profile_required' | 'extension_not_connected'; error: string; errorHint?: string };

/**
 * Decide which extension profile serves a command. The arbiter lives with the
 * daemon because the daemon is the only component that knows live connections:
 * a REQUIREMENT fails loud when offline, a PREFERENCE falls back to the only
 * connected profile — which keeps the documented promise "with only one
 * connected profile, OpenCLI uses it automatically" true even when a persisted
 * default outlives the extension instance it names.
 */
export function resolveProfileRoute(input: ProfileRouteInput): ProfileRouteResult {
  const requested = input.requestedContextId?.trim() || undefined;
  const preferred = input.preferredContextId?.trim() || undefined;
  const connected = input.connectedContextIds;

  if (requested) {
    if (connected.includes(requested)) return { ok: true, contextId: requested };
    return {
      ok: false,
      errorCode: 'profile_disconnected',
      error: `Browser profile "${requested}" is not connected.`,
      errorHint: PROFILE_DISCONNECTED_HINT,
    };
  }

  if (preferred && connected.includes(preferred)) return { ok: true, contextId: preferred };

  if (connected.length === 1) {
    return { ok: true, contextId: connected[0], ...(preferred ? { fallbackFrom: preferred } : {}) };
  }

  if (connected.length > 1) {
    return {
      ok: false,
      errorCode: 'profile_required',
      error: preferred
        ? `Default browser profile "${preferred}" is not connected and multiple profiles are available; choose one with --profile.`
        : 'Multiple Browser Bridge profiles are connected; choose one with --profile.',
      errorHint: preferred
        ? 'Run opencli profile list, then update the stale default with opencli profile use <name> or pass --profile <name>.'
        : 'Run opencli profile list, then use opencli --profile <name> ... or opencli profile use <name>.',
    };
  }

  return {
    ok: false,
    errorCode: 'extension_not_connected',
    error: 'Extension not connected. Please install the opencli Browser Bridge extension.',
  };
}

export function buildCommandTimeoutFailure(action: string, timeoutMs: number): DaemonFailureContract {
  return {
    message: `Browser ${action} command timed out after ${Math.round(timeoutMs / 1000)}s; it may still complete in the browser.`,
    errorCode: COMMAND_RESULT_UNKNOWN_CODE,
    errorHint: COMMAND_RESULT_UNKNOWN_HINT,
    status: 408,
    countAsCommandResultUnknown: true,
  };
}

export function buildCommandDispatchFailure(contextId: string): DaemonFailureContract {
  return {
    message: `Browser profile "${contextId}" disconnected before command dispatch`,
    errorCode: 'profile_disconnected',
    errorHint: PROFILE_DISCONNECTED_HINT,
    status: 503,
    countAsCommandResultUnknown: false,
  };
}

export interface ParsedExtensionOrigin {
  origin: string;
  extensionId: string;
}

const CHROME_EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';

/**
 * Parse and strictly validate a Chromium extension Origin header
 * (`chrome-extension://<32 lowercase a-p chars>`). Returns null for missing,
 * non-extension, or malformed origins.
 */
export function parseChromeExtensionOrigin(origin?: string): ParsedExtensionOrigin | null {
  if (typeof origin !== 'string') return null;
  if (!origin.startsWith(CHROME_EXTENSION_ORIGIN_PREFIX)) return null;
  const extensionId = origin.slice(CHROME_EXTENSION_ORIGIN_PREFIX.length);
  if (!CHROME_EXTENSION_ID_RE.test(extensionId)) return null;
  return { origin, extensionId };
}

/**
 * Check whether an Origin header belongs to an allowed Chromium extension.
 * When `allowedExtensionIds` is omitted or empty, any syntactically valid
 * Chromium extension origin is accepted (preserving unpacked local builds).
 */
export function isAllowedExtensionOrigin(
  origin?: string,
  allowedExtensionIds?: ReadonlySet<string>,
): boolean {
  const parsed = parseChromeExtensionOrigin(origin);
  if (!parsed) return false;
  if (allowedExtensionIds && allowedExtensionIds.size > 0) {
    return allowedExtensionIds.has(parsed.extensionId);
  }
  return true;
}

export function getResponseCorsHeaders(
  pathname: string,
  origin?: string,
  allowedExtensionIds?: ReadonlySet<string>,
): Record<string, string> | undefined {
  if (pathname !== '/ping') return undefined;
  if (!isAllowedExtensionOrigin(origin, allowedExtensionIds)) return undefined;
  return {
    'Access-Control-Allow-Origin': origin!,
    Vary: 'Origin',
  };
}

export const DAEMON_BUSY_CODE = 'daemon_busy';
export const DAEMON_DRAINING_CODE = 'daemon_draining';

export type DaemonOccupant =
  | {
      kind: 'pending';
      id: string;
      contextId: string;
      action: string;
      command?: string;
      runId?: string;
      pid: number | null;
      ageMs: number;
    }
  | {
      kind: 'lease';
      key: string;
      contextId: string;
      command: string;
      runId: string;
      pid: number | null;
      ageMs: number;
    }
  | {
      kind: 'slot';
      key: string;
      contextId: string;
      slot: number;
      runId: string | null;
      pid: number | null;
      waiting: number;
    };

export function isDaemonStatusBusy(status: {
  pending?: number;
  sessionLeases?: unknown[];
  siteSlots?: Array<{ runId?: string | null; waiting?: number }>;
} | null | undefined): boolean {
  if (!status) return false;
  return (
    (typeof status.pending === 'number' && status.pending > 0) ||
    (Array.isArray(status.sessionLeases) && status.sessionLeases.length > 0) ||
    (Array.isArray(status.siteSlots) && status.siteSlots.some((s) => Boolean(s?.runId) || (typeof s?.waiting === 'number' && s.waiting > 0)))
  );
}

export function formatDaemonOccupantsSummary(occupants: DaemonOccupant[]): string {
  return occupants
    .map((o) => {
      const pidLabel = o.pid !== null ? `, pid=${o.pid}` : '';
      if (o.kind === 'pending') {
        const label = o.command && o.command !== o.action ? `${o.command} (${o.action})` : o.action;
        return `pending ${label} [profile=${o.contextId}${pidLabel}, ${Math.max(0, Math.round(o.ageMs / 1000))}s]`;
      }
      if (o.kind === 'lease') {
        return `lease ${o.command} [profile=${o.contextId}${pidLabel}, ${Math.max(0, Math.round(o.ageMs / 1000))}s]`;
      }
      const waitLabel = o.waiting > 0 ? `, waiting=${o.waiting}` : '';
      return `slot ${o.key}#${o.slot} [profile=${o.contextId}${pidLabel}${waitLabel}]`;
    })
    .join('; ');
}

export function buildDaemonBusyFailure(occupants: DaemonOccupant[]): {
  status: number;
  errorCode: string;
  error: string;
  errorHint: string;
  occupants: DaemonOccupant[];
} {
  const summary = formatDaemonOccupantsSummary(occupants);
  return {
    status: 409,
    errorCode: DAEMON_BUSY_CODE,
    error: `Daemon has active commands in progress and refused shutdown: ${summary}`,
    errorHint: 'Wait for active commands to finish, rerun with --wait <seconds>, or pass --force to interrupt them.',
    occupants,
  };
}
