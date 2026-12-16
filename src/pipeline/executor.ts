/**
 * Pipeline executor: runs YAML pipeline steps sequentially.
 */


import type { IPage } from '../types.js';
import { getStep, type StepHandler } from './registry.js';
import { log } from '../logger.js';
import { ConfigError } from '../errors.js';
import { isTransientBrowserError } from '../browser/errors.js';

export interface PipelineContext {
  args?: Record<string, unknown>;
  debug?: boolean;
  /** Max retries for passive wait and snapshot steps (default 2). */
  stepRetries?: number;
}

export async function executePipeline(
  page: IPage | null,
  pipeline: unknown[],
  ctx: PipelineContext = {},
): Promise<unknown> {
  const args = ctx.args ?? {};
  const debug = ctx.debug ?? false;
  let data: unknown = null;
  const total = pipeline.length;

  // The caller owns the page and its cleanup policy (including keepTab).
  for (let i = 0; i < pipeline.length; i++) {
    const step = pipeline[i];
    if (!step || typeof step !== 'object') continue;
    for (const [op, params] of Object.entries(step)) {
      if (debug) debugStepStart(i + 1, total, op, params);

      const handler = getStep(op);
      if (handler) {
        data = await executeStepWithRetry(handler, page, params, data, args, op, ctx.stepRetries);
      } else {
        throw new ConfigError(
          `Unknown pipeline step "${op}" at index ${i}.`,
          'Check the YAML pipeline step name or register the custom step before execution.',
        );
      }

      if (debug) debugStepResult(data);
    }
  }
  return data;
}

async function executeStepWithRetry(
  handler: StepHandler,
  page: IPage | null,
  params: unknown,
  data: unknown,
  args: Record<string, unknown>,
  op: string,
  configRetries?: number,
): Promise<unknown> {
  // A browser requirement says nothing about replay safety. The transport
  // already handles failures it can prove occurred before dispatch.
  const maxRetries = op === 'wait' || op === 'snapshot' ? configRetries ?? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await handler(page, params, data, args);
    } catch (err) {
      if (attempt >= maxRetries || !isTransientBrowserError(err)) throw err;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

function debugStepStart(stepNum: number, total: number, op: string, params: unknown): void {
  let preview = '';
  if (typeof params === 'string') {
    preview = params.length <= 80 ? ` → ${params}` : ` → ${params.slice(0, 77)}...`;
  } else if (params && typeof params === 'object' && !Array.isArray(params)) {
    preview = ` (${Object.keys(params).join(', ')})`;
  }
  log.step(stepNum, total, op, preview);
}

function debugStepResult(data: unknown): void {
  if (data === null || data === undefined) {
    log.stepResult('(no data)');
  } else if (Array.isArray(data)) {
    log.stepResult(`${data.length} items`);
  } else if (typeof data === 'object') {
    const keys = Object.keys(data).slice(0, 5);
    log.stepResult(`dict (${keys.join(', ')}${Object.keys(data).length > 5 ? '...' : ''})`);
  } else if (typeof data === 'string') {
    const p = data.slice(0, 60).replace(/\n/g, '\\n');
    log.stepResult(`"${p}${data.length > 60 ? '...' : ''}"`);
  } else {
    log.stepResult(`${typeof data}`);
  }
}
