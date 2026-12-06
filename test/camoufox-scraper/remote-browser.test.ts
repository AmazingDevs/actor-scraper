import { PlaywrightPlugin } from '@crawlee/browser-pool';

import {
    camoufoxOptionsFromInput,
    createRemoteLauncher,
    isGateAtCapacity,
    keepRemoteContextOnLaunchProxy,
    moveProxyIntoRemoteLaunch,
    remoteConnectHeaders,
    remoteModeFromEnv,
    remoteProxyFromUrl,
} from '../../packages/actor-scraper/camoufox-scraper/src/internals/remote-browser';

const ENDPOINT = 'ws://camofox:9377/playwright';
const ACCESS_KEY = 'k'.repeat(40);

const decodeOptions = (header: string) => JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));

describe('remoteModeFromEnv()', () => {
    it('keeps the local browser when neither variable is set', () => {
        expect(remoteModeFromEnv({})).toBeUndefined();
    });

    it('returns the endpoint and the key when both are set', () => {
        expect(remoteModeFromEnv({ CAMOFOX_WS_ENDPOINT: ` ${ENDPOINT} `, CAMOFOX_ACCESS_KEY: ACCESS_KEY })).toEqual({
            endpoint: ENDPOINT,
            accessKey: ACCESS_KEY,
        });
    });

    it('accepts a wss endpoint', () => {
        const env = { CAMOFOX_WS_ENDPOINT: 'wss://camofox.internal/playwright', CAMOFOX_ACCESS_KEY: ACCESS_KEY };
        expect(remoteModeFromEnv(env)?.endpoint).toBe('wss://camofox.internal/playwright');
    });

    it('refuses a key without an endpoint', () => {
        expect(() => remoteModeFromEnv({ CAMOFOX_ACCESS_KEY: ACCESS_KEY })).toThrow(/without CAMOFOX_WS_ENDPOINT/);
    });

    it('refuses an endpoint without a key', () => {
        expect(() => remoteModeFromEnv({ CAMOFOX_WS_ENDPOINT: ENDPOINT })).toThrow(/without CAMOFOX_ACCESS_KEY/);
    });

    it('refuses an endpoint that is not a WebSocket URL', () => {
        const env = { CAMOFOX_WS_ENDPOINT: 'http://camofox:9377/playwright', CAMOFOX_ACCESS_KEY: ACCESS_KEY };
        expect(() => remoteModeFromEnv(env)).toThrow(/ws:\/\/ or wss:\/\//);
    });

    it('refuses an endpoint that is not a URL', () => {
        const env = { CAMOFOX_WS_ENDPOINT: 'camofox:9377', CAMOFOX_ACCESS_KEY: ACCESS_KEY };
        expect(() => remoteModeFromEnv(env)).toThrow(/ws:\/\/ or wss:\/\/|not a valid URL/);
    });

    it('never puts the key in its error messages', () => {
        try {
            remoteModeFromEnv({ CAMOFOX_WS_ENDPOINT: 'ftp://x', CAMOFOX_ACCESS_KEY: ACCESS_KEY });
        } catch (error) {
            expect((error as Error).message).not.toContain(ACCESS_KEY);
            return;
        }
        throw new Error('expected remoteModeFromEnv() to throw');
    });
});

describe('camoufoxOptionsFromInput()', () => {
    it('maps the input schema defaults to a headless launch', () => {
        const schemaDefaults = { headless: true, block_images: false, block_webrtc: false, geoip: false };
        expect(camoufoxOptionsFromInput(schemaDefaults)).toEqual({
            headless: true,
            block_images: false,
            block_webrtc: false,
            geoip: false,
        });
    });

    it('runs a headful browser on the virtual display', () => {
        expect(camoufoxOptionsFromInput({ headless: false }).headless).toBe('virtual');
    });

    it('sends every Camoufox field of the schema under its camoufox-js name', () => {
        const options = camoufoxOptionsFromInput({
            headless: true,
            os: ['windows', 'macos'],
            humanize: '1.5',
            locale: ['en-US', 'de-DE'],
            fonts: ['Arial'],
            custom_fonts_only: true,
            block_images: true,
            block_webrtc: true,
            block_webgl: true,
            disable_coop: true,
            enable_cache: true,
            debug: false,
            geoip: false,
        });

        expect(options).toEqual({
            headless: true,
            os: ['windows', 'macos'],
            humanize: 1.5,
            locale: ['en-US', 'de-DE'],
            fonts: ['Arial'],
            custom_fonts_only: true,
            block_images: true,
            block_webrtc: true,
            block_webgl: true,
            disable_coop: true,
            enable_cache: true,
            debug: false,
            geoip: false,
        });
    });

    it('leaves out the Actor fields that are not Camoufox options', () => {
        const input = {
            headless: true,
            startUrls: [{ url: 'https://example.com' }],
            pageFunction: 'async () => {}',
            proxyConfiguration: { useApifyProxy: false },
        };
        expect(Object.keys(camoufoxOptionsFromInput(input))).toEqual(['headless']);
    });

    it('leaves out empty lists and an empty humanize, so camoufox-js picks its defaults', () => {
        expect(camoufoxOptionsFromInput({ os: [], locale: [], fonts: [], humanize: '  ' })).toEqual({ headless: true });
    });

    it('refuses geoip because the remote browser has no GeoIP database', () => {
        expect(() => camoufoxOptionsFromInput({ geoip: true })).toThrow(/GeoIP/);
    });

    it.each(['fast', '-1', 'Infinity'])('refuses humanize "%s"', (humanize) => {
        expect(() => camoufoxOptionsFromInput({ humanize })).toThrow(/humanize/);
    });

    it('does not share list instances with the input', () => {
        const input = { os: ['linux'] };
        const options = camoufoxOptionsFromInput(input);
        options.os!.push('windows');
        expect(input.os).toEqual(['linux']);
    });
});

describe('remoteProxyFromUrl()', () => {
    it('splits the credentials out of the URL and decodes them', () => {
        expect(remoteProxyFromUrl('http://user%40corp:p%3Ass@proxy.example.com:8000')).toEqual({
            server: 'http://proxy.example.com:8000',
            username: 'user@corp',
            password: 'p:ss',
        });
    });

    it('sends only the server for a proxy without credentials', () => {
        expect(remoteProxyFromUrl('http://proxy.example.com:8000')).toEqual({
            server: 'http://proxy.example.com:8000',
        });
    });

    it('keeps the scheme of a SOCKS proxy', () => {
        expect(remoteProxyFromUrl('socks5://10.1.2.3:1080').server).toBe('socks5://10.1.2.3:1080');
    });
});

describe('remoteConnectHeaders()', () => {
    it('carries the key, the protocol version and the options as base64url JSON', () => {
        const options = { headless: 'virtual' as const, locale: ['pt-BR'], proxy: { server: 'http://p:1' } };
        const headers = remoteConnectHeaders(ACCESS_KEY, options);

        expect(headers.Authorization).toBe(`Bearer ${ACCESS_KEY}`);
        expect(headers['x-camoufox-protocol']).toBe('1');
        expect(headers['x-camoufox-options']).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeOptions(headers['x-camoufox-options'])).toEqual(options);
    });
});

