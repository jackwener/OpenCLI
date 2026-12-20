# ChatGPT Web

**Mode**: 🔐 Browser · **Domain**: `chatgpt.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli chatgpt ask <prompt>` | Send a prompt and wait for the visible response |
| `opencli chatgpt ask-file <prompt> --file <path>` | Attach local files and wait for the response |
| `opencli chatgpt send <prompt>` | Send a prompt without waiting |
| `opencli chatgpt read` | Read the current conversation |
| `opencli chatgpt history` | List visible conversation history links from the sidebar |
| `opencli chatgpt detail <id-or-url>` | Open a conversation by `/c/<id>` and read it |
| `opencli chatgpt deep-research-result <id-or-url>` | Read a completed Deep Research report from a conversation |
| `opencli chatgpt new` | Start a new conversation |
| `opencli chatgpt status` | Check page and login state |
| `opencli chatgpt image <prompt>` | Generate images in ChatGPT web and optionally save them locally |
| `opencli chatgpt model <level>` | Switch the ChatGPT web intelligence level |
| `opencli chatgpt dot-read` | Read the latest messages in your dot's conversation |
| `opencli chatgpt dot-send <prompt>` | Send a message to your dot without waiting |
| `opencli chatgpt dot-ask <prompt>` | Send a message to your dot and wait for its reply |

## Usage Examples

```bash
# Ask and wait for the answer
opencli chatgpt ask "Summarize the tradeoffs of browser session reuse"

# Ask about one or more local files
opencli chatgpt ask-file "Summarize the attachments" --file ./notes.txt,./report.pdf --new true

# Continue the same ChatGPT tab but do not wait for the answer
opencli chatgpt send "Now turn that into a checklist"

# Read the current conversation
opencli chatgpt read --markdown true

# List recent visible conversations and read one by id or URL
opencli chatgpt history --limit 10
opencli chatgpt detail "https://chatgpt.com/c/<conversation-id>"

# Extract a completed Deep Research report
opencli chatgpt deep-research-result "https://chatgpt.com/c/<conversation-id>" --wait true --timeout 600

# Start a fresh chat
opencli chatgpt new

# Generate an image and save it to the default directory
opencli chatgpt image "a cyberpunk city at night"

# Read what your dot (ChatGPT's always-on agent) reported most recently
opencli chatgpt dot-read --limit 10

# Give your dot a task without waiting for the reply
opencli chatgpt dot-send "Keep the launch checklist current and draft a summary"

# Ask your dot something and wait for its reply
opencli chatgpt dot-ask "What needs my decision today?" --timeout 600

# Switch ChatGPT's intelligence level
opencli chatgpt model fast
opencli chatgpt model balanced
opencli chatgpt model advanced
opencli chatgpt model very-high
opencli chatgpt model pro

# Upload a local image, ask ChatGPT to edit it, and save the result
opencli chatgpt image "make the background blue" --image ./cat.png

# Upload multiple local images for a combined edit
opencli chatgpt image "combine these into a poster" --image ./cat.png,./logo.png

# Save to a custom output directory
opencli chatgpt image "a robot sketching on paper" --op ~/Downloads/chatgpt-images

# Only generate in ChatGPT and print the conversation link
opencli chatgpt image "a tiny watercolor fox" --sd true
```

## Options

| Option | Description |
|--------|-------------|
| `prompt` | Prompt to send (required for `ask`, `send`, `dot-send`, `dot-ask`, and `image`) |
| `--timeout` | Max seconds for `ask` to wait for a response (default: `120`) |
| `--timeout` | Max seconds for `dot-ask` to wait for the dot's reply (default: `300`) |
| `--wait` | For `deep-research-result`, wait until a Deep Research report completes or becomes extractable |
| `--stable` | For `deep-research-result`, seconds the report text must remain unchanged when waiting (default: `6`) |
| `--stable` | For `dot-ask`, seconds the dot conversation must remain unchanged after the dot replies (default: `10`) |
| `--new` | Start a new conversation before `ask` / `send` |
| `--markdown` | Convert assistant or dot message HTML to Markdown for `read` / `detail` / `dot-read` / `dot-ask` |
| `--limit` | Max visible history conversations or latest dot messages to return (default: `20`) |
| `--image` | Local image path to attach before prompting; comma-separated paths are supported |
| `--op` | Output directory for downloaded images (default: `~/Pictures/chatgpt`) |
| `--sd` | Skip download and only print the ChatGPT conversation link |
| `model` | ChatGPT intelligence level for `model`: `fast`, `balanced`, `advanced`, `very-high`, or `pro`; aliases include `speed`/`instant`, `balance`/`medium`, `high`/`thinking`, `ultra`/`xhigh`/`x-high`/`extra-high`, `professional`, and the Chinese labels `极速`/`均衡`/`高级`/`超高`/`专业` |

## Behavior

