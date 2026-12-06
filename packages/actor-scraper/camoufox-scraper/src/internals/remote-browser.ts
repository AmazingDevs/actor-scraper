/**
 * Remote mode: drive a Camoufox browser that runs behind a camofox gate instead of a local binary.
 *
 * The gate speaks the Playwright browser-server protocol on one WebSocket URL. Each connection gets
 * its own Camoufox, launched by the gate with the Camoufox options and the proxy sent in the
 * `x-camoufox-options` header, and destroyed when the connection closes. Remote mode is on when both
 * `CAMOFOX_WS_ENDPOINT` and `CAMOFOX_ACCESS_KEY` are set.
 */
import { setTimeout } from 'node:timers/promises';

import type { PlaywrightCrawlerOptions } from '@crawlee/playwright';
import { log } from '@crawlee/playwright';
import type { Browser } from 'playwright';
import { firefox } from 'playwright';

/** Version of the gate's wire contract this client speaks. */
export const REMOTE_PROTOCOL_VERSION = '1';

/** Covers the gate's own launch timeout (60 s by default) plus the WebSocket handshake. */
const DEFAULT_CONNECT_TIMEOUT_MILLIS = 90_000;

/** The gate answers a full house with `Retry-After: 5`. */
const CAPACITY_RETRY_MILLIS = 5_000;

export interface RemoteBrowserSettings {
    endpoint: string;
    accessKey: string;
}

/** The Camoufox fields of the input schema, under the names camoufox-js uses. */
export interface CamoufoxInput {
    os?: string[];
    humanize?: string;
    locale?: string[];
    fonts?: string[];
    custom_fonts_only?: boolean;
    block_images?: boolean;
    block_webrtc?: boolean;
    block_webgl?: boolean;
    disable_coop?: boolean;
    enable_cache?: boolean;
    debug?: boolean;
    geoip?: boolean;
    headless?: boolean;
}

export interface RemoteProxy {
    server: string;
    username?: string;
    password?: string;
}

/** Options the gate passes to camoufox-js when it launches the browser for one connection. */
export interface RemoteCamoufoxOptions {
    headless: true | 'virtual';
    os?: string[];
    humanize?: number;
    locale?: string[];
    fonts?: string[];
    custom_fonts_only?: boolean;
    block_images?: boolean;
    block_webrtc?: boolean;
    block_webgl?: boolean;
    disable_coop?: boolean;
    enable_cache?: boolean;
    debug?: boolean;
    geoip?: false;
    proxy?: RemoteProxy;
}

/** Launch options as the remote launcher reads them: only `camofoxRemote` and `timeout` matter. */
export interface RemoteLaunchOptions {
    camofoxRemote?: RemoteCamoufoxOptions;
    timeout?: number;
}

/**
 * Stands in for Playwright's `firefox` BrowserType in Crawlee's launch context. Crawlee calls only
 * `name()` and, with incognito pages, `launch()`.
 */
export interface RemoteLauncher {
    name(): 'firefox';
    launch(launchOptions?: RemoteLaunchOptions): Promise<Browser>;
}

const BOOLEAN_FIELDS = [
    'custom_fonts_only',
    'block_images',
    'block_webrtc',
    'block_webgl',
    'disable_coop',
    'enable_cache',
    'debug',
] as const;

const LIST_FIELDS = ['os', 'locale', 'fonts'] as const;

/**
 * Reads remote mode from the environment. Returns `undefined` when neither variable is set, so the
 * Actor keeps launching Camoufox locally. Setting only one of the two is a configuration error.
 */
