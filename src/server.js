'use strict';

/**
 * FB Automation v2 – Lightweight Node.js HTTP + SSE Server
 * Replaces Electron (~150-300 MB RAM) with pure Node built-ins (~25-35 MB RAM).
 * Chrome itself still runs visibly (headless: false, channel: 'chrome').
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork, execFile } = require('child_process');
const { BASE_CHROME_ARGS, buildProxy, safeProfileDir, safeFileSlug } = require('./shared');

// ─────────────────────────────────────────────
//  CONFIG & PATHS
// ─────────────────────────────────────────────
const CONFIG_FILE = path.join(__dirname, 'config.json');
const UI_FILE = path.join(__dirname, '..', 'ui', 'index.html');

const CONFIG_DEFAULTS = {
    dataRoot: 'C:\\Playwright',
    port: 3456,
};

const SETTINGS_DEFAULTS = {
    webAppUrl: '',
    startTime: '06:45',
    endTime: '00:30',
    minPost: 180,
    maxPost: 360,
};

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_JSON_BYTES = 1 * 1024 * 1024;   // 1 MB
const MAX_RECENT_LOGS = 500;
const STAGGER_MS = 30_000;
const STOP_FORCE_KILL_MS = 15_000;

function readConfig() {
    let fileCfg = {};
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        }
    } catch (_) {}
    const cfg = { ...CONFIG_DEFAULTS, ...fileCfg };
    // Allow isolated test runs without mutating src/config.json
    if (process.env.DATA_ROOT) cfg.dataRoot = process.env.DATA_ROOT;
    return cfg;
}

function writeConfig(cfg) {
    const clean = {
        dataRoot: String(cfg.dataRoot || CONFIG_DEFAULTS.dataRoot).trim(),
        port: Number.isInteger(Number(cfg.port)) && Number(cfg.port) > 0 && Number(cfg.port) < 65536
            ? Number(cfg.port)
            : CONFIG_DEFAULTS.port,
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(clean, null, 4), 'utf-8');
    return clean;
}

function getPaths(cfg = readConfig()) {
    const root = cfg.dataRoot;
    return {
        DATA_ROOT: root,
        CHROME_DATA: path.join(root, 'ChromeData'),
        PROFILES_FILE: path.join(root, 'profiles.json'),
        SETTINGS_FILE: path.join(root, 'settings.json'),
        LOG_DIR: path.join(root, 'Logs'),
        IMAGES_DIR: path.join(root, 'Images'),
    };
}

function ensureDirs(paths) {
    for (const dir of [paths.DATA_ROOT, paths.CHROME_DATA, paths.LOG_DIR, paths.IMAGES_DIR]) {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }
}

ensureDirs(getPaths());

// ─────────────────────────────────────────────
//  STATE
// ─────────────────────────────────────────────
let isRunning = false;
let activeWorkers = {};    // { profileName: ChildProcess }
let profileStatuses = {};  // { profileName: 'running'|'paused'|'sleeping'|'error'|'stopped' }
let staggerTimers = [];    // Timeout handles waiting to fork workers
let pendingSpawns = 0;     // Profiles scheduled to spawn in current session
let sessionToken = 0;
let isShuttingDown = false;

const sseClients = new Set();
const recentLogs = [];

// ─────────────────────────────────────────────
//  SSE BROADCASTER
// ─────────────────────────────────────────────
function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
        try {
            res.write(payload);
        } catch (_) {
            sseClients.delete(res);
        }
    }
}

const heartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
        try {
            res.write(': ping\n\n');
        } catch (_) {
            sseClients.delete(res);
        }
    }
}, 25_000);
heartbeatTimer.unref();

// ─────────────────────────────────────────────
//  LOGGING – realtime SSE + batched disk flush
//  Buffer in RAM, flush every 15 min or 200 lines
// ─────────────────────────────────────────────
const LOG_FLUSH_INTERVAL = 900_000; // 15 phút
const LOG_FLUSH_MAX_LINES = 200;

let _logBuffer = [];
let _logFlushTimer = null;

function flushLogBuffer() {
    if (_logBuffer.length === 0) return;

    const byFile = {};
    for (const { logFile, line } of _logBuffer) {
        if (!byFile[logFile]) byFile[logFile] = [];
        byFile[logFile].push(line);
    }
    _logBuffer = [];

    for (const [logFile, lines] of Object.entries(byFile)) {
        fs.promises.appendFile(logFile, lines.join('\n') + '\n', 'utf-8').catch(() => {});
    }
}

function scheduleFlush() {
    if (_logFlushTimer) return;
    _logFlushTimer = setTimeout(() => {
        _logFlushTimer = null;
        flushLogBuffer();
    }, LOG_FLUSH_INTERVAL);
    _logFlushTimer.unref();
}

function sendLog(msg, profileName = null) {
    const ts = new Date().toLocaleTimeString('vi-VN');
    const line = profileName ? `[${ts}][${profileName}] ${msg}` : `[${ts}] ${msg}`;

    recentLogs.push(line);
    if (recentLogs.length > MAX_RECENT_LOGS) {
        recentLogs.shift();
    }
    broadcast('log', { line });

    const dateStr = new Date().toISOString().slice(0, 10);
    const logFile = path.join(getPaths().LOG_DIR, `${dateStr}.log`);
    _logBuffer.push({ logFile, line });

    if (_logBuffer.length >= LOG_FLUSH_MAX_LINES) {
        if (_logFlushTimer) {
            clearTimeout(_logFlushTimer);
            _logFlushTimer = null;
        }
        flushLogBuffer();
        return;
    }

    scheduleFlush();
}

function setProfileStatus(profileName, status) {
    profileStatuses[profileName] = status;
    broadcast('status', { profileName, status });
}

// ─────────────────────────────────────────────
//  PROFILES & SETTINGS PERSISTENCE
// ─────────────────────────────────────────────
function normalizeProxy(proxy) {
    if (!proxy || typeof proxy !== 'object') {
        return { ip: '', port: '', user: '', pass: '' };
    }
    return {
        ip: String(proxy.ip || '').trim(),
        port: String(proxy.port || '').trim(),
        user: String(proxy.user || '').trim(),
        pass: String(proxy.pass || '').trim(),
    };
}

function readProfiles() {
    const { PROFILES_FILE } = getPaths();
    if (!fs.existsSync(PROFILES_FILE)) return {};
    try {
        const raw = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf-8'));

        if (Array.isArray(raw)) {
            const migrated = {};
            for (const name of raw) {
                migrated[name] = {
                    proxy: { ip: '', port: '', user: '', pass: '' },
                    image: null,
                    minPost: null,
                    maxPost: null,
                };
            }
            writeProfiles(migrated);
            return migrated;
        }

        const normalized = {};
        for (const [key, val] of Object.entries(raw || {})) {
            const entry = val && typeof val === 'object' ? val : {};
            normalized[key] = {
                proxy: normalizeProxy(entry.proxy),
                image: entry.image || null,
                minPost: entry.minPost === undefined || entry.minPost === '' ? null : entry.minPost,
                maxPost: entry.maxPost === undefined || entry.maxPost === '' ? null : entry.maxPost,
            };
        }
        return normalized;
    } catch (e) {
        sendLog(`⚠️ Lỗi đọc profiles.json: ${e.message}`);
        return {};
    }
}

function writeProfiles(profiles) {
    const paths = getPaths();
    ensureDirs(paths);
    fs.writeFileSync(paths.PROFILES_FILE, JSON.stringify(profiles, null, 4), 'utf-8');
}

function readSettings() {
    const { SETTINGS_FILE } = getPaths();
    if (!fs.existsSync(SETTINGS_FILE)) return { ...SETTINGS_DEFAULTS };
    try {
        const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        return {
            webAppUrl: typeof raw.webAppUrl === 'string' ? raw.webAppUrl : SETTINGS_DEFAULTS.webAppUrl,
            startTime: typeof raw.startTime === 'string' ? raw.startTime : SETTINGS_DEFAULTS.startTime,
            endTime: typeof raw.endTime === 'string' ? raw.endTime : SETTINGS_DEFAULTS.endTime,
            minPost: parseInt(raw.minPost, 10) || SETTINGS_DEFAULTS.minPost,
            maxPost: parseInt(raw.maxPost, 10) || SETTINGS_DEFAULTS.maxPost,
        };
    } catch (_) {
        return { ...SETTINGS_DEFAULTS };
    }
}

function writeSettings(next) {
    const paths = getPaths();
    ensureDirs(paths);
    const current = readSettings();
    const merged = {
        webAppUrl: typeof next.webAppUrl === 'string' ? next.webAppUrl.trim() : current.webAppUrl,
        startTime: typeof next.startTime === 'string' && next.startTime.trim() ? next.startTime.trim() : current.startTime,
        endTime: typeof next.endTime === 'string' && next.endTime.trim() ? next.endTime.trim() : current.endTime,
        minPost: parseInt(next.minPost, 10) || current.minPost,
        maxPost: parseInt(next.maxPost, 10) || current.maxPost,
    };
    fs.writeFileSync(paths.SETTINGS_FILE, JSON.stringify(merged, null, 4), 'utf-8');
    return merged;
}

function removeManagedFileIfInside(imagesDir, filePath) {
    if (!filePath) return;
    try {
        const resolvedDir = path.resolve(imagesDir) + path.sep;
        const resolvedFile = path.resolve(filePath);
        if (resolvedFile.startsWith(resolvedDir) && fs.existsSync(resolvedFile)) {
            fs.unlinkSync(resolvedFile);
        }
    } catch (_) {}
}

function imageBaseNameForProfile(profileName) {
    const slug = safeFileSlug(profileName);
    const hash = crypto.createHash('sha1').update(String(profileName)).digest('hex').slice(0, 8);
    return `${slug}_${hash}`;
}

// ─────────────────────────────────────────────
//  PLAYWRIGHT LAZY LAUNCH (MANUAL LOGIN)
// ─────────────────────────────────────────────
let _chromium = null;
function getChromium() {
    if (!_chromium) {
        _chromium = require('playwright').chromium;
    }
    return _chromium;
}

function openManualBrowser(profileName, proxyObj) {
    sendLog('🔓 Đang mở trình duyệt thủ công...', profileName);

    const userDataDir = safeProfileDir(getPaths().CHROME_DATA, profileName);
    if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });

    const playwrightProxy = buildProxy(proxyObj);

    (async () => {
        try {
            const chromium = getChromium();
            const browser = await chromium.launchPersistentContext(userDataDir, {
                headless: false,
                channel: 'chrome',
                args: BASE_CHROME_ARGS,
                proxy: playwrightProxy,
            });

            const page = browser.pages()[0] || await browser.newPage();
            await page.goto('https://www.facebook.com', { timeout: 60_000 }).catch(() => {});

            browser.on('disconnected', () => {
                sendLog('🔒 Đã đóng trình duyệt thủ công.', profileName);
            });
        } catch (e) {
            sendLog(`❌ Lỗi mở trình duyệt: ${e.message}`, profileName);
        }
    })();
}

// ─────────────────────────────────────────────
//  BOT CONTROL & WORKER LIFECYCLE
// ─────────────────────────────────────────────
function clearStaggerTimers() {
    for (const t of staggerTimers) {
        clearTimeout(t);
    }
    staggerTimers = [];
    pendingSpawns = 0;
}

function stopBot() {
    clearStaggerTimers();
    sessionToken++;

    const hadRunning = isRunning;
    isRunning = false;

    const entries = Object.entries(activeWorkers);
    if (entries.length === 0) {
        if (hadRunning) {
            sendLog('🛑 Đã dừng.');
        }
        broadcast('state', { isRunning: false });
        return;
    }

    sendLog('🛑 Đang dừng tất cả tiến trình...');
    for (const [name, targetWorker] of entries) {
        try {
            targetWorker.send({ type: 'stop' });
        } catch (_) {}

        // Reference check prevents killing a newly spawned worker for the same profile
        const killTimer = setTimeout(() => {
            if (activeWorkers[name] === targetWorker) {
                try {
                    targetWorker.kill('SIGKILL');
                } catch (_) {}
                delete activeWorkers[name];
                setProfileStatus(name, 'stopped');
                if (Object.keys(activeWorkers).length === 0 && pendingSpawns === 0) {
                    isRunning = false;
                    broadcast('state', { isRunning: false });
                }
            }
        }, STOP_FORCE_KILL_MS);
        killTimer.unref();
    }
}

function startBot(payload) {
    if (isRunning) {
        return { ok: false, status: 409, error: 'Bot đang chạy.' };
    }

    const selectedProfiles = Array.isArray(payload.selectedProfiles)
        ? payload.selectedProfiles.filter(n => typeof n === 'string' && n.trim())
        : [];
    if (selectedProfiles.length === 0) {
        return { ok: false, status: 400, error: 'Chưa chọn profile nào.' };
    }

    const webAppUrl = String(payload.webAppUrl || '').trim();
    if (!webAppUrl.startsWith('https://script.google.com/')) {
        return { ok: false, status: 400, error: 'URL Google Apps Script không hợp lệ.' };
    }

    const savedSettings = writeSettings({
        webAppUrl,
        startTime: payload.startTime,
        endTime: payload.endTime,
        minPost: parseInt(payload.minPost, 10) || SETTINGS_DEFAULTS.minPost,
        maxPost: parseInt(payload.maxPost, 10) || SETTINGS_DEFAULTS.maxPost,
    });
    broadcast('settings', savedSettings);

    const allProfiles = readProfiles();
    const { CHROME_DATA } = getPaths();

    clearStaggerTimers();
    isRunning = true;
    const myToken = ++sessionToken;
    pendingSpawns = selectedProfiles.length;

    broadcast('state', { isRunning: true });
    sendLog(`🚀 Khởi động ${selectedProfiles.length} profile(s)...`);

    selectedProfiles.forEach((profileName, index) => {
        const timer = setTimeout(() => {
            if (!isRunning || sessionToken !== myToken) return;
            pendingSpawns = Math.max(0, pendingSpawns - 1);
            if (activeWorkers[profileName]) return;

            const profile = allProfiles[profileName] || {};
            spawnWorker(profileName, {
                profileName,
                proxyObj: profile.proxy || {},
                profileImage: profile.image || null,
                webAppUrl: savedSettings.webAppUrl,
                startTime: savedSettings.startTime,
                endTime: savedSettings.endTime,
                minPost: profile.minPost || savedSettings.minPost,
                maxPost: profile.maxPost || savedSettings.maxPost,
                userDataDir: safeProfileDir(CHROME_DATA, profileName),
            });
        }, index * STAGGER_MS);
        staggerTimers.push(timer);
    });

    return { ok: true };
}

function spawnWorker(profileName, workerConfig) {
    sendLog('🔧 Khởi tạo tiến trình...', profileName);

    const worker = fork(path.join(__dirname, 'worker.js'), [], {
        silent: false,
    });

    activeWorkers[profileName] = worker;

    worker.on('message', (msg) => {
        if (msg.type === 'log') {
            sendLog(msg.msg, profileName);
        } else if (msg.type === 'status') {
            setProfileStatus(profileName, msg.status);
        }
    });

    worker.on('error', (err) => {
        sendLog(`💥 Worker error: ${err.message}`, profileName);
    });

    worker.on('exit', (code, signal) => {
        sendLog(`🏁 Tiến trình kết thúc (code=${code} signal=${signal}). RAM đã giải phóng.`, profileName);

        // Only clear map entry if this is still the active worker reference for profileName
        if (activeWorkers[profileName] === worker) {
            delete activeWorkers[profileName];
            setProfileStatus(profileName, 'stopped');
        }

        if (Object.keys(activeWorkers).length === 0 && pendingSpawns === 0) {
            isRunning = false;
            broadcast('state', { isRunning: false });
            sendLog('🎉 TẤT CẢ TIẾN TRÌNH ĐÃ DỪNG!');
        }
    });

    worker.send({ type: 'start', config: workerConfig });
}

// ─────────────────────────────────────────────
//  HTTP HELPERS
// ─────────────────────────────────────────────
function sendJson(res, statusCode, body) {
    const data = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
}

function readRawBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let aborted = false;

        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                aborted = true;
                const err = new Error('Payload too large');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (!aborted) resolve(Buffer.concat(chunks));
        });

        req.on('error', (err) => {
            if (!aborted) reject(err);
        });
    });
}

async function readJsonBody(req) {
    const buf = await readRawBody(req, MAX_JSON_BYTES);
    if (buf.length === 0) return {};
    try {
        return JSON.parse(buf.toString('utf-8'));
    } catch (_) {
        const err = new Error('Invalid JSON');
        err.statusCode = 400;
        throw err;
    }
}

function openLogFolder() {
    const logDir = getPaths().LOG_DIR;
    ensureDirs(getPaths());
    if (process.platform === 'win32') {
        execFile('explorer.exe', [logDir], () => {});
    } else if (process.platform === 'darwin') {
        execFile('open', [logDir], () => {});
    } else {
        execFile('xdg-open', [logDir], () => {});
    }
}

function openBrowserUrl(url) {
    if (process.platform === 'win32') {
        execFile('cmd.exe', ['/c', 'start', '', url], () => {});
    } else if (process.platform === 'darwin') {
        execFile('open', [url], () => {});
    } else {
        execFile('xdg-open', [url], () => {});
    }
}

// ─────────────────────────────────────────────
//  HTTP ROUTER
// ─────────────────────────────────────────────
async function handleRequest(req, res) {
    const method = req.method || 'GET';
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsed.pathname;

    try {
        // ── UI ──
        if (method === 'GET' && pathname === '/') {
            const html = fs.readFileSync(UI_FILE);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'Content-Length': html.length,
            });
            res.end(html);
            return;
        }

        // ── SSE Stream ──
        if (method === 'GET' && pathname === '/api/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.flushHeaders?.();
            sseClients.add(res);

            const initPayload = {
                isRunning,
                statuses: profileStatuses,
                recentLogs,
                profiles: readProfiles(),
                settings: readSettings(),
                config: readConfig(),
            };
            res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);

            req.on('close', () => {
                sseClients.delete(res);
            });
            return;
        }

        // ── Profiles ──
        if (method === 'GET' && pathname === '/api/profiles') {
            sendJson(res, 200, readProfiles());
            return;
        }

        if (method === 'POST' && pathname === '/api/profiles') {
            const body = await readJsonBody(req);
            const name = String(body.name || '').trim();
            if (!name) {
                sendJson(res, 400, { error: 'Vui lòng nhập tên Profile!' });
                return;
            }
            const profiles = readProfiles();
            const minPost = body.minPost ? parseInt(body.minPost, 10) || null : null;
            const maxPost = body.maxPost ? parseInt(body.maxPost, 10) || null : null;
            if (!profiles[name]) {
                profiles[name] = {
                    proxy: normalizeProxy(body.proxy),
                    image: null,
                    minPost,
                    maxPost,
                };
            } else {
                profiles[name].proxy = normalizeProxy(body.proxy);
                profiles[name].minPost = minPost;
                profiles[name].maxPost = maxPost;
            }
            writeProfiles(profiles);
            broadcast('profiles', profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name
        const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
        if (profileMatch && method === 'DELETE') {
            const name = decodeURIComponent(profileMatch[1]);
            const profiles = readProfiles();
            delete profiles[name];
            delete profileStatuses[name];
            writeProfiles(profiles);
            broadcast('profiles', profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/delay
        const delayMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/delay$/);
        if (delayMatch && method === 'PATCH') {
            const name = decodeURIComponent(delayMatch[1]);
            const body = await readJsonBody(req);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            const minVal = body.minPost ? parseInt(body.minPost, 10) || null : null;
            const maxVal = body.maxPost ? parseInt(body.maxPost, 10) || null : null;
            if (minVal && maxVal && minVal > maxVal) {
                sendJson(res, 400, { error: 'Min delay không được lớn hơn Max delay.' });
                return;
            }
            profiles[name].minPost = minVal;
            profiles[name].maxPost = maxVal;
            writeProfiles(profiles);
            broadcast('profiles', profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/image
        const imageMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/image$/);
        if (imageMatch && method === 'POST') {
            const name = decodeURIComponent(imageMatch[1]);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }

            const rawFilename = req.headers['x-filename'];
            const decodedName = rawFilename ? decodeURIComponent(String(rawFilename)) : '';
            const ext = path.extname(decodedName).toLowerCase();
            if (!ALLOWED_IMAGE_EXTS.has(ext)) {
                sendJson(res, 400, { error: 'Chỉ hỗ trợ ảnh JPG, JPEG, PNG, WEBP, GIF.' });
                return;
            }

            const buffer = await readRawBody(req, MAX_IMAGE_BYTES);
            if (buffer.length === 0) {
                sendJson(res, 400, { error: 'File ảnh rỗng.' });
                return;
            }

            const paths = getPaths();
            ensureDirs(paths);

            const targetPath = path.join(paths.IMAGES_DIR, `${imageBaseNameForProfile(name)}${ext}`);
            if (profiles[name].image && path.resolve(profiles[name].image) !== path.resolve(targetPath)) {
                removeManagedFileIfInside(paths.IMAGES_DIR, profiles[name].image);
            }

            fs.writeFileSync(targetPath, buffer);
            profiles[name].image = targetPath;
            writeProfiles(profiles);
            broadcast('profiles', profiles);
            sendJson(res, 200, profiles);
            return;
        }

        if (imageMatch && method === 'DELETE') {
            const name = decodeURIComponent(imageMatch[1]);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            const paths = getPaths();
            removeManagedFileIfInside(paths.IMAGES_DIR, profiles[name].image);
            profiles[name].image = null;
            writeProfiles(profiles);
            broadcast('profiles', profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/open-manual
        const manualMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/open-manual$/);
        if (manualMatch && method === 'POST') {
            const name = decodeURIComponent(manualMatch[1]);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            openManualBrowser(name, profiles[name].proxy);
            sendJson(res, 200, { ok: true });
            return;
        }

        // ── Config ──
        if (method === 'GET' && pathname === '/api/config') {
            sendJson(res, 200, readConfig());
            return;
        }

        if (method === 'PUT' && pathname === '/api/config') {
            const body = await readJsonBody(req);
            const dataRoot = String(body.dataRoot || '').trim();
            if (!dataRoot) {
                sendJson(res, 400, { error: 'dataRoot không được để trống.' });
                return;
            }
            const current = readConfig();
            const savedCfg = writeConfig({
                dataRoot,
                port: body.port !== undefined ? body.port : current.port,
            });
            ensureDirs(getPaths(savedCfg));
            const profiles = readProfiles();
            const settings = readSettings();
            broadcast('config', savedCfg);
            broadcast('profiles', profiles);
            broadcast('settings', settings);
            sendJson(res, 200, { ok: true, config: savedCfg, profiles, settings });
            return;
        }

        // ── Settings ──
        if (method === 'GET' && pathname === '/api/settings') {
            sendJson(res, 200, readSettings());
            return;
        }

        if (method === 'PUT' && pathname === '/api/settings') {
            const body = await readJsonBody(req);
            const saved = writeSettings(body);
            broadcast('settings', saved);
            sendJson(res, 200, saved);
            return;
        }

        // ── Bot Control ──
        if (method === 'POST' && pathname === '/api/bot/start') {
            const body = await readJsonBody(req);
            const result = startBot(body);
            if (!result.ok) {
                sendJson(res, result.status || 400, { error: result.error });
                return;
            }
            sendJson(res, 200, { ok: true });
            return;
        }

        if (method === 'POST' && pathname === '/api/bot/stop') {
            stopBot();
            sendJson(res, 200, { ok: true });
            return;
        }

        if (method === 'POST' && pathname === '/api/bot/pause') {
            const body = await readJsonBody(req);
            const name = String(body.profileName || '');
            const w = activeWorkers[name];
            if (!w) {
                sendJson(res, 404, { error: 'Worker không hoạt động.' });
                return;
            }
            w.send({ type: 'pause' });
            sendLog('⏸ Đã gửi lệnh pause', name);
            sendJson(res, 200, { ok: true });
            return;
        }

        if (method === 'POST' && pathname === '/api/bot/resume') {
            const body = await readJsonBody(req);
            const name = String(body.profileName || '');
            const w = activeWorkers[name];
            if (!w) {
                sendJson(res, 404, { error: 'Worker không hoạt động.' });
                return;
            }
            w.send({ type: 'resume' });
            sendLog('▶ Đã gửi lệnh resume', name);
            sendJson(res, 200, { ok: true });
            return;
        }

        // ── Utilities ──
        if (method === 'POST' && pathname === '/api/open-log-folder') {
            openLogFolder();
            sendJson(res, 200, { ok: true });
            return;
        }

        sendJson(res, 404, { error: 'Not found' });
    } catch (e) {
        const status = e.statusCode || 500;
        if (!res.headersSent) {
            sendJson(res, status, { error: e.message || 'Internal server error' });
        }
    }
}

// ─────────────────────────────────────────────
//  SERVER STARTUP & GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────
const cfg = readConfig();
const PORT = parseInt(process.env.PORT, 10) || cfg.port || 3456;
const HOST = '127.0.0.1';
const serverUrl = `http://${HOST}:${PORT}`;

const server = http.createServer(handleRequest);

function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    clearInterval(heartbeatTimer);
    if (_logFlushTimer) {
        clearTimeout(_logFlushTimer);
        _logFlushTimer = null;
    }

    clearStaggerTimers();
    isRunning = false;
    sessionToken++;

    for (const res of sseClients) {
        try { res.end(); } catch (_) {}
    }
    sseClients.clear();

    const workerEntries = Object.entries(activeWorkers);
    for (const [, worker] of workerEntries) {
        try { worker.send({ type: 'stop' }); } catch (_) {}
    }

    flushLogBuffer();
    server.close(() => {});

    if (workerEntries.length === 0) {
        process.exit(0);
    }

    const forceTimer = setTimeout(() => {
        for (const [, worker] of Object.entries(activeWorkers)) {
            try { worker.kill('SIGKILL'); } catch (_) {}
        }
        flushLogBuffer();
        process.exit(0);
    }, 3000);
    forceTimer.unref();

    const checkDone = setInterval(() => {
        if (Object.keys(activeWorkers).length === 0) {
            clearInterval(checkDone);
            clearTimeout(forceTimer);
            flushLogBuffer();
            process.exit(0);
        }
    }, 100);
    checkDone.unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
    const noOpen = process.argv.includes('--no-open') || process.env.NO_OPEN === '1';
    console.log(`FB Automation v2 Web UI running at ${serverUrl}`);
    console.log(`Data root: ${getPaths().DATA_ROOT}`);
    if (!noOpen) {
        openBrowserUrl(serverUrl);
    }
});
