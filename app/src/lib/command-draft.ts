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

export function initialArgValues(entry: OpenCLICommandCatalogEntry): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const arg of entry.args ?? []) {
    if (isBoolArg(arg)) {
      values[arg.name] = Boolean(arg.default);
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
  for (const arg of entry.args ?? []) {
    const val = values[arg.name];
    if (arg.positional) {
      const str = typeof val === 'string' ? val.trim() : '';
      if (str) parts.push(quoteCommandToken(str));
      else if (arg.required) parts.push(`{${arg.name}}`);
    } else if (isBoolArg(arg)) {
      if (val === true) parts.push(`--${arg.name}`);
    } else {
      const str = typeof val === 'string' ? val.trim() : '';
      if (str) {
        parts.push(`--${arg.name}`, quoteCommandToken(str));
      } else if (arg.required) {
        parts.push(`--${arg.name}`, `{${arg.name}}`);
      }
    }
  }
  return parts.join(' ');
}

export function tokenizeCommandDraft(input: string, t: T): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const char of input.trim()) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === '\\') {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (quote || escaping) {
    throw new Error(t('commandDraftQuoteError'));
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseCommandDraft(
  entry: OpenCLICommandCatalogEntry,
  draft: string,
  t: T,
): string[] {
  if (/\{[^}\s]+\}/.test(draft)) {
    throw new Error(t('commandDraftPlaceholderError'));
  }
  const tokens = tokenizeCommandDraft(draft, t);
  if (tokens[0] !== 'opencli' || tokens[1] !== entry.site || tokens[2] !== entry.name) {
    throw new Error(t('commandDraftPrefixError'));
  }
  const args = tokens.slice(3);
  if (
    args.some(
      (token) =>
        SHELL_CONTROL_TOKENS.has(token) ||
        token.includes('|') ||
        token.includes('&&') ||
        token.includes('||') ||
        token.startsWith('>') ||
        token.startsWith('<'),
    )
  ) {
    throw new Error(t('commandDraftShellError'));
  }
  return args;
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
