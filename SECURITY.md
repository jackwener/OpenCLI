# Security Policy

## Supported Versions

Security fixes apply to the latest `@jackwener/opencli` release (`main` / npm `latest`) and its matching Browser Bridge Chrome extension.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for an undisclosed vulnerability.

- Report privately via [GitHub Private Vulnerability Reporting](https://github.com/jackwener/OpenCLI/security/advisories/new).
- Include affected version(s), minimal reproduction steps or affected code path, and impact assessment.
- We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security Model & Trust Boundaries

OpenCLI is a local-first CLI that reuses your local browser session via the Browser Bridge micro-daemon (`127.0.0.1:19825` / `[::1]:19825`) or a user-configured `OPENCLI_CDP_ENDPOINT`.

### What OpenCLI protects against

- **Web-page CSRF and cross-origin hijacking**: The local daemon binds exclusively to loopback (`127.0.0.1` and best-effort `[::1]`), blocks non-extension `Origin` headers on HTTP requests, omits permissive CORS headers on command endpoints, requires the `X-OpenCLI` header on protected HTTP routes, and enforces a 1 MB request body limit.
- **Unauthenticated non-extension WebSocket upgrades**: `/ext` requires a syntactically valid Chromium extension `Origin` (`chrome-extension://<32-char-id>`) and rejects connections with a missing or malformed `Origin`.
- **Cross-extension profile hijacking**: Active `contextId` slots are bound to their owning `(origin, contextId)` pair; a different extension cannot evict an active profile or settle another extension's in-flight commands.
- **Opt-in extension ID pinning**: Users running the official Chrome Web Store extension (`ildkmabpimmkaediidaifkhjpohdnifk`) can restrict the daemon to explicit extension IDs via `allowedExtensionIds` in `~/.opencli/config.json` or `OPENCLI_ALLOWED_EXTENSION_IDS`.
- **Credential scoping in downloads**: Direct media/article downloads scope cookies by host, path, HTTPS, and expiry, and strip credentials on cross-origin redirects.

### Explicit non-goals

- **Same-user local process isolation**: OpenCLI operates under your OS user account at the same trust level as local browser developer tools (such as Chrome's local debugging interface). Another process running as the same OS user already has access to your user configuration files and browser profile; isolating same-user local processes from one another is outside the local loopback daemon's threat model.
- **Unpacked extension compatibility by default**: Unless `allowedExtensionIds` / `OPENCLI_ALLOWED_EXTENSION_IDS` is configured, the daemon accepts any syntactically valid Chromium extension origin so users who manually load unpacked release archives continue working without extra setup.
- **Untrusted user adapters (`~/.opencli/clis/`)**: Local JS adapters run with your Node.js and browser session privileges. Only install or run adapter files you trust.
