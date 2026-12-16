/**
 * Pipeline step: intercept — declarative XHR interception.
 */

import { ConfigError, EmptyResultError } from '../../errors.js';
import { stepSelect } from './transform.js';
import { evaluateOnce } from '../../browser/utils.js';
import type { IPage } from '../../types.js';
import { render, normalizeEvaluateSource } from '../template.js';

interface InterceptParams {
  trigger?: string;
  capture?: string;
  timeout?: number;
  select?: string;
}

export async function stepIntercept(
  page: IPage | null,
  params: unknown,
  data: unknown,
  args: Record<string, unknown>,
): Promise<unknown> {
  const cfg = params as InterceptParams | null;
  if (!page || typeof cfg?.capture !== 'string' || !cfg.capture.trim()) {
    throw new ConfigError('intercept requires a page and a non-empty capture pattern.');
  }
  const trigger = cfg.trigger ?? '';
  if (typeof trigger !== 'string' || (trigger && !/^(?:scroll$|(?:click|evaluate):\s*\S)/.test(trigger))) {
    throw new ConfigError(
      'intercept only observes requests in the current document.',
      'Navigate first, then use click, scroll or evaluate in that document. Read already rendered data directly.',
    );
  }
  const timeout = cfg.timeout ?? 8;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new ConfigError('intercept timeout must be a positive number of seconds.');
  }

  await page.installInterceptor(cfg.capture);
  if (trigger.startsWith('evaluate:')) {
    const js = trigger.slice('evaluate:'.length);
    await evaluateOnce(page, normalizeEvaluateSource(render(js, { args, data }) as string));
  } else if (trigger.startsWith('click:')) {
    const ref = render(trigger.slice('click:'.length), { args, data });
    await page.click(String(ref).replace(/^@/, ''));
  } else if (trigger === 'scroll') {
    await page.scroll('down');
  }

  await page.waitForCapture(timeout);
  const responses = await page.getInterceptedRequests();
  if (!responses.length) {
    throw new EmptyResultError('intercept', 'Check the capture pattern and trigger a new request in the current document.');
  }
  const result = responses.length === 1 ? responses[0] : responses;
  return cfg.select ? stepSelect(page, cfg.select, result, args) : result;
}
