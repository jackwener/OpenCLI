/**
 * Shared constants and shell script generators for tab-completion.
 *
 * This module MUST remain lightweight (no registry, no discovery imports).
 * Both completion.ts (full path) and completion-fast.ts (manifest path) import from here.
 */

import type { ManifestEntry } from './manifest-types.js';

/**
 * Built-in (non-dynamic) top-level commands.
 */
export const BUILTIN_COMMANDS = [
  'list',
  'adapter',
  'profile',
  'daemon',
  'skills',
  'convention-audit',
  'auth',
  'browser',
  'doctor',
  'plugin',
  'completion',
];

// ── Shell script generators ────────────────────────────────────────────────

export function bashCompletionScript(): string {
  return `# Bash completion for opencli
# Add to ~/.bashrc:  eval "$(opencli completion bash)"
_opencli_completions() {
  local cur words cword
  local colon_aware=0
  if declare -F _get_comp_words_by_ref >/dev/null && declare -F __ltrim_colon_completions >/dev/null; then
    _get_comp_words_by_ref -n : cur words cword
    colon_aware=1
  else
    words=("\${COMP_WORDS[@]}")
    cword=$COMP_CWORD
    cur="\${words[cword]:-}"
  fi

  local completions
  completions=$(opencli --get-completions --cursor "$cword" "\${words[@]:1}" 2>/dev/null)

  COMPREPLY=( $(compgen -W "$completions" -- "$cur") )
  if (( colon_aware )); then
    __ltrim_colon_completions "$cur"
  fi
}
complete -F _opencli_completions opencli
`;
}

export function zshCompletionScript(): string {
  return `# Zsh completion for opencli
# Add to ~/.zshrc after Zsh completion is initialized:
#   eval "$(opencli completion zsh)"
_opencli() {
  local -a completions
  local cword=$((CURRENT - 1))
  completions=(\${(f)"$(opencli --get-completions --cursor "$cword" "\${words[@]:1}" 2>/dev/null)"})
  compadd -a completions
}
compdef _opencli opencli
`;
}

export function fishCompletionScript(): string {
  return `# Fish completion for opencli
# Add to ~/.config/fish/config.fish:  opencli completion fish | source
complete -c opencli -f -a '(
  set -l tokens (commandline -cop)
  set -l cursor (count (commandline -cop))
  opencli --get-completions --cursor $cursor $tokens[2..] 2>/dev/null
)'
`;
}

export function completionCandidates(
  entries: Iterable<Pick<ManifestEntry, 'site' | 'name' | 'aliases'>>,
  words: string[],
  cursor: number,
): string[] {
  const site = words[0];
  if (cursor > 2 || (cursor === 2 && BUILTIN_COMMANDS.includes(site))) return [];
  const candidates = new Set(cursor <= 1 ? BUILTIN_COMMANDS : []);
  for (const entry of entries) {
    if (cursor <= 1) candidates.add(entry.site);
    else if (cursor === 2 && entry.site === site) {
      candidates.add(entry.name);
      for (const alias of entry.aliases ?? []) if (alias.trim()) candidates.add(alias.trim());
    }
  }
  return [...candidates].sort();
}

export function printCompletionScriptFast(shell: string): boolean {
  switch (shell) {
    case 'bash': process.stdout.write(bashCompletionScript()); return true;
    case 'zsh': process.stdout.write(zshCompletionScript()); return true;
    case 'fish': process.stdout.write(fishCompletionScript()); return true;
    default: return false;
  }
}
