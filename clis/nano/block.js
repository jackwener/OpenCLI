// nano block — one Nano (XNO) block by hash: account, subtype, amount, balance after it, confirmation.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    NANO_RPC_HOST,
    blockUrl,
    isoFromSeconds,
    nanoRpc,
    rawToXno,
    requireHash,
} from './utils.js';

cli({
    site: 'nano',
    name: 'block',
    access: 'read',
    description: 'One Nano (XNO) block by hash (from `nano history` or `nano receivable`)',
    domain: NANO_RPC_HOST,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'hash', positional: true, required: true, help: 'Block hash (64 hex characters)' },
    ],
    columns: [
        'hash',
        'account',
        'subtype',
        'destination',
        'source_block',
        'amount_xno',
        'amount_raw',
        'balance_xno',
        'height',
        'confirmed',
        'time',
        'url',
    ],
    func: async (args) => {
        const hash = requireHash(args.hash, 'nano block');
        const data = await nanoRpc(
            { action: 'block_info', hash, json_block: 'true' },
            'nano block',
            { notFound: ['Block not found'] },
        );
        if (!data.block_account || !data.contents || typeof data.contents !== 'object') {
            throw new CommandExecutionError('nano block: node returned malformed payload: block_account / contents missing');
        }
        const subtype = String(data.subtype ?? data.contents.type ?? '');
        // A send's link is the destination account; a receive's / open's link is the
        // hash of the send it pockets (pass it to `nano block` to see the sender).
        const isSend = subtype === 'send';
        const isReceive = subtype === 'receive' || subtype === 'open';
        return [{
            hash,
            account: String(data.block_account),
            subtype,
            destination: isSend ? String(data.contents.link_as_account ?? '') : '',
            source_block: isReceive ? String(data.contents.link ?? '') : '',
            amount_xno: data.amount === undefined ? '' : rawToXno(data.amount),
            amount_raw: data.amount === undefined ? '' : String(data.amount),
            balance_xno: rawToXno(data.balance ?? data.contents.balance),
            height: Number(data.height),
            confirmed: String(data.confirmed) === 'true',
            time: isoFromSeconds(data.local_timestamp),
            url: blockUrl(hash),
        }];
    },
});
