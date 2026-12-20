import { getRegistry } from './registry.js';
import { CliError } from './errors.js';
import { completionCandidates, printCompletionScriptFast } from './completion-shared.js';

export { bashCompletionScript, zshCompletionScript, fishCompletionScript } from './completion-shared.js';

export function getCompletions(words: string[], cursor: number): string[] {
  return completionCandidates(getRegistry().values(), words, cursor);
}

export function printCompletionScript(shell: string): void {
  if (!printCompletionScriptFast(shell)) {
    throw new CliError('UNSUPPORTED_SHELL', `Unsupported shell: ${shell}. Supported: bash, zsh, fish`);
  }
}
