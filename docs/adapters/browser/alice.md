# Yandex Alice

**Mode**: Browser · **Domain**: `alice.yandex.ru`

Use a signed-in Chrome session with Browser Bridge. Keep the Alice tab visible and focused for sending. Commands use the same persistent tab. Prompts go to Yandex and may count against your plan.

| Command | Behavior |
| --- | --- |
| `opencli alice status` | Inspect the login indicator, current mode, generation state and URL. A missing account indicator is reported as null. |
| `opencli alice models` | List the modes shown by the intelligence menu without changing the selection. |
| `opencli alice ask <prompt>` | Send one text prompt in the current mode and wait for its completed reply. |
| `opencli alice read [url]` | Read the last completed reply without sending, optionally opening an Alice chat URL. |

```sh
opencli alice status -f json
opencli alice models
opencli alice ask "Explain tides in two sentences" --review
opencli alice ask "Explain tides in two sentences" --timeout 180
opencli alice read
```

`--review` inspects the destination without filling the composer or submitting. The reply timeout defaults to 120 seconds. A draft, attachment or generation in progress blocks submission. If the browser loses the receipt or times out, check the original chat with `read` before considering another send. The adapter returns rendered text, not raw Markdown. It does not upload files, change modes, or accept login challenges.
