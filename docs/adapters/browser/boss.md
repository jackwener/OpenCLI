# BOSS Zhipin

**Mode**: 🔐 Browser · **Domain**: `zhipin.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli boss search` | |
| `opencli boss detail` | |
| `opencli boss chatlist` | List recruiting or job-seeker conversations |

## Usage Examples

```bash
# Quick start
opencli boss search --limit 5

# JSON output
opencli boss search -f json

# Verbose mode
opencli boss search -v

# Read previews from the job-seeker inbox when its chat API is unavailable
opencli boss chatlist --side geek --source dom --limit 20 -f json
```

The DOM source reads the conversation previews loaded by the official inbox. It
returns contact names, preview text, and displayed times for the first page.
API-only fields, including `uid` and `security_id`, are empty in this mode. Use
the default API source for IDs accepted by `chatmsg` and other commands.

## Prerequisites

- Chrome running and **logged into** zhipin.com
- [Browser Bridge extension](/guide/browser-bridge) installed
