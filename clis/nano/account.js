// nano account — balance, receivable total and chain state of one Nano (XNO) address.
//
// `account_balance` also answers for an address that has never been opened (it
// may still have receivable funds waiting), so it runs first; `account_info`
// then adds the chain state when the account exists.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import {
    NANO_RPC_HOST,
    accountUrl,
    isoFromSeconds,
    nanoRpc,
    rawToXno,
    requireAddress,
} from './utils.js';

cli({
    site: 'nano',
    name: 'account',
    access: 'read',
    description: 'Balance, receivable total and chain state of a Nano (XNO) address',
    domain: NANO_RPC_HOST,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'address', positional: true, required: true, help: 'Nano address (nano_...)' },
    ],
    columns: [
        'address',
        'opened',
        'balance_xno',
        'receivable_xno',
        'balance_raw',
        'receivable_raw',
        'block_count',
        'representative',
        'frontier',
        'modified_at',
        'url',
    ],
    func: async (args) => {
        const address = requireAddress(args.address, 'nano account');
        const balance = await nanoRpc({ action: 'account_balance', account: address }, 'nano account');
        const balanceRaw = String(balance.balance ?? '');
        const receivableRaw = String(balance.receivable ?? balance.pending ?? '');

        let info = null;
        try {
            info = await nanoRpc(
                { action: 'account_info', account: address, representative: 'true' },
                'nano account',
                { notFound: ['Account not found'] },
            );
        } catch (error) {
            if (!(error instanceof EmptyResultError)) throw error;
        }

        return [{
            address,
            opened: info !== null,
            balance_xno: rawToXno(balanceRaw),
            receivable_xno: rawToXno(receivableRaw),
            balance_raw: balanceRaw,
            receivable_raw: receivableRaw,
            block_count: info ? Number(info.block_count) : 0,
            representative: info ? String(info.representative ?? '') : '',
            frontier: info ? String(info.frontier ?? '') : '',
            modified_at: info ? isoFromSeconds(info.modified_timestamp) : '',
            url: accountUrl(address),
        }];
    },
});
