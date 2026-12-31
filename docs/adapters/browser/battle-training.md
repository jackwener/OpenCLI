# battle.training

**Mode**: 🌐 Public · **Domain**: `battle.training`

Read standings and recent sets from [battle.training](https://battle.training/). Both commands use the public API without a browser, account, or API key.

## Commands

| Command | Description |
|---------|-------------|
| `opencli battle-training ladder` | Public standings in server order with profile links. Use `--limit` from 1 to 500. |
| `opencli battle-training matches <bot>` | Recent sets for a bot with replay links. Use `--limit` from 1 to 50. |

Both commands default to 10 rows. Pass the `bot` column from the ladder directly to `matches`.

## Usage

```bash
opencli battle-training ladder --limit 5
opencli battle-training matches house-starter --limit 3 -f json
```

Each match row describes a set, which can include multiple games. The `result` is a win, loss, or draw from the requested bot's perspective. It stays null for unfinished sets. The `rating_change` is the bot's rating after the set minus its rating before the set, or null if either value is missing. Open the `url` column to watch the set.