export function remoteModeFromEnv(env: NodeJS.ProcessEnv = process.env): RemoteBrowserSettings | undefined {
    const endpoint = env.CAMOFOX_WS_ENDPOINT?.trim() ?? '';
    const accessKey = env.CAMOFOX_ACCESS_KEY ?? '';

    if (!endpoint && !accessKey) return undefined;
    if (!endpoint) throw new Error('CAMOFOX_ACCESS_KEY is set without CAMOFOX_WS_ENDPOINT. Set both or neither.');
    if (!accessKey) throw new Error('CAMOFOX_WS_ENDPOINT is set without CAMOFOX_ACCESS_KEY. Set both or neither.');

    let url: URL;
    try {
        url = new URL(endpoint);
    } catch {
        throw new Error('CAMOFOX_WS_ENDPOINT is not a valid URL.');
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        throw new Error('CAMOFOX_WS_ENDPOINT must be a ws:// or wss:// URL, for example ws://camofox:9377/playwright.');
    }

    return { endpoint, accessKey };
}

/**
 * Picks the Camoufox fields from the Actor input and converts them to what the gate expects:
 * `humanize` as a number, `headless: false` as a virtual display. Unset fields and empty lists are
 * left out, so camoufox-js applies its own defaults.
 */
export function camoufoxOptionsFromInput(input: CamoufoxInput): RemoteCamoufoxOptions {
    if (input.geoip === true) {
        throw new Error(
            'The remote camofox browser has no GeoIP database, so "geoip" must stay off. ' +
                'Set "locale" instead; timezone and geolocation can be set from a pre-navigation hook.',
        );
    }

    const options: RemoteCamoufoxOptions = {
        headless: input.headless === false ? 'virtual' : true,
    };

    for (const field of LIST_FIELDS) {
        const value = input[field];
        if (value && value.length > 0) options[field] = [...value];
    }

    for (const field of BOOLEAN_FIELDS) {
        const value = input[field];
        if (typeof value === 'boolean') options[field] = value;
    }

    if (input.humanize !== undefined && input.humanize !== null && input.humanize.trim() !== '') {
        const humanize = Number(input.humanize);
        if (!Number.isFinite(humanize) || humanize < 0) {
            throw new Error('"humanize" must be a non-negative number of seconds.');
        }
        options.humanize = humanize;
    }

    if (input.geoip === false) options.geoip = false;

    return options;
}

/** Converts a Crawlee proxy URL into the proxy object the gate hands to Camoufox. */
export function remoteProxyFromUrl(proxyUrl: string): RemoteProxy {
    const url = new URL(proxyUrl);
    const proxy: RemoteProxy = { server: `${url.protocol}//${url.host}` };
    if (url.username) proxy.username = decodeURIComponent(url.username);
    if (url.password) proxy.password = decodeURIComponent(url.password);
    return proxy;
}

/** Headers of the WebSocket upgrade that asks the gate for one browser. */
export function remoteConnectHeaders(accessKey: string, options: RemoteCamoufoxOptions): Record<string, string> {
    return {
        Authorization: `Bearer ${accessKey}`,
        'x-camoufox-protocol': REMOTE_PROTOCOL_VERSION,
        'x-camoufox-options': Buffer.from(JSON.stringify(options), 'utf8').toString('base64url'),
    };
}

/**
 * Whether a failed connect is the gate's "all browsers busy" answer (503 `{"error":"capacity"}`).
 * Playwright puts the HTTP status line and the response body into the error message.
 */
export function isGateAtCapacity(error: unknown): boolean {
    const message = error instanceof Error ? error.message : '';
    return /\b503\b/.test(message) && message.includes('"capacity"');
}

/**
 * Crawlee treats any launch error as critical and stops the whole crawl, so a full gate is waited
 * out here, within the launch timeout. Every other refusal (key, options, version) fails at once.
 */
