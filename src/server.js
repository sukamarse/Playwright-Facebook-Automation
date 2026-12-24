'use strict';

/**
 * FB Automation v2 – Lightweight Node.js HTTP + SSE Server
 * Supports LAN binding behind Cloudflare Tunnel + Cloudflare Access email RBAC:
 *   - Admin (local loopback without CF header when allowLocalAdmin=true, or email in adminEmails):
 *     full control over all profiles, proxies, images, owners, schedules, settings, config, and logs.
 *   - User (CF-authenticated email not in adminEmails):
 *     view only assigned profile(s) (no proxy secrets/paths/webAppUrl), edit only their schedule,
 *     and see only live status & logs for their own profile(s).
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
    host: '127.0.0.1',
    port: 3456,
    adminEmails: [],
    trustedProxyIps: ['192.168.1.11'],
    allowLocalAdmin: true,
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
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function normalizeList(val, { lower = false } = {}) {
    let arr = [];
    if (Array.isArray(val)) {
        arr = val;
    } else if (typeof val === 'string') {
        arr = val.split(/[,;]/);
    }
    const seen = new Set();
    const out = [];
    for (const item of arr) {
        let s = String(item || '').trim();
        if (lower) s = s.toLowerCase();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

function normalizeIp(ip) {
    return String(ip || '').trim().replace(/^::ffff:/i, '');
}

function parseBoolEnv(raw, fallback) {
    if (raw === undefined || raw === '') return fallback;
    const s = String(raw).trim().toLowerCase();
    if (s === '0' || s === 'false' || s === 'no') return false;
    if (s === '1' || s === 'true' || s === 'yes') return true;
    return fallback;
}

function readConfig() {
    let fileCfg = {};
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        }
    } catch (_) {}

    const portNum = parseInt(fileCfg.port, 10);
    const cfg = {
        dataRoot: String(fileCfg.dataRoot || CONFIG_DEFAULTS.dataRoot).trim(),
        host: String(fileCfg.host || CONFIG_DEFAULTS.host).trim() || '127.0.0.1',
        port: Number.isInteger(portNum) && portNum > 0 && portNum < 65536 ? portNum : CONFIG_DEFAULTS.port,
        adminEmails: normalizeList(
            fileCfg.adminEmails !== undefined ? fileCfg.adminEmails : CONFIG_DEFAULTS.adminEmails,
            { lower: true }
        ),
        trustedProxyIps: normalizeList(
            fileCfg.trustedProxyIps !== undefined ? fileCfg.trustedProxyIps : CONFIG_DEFAULTS.trustedProxyIps
        ).map(normalizeIp),
        allowLocalAdmin: typeof fileCfg.allowLocalAdmin === 'boolean'
            ? fileCfg.allowLocalAdmin
            : CONFIG_DEFAULTS.allowLocalAdmin,
    };

    // Env overrides (useful for deployment & isolated testing without mutating config.json)
    if (process.env.DATA_ROOT) cfg.dataRoot = process.env.DATA_ROOT.trim();
    if (process.env.HOST) cfg.host = process.env.HOST.trim();
    if (process.env.ADMIN_EMAILS !== undefined) {
        cfg.adminEmails = normalizeList(process.env.ADMIN_EMAILS, { lower: true });
    }
    if (process.env.TRUSTED_PROXY_IPS !== undefined) {
        cfg.trustedProxyIps = normalizeList(process.env.TRUSTED_PROXY_IPS).map(normalizeIp);
    }
    if (process.env.ALLOW_LOCAL_ADMIN !== undefined) {
        cfg.allowLocalAdmin = parseBoolEnv(process.env.ALLOW_LOCAL_ADMIN, cfg.allowLocalAdmin);
    }
    return cfg;
}

function writeConfig(next) {
    let fileCfg = {};
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        }
    } catch (_) {}

    const base = { ...CONFIG_DEFAULTS, ...fileCfg };
    const merged = {
        dataRoot: next.dataRoot !== undefined && String(next.dataRoot).trim()
            ? String(next.dataRoot).trim()
            : base.dataRoot,
        host: next.host !== undefined && String(next.host).trim()
            ? String(next.host).trim()
            : (base.host || '127.0.0.1'),
        port: next.port !== undefined
            ? (Number.isInteger(Number(next.port)) && Number(next.port) > 0 && Number(next.port) < 65536
                ? Number(next.port)
                : CONFIG_DEFAULTS.port)
            : (Number.isInteger(Number(base.port)) ? Number(base.port) : CONFIG_DEFAULTS.port),
        adminEmails: next.adminEmails !== undefined
            ? normalizeList(next.adminEmails, { lower: true })
            : normalizeList(base.adminEmails, { lower: true }),
        trustedProxyIps: next.trustedProxyIps !== undefined
            ? normalizeList(next.trustedProxyIps).map(normalizeIp)
            : normalizeList(base.trustedProxyIps).map(normalizeIp),
        allowLocalAdmin: typeof next.allowLocalAdmin === 'boolean'
            ? next.allowLocalAdmin
            : (typeof base.allowLocalAdmin === 'boolean' ? base.allowLocalAdmin : true),
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 4), 'utf-8');
    return merged;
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
let staggerTimers = [];
let pendingSpawns = 0;
let sessionToken = 0;
let isShuttingDown = false;

const sseClients = new Set(); // Set<{ res, auth }>
const recentLogs = [];        // Array<{ line, profileName }>

// ─────────────────────────────────────────────
//  AUTH & RBAC HELPERS
// ─────────────────────────────────────────────
function parseEmailList(str) {
    return normalizeList(str, { lower: true });
}

function isProfileOwnedBy(profile, email) {
    if (!email || !profile) return false;
    return parseEmailList(profile.ownerEmail).includes(String(email).toLowerCase());
}

function sanitizeProfileForUser(profile) {
    return {
        startTime: profile.startTime || null,
        endTime: profile.endTime || null,
        minPost: profile.minPost || null,
        maxPost: profile.maxPost || null,
        hasImage: !!profile.image,
        hasProxy: !!(profile.proxy && profile.proxy.ip),
    };
}

function filterProfilesForUser(profiles, email) {
    const out = {};
    for (const [name, p] of Object.entries(profiles || {})) {
        if (isProfileOwnedBy(p, email)) {
            out[name] = sanitizeProfileForUser(p);
        }
    }
    return out;
}

function sanitizeSettingsForUser(settings) {
    return {
        startTime: settings.startTime,
        endTime: settings.endTime,
        minPost: settings.minPost,
        maxPost: settings.maxPost,
    };
}

function resolveAuth(req) {
    const cfg = readConfig();
    const remoteIp = normalizeIp(req.socket?.remoteAddress || '');
    const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1';
    const cfEmail = String(req.headers['cf-access-authenticated-user-email'] || '').trim().toLowerCase();
    const adminSet = new Set(cfg.adminEmails);
    const trustedSet = new Set(cfg.trustedProxyIps);

    // Fail-closed authorization
    if (isLoopback) {
        if (cfEmail) {
            return {
                ok: true,
                role: adminSet.has(cfEmail) ? 'admin' : 'user',
                email: cfEmail,
                isLocal: false,
            };
        }
        if (cfg.allowLocalAdmin) {
            return {
                ok: true,
                role: 'admin',
                email: 'local-admin',
                isLocal: true,
            };
        }
        return {
            ok: false,
            status: 401,
            error: 'Thiếu xác thực Cloudflare Access.',
        };
    }

    if (trustedSet.has(remoteIp)) {
        if (!cfEmail) {
            return {
                ok: false,
                status: 401,
                error: 'Yêu cầu đăng nhập qua Cloudflare Access.',
            };
        }
        return {
            ok: true,
            role: adminSet.has(cfEmail) ? 'admin' : 'user',
            email: cfEmail,
            isLocal: false,
        };
    }

    return {
        ok: false,
        status: 403,
        error: 'IP không nằm trong danh sách trustedProxyIps.',
    };
}

function escapeHtmlBasic(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function requireAdmin(auth, res) {
    if (auth.role !== 'admin') {
        sendJson(res, 403, { error: 'Chỉ Admin mới có quyền thực hiện thao tác này.' });
        return false;
    }
    return true;
}

// ─────────────────────────────────────────────
//  FILTERED SSE BROADCASTER
// ─────────────────────────────────────────────
function writeSse(client, event, data) {
    try {
        client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_) {
        sseClients.delete(client);
    }
}

function broadcastState(running) {
    for (const client of sseClients) {
        writeSse(client, 'state', { isRunning: running });
    }
}

function broadcastLog(line, profileName) {
    const profiles = profileName ? readProfiles() : null;
    for (const client of sseClients) {
        if (client.auth.role === 'admin') {
            writeSse(client, 'log', { line });
        } else if (profileName && profiles && isProfileOwnedBy(profiles[profileName], client.auth.email)) {
            writeSse(client, 'log', { line });
        }
    }
}

function broadcastStatus(profileName, status) {
    const profiles = readProfiles();
    for (const client of sseClients) {
        if (client.auth.role === 'admin' || isProfileOwnedBy(profiles[profileName], client.auth.email)) {
            writeSse(client, 'status', { profileName, status });
        }
    }
}

function broadcastProfiles(profiles) {
    for (const client of sseClients) {
        if (client.auth.role === 'admin') {
            writeSse(client, 'profiles', profiles);
        } else {
            writeSse(client, 'profiles', filterProfilesForUser(profiles, client.auth.email));
        }
    }
}

function broadcastSettings(settings) {
    const userView = sanitizeSettingsForUser(settings);
    for (const client of sseClients) {
        writeSse(client, 'settings', client.auth.role === 'admin' ? settings : userView);
    }
}

function broadcastConfig(cfg) {
    for (const client of sseClients) {
        if (client.auth.role === 'admin') {
            writeSse(client, 'config', cfg);
        }
    }
}

const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
        try {
            client.res.write(': ping\n\n');
        } catch (_) {
            sseClients.delete(client);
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

    recentLogs.push({ line, profileName });
    if (recentLogs.length > MAX_RECENT_LOGS) {
        recentLogs.shift();
    }
    broadcastLog(line, profileName);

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
    broadcastStatus(profileName, status);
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

function normalizeTimeOrNull(val) {
    if (val === undefined || val === null) return null;
    const s = String(val).trim();
    return s === '' ? null : s;
}

function isValidTimeStr(val) {
    if (val === null || val === '') return true;
    return TIME_RE.test(String(val).trim());
}

function parseOptionalInt(val) {
    if (val === undefined || val === null || val === '') return null;
    const n = parseInt(val, 10);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    return n;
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
                    ownerEmail: '',
                    startTime: null,
                    endTime: null,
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
                ownerEmail: typeof entry.ownerEmail === 'string' ? entry.ownerEmail.trim() : '',
                startTime: normalizeTimeOrNull(entry.startTime),
                endTime: normalizeTimeOrNull(entry.endTime),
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

function pushScheduleToRunningWorker(profileName, profile, settings) {
    const w = activeWorkers[profileName];
    if (!w) return;
    try {
        w.send({
            type: 'update-schedule',
            startTime: profile.startTime || settings.startTime,
            endTime: profile.endTime || settings.endTime,
            minPost: profile.minPost || settings.minPost,
            maxPost: profile.maxPost || settings.maxPost,
        });
    } catch (_) {}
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
        broadcastState(false);
        return;
    }

    sendLog('🛑 Đang dừng tất cả tiến trình...');
    for (const [name, targetWorker] of entries) {
        try {
            targetWorker.send({ type: 'stop' });
        } catch (_) {}

        const killTimer = setTimeout(() => {
            if (activeWorkers[name] === targetWorker) {
                try {
                    targetWorker.kill('SIGKILL');
                } catch (_) {}
                delete activeWorkers[name];
                setProfileStatus(name, 'stopped');
                if (Object.keys(activeWorkers).length === 0 && pendingSpawns === 0) {
                    isRunning = false;
                    broadcastState(false);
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
    broadcastSettings(savedSettings);

    const allProfiles = readProfiles();
    const { CHROME_DATA } = getPaths();

    clearStaggerTimers();
    isRunning = true;
    const myToken = ++sessionToken;
    pendingSpawns = selectedProfiles.length;

    broadcastState(true);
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
                startTime: profile.startTime || savedSettings.startTime,
                endTime: profile.endTime || savedSettings.endTime,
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

        if (activeWorkers[profileName] === worker) {
            delete activeWorkers[profileName];
            setProfileStatus(profileName, 'stopped');
        }

        if (Object.keys(activeWorkers).length === 0 && pendingSpawns === 0) {
            isRunning = false;
            broadcastState(false);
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

function sendAuthErrorHtml(res, statusCode, message) {
    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<title>Truy cập bị từ chối</title>
<style>
  body { font-family: -apple-system, 'Segoe UI', sans-serif; background: #f0f2f5; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; color: #1c1e21; }
  .box { background: #fff; padding: 28px 32px; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,.1); max-width: 440px; text-align: center; }
  h1 { color: #f02849; font-size: 20px; margin: 0 0 10px; }
  p { color: #65676b; font-size: 14px; margin: 0; line-height: 1.5; }
</style>
</head>
<body>
  <div class="box">
    <h1>🔒 ${statusCode} – Truy cập bị từ chối</h1>
    <p>${escapeHtmlBasic(message)}</p>
  </div>
</body>
</html>`;
    res.writeHead(statusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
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

    const auth = resolveAuth(req);
    if (!auth.ok) {
        if (method === 'GET' && pathname === '/') {
            sendAuthErrorHtml(res, auth.status, auth.error);
        } else {
            sendJson(res, auth.status, { error: auth.error });
        }
        return;
    }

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

        // ── Identity ──
        if (method === 'GET' && pathname === '/api/me') {
            sendJson(res, 200, { role: auth.role, email: auth.email, isLocal: auth.isLocal });
            return;
        }

        // ── SSE Stream (role-filtered) ──
        if (method === 'GET' && pathname === '/api/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.flushHeaders?.();

            const client = { res, auth };
            sseClients.add(client);

            const allProfiles = readProfiles();
            const allSettings = readSettings();
            let initPayload;

            if (auth.role === 'admin') {
                initPayload = {
                    auth: { role: 'admin', email: auth.email, isLocal: auth.isLocal },
                    isRunning,
                    statuses: profileStatuses,
                    recentLogs: recentLogs.map(x => x.line),
                    profiles: allProfiles,
                    settings: allSettings,
                    config: readConfig(),
                };
            } else {
                const filteredProfiles = filterProfilesForUser(allProfiles, auth.email);
                const filteredStatuses = {};
                for (const name of Object.keys(filteredProfiles)) {
                    filteredStatuses[name] = profileStatuses[name] || 'stopped';
                }
                const filteredLogs = recentLogs
                    .filter(x => x.profileName && Object.prototype.hasOwnProperty.call(filteredProfiles, x.profileName))
                    .map(x => x.line);

                initPayload = {
                    auth: { role: 'user', email: auth.email, isLocal: false },
                    isRunning,
                    statuses: filteredStatuses,
                    recentLogs: filteredLogs,
                    profiles: filteredProfiles,
                    settings: sanitizeSettingsForUser(allSettings),
                };
            }

            writeSse(client, 'init', initPayload);

            req.on('close', () => {
                sseClients.delete(client);
            });
            return;
        }

        // ── Profiles ──
        if (method === 'GET' && pathname === '/api/profiles') {
            const profiles = readProfiles();
            sendJson(res, 200, auth.role === 'admin' ? profiles : filterProfilesForUser(profiles, auth.email));
            return;
        }

        if (method === 'POST' && pathname === '/api/profiles') {
            if (!requireAdmin(auth, res)) return;
            const body = await readJsonBody(req);
            const name = String(body.name || '').trim();
            if (!name) {
                sendJson(res, 400, { error: 'Vui lòng nhập tên Profile!' });
                return;
            }
            const startTime = normalizeTimeOrNull(body.startTime);
            const endTime = normalizeTimeOrNull(body.endTime);
            if (!isValidTimeStr(startTime) || !isValidTimeStr(endTime)) {
                sendJson(res, 400, { error: 'Khung giờ phải theo định dạng HH:MM (00:00–23:59).' });
                return;
            }
            const minPost = parseOptionalInt(body.minPost);
            const maxPost = parseOptionalInt(body.maxPost);
            if (Number.isNaN(minPost) || Number.isNaN(maxPost)) {
                sendJson(res, 400, { error: 'Delay phải là số nguyên dương.' });
                return;
            }
            if (minPost && maxPost && minPost > maxPost) {
                sendJson(res, 400, { error: 'Min delay không được lớn hơn Max delay.' });
                return;
            }

            const profiles = readProfiles();
            const ownerEmail = typeof body.ownerEmail === 'string' ? body.ownerEmail.trim() : '';
            if (!profiles[name]) {
                profiles[name] = {
                    proxy: normalizeProxy(body.proxy),
                    image: null,
                    ownerEmail,
                    startTime,
                    endTime,
                    minPost,
                    maxPost,
                };
            } else {
                profiles[name].proxy = normalizeProxy(body.proxy);
                if (body.ownerEmail !== undefined) profiles[name].ownerEmail = ownerEmail;
                if (body.startTime !== undefined) profiles[name].startTime = startTime;
                if (body.endTime !== undefined) profiles[name].endTime = endTime;
                if (body.minPost !== undefined) profiles[name].minPost = minPost;
                if (body.maxPost !== undefined) profiles[name].maxPost = maxPost;
            }
            writeProfiles(profiles);
            broadcastProfiles(profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name
        const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
        if (profileMatch && method === 'DELETE') {
            if (!requireAdmin(auth, res)) return;
            const name = decodeURIComponent(profileMatch[1]);
            const profiles = readProfiles();
            delete profiles[name];
            delete profileStatuses[name];
            writeProfiles(profiles);
            broadcastProfiles(profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/owner (Admin ONLY)
        const ownerMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/owner$/);
        if (ownerMatch && method === 'PATCH') {
            if (!requireAdmin(auth, res)) return;
            const name = decodeURIComponent(ownerMatch[1]);
            const body = await readJsonBody(req);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            profiles[name].ownerEmail = String(body.ownerEmail || '').trim();
            writeProfiles(profiles);
            broadcastProfiles(profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/schedule (Admin OR Profile Owner)
        const scheduleMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/schedule$/);
        if (scheduleMatch && method === 'PATCH') {
            const name = decodeURIComponent(scheduleMatch[1]);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            if (auth.role !== 'admin' && !isProfileOwnedBy(profiles[name], auth.email)) {
                sendJson(res, 403, { error: 'Bạn không có quyền chỉnh lịch profile này.' });
                return;
            }

            const body = await readJsonBody(req);
            const nextStart = body.startTime !== undefined ? normalizeTimeOrNull(body.startTime) : profiles[name].startTime;
            const nextEnd = body.endTime !== undefined ? normalizeTimeOrNull(body.endTime) : profiles[name].endTime;
            if (!isValidTimeStr(nextStart) || !isValidTimeStr(nextEnd)) {
                sendJson(res, 400, { error: 'Khung giờ phải theo định dạng HH:MM (00:00–23:59).' });
                return;
            }

            const nextMin = body.minPost !== undefined ? parseOptionalInt(body.minPost) : profiles[name].minPost;
            const nextMax = body.maxPost !== undefined ? parseOptionalInt(body.maxPost) : profiles[name].maxPost;
            if (Number.isNaN(nextMin) || Number.isNaN(nextMax)) {
                sendJson(res, 400, { error: 'Delay phải là số nguyên dương.' });
                return;
            }
            if (nextMin && nextMax && nextMin > nextMax) {
                sendJson(res, 400, { error: 'Min delay không được lớn hơn Max delay.' });
                return;
            }

            profiles[name].startTime = nextStart;
            profiles[name].endTime = nextEnd;
            profiles[name].minPost = nextMin;
            profiles[name].maxPost = nextMax;
            writeProfiles(profiles);

            const settings = readSettings();
            pushScheduleToRunningWorker(name, profiles[name], settings);
            sendLog(
                `⏰ ${auth.email} cập nhật lịch: ${nextStart || settings.startTime}–${nextEnd || settings.endTime} | Nghỉ ${nextMin || settings.minPost}–${nextMax || settings.maxPost}s`,
                name
            );
            broadcastProfiles(profiles);
            sendJson(res, 200, auth.role === 'admin' ? profiles : filterProfilesForUser(profiles, auth.email));
            return;
        }

        // /api/profiles/:name/delay (Admin OR Profile Owner)
        const delayMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/delay$/);
        if (delayMatch && method === 'PATCH') {
            const name = decodeURIComponent(delayMatch[1]);
            const profiles = readProfiles();
            if (!profiles[name]) {
                sendJson(res, 404, { error: 'Profile không tồn tại.' });
                return;
            }
            if (auth.role !== 'admin' && !isProfileOwnedBy(profiles[name], auth.email)) {
                sendJson(res, 403, { error: 'Bạn không có quyền chỉnh delay profile này.' });
                return;
            }

            const body = await readJsonBody(req);
            const minVal = body.minPost !== undefined ? parseOptionalInt(body.minPost) : profiles[name].minPost;
            const maxVal = body.maxPost !== undefined ? parseOptionalInt(body.maxPost) : profiles[name].maxPost;
            if (Number.isNaN(minVal) || Number.isNaN(maxVal)) {
                sendJson(res, 400, { error: 'Delay phải là số nguyên dương.' });
                return;
            }
            if (minVal && maxVal && minVal > maxVal) {
                sendJson(res, 400, { error: 'Min delay không được lớn hơn Max delay.' });
                return;
            }

            profiles[name].minPost = minVal;
            profiles[name].maxPost = maxVal;
            writeProfiles(profiles);
            pushScheduleToRunningWorker(name, profiles[name], readSettings());
            broadcastProfiles(profiles);
            sendJson(res, 200, auth.role === 'admin' ? profiles : filterProfilesForUser(profiles, auth.email));
            return;
        }

        // /api/profiles/:name/image (Admin ONLY)
        const imageMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/image$/);
        if (imageMatch && method === 'POST') {
            if (!requireAdmin(auth, res)) return;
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
            broadcastProfiles(profiles);
            sendJson(res, 200, profiles);
            return;
        }

        if (imageMatch && method === 'DELETE') {
            if (!requireAdmin(auth, res)) return;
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
            broadcastProfiles(profiles);
            sendJson(res, 200, profiles);
            return;
        }

        // /api/profiles/:name/open-manual (Admin ONLY)
        const manualMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/open-manual$/);
        if (manualMatch && method === 'POST') {
            if (!requireAdmin(auth, res)) return;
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

        // ── Config (Admin ONLY) ──
        if (method === 'GET' && pathname === '/api/config') {
            if (!requireAdmin(auth, res)) return;
            sendJson(res, 200, readConfig());
            return;
        }

        if (method === 'PUT' && pathname === '/api/config') {
            if (!requireAdmin(auth, res)) return;
            const body = await readJsonBody(req);
            if (body.dataRoot !== undefined && !String(body.dataRoot).trim()) {
                sendJson(res, 400, { error: 'dataRoot không được để trống.' });
                return;
            }
            const savedCfg = writeConfig(body);
            ensureDirs(getPaths(savedCfg));
            const profiles = readProfiles();
            const settings = readSettings();
            broadcastConfig(savedCfg);
            broadcastProfiles(profiles);
            broadcastSettings(settings);
            sendJson(res, 200, { ok: true, config: savedCfg, profiles, settings });
            return;
        }

        // ── Settings (Admin ONLY) ──
        if (method === 'GET' && pathname === '/api/settings') {
            if (!requireAdmin(auth, res)) return;
            sendJson(res, 200, readSettings());
            return;
        }

        if (method === 'PUT' && pathname === '/api/settings') {
            if (!requireAdmin(auth, res)) return;
            const body = await readJsonBody(req);
            const saved = writeSettings(body);
            broadcastSettings(saved);
            sendJson(res, 200, saved);
            return;
        }

        // ── Bot Control (Admin ONLY) ──
        if (method === 'POST' && pathname === '/api/bot/start') {
            if (!requireAdmin(auth, res)) return;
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
            if (!requireAdmin(auth, res)) return;
            stopBot();
            sendJson(res, 200, { ok: true });
            return;
        }

        if (method === 'POST' && pathname === '/api/bot/pause') {
            if (!requireAdmin(auth, res)) return;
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
            if (!requireAdmin(auth, res)) return;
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

        // ── Utilities (Admin ONLY) ──
        if (method === 'POST' && pathname === '/api/open-log-folder') {
            if (!requireAdmin(auth, res)) return;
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
const HOST = cfg.host || '127.0.0.1';
const openHost = (HOST === '0.0.0.0' || HOST === '::') ? '127.0.0.1' : HOST;
const openUrl = `http://${openHost}:${PORT}`;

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

    for (const client of sseClients) {
        try { client.res.end(); } catch (_) {}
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
    console.log(`FB Automation v2 Web UI running at http://${HOST}:${PORT}`);
    console.log(`Data root: ${getPaths().DATA_ROOT}`);
    console.log(`Trusted proxy IPs: ${cfg.trustedProxyIps.join(', ') || '(none)'} | Admin emails: ${cfg.adminEmails.join(', ') || '(local only)'}`);
    if (!noOpen) {
        openBrowserUrl(openUrl);
    }
});
