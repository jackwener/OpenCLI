import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { bashCompletionScript } from './completion-shared.js';

const env = { ...process.env, BASH_ENV: '', ENV: '' };
const bashArgs = ['--noprofile', '--norc', '-c'];
const bashIt = spawnSync('bash', [...bashArgs, ':'], { env }).status === 0 ? it : it.skip;

bashIt('completes both sites and subcommands in Bash without bash-completion', () => {
  const result = spawnSync('bash', [...bashArgs, `
unset -f _get_comp_words_by_ref __ltrim_colon_completions
set -eu
${bashCompletionScript()}
opencli() {
  case "$*" in
    '--get-completions --cursor 1 hack') printf '%s\\n' hackernews list ;;
    '--get-completions --cursor 2 hackernews t') printf '%s\\n' search top ;;
    '--get-completions --cursor 2 hackernews') printf '%s\\n' search top ;;
    *) return 1 ;;
  esac
}
COMP_WORDS=(opencli hack)
COMP_CWORD=1
_opencli_completions
printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(opencli hackernews t)
COMP_CWORD=2
_opencli_completions
printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(opencli hackernews)
COMP_CWORD=2
_opencli_completions
printf '%s\\n' "\${COMPREPLY[@]}"
`], { env, encoding: 'utf8' });

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split(/\r?\n/)).toEqual(['hackernews', 'top', 'search', 'top']);
});

bashIt('keeps the bash-completion helpers available for colon-aware matches', () => {
  const result = spawnSync('bash', [...bashArgs, `
set -eu
${bashCompletionScript()}
_get_comp_words_by_ref() {
  test "$*" = '-n : cur words cword'
  cur='local:te'
  words=(opencli local:te)
  cword=1
}
__ltrim_colon_completions() {
  test "$1" = 'local:te'
  COMPREPLY=("\${COMPREPLY[0]#*:}")
}
opencli() {
  test "$*" = '--get-completions --cursor 1 local:te'
  printf '%s\\n' local:test other
}
COMP_WORDS=(opencli local : te)
COMP_CWORD=3
_opencli_completions
printf '%s\\n' "\${COMPREPLY[@]}"
`], { env, encoding: 'utf8' });

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe('test');
});