describe('createRemoteLauncher()', () => {
    it('presents itself to Crawlee as Firefox', () => {
        expect(createRemoteLauncher({ endpoint: ENDPOINT, accessKey: ACCESS_KEY }).name()).toBe('firefox');
    });
});

describe('isGateAtCapacity()', () => {
    it('recognizes the gate capacity answer in a Playwright connect error', () => {
        const error = new Error(
            'browserType.connect: WebSocket error: ws://camofox:9377/playwright 503 Service Unavailable\n{"error":"capacity"}',
        );
        expect(isGateAtCapacity(error)).toBe(true);
    });

    it.each([
        'browserType.connect: WebSocket error: ws://camofox:9377/playwright 401 Unauthorized',
        'browserType.connect: WebSocket error: ws://camofox:9377/playwright 502 Bad Gateway\n{"error":"launch_failed"}',
        'browserType.connect: WebSocket error: ws://camofox:9377/playwright 503 Service Unavailable',
    ])('treats "%s" as a final answer', (message) => {
        expect(isGateAtCapacity(new Error(message))).toBe(false);
    });
});

describe('moveProxyIntoRemoteLaunch()', () => {
    const plugin = new PlaywrightPlugin(createRemoteLauncher({ endpoint: ENDPOINT, accessKey: ACCESS_KEY }) as never, {
        launchOptions: { camofoxRemote: { headless: true, locale: ['en-US'] } } as never,
        useIncognitoPages: true,
    });

    it('hands the session proxy to the gate and clears it from the client side', () => {
        const launchContext = plugin.createLaunchContext({ proxyUrl: 'http://alice:s3cret@proxy.example.com:8000' });

        moveProxyIntoRemoteLaunch('page-1', launchContext);

        expect(launchContext.proxyUrl).toBeUndefined();
        expect((launchContext.launchOptions as Record<string, unknown>).camofoxRemote).toEqual({
            headless: true,
            locale: ['en-US'],
            proxy: { server: 'http://proxy.example.com:8000', username: 'alice', password: 's3cret' },
        });
    });

    it('launches without a proxy when the session has none', () => {
        const launchContext = plugin.createLaunchContext({});

        moveProxyIntoRemoteLaunch('page-2', launchContext);

        expect(launchContext.proxyUrl).toBeUndefined();
        expect((launchContext.launchOptions as Record<string, unknown>).camofoxRemote).toEqual({
            headless: true,
            locale: ['en-US'],
        });
    });

    it('keeps the proxy of one launch out of the next one', () => {
        moveProxyIntoRemoteLaunch('page-3', plugin.createLaunchContext({ proxyUrl: 'http://a:b@one.example.com:1' }));
        const next = plugin.createLaunchContext({});

        moveProxyIntoRemoteLaunch('page-4', next);

        expect((next.launchOptions as Record<string, any>).camofoxRemote.proxy).toBeUndefined();
    });
});

