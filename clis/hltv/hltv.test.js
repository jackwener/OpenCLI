import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

import {
  absolutizeUrl,
  assertRequiredFields,
  buildTeamMatchesUrl,
  readTeamMatches,
  extractIdFromUrl,
  normalizeMatchUrl,
  parseEventRef,
  parsePlayerRef,
  parseTeamRef,
} from './utils.js';

describe('hltv argument normalization', () => {
  it('accepts compact ids and first-party HLTV URLs', () => {
    expect(parsePlayerRef('3741/niko')).toEqual({ playerId: '3741', slug: 'niko' });
    expect(parsePlayerRef('https://www.hltv.org/player/3741/niko')).toEqual({ playerId: '3741', slug: 'niko' });
    expect(parseTeamRef('6667/falcons')).toEqual({ teamId: '6667', slug: 'falcons' });
    expect(parseTeamRef('https://www.hltv.org/team/6667/falcons')).toEqual({ teamId: '6667', slug: 'falcons' });
    expect(parseEventRef('https://www.hltv.org/events/8301/demo')).toBe('8301');
    expect(normalizeMatchUrl('https://www.hltv.org/stats/matches/mapstatsid/231594/falcons-vs-natus-vincere').pathname)
      .toBe('/stats/matches/mapstatsid/231594/falcons-vs-natus-vincere');
  });

  it('rejects off-domain URLs before browser navigation', () => {
    expect(() => parsePlayerRef('https://evil.test/player/3741/niko')).toThrow(ArgumentError);
    expect(() => parseTeamRef('https://evil.test/team/6667/falcons')).toThrow(ArgumentError);
    expect(() => parseEventRef('https://evil.test/stats/matches?event=8301')).toThrow(ArgumentError);
    expect(() => normalizeMatchUrl('https://evil.test/stats/matches/mapstatsid/231594/demo')).toThrow(ArgumentError);
    expect(() => parsePlayerRef('https://')).toThrow(ArgumentError);
  });

  it('requires numeric event ids in stats URLs', () => {
    expect(() => parseEventRef('https://www.hltv.org/stats/matches?event=not-an-id')).toThrow(ArgumentError);
  });
});

describe('hltv row identity contract', () => {
  it('extracts ids only from first-party HLTV URLs', () => {
    expect(extractIdFromUrl('https://www.hltv.org/player/3741/niko', 'player')).toBe('3741');
    expect(extractIdFromUrl('https://evil.test/player/3741/niko', 'player')).toBeNull();
    expect(extractIdFromUrl('https://', 'player')).toBeNull();
    expect(() => absolutizeUrl('https://')).toThrow(CommandExecutionError);
  });

  it('typed-fails rows missing required round-trip identities', () => {
    expect(() => assertRequiredFields([
      { rank: 1, type: 'player', id: null, url: 'https://www.hltv.org/player/3741/niko' },
    ], 'hltv search', ['rank', 'type', 'id', 'url'])).toThrow(CommandExecutionError);

    expect(() => assertRequiredFields([
      { rank: 1, type: 'player', id: '3741', url: 'https://www.hltv.org/player/3741/niko' },
    ], 'hltv search', ['rank', 'type', 'id', 'url'])).not.toThrow();
  });
});

describe('hltv team map results', () => {
  const team = '7020/team-spirit';
  afterEach(() => vi.unstubAllGlobals());

  function statsPage(rows) {
    const dom = new JSDOM(`<h1 class="context-item-name">Spirit</h1><table><tbody>${rows}</tbody></table>`);
    vi.stubGlobal('document', dom.window.document);
    return { goto: vi.fn(), wait: vi.fn(), evaluate: (read, payload) => read(payload) };
  }

  function mapRow(id, map, score, outcome) {
    return `<tr>
      <td class="time"><a href="/stats/matches/mapstatsid/${id}/spirit-vs-g2">23/11/24</a></td>
      <td class="gtSmartphone-only">EU RMR B</td><td class="smartphone-only">RMR</td>
      <td class="teamCol">G2 Head-to-head</td><td class="statsMapPlayed">${map}</td>
      <td>${score}</td><td class="${outcome === 'W' ? 'match-won' : 'match-lost'}">${outcome}</td>
    </tr>`;
  }

  it('uses the stats table for default and filtered requests', () => {
    expect(buildTeamMatchesUrl({ team }).url.pathname).toBe('/stats/teams/matches/7020/team-spirit');
    const { url } = buildTeamMatchesUrl({ team, period: '2024', map: 'nuke', offset: 100 });
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      startDate: '2024-01-01', endDate: '2024-12-31', maps: 'de_nuke', offset: '100',
    });
  });

  it('retains each map score and identity for the same date, event and opponent', async () => {
    const page = statsPage(mapRow(1, 'Nuke', '14 - 16', 'L') + mapRow(2, 'Mirage', '13 - 5', 'W')
      + mapRow(3, 'Ancient', '9 - 13', 'L'));
    const rows = await readTeamMatches(page, { team, period: '2024' }, 2);
    expect(rows).toMatchObject([
      { rank: 1, team: 'Spirit', date: '2024-11-23', opponent: 'G2', map: 'Nuke', result: 'loss', matchStatsId: '1',
        details: { teamScore: 14, opponentScore: 16, roundDiff: -2, event: 'EU RMR B' } },
      { rank: 2, map: 'Mirage', result: 'win', matchStatsId: '2', details: { roundDiff: 8 } },
    ]);
    for (const row of rows) {
      expect(extractIdFromUrl(row.details.matchUrl, 'matchStats')).toBe(row.matchStatsId);
    }
  });

  it('rejects a map without its first-party stats identity', async () => {
    const page = statsPage(mapRow(1, 'Nuke', '14 - 16', 'L').replace('/stats/', 'https://evil.test/stats/'));
    await expect(readTeamMatches(page, { team, period: '2024' }, 1)).rejects.toBeInstanceOf(CommandExecutionError);
  });
});
