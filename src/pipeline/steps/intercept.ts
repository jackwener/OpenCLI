/**
 * Pipeline step: intercept — declarative XHR interception.
 */

import { ConfigError, EmptyResultError } from '../../errors.js';
import { stepSelect } from './transform.js';
import { evaluateOnce } from '../../browser/utils.js';
import type { IPage } from '../../types.js';
import { prepareTemplate, normalizeEvaluateSource } from '../template.js';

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
  let action: (() => Promise<unknown>) | undefined;
  if (trigger === 'scroll') {
    action = () => page.scroll('down');
  } else if (trigger !== '') {
    const match = typeof trigger === 'string' && /^(click|evaluate):([\s\S]+)$/.exec(trigger);
    if (!match) {
      throw new ConfigError(
        'intercept only observes requests in the current document.',
        'Navigate first, then use click, scroll or evaluate in that document. Read already rendered data directly.',
      );
    }
    const [, kind, template] = match;
    const value = prepareTemplate(template, 'intercept trigger').render({ args, data });
    if (kind === 'click') {
      const ref = typeof value === 'string' || typeof value === 'number' ? String(value).trim().replace(/^@/, '').trim() : '';
      if (!ref) throw new ConfigError('intercept click requires a reference.');
      action = () => page.click(ref);
    } else {
      if (typeof value !== 'string' || !value.trim()) throw new ConfigError('intercept evaluate requires a script.');
      action = () => evaluateOnce(page, normalizeEvaluateSource(value));
    }
  }
  const timeout = cfg.timeout ?? 8;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new ConfigError('intercept timeout must be a positive number of seconds.');
  }

  await page.installInterceptor(cfg.capture);
  await action?.();
  await page.waitForCapture(timeout);
  const responses = await page.getInterceptedRequests();
  if (!responses.length) {
    throw new EmptyResultError('intercept', 'Check the capture pattern and trigger a new request in the current document.');
  }
  const result = responses.length === 1 ? responses[0] : responses;
  return cfg.select ? stepSelect(page, cfg.select, result, args) : result;
}
