// Only the packaged catalog has no user-defined overrides. Do not import
// the registry, discovery or any adapter on this path.
import * as fs from 'node:fs';
import { completionCandidates } from './completion-shared.js';
import { parseManifestEntries } from './manifest-types.js';

export { printCompletionScriptFast } from './completion-shared.js';

export function getCompletionsFromManifest(
  words: string[],
  cursor: number,
  builtin: string | null,
  disabledSites?: ReadonlySet<string>,
): string[] | null {
  try {
    const entries = builtin ? parseManifestEntries(fs.readFileSync(builtin, 'utf-8'), disabledSites) : [];
    return completionCandidates(entries, words, cursor);
  } catch {
    return null; // Use regular discovery if the packaged catalog is missing or damaged.
  }
}
