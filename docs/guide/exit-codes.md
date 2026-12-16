# Exit Codes

`opencli` follows Unix `sysexits.h` conventions so it integrates naturally with shell pipelines and CI scripts.

| Code | Meaning | When |
|------|---------|------|
| `0` | Success | Command completed normally |
| `1` | Generic error | Unexpected / unclassified failure |
| `2` | Usage error | Bad arguments or unknown command |
| `66` | Empty result | No data returned (`EX_NOINPUT`) |
| `69` | Service unavailable | Browser Bridge not connected (`EX_UNAVAILABLE`) |
| `75` | Temporary failure | Command timed out — retry (`EX_TEMPFAIL`) |
| `77` | Auth required | Not logged in to target site (`EX_NOPERM`) |
| `78` | Config error | Missing credentials or bad config (`EX_CONFIG`) |
| `130` | Interrupted | Ctrl-C / SIGINT |

## Example: branch on exit code

In a Bash script, capture the status of a browser-backed read command before
printing a recovery hint. Exit with that same status so a caller can still
detect the failure.

```bash
status=0
opencli twitter timeline --limit 1 || status=$?

case "$status" in
  69) printf '%s\n' 'Connect the OpenCLI Browser Bridge, then retry.' >&2 ;;
  77) printf '%s\n' 'Sign in to x.com in the connected browser, then retry.' >&2 ;;
esac

exit "$status"
```
