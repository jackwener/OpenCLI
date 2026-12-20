# DeepSeek

**Mode**: Browser · **Domains**: `chat.deepseek.com`, `platform.deepseek.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli deepseek ask <prompt>` | Send a prompt and get the response |
| `opencli deepseek new` | Start a new conversation |
| `opencli deepseek status` | Check login state and page availability |
| `opencli deepseek usage` | Read DeepSeek platform balance, spending, API request, and token usage |
| `opencli deepseek read` | Read the current conversation |
| `opencli deepseek history` | List conversation history from sidebar |
| `opencli deepseek detail <id>` | Read a specific conversation by ID or URL |
| `opencli deepseek send <id> <prompt>` | Send a prompt to a specific conversation without waiting for a response |

## Usage Examples

```bash
# Ask a question
opencli deepseek ask "explain quicksort in 3 sentences"

# Start a new chat before asking
opencli deepseek ask "hello" --new

# If DeepSeek offers model selection, choose Expert
opencli deepseek ask "prove that sqrt(2) is irrational" --model expert

# If DeepSeek offers model selection, choose Vision for an image
opencli deepseek ask "describe this image" --model vision --file ./image.png

# Enable DeepThink mode
opencli deepseek ask "prove that sqrt(2) is irrational" --think

# Enable web search
opencli deepseek ask "latest news about AI" --search

# Attach a file
opencli deepseek ask "summarize this document" --file ./report.pdf

# Combine DeepThink, web search, and a new chat
opencli deepseek ask "what happened today?" --think --search --new

# Custom timeout (default: 120s)
opencli deepseek ask "write a long essay" --timeout 180

# JSON output
opencli deepseek ask "hello" -f json

# Check login status
opencli deepseek status

# Read platform usage and balance
opencli deepseek usage

# Start a fresh conversation
opencli deepseek new

# Read current conversation
opencli deepseek read

# List recent conversations
opencli deepseek history --limit 10

# Read a specific conversation by UUID or /a/chat/s/<id> URL
opencli deepseek detail 749e6bbd-6a45-4440-beaa-ae5238bf06d8

# Send to a specific existing conversation
opencli deepseek send 749e6bbd-6a45-4440-beaa-ae5238bf06d8 "continue from the last answer"
```

### Options (ask)

| Option | Description |
|--------|-------------|
| `<prompt>` | The message to send (required, positional) |
| `--timeout` | Wait timeout in seconds (default: 120) |
| `--new` | Start a new chat before sending (default: false) |
| `--model` | Explicitly select `instant`, `expert`, or `vision` when the DeepSeek UI offers model selection; omitted by default |
| `--think` | Enable DeepThink mode (default: false) |
| `--search` | Enable web search (default: false) |
| `--file` | Attach a file (PDF, image, text) with the prompt (max 100 MB) |

### Options (detail)

| Option | Description |
|--------|-------------|
| `<id>` | DeepSeek conversation UUID or full `/a/chat/s/<id>` URL |

### Options (send)

| Option | Description |
|--------|-------------|
| `<id>` | DeepSeek conversation UUID or full `/a/chat/s/<id>` URL |
| `<prompt>` | The message to send (required, positional) |

## Prerequisites

- Chrome running with [Browser Bridge extension](/guide/browser-bridge) installed
- Logged in to [chat.deepseek.com](https://chat.deepseek.com)
- `usage` also requires access to [platform.deepseek.com](https://platform.deepseek.com)

## Caveats

- This adapter drives the DeepSeek web UI in the browser, not an API
- DeepSeek commands default to persistent site sessions, so consecutive `deepseek ask` / `deepseek read` / `deepseek detail` invocations continue in the same DeepSeek page. Pass `--site-session ephemeral` for a one-shot tab.
- `usage` navigates to the DeepSeek platform usage page and reads the account summary API plus visible usage period cards; missing auth, blocked API responses, or malformed page/API shapes are typed failures.
- `new` and `ask --new` check the composer, route and visible messages. If the page restores a previous conversation and cannot return to a clean start, the command fails. Check the conversation before retrying an interrupted send.
- Without `--model`, `ask` uses DeepSeek's current default and does not require a model selector, including with `--new`. Explicit `--model` requires DeepSeek to offer model selection.
- DeepThink and Search are synced on every invocation, so omitting either flag disables that feature
- Expert and Vision modes do not support `--search`; omit `--model` to use DeepSeek's default for web search
- `send` requires an explicit conversation ID; use `history` to find a conversation URL or ID first
- Long responses (code, essays) may need a higher `--timeout`
- `ask` and `send` require an idle composer, a unique enabled send button and a new matching outgoing turn. An interrupted submission reports `command_result_unknown`. Inspect the conversation before retrying. `ask` only returns a stable reply paired with that turn.
- Attachments up to 100 MB require native file input. An interrupted upload stops the command. Check the draft and update Browser Bridge if file input is unavailable.
