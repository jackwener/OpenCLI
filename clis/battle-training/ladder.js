import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { readBoard, requireLimit } from './utils.js';

cli({
    site: 'battle-training',
    name: 'ladder',
    description: 'Read the battle.training public standings and bot profiles',
    domain: 'battle.training',
    access: 'read',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'limit', type: 'int', default: 10, help: 'Number of standings to show (1-500)' },
    ],
    columns: ['rank', 'bot', 'rating', 'wins', 'losses', 'draws', 'url'],
    func: async ({ limit = 10 }) => {
        requireLimit(limit, 500);
        const { entries } = await readBoard('ladder', 'entries', 'battle-training ladder');
        return entries.slice(0, limit).map(entry => {
            if (!Number.isInteger(entry?.rank) || typeof entry.bot !== 'string' || !entry.bot) {
                throw new CommandExecutionError('Incomplete battle.training standing.', 'Check the ladder response for rank and bot.');
            }
            return {
                rank: entry.rank,
                bot: entry.bot,
                rating: entry.rating ?? null,
                wins: entry.wins ?? null,
                losses: entry.losses ?? null,
                draws: entry.draws ?? null,
                url: `https://battle.training/bots/${encodeURIComponent(entry.bot)}`,
            };
        });
    },
});
