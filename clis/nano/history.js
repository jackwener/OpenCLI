// nano history — the newest confirmed send / receive blocks of a Nano (XNO) address.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    NANO_RPC_HOST,
    blockUrl,
    isoFromSeconds,
    nanoRpc,
    rawToXno,
    requireAddress,
    requireLimit,
} from './utils.js';

cli({
    site: 'nano',
    name: 'history',
    access: 'read',
    description: 'Newest send / receive blocks of a Nano (XNO) address, newest first',
    domain: NANO_RPC_HOST,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'address', positional: true, required: true, help: 'Nano address (nano_...)' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of blocks (1-100)' },
    ],
    columns: ['rank', 'hash', 'type', 'counterparty', 'amount_xno', 'amount_raw', 'height', 'confirmed', 'time', 'url'],
    func: async (args) => {
        const address = requireAddress(args.address, 'nano history');
        const limit = requireLimit(args.limit, 20, 100);
        const data = await nanoRpc(
            { action: 'account_history', account: address, count: String(limit) },
            'nano history',
        );
        // An address with no blocks answers "history": "" (not an array).
        if (data.history === '' || (Array.isArray(data.history) && data.history.length === 0)) {
            throw new EmptyResultError('nano history', `${address} has no blocks yet (not opened).`);
        }
        if (!Array.isArray(data.history)) {
            throw new CommandExecutionError('nano history: node returned malformed payload: history must be an array');
        }
        return data.history.slice(0, limit).map((block, i) => ({
            rank: i + 1,
            hash: String(block.hash ?? ''),
            type: String(block.type ?? ''),
            counterparty: String(block.account ?? ''),
            amount_xno: rawToXno(block.amount),
            amount_raw: String(block.amount),
            height: Number(block.height),
            confirmed: String(block.confirmed) === 'true',
            time: isoFromSeconds(block.local_timestamp),
            url: blockUrl(String(block.hash ?? '')),
        }));
    },
});
