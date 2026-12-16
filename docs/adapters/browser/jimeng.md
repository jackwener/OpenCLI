# 即梦AI (Jimeng)

**Mode**: 🔐 Browser · **Domain**: `jimeng.jianying.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli jimeng generate` | 即梦AI 文生图 — 输入 prompt 生成图片 |
| `opencli jimeng history` | 查看生成历史 |

## Usage Examples

```bash
# Generate an image
opencli jimeng generate "一只在星空下的猫"

# Set custom wait timeout
opencli jimeng generate "sunset landscape" --wait 60

# View generation history
opencli jimeng history --limit 10
```

### Options (generate)

| Option | Description |
|--------|-------------|
| `prompt` (positional) | Image description prompt (required) |
| `--model` | Unsupported. Select the model in Jimeng and omit this option. |
| `--wait` | Wait seconds for generation (default: 40) |

Generation can consume credits. The command uses the model selected in Jimeng
and leaves a non-empty draft alone. Keep the same image workspace open until the result appears. If the result is `command_result_unknown`,
check generation history before retrying.

## Prerequisites

- Chrome running and **logged into** jimeng.jianying.com
- [Browser Bridge extension](/guide/browser-bridge) installed
