import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { rawToXno } from './utils.js';
import './account.js';
import './history.js';
import './receivable.js';
import './block.js';

const GENESIS = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const BURN = 'nano_1111111111111111111111111111111111111111111111111111hifc8npp';
const SENDER = 'nano_3d7oy1xifow4qsxc6iga9mir4oibm4osmg4jep9bf5gmzouzy33a5ke3umz9';
const HASH = '000004B570F61776C7F35DCCD67F2C6FB72316BC6786876E8139B5DEE2905B12';

function rpcMock(answers) {
    // answers: action -> payload (or function of the request body)
    return vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        const answer = answers[body.action];
        const payload = typeof answer === 'function' ? answer(body) : answer;
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('nano rawToXno', () => {
    it('converts raw to XNO exactly, without float rounding', () => {
        expect(rawToXno('1000000000000000000000000000000')).toBe('1');
        expect(rawToXno('0')).toBe('0');
        expect(rawToXno('1')).toBe('0.000000000000000000000000000001');
        expect(rawToXno('325586539664609129644855132177')).toBe('0.325586539664609129644855132177');
        expect(rawToXno('2309418301431779301202604311183361')).toBe('2309.418301431779301202604311183361');
    });

    it('rejects a non-integer amount', () => {
        expect(() => rawToXno('1.5')).toThrow(CommandExecutionError);
    });
});

describe('nano account', () => {
    const cmd = getRegistry().get('nano/account');

    it('posts account_balance and account_info to the public node and maps the row', async () => {
        const fetchMock = rpcMock({
            account_balance: { balance: '325586539664609129644855132177', receivable: '2309418301431779301202604311183361' },
            account_info: {
                frontier: '023B94B7D27B311666C8636954FE17F1FD2EAA97A8BAC27DE5084FBBD5C6B02C',
                balance: '325586539664609129644855132177',
                modified_timestamp: '1598514077',
                block_count: '44',
                representative: GENESIS,
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        const rows = await cmd.func({ address: GENESIS });
        expect(fetchMock.mock.calls[0][0]).toBe('https://node.somenano.com/proxy');
        expect(fetchMock.mock.calls[0][1].method).toBe('POST');
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'account_balance', account: GENESIS });
        expect(rows).toEqual([{
            address: GENESIS,
            opened: true,
            balance_xno: '0.325586539664609129644855132177',
            receivable_xno: '2309.418301431779301202604311183361',
            balance_raw: '325586539664609129644855132177',
            receivable_raw: '2309418301431779301202604311183361',
            block_count: 44,
            representative: GENESIS,
            frontier: '023B94B7D27B311666C8636954FE17F1FD2EAA97A8BAC27DE5084FBBD5C6B02C',
            modified_at: '2020-08-27T07:41:17.000Z',
            url: `https://nanexplorer.com/nano/accounts/${GENESIS}`,
        }]);
    });

    it('reports an unopened address with its receivable funds instead of failing', async () => {
        vi.stubGlobal('fetch', rpcMock({
            account_balance: { balance: '0', pending: '5000000000000000000000000000000' },
            account_info: { error: 'Account not found' },
        }));
        const [row] = await cmd.func({ address: BURN });
        expect(row).toMatchObject({ opened: false, balance_xno: '0', receivable_xno: '5', block_count: 0, frontier: '' });
    });

    it('rejects a malformed address before any request', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        await expect(cmd.func({ address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh' })).rejects.toBeInstanceOf(ArgumentError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('turns the node\'s checksum error into an ArgumentError', async () => {
        vi.stubGlobal('fetch', rpcMock({ account_balance: { error: 'Bad account number' } }));
        await expect(cmd.func({ address: BURN.slice(0, -1) + 'q' })).rejects.toBeInstanceOf(ArgumentError);
    });

    it('keeps the node\'s own error text on an HTTP 5xx answer', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Error: Connection error: network timeout' }), { status: 500 })));
        await expect(cmd.func({ address: GENESIS })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: 'nano account failed: HTTP 500: Error: Connection error: network timeout',
        });
    });

    it('surfaces HTTP 429 as a typed error', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 429 })));
        await expect(cmd.func({ address: GENESIS })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
});

describe('nano history', () => {
    const cmd = getRegistry().get('nano/history');

    it('maps account_history rows and keeps hashes that round-trip into nano block', async () => {
        const fetchMock = rpcMock({
            account_history: (body) => ({
                account: body.account,
                history: [{
                    type: 'receive',
                    account: 'nano_116xaic8yqd7mpnchufxrxi1guctzuz3m7sz3guq5mhkct14syj96quykkna',
                    amount: '80085',
                    local_timestamp: '1657123199',
                    height: '10657',
                    hash: 'B0F56C4DE358F1A51AAE32937FDA2811F0E2A65FF17636C2EE9007B1E9838C1C',
                    confirmed: 'true',
                }],
            }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const rows = await cmd.func({ address: SENDER, limit: 1 });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'account_history', account: SENDER, count: '1' });
        expect(rows).toEqual([{
            rank: 1,
            hash: 'B0F56C4DE358F1A51AAE32937FDA2811F0E2A65FF17636C2EE9007B1E9838C1C',
            type: 'receive',
            counterparty: 'nano_116xaic8yqd7mpnchufxrxi1guctzuz3m7sz3guq5mhkct14syj96quykkna',
            amount_xno: '0.000000000000000000000000080085',
            amount_raw: '80085',
            height: 10657,
            confirmed: true,
            time: '2022-07-06T15:59:59.000Z',
            url: 'https://nanexplorer.com/nano/blocks/B0F56C4DE358F1A51AAE32937FDA2811F0E2A65FF17636C2EE9007B1E9838C1C',
        }]);
    });

    it('raises EmptyResultError for an address with no blocks', async () => {
        vi.stubGlobal('fetch', rpcMock({ account_history: { account: BURN, history: '' } }));
        await expect(cmd.func({ address: BURN, limit: 5 })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('rejects an out-of-range limit instead of clamping it', async () => {
        await expect(cmd.func({ address: SENDER, limit: 500 })).rejects.toBeInstanceOf(ArgumentError);
    });
});

describe('nano receivable', () => {
    const cmd = getRegistry().get('nano/receivable');

    it('lists waiting blocks with sender and amount', async () => {
        const fetchMock = rpcMock({
            receivable: {
                blocks: {
                    [HASH]: { amount: '8419132506895788000000000', source: SENDER },
                },
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        const rows = await cmd.func({ address: BURN, limit: 2 });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ action: 'receivable', account: BURN, count: '2', source: 'true' });
        expect(rows).toEqual([{
            rank: 1,
            hash: HASH,
            sender: SENDER,
            amount_xno: '0.000008419132506895788',
            amount_raw: '8419132506895788000000000',
            url: `https://nanexplorer.com/nano/blocks/${HASH}`,
        }]);
    });

    it('raises EmptyResultError when nothing is waiting', async () => {
        vi.stubGlobal('fetch', rpcMock({ receivable: { blocks: '' } }));
        await expect(cmd.func({ address: GENESIS, limit: 5 })).rejects.toBeInstanceOf(EmptyResultError);
    });
});

describe('nano block', () => {
    const cmd = getRegistry().get('nano/block');

    it('maps a send block, with its destination', async () => {
        vi.stubGlobal('fetch', rpcMock({
            block_info: {
                block_account: SENDER,
                amount: '8419132506895788000000000',
                balance: '0',
                height: '3',
                local_timestamp: '1647794461',
                confirmed: 'true',
                contents: { type: 'state', account: SENDER, balance: '0', link: '0'.repeat(64), link_as_account: BURN },
                subtype: 'send',
            },
        }));
        const rows = await cmd.func({ hash: HASH.toLowerCase() });
        expect(rows).toEqual([{
            hash: HASH,
            account: SENDER,
            subtype: 'send',
            destination: BURN,
            source_block: '',
            amount_xno: '0.000008419132506895788',
            amount_raw: '8419132506895788000000000',
            balance_xno: '0',
            height: 3,
            confirmed: true,
            time: '2022-03-20T16:41:01.000Z',
            url: `https://nanexplorer.com/nano/blocks/${HASH}`,
        }]);
    });

    it('gives a receive block its source block hash', async () => {
        vi.stubGlobal('fetch', rpcMock({
            block_info: {
                block_account: SENDER, amount: '80085', balance: '80085', height: '10657', local_timestamp: '0', confirmed: 'true',
                contents: { type: 'state', link: HASH, link_as_account: BURN, balance: '80085' }, subtype: 'receive',
            },
        }));
        const [row] = await cmd.func({ hash: HASH });
        expect(row).toMatchObject({ subtype: 'receive', destination: '', source_block: HASH, time: '' });
    });

    it('maps "Block not found" to EmptyResultError and a bad hash to ArgumentError', async () => {
        vi.stubGlobal('fetch', rpcMock({ block_info: { error: 'Block not found' } }));
        await expect(cmd.func({ hash: '0'.repeat(63) + '1' })).rejects.toBeInstanceOf(EmptyResultError);
        await expect(cmd.func({ hash: 'xyz' })).rejects.toBeInstanceOf(ArgumentError);
    });
});
