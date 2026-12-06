/**
 * The built Actor, as its own process, crawls a fixture site in remote mode through a real camofox
 * gate and a credentialed HTTP proxy. The fixture host name resolves only inside the proxy, so a page
 * that loads proves the gate's browser used the proxy the Actor handed over.
 *
 * Needs a running gate whose browser can reach this machine's 127.0.0.1 (a gate process on the same
 * host), and a build of the Actor. Without CAMOFOX_E2E_WS_ENDPOINT and CAMOFOX_E2E_ACCESS_KEY the suite
 * is reported as skipped.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const GATE_ENDPOINT = process.env.CAMOFOX_E2E_WS_ENDPOINT ?? '';
const GATE_ACCESS_KEY = process.env.CAMOFOX_E2E_ACCESS_KEY ?? '';

const ACTOR_DIR = resolve(__dirname, '../../packages/actor-scraper/camoufox-scraper');
const ACTOR_MAIN = join(ACTOR_DIR, 'dist/main.js');
const FIXTURE_HOST = 'fixture.camofox.test';

const PAGES: Record<string, string> = {
    '/': '<html><head><title>Fixture home</title></head><body><a href="/second">second</a></body></html>',
    '/second': '<html><head><title>Fixture second</title></head><body>done</body></html>',
};

async function listen(server: Server): Promise<number> {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
}

function startFixtureSite() {
    const server = createServer((req, res) => {
        const body = PAGES[req.url ?? ''];
        if (!body) return res.writeHead(404).end();
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    });
    return { server, port: listen(server) };
}

/**
 * A plain HTTP proxy that requires Basic credentials and knows one host, the fixture site. It serves
 * absolute-form requests and CONNECT tunnels; everything else is refused, so the browser reaches
 * nothing but the fixture through it.
 */
function startCredentialedProxy(username: string, password: string, fixturePort: number) {
    const expected = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    const seen = { authenticated: 0, challenged: 0, hosts: new Set<string>() };

    const authorized = (req: IncomingMessage) => {
        if (req.headers['proxy-authorization'] === expected) {
            seen.authenticated += 1;
            return true;
        }
        seen.challenged += 1;
        return false;
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (!authorized(req)) {
            return res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="fixture"' }).end();
        }
        const target = new URL(req.url ?? '');
        seen.hosts.add(target.hostname);
        if (target.hostname !== FIXTURE_HOST) return res.writeHead(502).end();

        const headers = { ...req.headers };
        delete headers['proxy-authorization'];
        delete headers['proxy-connection'];
        const upstream = httpRequest(
            {
                host: '127.0.0.1',
                port: fixturePort,
                method: req.method,
                path: target.pathname + target.search,
                headers,
            },
            (answer) => {
                res.writeHead(answer.statusCode ?? 502, answer.headers);
                answer.pipe(res);
            },
        );
        upstream.on('error', () => res.writeHead(502).end());
        return req.pipe(upstream);
    });

    server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
        if (!authorized(req)) {
            client.end(
                'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\n\r\n',
            );
            return;
        }
        const hostname = (req.url ?? '').replace(/:\d+$/, '');
        seen.hosts.add(hostname);
        if (hostname !== FIXTURE_HOST) {
            client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            return;
        }
        const upstream = connect(fixturePort, '127.0.0.1', () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            upstream.write(head);
            upstream.pipe(client).pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
    });

    return { server, port: listen(server), seen };
}

async function runActor(storageDir: string, input: object) {
    const inputDir = join(storageDir, 'key_value_stores/default');
    await mkdir(inputDir, { recursive: true });
    await writeFile(join(inputDir, 'INPUT.json'), JSON.stringify(input));

    try {
        return await promisify(execFile)(process.execPath, [ACTOR_MAIN], {
            cwd: ACTOR_DIR,
            timeout: 240_000,
            maxBuffer: 32 * 1024 * 1024,
            env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                APIFY_LOCAL_STORAGE_DIR: storageDir,
                CRAWLEE_STORAGE_DIR: storageDir,
                CAMOFOX_WS_ENDPOINT: GATE_ENDPOINT,
                CAMOFOX_ACCESS_KEY: GATE_ACCESS_KEY,
            },
        });
    } catch (error) {
        const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
        throw new Error(`The Actor failed:\n${String(stdout).slice(-4000)}\n${String(stderr).slice(-4000)}`);
    }
}

async function readDataset(storageDir: string): Promise<{ url: string; title: string }[]> {
    const dir = join(storageDir, 'datasets/default');
    const files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
    return Promise.all(files.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8'))));
}

describe.skipIf(!GATE_ENDPOINT || !GATE_ACCESS_KEY)('the built Actor in remote mode against a camofox gate', () => {
    const proxyUser = 'crawler';
    const proxyPassword = randomBytes(12).toString('hex');
    let fixture: ReturnType<typeof startFixtureSite>;
    let proxy: ReturnType<typeof startCredentialedProxy>;
    let storageDir: string;

    beforeAll(async () => {
        if (!existsSync(ACTOR_MAIN)) throw new Error(`Build the Actor first: ${ACTOR_MAIN} is missing.`);
        fixture = startFixtureSite();
        proxy = startCredentialedProxy(proxyUser, proxyPassword, await fixture.port);
        await proxy.port;
        storageDir = await mkdtemp(join(tmpdir(), 'camoufox-remote-e2e-'));
    });

    afterAll(async () => {
        if (proxy) await close(proxy.server);
        if (fixture) await close(fixture.server);
        if (storageDir) await rm(storageDir, { recursive: true, force: true });
    });

    it('crawls the fixture site through the credentialed proxy and stores every page', async () => {
        const origin = `http://${FIXTURE_HOST}:${await fixture.port}`;

        const { stdout, stderr } = await runActor(storageDir, {
            startUrls: [{ url: `${origin}/` }],
            globs: [{ glob: `${origin}/*` }],
            linkSelector: 'a',
            pageFunction:
                'async function pageFunction({ page, request }) { return { url: request.url, title: await page.title() }; }',
            proxyConfiguration: {
                useApifyProxy: false,
                proxyUrls: [`http://${proxyUser}:${proxyPassword}@127.0.0.1:${await proxy.port}`],
            },
            headless: true,
            geoip: false,
            waitUntil: 'load',
            maxConcurrency: 2,
            maxRequestRetries: 0,
        });

        expect(`${stdout}${stderr}`).toContain('Using the remote Camoufox browser');
        const items = await readDataset(storageDir);
        expect(items.map(({ title }) => title).sort()).toEqual(['Fixture home', 'Fixture second']);
        expect(proxy.seen.authenticated).toBeGreaterThanOrEqual(2);
        expect([...proxy.seen.hosts]).toContain(FIXTURE_HOST);
    }, 300_000);
});
