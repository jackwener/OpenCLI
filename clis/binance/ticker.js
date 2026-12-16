import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
  site: 'binance',
  name: 'ticker',
  access: 'read',
  description: '24h ticker statistics for top trading pairs by volume',
  domain: 'data-api.binance.vision',
  strategy: Strategy.PUBLIC,
  browser: false,
  args: [
    { name: 'limit', type: 'int', default: 20, help: 'Number of tickers' },
  ],
  columns: ['symbol', 'price', 'change_pct', 'high', 'low', 'volume', 'quote_vol', 'trades'],
  pipeline: [
    { fetch: { url: 'https://data-api.binance.vision/api/v3/ticker/24hr' } },
    { map: { ticker: '${{ item }}', sort_key: '${{ Number(item.quoteVolume) }}' } },
    { sort: { by: 'sort_key', order: 'desc' } },
    { limit: '${{ args.limit }}' },
    { map: { symbol: '${{ item.ticker.symbol }}', price: '${{ item.ticker.lastPrice }}', change_pct: '${{ item.ticker.priceChangePercent }}', high: '${{ item.ticker.highPrice }}', low: '${{ item.ticker.lowPrice }}', volume: '${{ item.ticker.volume }}', quote_vol: '${{ item.ticker.quoteVolume }}', trades: '${{ item.ticker.count }}' } },
  ],
});
