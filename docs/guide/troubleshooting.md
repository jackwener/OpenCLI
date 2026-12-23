# Troubleshooting

## Common Issues

### "Extension not connected"

- Ensure the opencli [Browser Bridge extension](/guide/browser-bridge) is installed and **enabled** in `chrome://extensions`.
- Run `opencli doctor` for JSON diagnostics or `opencli doctor -f plain` for a readable report.
  The [default exit code](/guide/exit-codes) remains zero when the probe completes. Check `data.ok` for health.
  For CI, `opencli doctor --strict` exits 1 on any reported issue, including update and
  configuration warnings. The JSON error code is `doctor_issues` and `error.details`
  contains the full report.

### Empty data or 'Unauthorized' error

- Your login session in Chrome might have expired. Open a normal Chrome tab, navigate to the target site, and log in or refresh the page.
- Some sites have geographic restrictions (e.g., [Bilibili](/adapters/browser/bilibili), [Zhihu](/adapters/browser/zhihu) from outside China).

### Browser command opens the page but still cannot read context

- A healthy Browser Bridge connection does not guarantee that the current page target exposes the data your adapter expects.
- Some [browser adapters](/adapters/) are sensitive to the active host or page context.
- Example: `opencli 1688 item` may fail with `did not expose product context` if the target is too broad.
- Retry on a real item page, refresh the page in Chrome, and if needed narrow the target, for example:

```bash
OPENCLI_CDP_TARGET=detail.1688.com opencli 1688 item 841141931191 -f json
```

### Node API errors

- Make sure you are using **Node.js >= 20**. Run `node --version` to verify.

### Daemon issues

```bash
# View extension logs
curl localhost:19825/logs

# Stop the daemon
opencli daemon stop

# Full diagnostics
opencli doctor
```

> The daemon is persistent and stays alive until explicitly stopped (`opencli daemon stop`) or the package is uninstalled.

> When the CLI detects a stale daemon (version mismatch after `npm install -g @jackwener/opencli@latest`), it first asks the daemon to shut down via `/shutdown`, then falls back to `SIGKILL` if the daemon does not release the port within 3 seconds. Manual `opencli daemon stop` is only needed if SIGKILL itself is rejected (cross-user owner / cross-machine PID file).

### Build errors

```bash
# Clean rebuild
rm -rf dist/
npm run build

# Type check
npx tsc --noEmit
```

## Getting Help

- [GitHub Issues](https://github.com/jackwener/opencli/issues) — Bug reports and feature requests
- Run `opencli doctor` for comprehensive diagnostics