- `read` stays in the current conversation. `history` lists visible sidebar links with an ID. A title alone cannot identify a chat. If no links appear, open a conversation and run `read`, or use `detail <id-or-url>`.
- ChatGPT web commands use persistent site sessions by default, so consecutive `ask` / `send` / `read` / `detail` commands continue in the same ChatGPT tab. Use `--site-session ephemeral` for one-shot isolated tabs.
- `send`, `ask` and `ask-file` check the destination and stop on an existing draft or active generation. If the same chat is already open, its current document is reused. Refresh it yourself first if another client has edited that chat.
- `send` returns `conversation_id` and `conversation_url` after a new outgoing message matches the prompt in that chat. A new chat stays pinned to its first assigned conversation ID. This confirms the UI change only. `ask` also waits for a stable reply unless `--wait false` is set. If the result is `command_result_unknown`, check the intended conversation before sending again.
- `ask-file` targets the active composer, selects a compatible document input, and waits for new, visible attachment chips with exact filenames or standard numeric deduplication suffixes. Historical filename text, existing attachments, unrelated media, pending uploads, and error chips do not confirm this upload. The prompt is not sent if readiness cannot be confirmed. Older Browser Bridge versions use the same pinned file input through a compatibility path that transfers bounded chunks before a single file assignment, limited to 25 MB per file; larger files require current native file-input support.
- `history` reads visible `/c/<id>` links from the ChatGPT sidebar; it does not use private backend APIs.
- `dot-read`, `dot-send`, and `dot-ask` open `chatgpt.com/dots`, the conversation with your dot. That thread is not a regular `/c/<id>` chat: `history` does not list it and `detail` cannot open it. They read the rendered thread and type into its composer; they do not use private backend APIs.
- `dot-send` and `dot-ask` stop with an error instead of overwriting an existing unsent draft in the dot composer. `dot-send` returns `status`, `dot`, `url`, and `injected_text` once the new message appears as a row of the user's own in the thread and matches its text, like `send` does for a chat. This confirms the UI change only. A cleared composer alone is not reported as success.
- `dot-read` returns `index`, `role`, `time`, and `text` for the newest rendered messages oldest first with absolute `time` values. ChatGPT renders the newest messages first and adds older ones afterwards, so a long thread can return fewer messages than `--limit` asks for, and `index` only counts the returned messages.
- `dot-ask` returns `dot`, `url`, and `response` once the dot has replied after the confirmed sent message, is not shown typing, and the thread has then stayed unchanged for `--stable` seconds. The page shows nothing while a dot thinks or works between messages, so raise `--stable` for dots that answer in several parts, and use `dot-read` for anything that arrives later.
- `deep-research-result` opens the requested conversation and extracts completed Deep Research output from that conversation's `/backend-api/conversation/<id>` payload, especially `metadata.chatgpt_sdk.widget_state.report_message`. It does not return a success row when no completed report is present.
- `model` switches the visible ChatGPT web intelligence level. It recognizes the current English labels (`Fast`, `Balanced`, `Advanced`, `Very High`, `Pro`), legacy labels (`Instant`, `Medium`, `High`, `Extra High`), and Chinese labels (`极速`, `均衡`, `高级`, `超高`, `专业`). Advanced and Pro first try ChatGPT's authenticated backend model preference update, then the adapter falls back to the visible picker for UI-only levels. If labels are localized differently, it only falls back to option order after confirming the guarded five-option ChatGPT intelligence picker structure.
- On the Power slider UI, `fast`, `balanced`, `advanced`, and `very-high` select Low, Medium, High, and Extra High reasoning effort for the current model. Selection uses the visible slider and verifies its resulting value; unavailable levels fail explicitly.
- Image polling preserves local draft conversations when their temporary IDs become persisted IDs, and returns the final conversation URL.
- `image` opens a fresh `chatgpt.com/new` page before sending the image prompt.
- When `--image` is provided, local images are uploaded first and the prompt is sent as an image edit request.
- `image` output is plain `status / file / link`, not a markdown table.
- When `--sd` is enabled, the command does not download files and only prints the ChatGPT link.
- Downloaded files are named with a timestamp to avoid overwriting prior runs.

## Prerequisites

- Chrome is running
- You are already logged into `chatgpt.com`
- [Browser Bridge extension](/guide/browser-bridge) is installed

## Caveats

- This adapter targets the ChatGPT web UI, not the macOS desktop app.
- The dot commands need a dot created on the account. Without one they return `EMPTY_RESULT` instead of a success row, and a thread that is still loading after 30 seconds is a `TIMEOUT` error.
- It depends on the current browser session and can fail if ChatGPT shows login, challenge, quota, or other gating UI.
- DOM or product changes on ChatGPT can break composer detection, image detection, or export behavior.

### Consecutive prompts

Identical questions and answers in separate turns are retained by the upstream content-node message reader. Reused inactive ChatGPT automation tabs are activated within their own session.

After a timeout, check `opencli chatgpt read` (or `opencli chatgpt dot-read` for `dot-ask`) before sending again: the original message may already have been submitted.