describe('keepRemoteContextOnLaunchProxy()', () => {
    it('removes the client-side proxy and the gate options before the context is created', () => {
        const launchOptions: Record<string, unknown> = {
            camofoxRemote: { headless: true, proxy: { server: 'http://p:1', password: 'x' } },
            proxy: { server: 'http://127.0.0.1:40000' },
            ignoreHTTPSErrors: true,
        };
        const pageOptions: { proxy?: unknown } = { proxy: { server: 'http://p:1', username: 'u', password: 'x' } };

        keepRemoteContextOnLaunchProxy('page-1', { launchContext: { launchOptions } }, pageOptions);

        expect(launchOptions).toEqual({ ignoreHTTPSErrors: true, viewport: null });
        expect('proxy' in pageOptions).toBe(true);
        expect({ ...launchOptions, ...pageOptions }.proxy).toBeUndefined();
    });

    it('opens every context with the window size Camoufox spoofs, even without page options', () => {
        const browserController: { launchContext: { launchOptions?: object } } = { launchContext: {} };

        keepRemoteContextOnLaunchProxy('page-1', browserController);

        expect(browserController.launchContext.launchOptions).toEqual({ viewport: null });
    });

    it('overrides a viewport passed with the page options', () => {
        const pageOptions: { viewport?: unknown } = { viewport: { width: 800, height: 600 } };

        keepRemoteContextOnLaunchProxy('page-1', { launchContext: { launchOptions: {} } }, pageOptions);

        expect(pageOptions.viewport).toBeNull();
    });
});
