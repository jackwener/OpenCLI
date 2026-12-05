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
| `opencli chatgpt rename <id-or-url> <title>` | Rename a saved conversation and verify its title after reopening |
| `opencli chatgpt archive <id-or-url>` | Archive a saved conversation and verify its entry in Archived chats |
| `opencli chatgpt deep-research-result <id-or-url>` | Read a completed Deep Research report from a conversation |
| `opencli chatgpt new` | Start a new conversation |
| `opencli chatgpt status` | Check page and login state |
| `opencli chatgpt image <prompt>` | Generate images in ChatGPT web and optionally save them locally |
| `opencli chatgpt model <level>` | Switch the ChatGPT web intelligence level |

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
| `prompt` | Prompt to send (required for `ask`, `send`, and `image`) |
| `--timeout` | Max seconds for `ask` to wait for a response (default: `120`) |
| `--wait` | For `deep-research-result`, wait until a Deep Research report completes or becomes extractable |
| `--stable` | For `deep-research-result`, seconds the report text must remain unchanged when waiting (default: `6`) |
| `--new` | Start a new conversation before `ask` / `send` |
| `--markdown` | Convert assistant message HTML to Markdown for `read` / `detail` |
| `--limit` | Max visible history conversations to return (default: `20`) |
| `--image` | Local image path to attach before prompting; comma-separated paths are supported |
| `--op` | Output directory for downloaded images (default: `~/Pictures/chatgpt`) |
| `--sd` | Skip download and only print the ChatGPT conversation link |
| `model` | ChatGPT intelligence level for `model`: `fast`, `balanced`, `advanced`, `very-high`, or `pro`; aliases include `speed`/`instant`, `balance`/`medium`, `high`/`thinking`, `ultra`/`xhigh`/`x-high`/`extra-high`, `professional`, and the Chinese labels `极速`/`均衡`/`高级`/`超高`/`专业` |

## Behavior

- ChatGPT web commands use persistent site sessions by default, so consecutive `ask` / `send` / `read` / `detail` commands continue in the same ChatGPT tab. Use `--site-session ephemeral` for one-shot isolated tabs.
- `ask` waits for the first stable assistant response after sending. `send` submits only and returns immediately.
- `ask-file` targets the active composer, selects a compatible document input, and waits for new, visible attachment chips with exact filenames or standard numeric deduplication suffixes. Historical filename text, existing attachments, unrelated media, pending uploads, and error chips do not confirm this upload. The prompt is not sent if readiness cannot be confirmed. Older Browser Bridge versions use the same pinned file input through a compatibility path that transfers bounded chunks before a single file assignment, limited to 25 MB per file; larger files require current native file-input support.
- `history` reads visible `/c/<id>` links from the ChatGPT sidebar; it does not use private backend APIs.
- `rename` and `archive` accept an exact conversation ID or a complete `https://chatgpt.com/c/<id>` or `https://chatgpt.com/g/g-p-<project>/c/<id>` URL. Use the complete URL for a project chat if opening by ID does not resolve to its conversation. Query strings and fragments are ignored. Quote titles containing spaces. Rename trims outer whitespace and requires a nonblank single line.
- Both commands require a uniquely identified visible conversation row and its associated menu. Project URL slugs are matched by the canonical project and conversation IDs. Current UI actions use declared keyboard shortcuts rather than translated menu labels. Rename reopens the chat and checks its title. Archive requires the exact conversation ID with an Unarchive control in Archived chats, including when a project conversation is listed there with a standalone URL. Archiving retains the conversation in your account. [OpenAI Help Center](https://help.openai.com/en/articles/8809935-deleting-and-archiving-chats-in-chatgpt)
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
- It depends on the current browser session and can fail if ChatGPT shows login, challenge, quota, or other gating UI.
- DOM or product changes on ChatGPT can break composer detection, image detection, or export behavior.

### Rename and archive acceptance

The write controls and confirmation paths are covered by synthetic DOM fixtures. The signed-in web UI has not been verified. The implementation expects English action labels, a row-scoped inline title editor, and an identifiable Archived chats row that exposes the exact conversation link. If the interface does not expose these controls, the command fails. If a result is unconfirmed after activation, inspect the exact chat in the browser before retrying.

Before relying on either command, run a separate acceptance check with disposable chats in an authorized test account. Use a regular chat and a project chat with the same initial title. For each chat, rename it and verify its exact URL and new title after reopening it. Then archive it and verify the exact chat in Archived chats. Check that the other chat keeps its title and archive state until you target it separately.

### Consecutive prompts

Identical questions and answers in separate turns are retained by the upstream content-node message reader. Reused inactive ChatGPT automation tabs are activated within their own session.

After a timeout, check `opencli chatgpt read` before sending again: the original message may already have been submitted.
