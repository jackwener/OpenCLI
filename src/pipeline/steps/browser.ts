/**
 * Pipeline step: navigate, click, type, fill, wait, press, snapshot, evaluate.
 * Browser interaction primitives.
 */

import { normalizeRefId, parseTargetInput } from '../../browser/target-syntax.js';
import { evaluateOnce } from '../../browser/utils.js';
import type { IPage } from '../../types.js';
import { isRecord } from '../../utils.js';
import { render } from '../template.js';

export function normalizePipelineTarget(raw: unknown): string {
  const str = String(raw ?? '').trim();
  const norm = normalizeRefId(str);
  if (norm) {
    return norm.source === 'ax' ? `ax${norm.ref}` : norm.ref;
  }
  const parsed = parseTargetInput(str);
  if (parsed.kind === 'locator') {
    return str;
  }
  return str.replace(/^@/, '');
}

export async function stepNavigate(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (isRecord(params) && 'url' in params) {
    const url = String(render(params.url, { args, data }));
    await page!.goto(url, { waitUntil: params.waitUntil as 'load' | 'none' | undefined, settleMs: typeof params.settleMs === 'number' ? params.settleMs : undefined });
  } else {
    const url = render(params, { args, data });
    await page!.goto(String(url));
  }
  return data;
}

export async function stepClick(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  await page!.click(normalizePipelineTarget(render(params, { args, data })));
  return data;
}

export async function stepType(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (isRecord(params)) {
    const ref = normalizePipelineTarget(render(params.ref ?? '', { args, data }));
    const text = String(render(params.text ?? '', { args, data }));
    await page!.typeText(ref, text);
    if (params.submit) await page!.pressKey('Enter');
  }
  return data;
}

export async function stepFill(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (isRecord(params)) {
    const ref = normalizePipelineTarget(render(params.ref ?? '', { args, data }));
    const text = String(render(params.text ?? '', { args, data }));
    await page!.fillText(ref, text);
    if (params.submit) await page!.pressKey('Enter');
  }
  return data;
}

export async function stepWait(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  if (typeof params === 'number') await page!.wait(params);
  else if (isRecord(params)) {
    if ('selector' in params && params.selector !== undefined) {
      await page!.wait({
        selector: normalizePipelineTarget(render(params.selector, { args, data })),
        timeout: typeof params.timeout === 'number' ? params.timeout : undefined,
        ...(typeof params.state === 'string'
          ? { state: params.state as 'visible' | 'hidden' | 'attached' | 'detached' }
          : {}),
      });
    } else if ('text' in params) {
      await page!.wait({
        text: String(render(params.text, { args, data })),
        timeout: typeof params.timeout === 'number' ? params.timeout : undefined,
      });
    } else if ('time' in params) await page!.wait(Number(params.time));
  } else if (typeof params === 'string') await page!.wait(Number(render(params, { args, data })));
  return data;
}

export async function stepPress(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  await page!.pressKey(String(render(params, { args, data })));
  return data;
}

export async function stepSnapshot(page: IPage | null, params: unknown, _data: unknown, _args: Record<string, unknown>): Promise<unknown> {
  const opts = isRecord(params) ? params : {};
  return page!.snapshot({
    interactive: typeof opts.interactive === 'boolean' ? opts.interactive : false,
    compact: typeof opts.compact === 'boolean' ? opts.compact : false,
    maxDepth: typeof opts.max_depth === 'number' ? opts.max_depth : undefined,
    raw: typeof opts.raw === 'boolean' ? opts.raw : false,
  });
}

export async function stepEvaluate(page: IPage | null, params: unknown, data: unknown, args: Record<string, unknown>): Promise<unknown> {
  const js = String(render(params, { args, data }));
  let result: unknown = await evaluateOnce(page!, js);
  // Browser may return JSON as a string — auto-parse it
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try { result = JSON.parse(trimmed); } catch {}
    }
  }
  return result;
}
