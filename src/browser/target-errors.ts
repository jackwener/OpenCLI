/**
 * Structured error types for the target resolution system.
 *
 * Every browser action (click, type, fill, select, get) that targets a DOM element
 * goes through the unified resolver. When resolution fails, one of these
 * structured errors is thrown so that AI agents and adapter authors get
 * actionable diagnostics instead of a generic "Element not found".
 *
 * Numeric / normalized ref codes (from snapshot indices):
 *   - not_found: the ref no longer exists in the DOM
 *   - stale_ref: the ref still exists but points to a different element
 *
 * CSS / Playwright locator codes:
 *   - invalid_selector:          selector syntax rejected by parser or querySelectorAll
 *   - selector_not_found:        0 CSS matches
 *   - selector_ambiguous:        >1 CSS matches for a write op without --nth
 *   - selector_nth_out_of_range: --nth beyond matches_n
 *   - semantic_not_found:        0 semantic locator matches
 *   - semantic_ambiguous:        >1 visible semantic matches without --exact / --nth
 *   - locator_timeout:           timed out waiting for actionable locator match
 *   - not_editable:              target exists but cannot accept text input
 *   - not_checkable:             target exists but cannot be checked/unchecked
 *   - not_file_input:            target exists but is not a usable file input
 */

import { CliError, EXIT_CODES, type ExitCode } from '../errors.js';

export type TargetErrorCode =
  | 'not_found'
  | 'stale_ref'
  | 'invalid_selector'
  | 'selector_not_found'
  | 'selector_ambiguous'
  | 'selector_nth_out_of_range'
  | 'semantic_not_found'
  | 'semantic_ambiguous'
  | 'locator_timeout'
  | 'not_editable'
  | 'not_checkable'
  | 'not_file_input';

export interface TargetErrorInfo {
  code: TargetErrorCode;
  message: string;
  hint: string;
  candidates?: string[];
  /** CSS / locator match count, when the error was raised mid-resolution */
  matches_n?: number;
  exitCode?: ExitCode;
}

export class TargetError extends CliError {
  declare readonly code: TargetErrorCode;
  override readonly hint: string;
  readonly candidates?: string[];
  readonly matches_n?: number;

  constructor(info: TargetErrorInfo) {
    super(info.code, info.message, info.hint, info.exitCode ?? EXIT_CODES.GENERIC_ERROR);
    this.name = 'TargetError';
    this.hint = info.hint;
    this.candidates = info.candidates;
    this.matches_n = info.matches_n;
  }

  /** Serialize for structured output to AI agents */
  toJSON(): Omit<TargetErrorInfo, 'exitCode'> {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      ...(this.candidates && { candidates: this.candidates }),
      ...(this.matches_n !== undefined && { matches_n: this.matches_n }),
    };
  }
}
