import type { OpenCLICommandArg, OpenCLICommandCatalogEntry } from './types';
import type { TranslationKey } from './i18n';

type T = (key: TranslationKey) => string;

export const COMMAND_OUTPUT_LIMIT = 60_000;
export const RECENT_COMMAND_LIMIT = 5;
const SHELL_CONTROL_TOKENS = new Set(['|', '||', '&', '&&', ';', '>', '>>', '<', '<<', '2>', '2>>']);

export function makeRunId(prefix: 'cmd' | 'web-md'): string {
  const random = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random.replace(/[^a-zA-Z0-9-]/g, '-')}`;
}

export function classifyAdapter(domain?: string): 'app' | 'site' {
  if (!domain) return 'site';
  return domain.includes('.') ? 'site' : 'app';
}

export function commandKey(entry: Pick<OpenCLICommandCatalogEntry, 'site' | 'name'>): string {
  return `${entry.site}/${entry.name}`;
}

export function defaultCommandDraft(entry: OpenCLICommandCatalogEntry): string {
  return entry.commandTemplate || `opencli ${entry.site} ${entry.name}`;
}

export function isBoolArg(arg: OpenCLICommandArg): boolean {
  return arg.type === 'bool' || arg.type === 'boolean';
}

export function quoteCommandToken(raw: string): string {
  if (raw.length > 0 && /^[a-zA-Z0-9._\-/:=@%+]+$/.test(raw)) {
    return raw;
  }
  return `"${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function parseDefaultBool(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return lower === 'true' || lower === '1';
  }
  return false;
}

export function initialArgValues(entry: OpenCLICommandCatalogEntry): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const arg of entry.args ?? []) {
    if (isBoolArg(arg)) {
      values[arg.name] = parseDefaultBool(arg.default);
    } else if (arg.default !== undefined && arg.default !== null) {
      values[arg.name] = String(arg.default);
    } else {
      values[arg.name] = '';
    }
  }
  return values;
}

export function buildCommandDraftFromValues(
  entry: OpenCLICommandCatalogEntry,
  values: Record<string, string | boolean>,
): string {
  const parts = ['opencli', entry.site, entry.name];
  const args = entry.args ?? [];
  // Emit positional arguments BEFORE option flags so a boolean flag cannot
  // accidentally consume a following positional token such as "true"/"false".
  for (const arg of args) {
    if (!arg.positional) continue;
    const val = values[arg.name];
    const str = typeof val === 'string' ? val.trim() : '';
    if (str) parts.push(quoteCommandToken(str));
    else if (arg.required) parts.push(`{${arg.name}}`);
  }
  for (const arg of args) {
    if (arg.positional) continue;
    const val = values[arg.name];
    if (isBoolArg(arg)) {
      const defaultBool = parseDefaultBool(arg.default);
      if (defaultBool) {
        // Explicit `--flag false` required to disable a default-true option.
        if (val === false) parts.push(`--${arg.name}`, 'false');
      } else if (val === true) {
        parts.push(`--${arg.name}`);
      }
    } else {
      const str = typeof val === 'string' ? val.trim() : '';
      if (str) {
        if (str.startsWith('-') && !/^-\d+(\.\d+)?$/.test(str)) {
          parts.push(`--${arg.name}=${quoteCommandToken(str)}`);
        } else {
          parts.push(`--${arg.name}`, quoteCommandToken(str));
        }
      } else if (arg.required) {
        parts.push(`--${arg.name}`, `{${arg.name}}`);
      }
    }
  }
  return parts.join(' ');
}

type ParsedToken = { value: string; quoted: boolean };

function tokenizeCommandDraftDetailed(input: string, t: T): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  let current = '';
  let hasToken = false;
  let wasQuoted = false;
  let quote: '"' | "'" | null = null;
  const trimmed = input.trim();

  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed[i];
    if (quote === "'") {
      // Single-quoted strings are fully literal (preserves Windows paths like 'C:\Users\...').
      if (char === "'") {
        quote = null;
      } else {
        current += char;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (char === '\\' && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) {
        current += trimmed[i + 1];
        i += 1;
        hasToken = true;
        continue;
      }
      if (char === '"') {
        quote = null;
      } else {
        current += char;
      }
      hasToken = true;
      continue;
    }
    if (char === '\\') {
      if (i + 1 >= trimmed.length) {
        throw new Error(t('commandDraftQuoteError'));
      }
      current += trimmed[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      wasQuoted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push({ value: current, quoted: wasQuoted });
        current = '';
        hasToken = false;
        wasQuoted = false;
      }
      continue;
    }
    current += char;
    hasToken = true;
  }

  if (quote) {
    throw new Error(t('commandDraftQuoteError'));
  }
  if (hasToken) tokens.push({ value: current, quoted: wasQuoted });
  return tokens;
}

export function tokenizeCommandDraft(input: string, t: T): string[] {
  return tokenizeCommandDraftDetailed(input, t).map((tok) => tok.value);
}

export function parseCommandDraft(
  entry: OpenCLICommandCatalogEntry,
  draft: string,
  t: T,
): string[] {
  const tokens = tokenizeCommandDraftDetailed(draft, t);
  if (
    tokens[0]?.value !== 'opencli' ||
    tokens[1]?.value !== entry.site ||
    tokens[2]?.value !== entry.name
  ) {
    throw new Error(t('commandDraftPrefixError'));
  }
  const args = tokens.slice(3);
  if (args.some(({ value, quoted }) => !quoted && /\{[^}\s]+\}/.test(value))) {
    throw new Error(t('commandDraftPlaceholderError'));
  }
  if (
    args.some(
      ({ value, quoted }) =>
        !quoted &&
        (SHELL_CONTROL_TOKENS.has(value) ||
          value.includes('|') ||
          value.includes('&&') ||
          value.includes('||') ||
          value.startsWith('>') ||
          value.startsWith('<')),
    )
  ) {
    throw new Error(t('commandDraftShellError'));
  }
  return args.map((tok) => tok.value);
}

export function appendCommandOutput(existing: string, chunk: string): string {
  const next = existing + chunk;
  return next.length > COMMAND_OUTPUT_LIMIT ? next.slice(-COMMAND_OUTPUT_LIMIT) : next;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0\u00A0MB';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit <= 1 ? 0 : 1;
  return `${value.toFixed(digits)}\u00A0${units[unit]}`;
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

export function filenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const seg = parsed.pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const base = seg || parsed.hostname.replace(/[^a-zA-Z0-9._-]+/g, '-');
    return `${base.replace(/\.md$/i, '') || 'article'}.md`;
  } catch {
    return 'article.md';
  }
}
