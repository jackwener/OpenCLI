/**
 * Output formatting: table, JSON, JSON Lines, Markdown, CSV, YAML.
 */

import { emitResult } from './command-output.js';
import Table from 'cli-table3';
import yaml from 'js-yaml';
import { normalizeOutputFormat } from './output-format.js';

export interface RenderOptions {
  fmt?: string;
  /** True when the user explicitly passed -f on the command line */
  fmtExplicit?: boolean;
  columns?: string[];
  title?: string;
  elapsed?: number;
  source?: string;
  footerExtra?: string;
}

type Row = Record<string, unknown>;

function normalizeRows(data: unknown): Row[] {
  return (Array.isArray(data) ? data : [data]).map(value =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Row : { value });
}

function tabular(data: unknown, { columns }: RenderOptions) {
  const rows = normalizeRows(data);
  // A command may return an envelope instead of its usual list (e.g. --coverage).
  // Keep projections on lists and matching detail objects, even when cells are null.
  if (columns?.length && (Array.isArray(data) || columns.some(key => Object.hasOwn(rows[0], key)))) {
    return { rows, columns };
  }
  return { rows, columns: [...new Set(rows.flatMap(row => Object.keys(row)))] };
}

function cellText(value: unknown): string {
  if (value == null) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function render(data: unknown, opts: RenderOptions = {}): void {
  const fmt = normalizeOutputFormat(opts.fmt ?? 'json');
  if (fmt === 'json') { emitResult(data); return; }
  switch (fmt) {
    case 'jsonl': renderJsonLines(data); break;
    case 'plain': renderPlain(data); break;
    case 'md': renderMarkdown(data, opts); break;
    case 'csv': renderCsv(data, opts); break;
    case 'yaml': renderYaml(data); break;
    default: renderTable(data, opts); break;
  }
}

function renderJsonLines(data: unknown): void {
  if (data == null) return;
  for (const row of Array.isArray(data) ? data : [data]) {
    console.log(JSON.stringify(row) ?? 'null');
  }
}

function renderTable(data: unknown, opts: RenderOptions): void {
  const { rows, columns } = tabular(data, opts);
  if (!rows.length) { console.log('(no data)'); return; }

  const header = columns.map(c => capitalize(c));
  const table = new Table({
    head: [...header],
    style: { head: [], border: [] },
    wordWrap: true,
    wrapOnWordBoundary: true,
  });

  for (const row of rows) {
    table.push(columns.map(c => cellText(row[c])));
  }

  console.log();
  if (opts.title) console.log(`  ${opts.title}`);
  console.log(table.toString());
  const footer: string[] = [];
  footer.push(`${rows.length} items`);
  if (opts.elapsed !== undefined) footer.push(`${opts.elapsed.toFixed(1)}s`);
  if (opts.source) footer.push(opts.source);
  if (opts.footerExtra) footer.push(opts.footerExtra);
  console.log(footer.join(' · '));
}

// Single-field chat payloads keep their line breaks in both human-readable formats.
const SINGLE_PAYLOAD_KEYS = new Set(['response', 'content', 'markdown', 'text', 'value']);

function printSinglePayload(rows: Record<string, unknown>[]): boolean {
  if (rows.length !== 1) return false;
  const entries = Object.entries(rows[0]);
  if (entries.length !== 1) return false;
  const [[key, value]] = entries;
  if (!SINGLE_PAYLOAD_KEYS.has(key)) return false;
  console.log(cellText(value));
  return true;
}

function renderPlain(data: unknown): void {
  const rows = normalizeRows(data);
  if (printSinglePayload(rows)) return;

  rows.forEach((row, index) => {
    for (const [key, value] of Object.entries(row)) {
      const text = cellText(value);
      if (text) console.log(`${key}: ${text}`);
    }
    if (index < rows.length - 1) console.log('');
  });
}

function markdownCell(value: unknown): string {
  return cellText(value).replace(/\|/g, '\\|')
    // Any embedded line break would split the physical table row.
    .replace(/\r\n?|\n/g, '<br>');
}

function renderMarkdown(data: unknown, opts: RenderOptions): void {
  const { rows, columns } = tabular(data, opts);
  if (!rows.length || printSinglePayload(rows)) return;
  console.log('| ' + columns.map(markdownCell).join(' | ') + ' |');
  console.log('| ' + columns.map(() => '---').join(' | ') + ' |');
  for (const row of rows) {
    console.log('| ' + columns.map(c => markdownCell(row[c])).join(' | ') + ' |');
  }
}

function csvCell(value: unknown): string {
  let text = cellText(value);
  // Scraped page content is untrusted: a cell starting with =, +, - or a
  // function-like @ is executed as a formula when the CSV is opened in a
  // spreadsheet (CSV injection). Neutralize with a leading apostrophe,
  // which spreadsheet apps render as a text marker. Plain numbers and
  // @handles are data, not formulas, and stay untouched.
  const trimmed = text.replace(/^\s+/, '');
  const plainNumber = /^[+-]?(\d+\.?\d*|\.\d+)%?$/.test(trimmed);
  if (!plainNumber && (/^[=+-]/.test(trimmed) || /^@[A-Za-z_][\w.]*\(/.test(trimmed))) {
    text = `'${text}`;
  }
  return text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')
    ? `"${text.replace(/"/g, '""')}"` : text;
}

function renderCsv(data: unknown, opts: RenderOptions): void {
  const { rows, columns } = tabular(data, opts);
  if (!rows.length) return;
  console.log(columns.map(csvCell).join(','));
  for (const row of rows) {
    console.log(columns.map(c => csvCell(row[c])).join(','));
  }
}

function renderYaml(data: unknown): void {
  console.log(yaml.dump(data, { sortKeys: false, lineWidth: 120, noRefs: true }));
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
