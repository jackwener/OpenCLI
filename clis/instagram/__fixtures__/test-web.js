import { JSDOM } from 'jsdom';
import { afterEach, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';

const doms = [];
afterEach(() => { for (const dom of doms.splice(0)) dom.window.close(); });

// Exercise the actual page script, including the history route and request attribution.
export function webFixture(command, batches, { username = 'fixture', limit = 12, origin = 'https://www.instagram.com' } = {}) {
    const dom = new JSDOM('<body></body>', { url: origin, runScripts: 'outside-only' });
    doms.push(dom);
    const { window } = dom;
    const requests = [];
    let batch = 0;
    class Xhr extends window.EventTarget {
        open(method, url) { this.url = url; }
        send(body) {
            requests.push(this.url);
            const { json, text, status = 200 } = this.reply;
            this.status = status;
            this.responseType = this.reply.responseType ?? 'text';
            this.response = json;
            this.responseText = text ?? JSON.stringify(json);
            this.dispatchEvent(new window.Event('load'));
        }
    }
    window.XMLHttpRequest = Xhr;
    const send = () => {
        for (const reply of batches[batch++] || []) {
            const xhr = new window.XMLHttpRequest();
            xhr.reply = reply;
            xhr.open('POST', reply.path || '/api/graphql');
            xhr.send(new URLSearchParams({
                fb_api_req_friendly_name: reply.name || (command === 'profile' ? 'PolarisProfilePageContentQuery' : 'PolarisProfilePostsQuery'),
                variables: JSON.stringify({ username: 'fixture', ...reply.variables }),
            }).toString());
        }
    };
    window.addEventListener('popstate', send);
    window.scrollTo = vi.fn(send);
    const page = { goto: vi.fn(), wait: vi.fn(), evaluate: vi.fn(async script => ({ session: 'test', data: await window.eval(script) })) };
    const run = (args = { username, limit }) => getRegistry().get(`instagram/${command}`).func(page, args);
    return { window, page, requests, run };
}
