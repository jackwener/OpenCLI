# VnExpress

**Mode**: 🌐 Public · **Domain**: `vnexpress.net`

Headlines from [VnExpress](https://vnexpress.net), a Vietnamese online newspaper, read from its public RSS feeds.

## Commands

| Command | Description |
|---------|-------------|
| `opencli vnexpress news` | Latest headlines |
| `opencli vnexpress topic <topic>` | Headlines for one topic |

## Usage Examples

```bash
# Latest headlines
opencli vnexpress news --limit 5

# One topic
opencli vnexpress topic kinh-doanh --limit 5
opencli vnexpress topic the-thao

# Table output
opencli vnexpress topic the-gioi -f table
```

## Topics

| Topic | Meaning |
|-------|---------|
| `tin-moi-nhat` | Latest news (same feed as `news`) |
| `tin-noi-bat` | Top stories |
| `tin-xem-nhieu` | Most viewed |
| `thoi-su` | Current affairs |
| `the-gioi` | World |
| `kinh-doanh` | Business |
| `khoa-hoc-cong-nghe` | Science and technology |
| `giai-tri` | Entertainment |
| `the-thao` | Sports |
| `phap-luat` | Law |
| `giao-duc` | Education |
| `suc-khoe` | Health |
| `gia-dinh` | Lifestyle (Đời sống) |
| `du-lich` | Travel |
| `bat-dong-san` | Real estate |
| `oto-xe-may` | Cars and motorbikes |
| `goc-nhin` | Opinion columns (Góc nhìn) |
| `y-kien` | Reader opinions (Ý kiến) |
| `tam-su` | Personal stories (Tâm sự) |
| `thu-gian` | Leisure (Thư giãn) |
| `vne-go` | The VnE-GO section |
| `spotlight` | The Spotlight section |

Any other value is an `ARGUMENT` error that lists the valid topics.

## Options

| Option | Description |
|--------|-------------|
| `--limit` | Number of headlines, from 1 to 50 (default 20) |

## Output Columns

`rank, title, description, published_at, url`

- `rank` is the position in the feed. Feeds are not always sorted by time, and `tin-xem-nhieu` can include articles that are years old.
- `published_at` is an ISO 8601 time with the offset from the feed, for example `2027-01-01T17:47:20+07:00`.
- `description` and `published_at` are `null` when the feed leaves them out.

A feed can hold fewer than 50 articles, so you may get fewer rows than `--limit`.

## Terms of Use

VnExpress offers these feeds free of charge to individuals and non-profit organizations, and can ask you to stop redistributing them at any time. Credit VnExpress and keep the article links when you share the results. Read the full terms, in Vietnamese, on the [VnExpress RSS page](https://vnexpress.net/rss).

The adapter returns only what the feeds contain. Open `url` to read the article on VnExpress.

## Prerequisites

None. No browser or login is needed.

VnExpress answers HTTP 429 when it receives many requests in a short time. Wait a moment, then retry.