export function createRemoteLauncher({ endpoint, accessKey }: RemoteBrowserSettings): RemoteLauncher {
    return {
        name: () => 'firefox',
        async launch(launchOptions: RemoteLaunchOptions = {}) {
            const { camofoxRemote = { headless: true }, timeout = DEFAULT_CONNECT_TIMEOUT_MILLIS } = launchOptions;
            const headers = remoteConnectHeaders(accessKey, camofoxRemote);
            const deadline = Date.now() + timeout;
            for (;;) {
                try {
                    return await firefox.connect(endpoint, { headers, timeout: Math.max(deadline - Date.now(), 1) });
                } catch (error) {
                    if (!isGateAtCapacity(error) || Date.now() + CAPACITY_RETRY_MILLIS >= deadline) throw error;
                    log.warning(
                        `The camofox gate has no free browser; asking again in ${CAPACITY_RETRY_MILLIS / 1000} s.`,
                    );
                    await setTimeout(CAPACITY_RETRY_MILLIS);
                }
            }
        },
    };
}

interface LaunchContextLike {
    proxyUrl?: string;
    launchOptions?: object;
}

/**
 * Pre-launch hook. A remote browser cannot use Crawlee's client-side proxy plumbing: Crawlee would
 * point the browser at proxy servers on the Actor's own 127.0.0.1. So the session's proxy URL goes to
 * the gate with the launch, and `proxyUrl` is cleared so Crawlee starts none of those local servers.
 * Runs after Crawlee's own hook that assigns the session's proxy URL.
 */
export function moveProxyIntoRemoteLaunch(_pageId: string, launchContext: LaunchContextLike): void {
    const launchOptions = (launchContext.launchOptions ?? {}) as RemoteLaunchOptions;
    const camofoxRemote = launchOptions.camofoxRemote ?? { headless: true };
    const { proxyUrl } = launchContext;

    launchOptions.camofoxRemote = proxyUrl ? { ...camofoxRemote, proxy: remoteProxyFromUrl(proxyUrl) } : camofoxRemote;
    launchContext.launchOptions = launchOptions;
    launchContext.proxyUrl = undefined;
}

interface BrowserControllerLike {
    launchContext: { launchOptions?: object };
}

/**
 * Pre-page-create hook. Incognito pages copy the launch options into `newContext()`, and Crawlee adds
 * the session proxy to the page options. The browser already sits behind the session's proxy, so
 * the context gets no proxy of its own, and the gate options (with proxy credentials) stay off the wire.
 * The context also gets `viewport: null`: the window size is the one Camoufox spoofs, and the served
 * Camoufox build rejects any context that sets a viewport (its Juggler protocol lacks `isMobile`).
 */
export function keepRemoteContextOnLaunchProxy(
    _pageId: string,
    browserController: BrowserControllerLike,
    pageOptions?: { proxy?: unknown; viewport?: unknown },
): void {
    const launchOptions = (browserController.launchContext.launchOptions ?? {}) as Record<string, unknown>;
    delete launchOptions.camofoxRemote;
    delete launchOptions.proxy;
    launchOptions.viewport = null;
    browserController.launchContext.launchOptions = launchOptions;
    if (pageOptions) {
        pageOptions.proxy = undefined;
        pageOptions.viewport = null;
    }
}

/**
 * The crawler options that switch a PlaywrightCrawler to the remote browser: one gate connection
 * (one Camoufox) per proxy URL, pages as incognito contexts of it.
 */
export function remoteBrowserCrawlerOptions(
    settings: RemoteBrowserSettings,
    input: CamoufoxInput,
): Pick<PlaywrightCrawlerOptions, 'launchContext' | 'browserPoolOptions'> {
    const launchOptions: RemoteLaunchOptions = { camofoxRemote: camoufoxOptionsFromInput(input) };
    return {
        launchContext: {
            launcher: createRemoteLauncher(settings),
            launchOptions,
            useIncognitoPages: true,
            // The proxy is fixed when the gate launches the browser, so a browser serves one proxy URL only.
            browserPerProxy: true,
        } as unknown as PlaywrightCrawlerOptions['launchContext'],
        browserPoolOptions: {
            // Camoufox builds its own fingerprint inside the browser.
            useFingerprints: false,
            preLaunchHooks: [moveProxyIntoRemoteLaunch],
            prePageCreateHooks: [keepRemoteContextOnLaunchProxy],
        },
    };
}
