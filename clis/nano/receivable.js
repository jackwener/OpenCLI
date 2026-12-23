// nano receivable — incoming blocks sent to a Nano (XNO) address and not yet received by it.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    NANO_RPC_HOST,
    blockUrl,
    nanoRpc,
    rawToXno,
    requireAddress,
    requireLimit,
} from './utils.js';

cli({
    site: 'nano',
    name: 'receivable',
    access: 'read',
    description: 'Incoming Nano (XNO) payments waiting to be received by an address',
    domain: NANO_RPC_HOST,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'address', positional: true, required: true, help: 'Nano address (nano_...)' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of blocks (1-100)' },
    ],
    columns: ['rank', 'hash', 'sender', 'amount_xno', 'amount_raw', 'url'],
    func: async (args) => {
        const address = requireAddress(args.address, 'nano receivable');
        const limit = requireLimit(args.limit, 20, 100);
        const data = await nanoRpc(
            { action: 'receivable', account: address, count: String(limit), source: 'true' },
            'nano receivable',
        );
        // Nothing waiting: "blocks": "" (or an empty object).
        const blocks = data.blocks === '' ? {} : data.blocks;
        if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks)) {
            throw new CommandExecutionError('nano receivable: node returned malformed payload: blocks must be an object');
        }
        const entries = Object.entries(blocks);
        if (!entries.length) {
            throw new EmptyResultError('nano receivable', `Nothing is waiting to be received by ${address}.`);
        }
        return entries.slice(0, limit).map(([hash, block], i) => ({
            rank: i + 1,
            hash,
            sender: String(block?.source ?? ''),
            amount_xno: rawToXno(block?.amount),
            amount_raw: String(block?.amount),
            url: blockUrl(hash),
        }));
    },
});
