# BOSS Zhipin

**Mode**: 🔐 Browser · **Domain**: `zhipin.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli boss search` | |
| `opencli boss detail` | |
| `opencli boss chatlist` | List recruiting or job-seeker conversations |
| `opencli boss chatmsg-dom` | Read a rendered job-seeker conversation by exact contact and company |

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

# Open an existing conversation found in the loaded job-seeker inbox
opencli boss chatmsg-dom "示例联系人" --company "示例公司" --limit 20 -f json

# Pass --job to disambiguate or verify the job title in the conversation header
opencli boss chatmsg-dom "示例联系人" --company "示例公司" --job "示例岗位" --limit 20 -f json
```

The DOM source reads the conversation previews loaded by the official inbox. It
returns contact and company names, visible job information, preview text, and
displayed times for the first page.
API-only fields, including `uid` and `security_id`, are empty in this mode. Use
the default API source for IDs accepted by `chatmsg` and other commands.

`chatmsg-dom` matches the contact and company in the loaded rows, and optionally
verifies or disambiguates with `--job`. It returns currently loaded messages
with direction, text, and any displayed message IDs, times, and delivery status.
Supply `--account` to check the displayed account. The command stops on ambiguous
matches. Opening an unread conversation can mark it as read.

## Prerequisites

- Chrome running and **logged into** zhipin.com
- [Browser Bridge extension](/guide/browser-bridge) installed
