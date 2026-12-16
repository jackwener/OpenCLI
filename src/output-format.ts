import { ArgumentError } from './errors.js';

export const OUTPUT_FORMATS = ['table', 'plain', 'json', 'jsonl', 'yaml', 'md', 'csv'] as const;
export type OutputFormat = typeof OUTPUT_FORMATS[number] | 'yml' | 'markdown';
export const OUTPUT_FORMAT_HELP = `Output format: ${OUTPUT_FORMATS.join(', ')}`;

/** Validate before command execution and retain the renderer's existing aliases. */
export function normalizeOutputFormat(value: string): string {
  const format = value === 'yml' ? 'yaml' : value === 'markdown' ? 'md' : value;
  if (!(OUTPUT_FORMATS as readonly string[]).includes(format)) {
    throw new ArgumentError(`--format must be one of: ${OUTPUT_FORMATS.join(', ')}. Received: ${JSON.stringify(value)}`);
  }
  return format;
}
