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
| `opencli chatgpt rename <id-or-url> <title>` | Rename a saved conversation and verify its saved title |
| `opencli chatgpt archive <id-or-url>` | Archive a saved conversation and verify its saved archive state |
| `opencli chatgpt unarchive <id-or-url>` | Restore an archived conversation and verify its saved archive state |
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
- `rename`, `archive` and `unarchive` accept an exact conversation ID or a complete `https://chatgpt.com/c/<id>` or `https://chatgpt.com/g/g-p-<project>/c/<id>` URL. The conversation ID identifies the chat; a title never does. ChatGPT may move a project chat opened by ID or by a `/c/<id>` URL to its project route, so the route itself is not compared. Query strings and fragments are ignored. Quote titles containing spaces. Rename trims outer whitespace and requires a nonblank single line. Each command returns `conversation_id` and `conversation_url` (the project slug is removed), plus `title` or `archived`.
- Rename and archive act in the ChatGPT UI. Controls are located by structure, not by translated labels or menu position: the sidebar row keyed to the conversation ID (`data-sidebar-chatgpt-conversation-key`), its own options menu, the menu item that declares the keyboard shortcut `R` (rename) or `A` (archive) in `aria-keyshortcuts`, and the inline title input (`data-inline-rename-input`). Without the keyed row, no control in a conversation row is clicked; only the sidebar opener may be. Only the marked input is edited. If a control is missing, disabled or ambiguous, the command fails before any change. An archived chat has no sidebar row, so rename asks to unarchive it first.
- Unarchive sends the same request as the restore button in Archived chats, `PATCH /backend-api/conversation/<id>` with `{"is_archived": false}`, from the signed-in page. No restore control in the UI is bound to a conversation ID: rows of the Archived chats list carry no ID marker, and a row can lack its link.
- Each command first reads the conversation with `GET /backend-api/conversation/<id>`, the payload `deep-research-result` also reads, and confirms the write from the same record: the saved `title` or `is_archived` of that exact ID. These requests bypass the browser cache, refuse redirects, and require a record with that ID and a boolean `is_archived`. An ID the signed-in account does not have fails before any change. A chat already in the requested state is reported without a write. Archiving retains the conversation in your account. [OpenAI Help Center](https://help.openai.com/en/articles/8809935-deleting-and-archiving-chats-in-chatgpt)
- Sign-in is checked with the page's `/api/auth/session`, as `opencli chatgpt whoami` does, and a sign-in redirect is recognized by its route. Signed out, these commands raise `AuthRequiredError`, also when the session ends between steps. Before the write, failures are `COMMAND_EXEC` and nothing was changed; this includes a write request the browser never received (`command_expired`, `attach_failed`, `tab_gone`). The write is sent at most once. A 4xx answer to the unarchive request other than 408 is reported as a refusal only if the last read of the confirmation window returned a valid record that still shows no change; without such a read the outcome is `command_result_unknown`. If ChatGPT answers HTTP 429, the command stops at once and does not ask again: before the write it fails with `COMMAND_EXEC` and nothing was changed, and after the write it returns `command_result_unknown`. If the write cannot be confirmed from the saved record, the command returns `command_result_unknown`; `AuthRequiredError`, `TimeoutError` and other typed errors keep their codes. `--timeout` (default 180 seconds) bounds the whole command. After `command_result_unknown` or a `TIMEOUT`, check the exact chat in ChatGPT before running the command again.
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

### Rename, archive and unarchive acceptance

Verified on 2026-12-21 in a signed-in personal ChatGPT account (Microsoft Edge 157, OpenCLI 2.1.0, Browser Bridge 1.0.28) with disposable chats: a regular chat and a project chat that shared a title, plus a regular and a project twin with the same title that the runs did not target. The interface language was switched with ChatGPT's `oai-locale` setting to English, Simplified Chinese, German, French and Japanese. In each language, rename, archive and unarchive succeeded for both chats, and the no-op cases succeeded in Simplified Chinese. These runs used the final UI steps; the last two revisions changed only how failed and rate-limited reads are handled. The regular chat was addressed by ID and by URL, and the project chat by its plain `/c/<id>` URL, by ID and by its project URL. The menu items carried `aria-keyshortcuts="R"` and `"A"` in all five languages. A separate tab confirmed each archived chat in a freshly loaded Archived chats list, each new title in the sidebar, and the saved state of all four chats, including the untouched twins. The archive and restore requests were captured from the UI. After about two hours of runs ChatGPT answered HTTP 429; the final revision then stopped at the first 429, with `COMMAND_EXEC` and no change before the write and `command_result_unknown` after it. In a signed-out browser profile, all three commands returned `AUTH_REQUIRED`. The same five-language matrix had passed earlier on OpenCLI 2.0.3 with Browser Bridge 1.0.27.

Other languages, workspace accounts and later ChatGPT releases were not verified. If ChatGPT stops exposing one of the structural markers above or changes its session or conversation endpoints, the commands fail or report an unknown result instead of guessing.

### Consecutive prompts

Identical questions and answers in separate turns are retained by the upstream content-node message reader. Reused inactive ChatGPT automation tabs are activated within their own session.

After a timeout, check `opencli chatgpt read` (or `opencli chatgpt dot-read` for `dot-ask`) before sending again: the original message may already have been submitted.
