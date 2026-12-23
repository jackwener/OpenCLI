# GigaChat

**Mode**: Browser · **Domain**: `giga.chat`

Sign in to GigaChat in Chrome with Browser Bridge. Commands share a persistent tab. Live prompts go to GigaChat and may use account quota.

| Command | Behavior |
| --- | --- |
| `opencli gigachat status` | Check the profile indicator, mode, generation state and session URL. Null means the UI did not expose the indicator. |
| `opencli gigachat models` | List available Fast and Reasoning controls and their selection state. |
| `opencli gigachat ask <prompt>` | Send one text prompt in the active session and wait for its final answer. |
| `opencli gigachat read [url]` | Retrieve the last completed response without sending. Optionally open a specific GigaChat session URL. |

```sh
opencli gigachat status
opencli gigachat models -f json
opencli gigachat ask "Explain tides in two sentences" --review
opencli gigachat ask "Explain tides in two sentences" --mode fast --timeout 180
opencli gigachat read
```

Omit `--mode` to keep the current UI setting. Switch to `fast` or `reasoning` in an empty chat only. These are response modes, not model version identifiers. `--review` does not change modes, edit the composer or send. The reply timeout defaults to 120 seconds.

The adapter returns rendered answer text. File uploads and agreement acceptance are not supported. An existing draft, attachments or a consent dialog block submission. If the result is uncertain, inspect the original session with `read` before considering a retry.
