/**
 * Runs the remote-mode options in a real PlaywrightCrawler, and the remote launcher on its own, against
 * a real HTTP server that stands where the gate would be. The server records each WebSocket upgrade
 * and refuses it with the gate's status codes, so these tests show what Crawlee's hook order actually
 * puts on the wire and how the launcher reacts to the gate's answers.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Configuration, PlaywrightCrawler, ProxyConfiguration } from '@crawlee/playwright';

import {
    createRemoteLauncher,
    remoteBrowserCrawlerOptions,
} from '../../packages/actor-scraper/camoufox-scraper/src/internals/remote-browser';

const ACCESS_KEY = 'remote-browser-crawler-test-key-0123456789';

const UNAUTHORIZED = { status: '401 Unauthorized', body: '', extra: 'WWW-Authenticate: Bearer\r\n' };
const AT_CAPACITY = { status: '503 Service Unavailable', body: '{"error":"capacity"}', extra: 'Retry-After: 5\r\n' };

/** Answers the upgrades in order with `answers`; the last answer repeats. */
async function startRecordingGate(answers: (typeof UNAUTHORIZED)[]) {
    const upgrades: { url?: string; headers: IncomingHttpHeaders; at: number }[] = [];
    const server = createServer((_req, res) => res.writeHead(404).end());
    server.on('upgrade', (req, socket) => {
        upgrades.push({ url: req.url, headers: req.headers, at: Date.now() });
        const { status, body, extra } = answers[Math.min(upgrades.length, answers.length) - 1];
        socket.end(
            `HTTP/1.1 ${status}\r\n${extra}Content-Type: application/json\r\n` +
                `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        endpoint: `ws://127.0.0.1:${port}/playwright`,
        upgrades,
        close: async () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function crawlOnce(endpoint: string, proxyConfiguration?: ProxyConfiguration) {
    const crawler = new PlaywrightCrawler(
        {
            ...remoteBrowserCrawlerOptions(
                { endpoint, accessKey: ACCESS_KEY },
                { headless: false, locale: ['pt-BR'], block_images: true, geoip: false },
            ),
            proxyConfiguration,
            maxRequestRetries: 0,
            requestHandler: async () => {
                throw new Error('the page must not open while the gate refuses every browser');
            },
        },
        new Configuration({ persistStorage: false, purgeOnStart: true }),
    );
    return crawler.run(['https://example.com/']);
}

const decodeOptions = (headers: IncomingHttpHeaders) =>
    JSON.parse(Buffer.from(String(headers['x-camoufox-options']), 'base64url').toString('utf8'));

describe('remote mode in a real PlaywrightCrawler', () => {
    let gate: Awaited<ReturnType<typeof startRecordingGate>>;

    beforeEach(async () => {
        gate = await startRecordingGate([UNAUTHORIZED]);
    });

    afterEach(async () => {
        await gate.close();
    });

    it('asks the gate for a browser with the key, the protocol and the Camoufox options', async () => {
        await expect(crawlOnce(gate.endpoint)).rejects.toThrow(/Failed to launch browser/);

        expect(gate.upgrades).toHaveLength(1);
        const [{ url, headers }] = gate.upgrades;
        expect(url).toBe('/playwright');
        expect(headers.authorization).toBe(`Bearer ${ACCESS_KEY}`);
        expect(headers['x-camoufox-protocol']).toBe('1');
        expect(headers.origin).toBeUndefined();
        expect(decodeOptions(headers)).toEqual({
            headless: 'virtual',
            locale: ['pt-BR'],
            block_images: true,
            geoip: false,
        });
    });

    it('sends the session proxy with its credentials to the gate after Crawlee assigns it', async () => {
        const proxyConfiguration = new ProxyConfiguration({
            proxyUrls: ['http://crawler%40corp:pa%3Ass@proxy.example.com:8000'],
        });

        await expect(crawlOnce(gate.endpoint, proxyConfiguration)).rejects.toThrow(/Failed to launch browser/);

        expect(gate.upgrades).toHaveLength(1);
        expect(decodeOptions(gate.upgrades[0].headers).proxy).toEqual({
            server: 'http://proxy.example.com:8000',
            username: 'crawler@corp',
            password: 'pa:ss',
        });
    });
});

describe('remote launcher against the gate answers', () => {
    it('waits out a full gate and fails at once on any other refusal', async () => {
        const gate = await startRecordingGate([AT_CAPACITY, UNAUTHORIZED]);
        try {
            const launcher = createRemoteLauncher({ endpoint: gate.endpoint, accessKey: ACCESS_KEY });

            await expect(launcher.launch({ camofoxRemote: { headless: true } })).rejects.toThrow(/401 Unauthorized/);

            expect(gate.upgrades).toHaveLength(2);
            expect(gate.upgrades[1].at - gate.upgrades[0].at).toBeGreaterThanOrEqual(4_900);
        } finally {
            await gate.close();
        }
    });

    it('gives up on a full gate when the launch timeout runs out', async () => {
        const gate = await startRecordingGate([AT_CAPACITY]);
        try {
            const launcher = createRemoteLauncher({ endpoint: gate.endpoint, accessKey: ACCESS_KEY });

            await expect(launcher.launch({ camofoxRemote: { headless: true }, timeout: 3_000 })).rejects.toThrow(
                /503 Service Unavailable/,
            );

            expect(gate.upgrades).toHaveLength(1);
        } finally {
            await gate.close();
        }
    });
});
