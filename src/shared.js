'use strict';

const path = require('path');

/**
 * Shared Playwright & Chrome configuration helpers used by server.js and worker.js.
 */

const BASE_CHROME_ARGS = [
    '--disable-notifications',
    '--disable-dev-shm-usage',
    '--no-sandbox',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-hang-monitor',
];

const WORKER_CHROME_ARGS = [
    ...BASE_CHROME_ARGS,
    '--disable-gpu-compositing',
    '--disable-software-rasterizer',
    // Keep 1GB V8 heap limit to prevent OOM crashes on heavy Facebook pages
    '--js-flags=--max-old-space-size=1024 --expose-gc',
    '--aggressive-cache-discard',
    // Anti-detection flags
    '--disable-blink-features=AutomationControlled',
    '--disable-features=IsolateOrigins,site-per-process,TranslateUI',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-infobars',
];

function buildProxy(proxyObj) {
    if (!proxyObj || !proxyObj.ip || !proxyObj.port) return undefined;
    const p = { server: `http://${proxyObj.ip}:${proxyObj.port}` };
    if (proxyObj.user && proxyObj.pass) {
        p.username = proxyObj.user;
        p.password = proxyObj.pass;
    }
    return p;
}

function safeProfileDir(chromeDataDir, profileName) {
    const safe = String(profileName)
        .split('')
        .map(c => (/^[\p{L}\p{N}]$/u.test(c) ? c : '_'))
        .join('');
    return path.join(chromeDataDir, safe);
}

function safeFileSlug(name) {
    const safe = String(name)
        .split('')
        .map(c => (/^[\p{L}\p{N}]$/u.test(c) ? c : '_'))
        .join('');
    return safe || 'profile';
}

module.exports = {
    BASE_CHROME_ARGS,
    WORKER_CHROME_ARGS,
    buildProxy,
    safeProfileDir,
    safeFileSlug,
};
