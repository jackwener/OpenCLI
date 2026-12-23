# Nano

Read **Nano (XNO)** addresses and blocks from the terminal through a public Nano node's RPC: balances, payments waiting to be received, recent history and single blocks. Useful for watching an address for incoming payments.

**Mode**: 🌐 Public · **Domain**: `node.somenano.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli nano account <address>` | Balance, receivable total and chain state of an address |
| `opencli nano history <address>` | Newest send / receive blocks of an address, newest first |
| `opencli nano receivable <address>` | Incoming payments sent to an address and not yet received |
| `opencli nano block <hash>` | One block by hash: account, subtype, amount, balance after it, confirmation |

## Usage Examples

```bash
# Balance and receivable total (works for an address that was never opened too)
opencli nano account nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3

# Last 10 sends / receives
opencli nano history nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3 --limit 10

# Payments waiting to be received
opencli nano receivable nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3

# A block from history or receivable
opencli nano block 06B95C8A7EC4116E5BD907CD6DC65D310E065992A2E1D02F337D1A8308DEBC14

# JSON output
opencli nano history nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3 -f json
```

### `account` Options

| Option | Description |
|--------|-------------|
| `address` (positional) | Nano address (`nano_...` or legacy `xrb_...`) |

Returns one row. `opened` is `false` for an address with no blocks yet; its `balance` is then 0 but `receivable` may not be.

### `history` Options

| Option | Description |
|--------|-------------|
| `address` (positional) | Nano address |
| `--limit` | Number of blocks (1-100, default: 20) |

`counterparty` is the other side of the payment. The `hash` round-trips into `opencli nano block <hash>`.

### `receivable` Options

| Option | Description |
|--------|-------------|
| `address` (positional) | Nano address |
| `--limit` | Number of blocks (1-100, default: 20) |

The `hash` round-trips into `opencli nano block <hash>`.

### `block` Options

| Option | Description |
|--------|-------------|
| `hash` (positional) | Block hash (64 hexadecimal characters) |

`destination` is set for a send; `source_block` is set for a receive or open, and is the hash of the send it received.

## Output Columns

| Command | Columns |
|---------|---------|
| `account` | `address, opened, balance_xno, receivable_xno, balance_raw, receivable_raw, block_count, representative, frontier, modified_at, url` |
| `history` | `rank, hash, type, counterparty, amount_xno, amount_raw, height, confirmed, time, url` |
| `receivable` | `rank, hash, sender, amount_xno, amount_raw, url` |
| `block` | `hash, account, subtype, destination, source_block, amount_xno, amount_raw, balance_xno, height, confirmed, time, url` |

Amounts are exact decimal strings: `*_raw` is the node's integer (1 XNO = 10^30 raw) and `*_xno` is the same value converted with integer math, not floats. `time` is when the node recorded the block, and is empty when the node has no record of that. `url` opens the account or block on [Nanexplorer](https://nanexplorer.com).

## Prerequisites

- No browser and no key required: uses the public node RPC at `https://node.somenano.com/proxy` ([RPC reference](https://docs.nano.org/commands/rpc-protocol/)). The node allows a few thousand requests a day per client.
