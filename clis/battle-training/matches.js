import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { readBoard, requireLimit } from './utils.js';

function matchRow(match, bot) {
    const side = match?.a?.bot === bot ? 0 : match?.b?.bot === bot ? 1 : null;
    const player = side === 0 ? match?.a : match?.b;
    const opponent = side === 0 ? match?.b : match?.a;
    if (side === null || !opponent?.bot || !match.id || !match.status) {
        throw new CommandExecutionError('Incomplete or unrelated battle.training match.',
            'Check the bot name and the public match format.');
    }
    // The winner is the side in the set, even when individual games swap sides.
    let result = null;
    if (match.status === 'done') {
        if (![0, 1, null].includes(match.winner)) {
            throw new CommandExecutionError('Unrecognized battle.training winner.', 'Check the match result format.');
        }
        result = match.winner === null ? 'draw' : match.winner === side ? 'win' : 'loss';
    }
    const delta = Number.isFinite(player.rating_after) && Number.isFinite(player.rating_before)
        ? player.rating_after - player.rating_before : null;
    return {
        id: match.id,
        bot,
        opponent: opponent.bot,
        status: match.status,
        result,
        rating_change: delta,
        url: `https://battle.training/watch?match=${encodeURIComponent(match.id)}`,
    };
}

cli({
    site: 'battle-training',
    name: 'matches',
    description: 'Show recent battle.training sets from one bot’s perspective with replay links',
    domain: 'battle.training',
    access: 'read',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'bot', positional: true, required: true, help: 'Bot name from battle-training ladder' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of recent sets to show (1-50)' },
    ],
    columns: ['id', 'bot', 'opponent', 'status', 'result', 'rating_change', 'url'],
    func: async ({ bot, limit = 10 }) => {
        requireLimit(limit, 50);
        if (typeof bot !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(bot)) {
            throw new ArgumentError('Invalid bot name.', 'Use the bot column from opencli battle-training ladder.');
        }
        const profile = await readBoard(`bots/${bot}`, 'matches', 'battle-training matches');
        if (typeof profile.name !== 'string' || profile.name.toLowerCase() !== bot.toLowerCase()) {
            throw new CommandExecutionError('Unexpected battle.training profile.', 'Check the spelling of the bot name.');
        }
        return profile.matches.slice(0, limit).map(match => matchRow(match, profile.name));
    },
});
