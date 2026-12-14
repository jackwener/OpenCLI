import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
  site: 'binance',
  name: 'gainers',
  access: 'read',
  description: 'Top gaining trading pairs by 24h price change',
  domain: 'data-api.binance.vision',
  strategy: Strategy.PUBLIC,
  browser: false,
  args: [
    { name: 'limit', type: 'int', default: 10, help: 'Number of trading pairs' },
  ],
  columns: ['rank', 'symbol', 'price', 'change_24h', 'volume'],
  pipeline: [
    { fetch: { url: 'https://data-api.binance.vision/api/v3/ticker/24hr' } },
    { filter: 'item.priceChangePercent' },
    { map: { ticker: '${{ item }}', sort_key: '${{ Number(item.priceChangePercent) }}' } },
    { sort: { by: 'sort_key', order: 'desc' } },
    { limit: '${{ args.limit }}' },
    { map: { rank: '${{ index + 1 }}', symbol: '${{ item.ticker.symbol }}', price: '${{ item.ticker.lastPrice }}', change_24h: '${{ item.ticker.priceChangePercent }}', volume: '${{ item.ticker.quoteVolume }}' } },
  ],
});
