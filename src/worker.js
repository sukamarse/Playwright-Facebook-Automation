'use strict';

/**
 * WORKER.JS – runs in an isolated child process (fork), 1 profile per worker.
 *
 * v2 optimizations:
 *  - Event-driven interruptible sleep (0% CPU while sleeping/paused, instant stop)
 *  - Periodic page recycling to avoid Facebook renderer OOM leaks
 *  - Single-evaluate comment trigger & textbox finder (fixes skipped English labels + cuts CDP calls)
 *  - Scoped textContent block checks (avoids full-page innerText reflow)
 *  - Lightweight network blocking (media/font/ping/telemetry) while keeping anti-detect intact
 *  - Daily reset of temporary BLOCK memory
 *  - Removed deleteOldComments feature
 */

const { chromium } = require('playwright');
const fs = require('fs');
const { WORKER_CHROME_ARGS, buildProxy } = require('./shared');

const PAGE_RECYCLE_EVERY = 12;

// ─────────────────────────────────────────────
//  STEALTH – injected before any page script
// ─────────────────────────────────────────────
const STEALTH_SCRIPT = `
(function() {
    // 1. Hide webdriver flag
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

    // 2. Mock navigator.plugins
    const makePlugin = (name, desc, suf, mimeTypes) => {
        const plugin = Object.create(Plugin.prototype);
        Object.defineProperty(plugin, 'name',        { get: () => name });
        Object.defineProperty(plugin, 'description', { get: () => desc });
        Object.defineProperty(plugin, 'filename',    { get: () => suf  });
        Object.defineProperty(plugin, 'length',      { get: () => mimeTypes.length });
        mimeTypes.forEach((mt, i) => Object.defineProperty(plugin, i, { get: () => mt }));
        return plugin;
    };
    const fakeMime = (type, suf) => {
        const m = Object.create(MimeType.prototype);
        Object.defineProperty(m, 'type',        { get: () => type });
        Object.defineProperty(m, 'suffixes',    { get: () => suf  });
        Object.defineProperty(m, 'description', { get: () => ''   });
        return m;
    };
    const plugins = [
        makePlugin('Chrome PDF Plugin', 'Portable Document Format', 'internal-pdf-viewer', [fakeMime('application/x-google-chrome-pdf', 'pdf')]),
        makePlugin('Chrome PDF Viewer', '', 'mhjfbmdgcfjbbpaeojofohoefgiehjai', [fakeMime('application/pdf', 'pdf')]),
        makePlugin('Native Client', '', 'internal-nacl-plugin', [fakeMime('application/x-nacl', ''), fakeMime('application/x-pnacl', '')]),
    ];
    Object.defineProperty(navigator, 'plugins', {
        get: () => Object.assign(Object.create(PluginArray.prototype), {
            length: plugins.length,
            ...plugins,
            item: i => plugins[i],
            namedItem: n => plugins.find(p => p.name === n),
        })
    });
    Object.defineProperty(navigator, 'mimeTypes', {
        get: () => Object.assign(Object.create(MimeTypeArray.prototype), {
            length: 4,
            item: i => [
                fakeMime('application/x-google-chrome-pdf', 'pdf'),
                fakeMime('application/pdf', 'pdf'),
                fakeMime('application/x-nacl', ''),
                fakeMime('application/x-pnacl', ''),
            ][i],
        })
    });

    // 3. Mock window.chrome
    if (!window.chrome) {
        window.chrome = {
            app: {
                isInstalled: false,
                InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
                RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
            },
            runtime: {
                PlatformOs: { MAC: 'mac', WIN: 'win', ANDROID: 'android', CROS: 'cros', LINUX: 'linux', OPENBSD: 'openbsd' },
                PlatformArch: { ARM: 'arm', X86_32: 'x86-32', X86_64: 'x86-64' },
                PlatformNaclArch: { ARM: 'arm', X86_32: 'x86-32', X86_64: 'x86-64' },
                RequestUpdateCheckStatus: { THROTTLED: 'throttled', NO_UPDATE: 'no_update', UPDATE_AVAILABLE: 'update_available' },
                OnInstalledReason: { INSTALL: 'install', UPDATE: 'update', CHROME_UPDATE: 'chrome_update', SHARED_MODULE_UPDATE: 'shared_module_update' },
                OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
            },
        };
    }

    // 4. Permissions.query notification fix
    const origQuery = window.Permissions?.prototype?.query;
    if (origQuery) {
        window.Permissions.prototype.query = function(params) {
            if (params?.name === 'notifications') {
                return Promise.resolve({ state: Notification.permission, onchange: null });
            }
            return origQuery.call(this, params);
        };
    }

    // 5. Mask WebGL renderer string
    const getParam = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function(param) {
        if (param === 37445) return 'Intel Open Source Technology Center';
        if (param === 37446) return 'Mesa Intel(R) HD Graphics (SKL GT2)';
        return getParam.call(this, param);
    };
})();
`;

const BLOCKED_URL_PATTERNS = [
    '/ajax/bz',
    'pixel.facebook.com',
    'connect.facebook.net/signals',
    '/tr/?',
    '.mp4',
    '.m4a',
    '.m3u8',
];

const BLOCKED_COMMENT_TEXTS = [
    'Giờ bạn chưa dùng được tính năng này',
    'Để bảo vệ cộng đồng khỏi spam',
    'đã giới hạn người có thể bình luận',
    'Bạn không thể bình luận',
    'Bạn hiện không thể trả lời cuộc trò chuyện này',
];

// ─────────────────────────────────────────────
//  PAGE SETUP
// ─────────────────────────────────────────────
async function setupPage(page) {
    await page.addInitScript(STEALTH_SCRIPT);
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);

    page.on('crash', () => {
        log('💀 Lỗi hệ thống: Page bị crash (Out of memory / Status Breakpoint)! Đang chuyển để nạp lại...');
        page._crashed = true;
        page.close().catch(() => {});
    });

    await page.route('**/*', (route) => {
        const req = route.request();
        const type = req.resourceType();
        if (type === 'media' || type === 'font' || type === 'ping') {
            return route.abort();
        }
        const url = req.url().toLowerCase();
        for (let i = 0; i < BLOCKED_URL_PATTERNS.length; i++) {
            if (url.includes(BLOCKED_URL_PATTERNS[i])) {
                return route.abort();
            }
        }
        return route.continue();
    });
}

// ─────────────────────────────────────────────
//  STATE & MESSAGING
// ─────────────────────────────────────────────
let isRunning = true;
let isPaused = false;
let hasStarted = false;
let isSleepingOutsideHours = false;
let liveSchedule = {
    startTime: '',
    endTime: '',
    minPost: 180,
    maxPost: 360,
};

function log(msg) {
    process.send?.({ type: 'log', msg });
}

let _currentStatus = '';
function setStatus(status) {
    if (status === _currentStatus) return;
    _currentStatus = status;
    process.send?.({ type: 'status', status });
}

// ─────────────────────────────────────────────
//  EVENT-DRIVEN INTERRUPTIBLE SLEEP (0% CPU)
// ─────────────────────────────────────────────
const _sleepResolvers = new Set();

function wakeAll() {
    for (const wake of _sleepResolvers) {
        wake();
    }
    _sleepResolvers.clear();
}

function waitForSignal() {
    return new Promise((resolve) => {
        const wake = () => {
            _sleepResolvers.delete(wake);
            resolve();
        };
        _sleepResolvers.add(wake);
    });
}

async function waitWhilePaused() {
    while (isPaused && isRunning) {
        await waitForSignal();
    }
}

async function sleep(ms, { respectPause = true } = {}) {
    let remaining = ms;
    while (remaining > 0 && isRunning) {
        if (respectPause && isPaused) {
            await waitWhilePaused();
            continue;
        }
        const startedAt = Date.now();
        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                _sleepResolvers.delete(finish);
                resolve();
            };
            const timer = setTimeout(finish, remaining);
            _sleepResolvers.add(finish);
        });
        remaining -= Date.now() - startedAt;
    }
}

function sleepLong(ms) {
    return sleep(ms, { respectPause: true });
}

function rand(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ─────────────────────────────────────────────
//  TIME GUARD
// ─────────────────────────────────────────────
function isTimeAllowed(startStr, endStr) {
    if (!startStr || !endStr) return true;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const [sH, sM] = startStr.split(':').map(Number);
    const [eH, eM] = endStr.split(':').map(Number);
    const s = sH * 60 + sM;
    const e = eH * 60 + eM;
    return s <= e ? (cur >= s && cur <= e) : (cur >= s || cur <= e);
}

// ─────────────────────────────────────────────
//  GOOGLE SHEET REPORTING
// ─────────────────────────────────────────────
async function fetchWithTimeout(url, timeoutMs = 30_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function reportFetchTime(webAppUrl, profileName) {
    if (!webAppUrl) return;
    const ts = new Date().toLocaleString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const url = `${webAppUrl}?action=report&profile=${encodeURIComponent(profileName)}&ts=${encodeURIComponent(ts)}`;
    fetchWithTimeout(url, 10_000).catch(() => {});
}

function reportLinkFail(webAppUrl, profileName, link) {
    if (!webAppUrl) return;
    const url = `${webAppUrl}?action=fail&profile=${encodeURIComponent(profileName)}&link=${encodeURIComponent(link)}`;
    fetchWithTimeout(url, 10_000).catch(() => {});
}

function reportLinkBlock(webAppUrl, profileName, link) {
    if (!webAppUrl) return;
    const url = `${webAppUrl}?action=status&profile=${encodeURIComponent(profileName)}&link=${encodeURIComponent(link)}&status=BLOCK`;
    fetchWithTimeout(url, 15_000).catch(() => {});
}

// ─────────────────────────────────────────────
//  SESSION & BLOCK CHECKS
// ─────────────────────────────────────────────
async function checkSession(page) {
    const url = page.url();
    if (url.includes('/login') || url.includes('/checkpoint') ||
        url.includes('login.php') || url.includes('recover')) {
        return false;
    }

    try {
        const hasLoginForm = await page.evaluate(() => !!(
            document.getElementById('email') ||
            document.getElementById('pass') ||
            document.querySelector('input[name="email"]') ||
            document.querySelector('form[action*="login"]')
        ));
        if (hasLoginForm) return false;
    } catch (_) {}

    return true;
}

async function isCommentBlocked(page) {
    try {
        return await page.evaluate((phrases) => {
            const containers = document.querySelectorAll(
                'div[role="main"], div[role="dialog"], div[role="alert"], div[role="alertdialog"]'
            );
            let combined = '';
            if (containers.length > 0) {
                for (let i = 0; i < containers.length; i++) {
                    combined += (containers[i].textContent || '') + '\n';
                }
            } else {
                combined = document.body?.textContent || '';
            }
            return phrases.some(t => combined.includes(t));
        }, BLOCKED_COMMENT_TEXTS);
    } catch (_) {
        return false;
    }
}

// ─────────────────────────────────────────────
//  CLOSE OPEN CHATS
// ─────────────────────────────────────────────
async function closeOpenChats(page) {
    let closed = 0;
    try {
        closed = await page.evaluate(() => {
            const sels = [
                'div[aria-label="Đóng đoạn chat"]',
                'div[aria-label="Close chat"]',
            ];
            let count = 0;
            for (const sel of sels) {
                const btns = document.querySelectorAll(sel);
                for (const btn of btns) {
                    try {
                        btn.click();
                        count++;
                    } catch (_) {}
                }
            }
            return count;
        });
    } catch (_) {}

    if (closed > 0) {
        log(`💬 Đã đóng ${closed} cửa sổ chat.`);
        await sleep(400);
    }
}

// ─────────────────────────────────────────────
//  SMART COMMENT BOX FINDER (single-evaluate CDP)
// ─────────────────────────────────────────────
async function findCommentBox(page) {
    // Step 1: hide Messenger dock + smooth scroll in one round-trip
    try {
        await page.evaluate(() => {
            const targets = [
                '[data-pagelet="MMessengerDock"]',
                '[data-pagelet="MessengerDock"]',
                'aside[role="complementary"]',
                'div[aria-label="Messenger"]',
                'div[aria-label="Chat"]',
            ];
            for (const sel of targets) {
                document.querySelectorAll(sel).forEach(el => {
                    el.style.setProperty('display', 'none', 'important');
                });
            }
            window.scrollBy({ top: 400, behavior: 'smooth' });
        });
    } catch (_) {}
    await sleep(800);

    // Step 2: locate first visible non-Messenger trigger across ALL labels (fixes early break bug)
    const triggerLabels = [
        'Bình luận',
        'Viết bình luận',
        'Comment',
        'Write a comment',
    ];
    let hasTrigger = false;
    try {
        hasTrigger = await page.evaluate((labels) => {
            document.querySelectorAll('[data-fb-auto-trigger]').forEach(el => {
                el.removeAttribute('data-fb-auto-trigger');
            });
            const isInsideMessenger = (el) => {
                let p = el;
                while (p) {
                    const pg = (p.getAttribute?.('data-pagelet') || '').toLowerCase();
                    if (pg.includes('messenger') || pg.includes('chat')) return true;
                    if (p.tagName?.toLowerCase() === 'aside') return true;
                    p = p.parentElement;
                }
                return false;
            };
            const isVisibleEl = (el) => {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                    return false;
                }
                const rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
            };

            for (const label of labels) {
                const els = document.querySelectorAll(`[aria-label="${label}"]`);
                for (let i = 0; i < els.length; i++) {
                    const el = els[i];
                    if (isInsideMessenger(el) || !isVisibleEl(el)) continue;
                    el.setAttribute('data-fb-auto-trigger', '1');
                    return true;
                }
            }
            return false;
        }, triggerLabels);
    } catch (_) {}

    if (hasTrigger) {
        try {
            const trigger = page.locator('[data-fb-auto-trigger="1"]').first();
            await trigger.scrollIntoViewIfNeeded();
            await trigger.click({ timeout: 2000 }).catch(() => {});
            await page.evaluate(() => {
                document.querySelectorAll('[data-fb-auto-trigger]').forEach(el => {
                    el.removeAttribute('data-fb-auto-trigger');
                });
            }).catch(() => {});
            await sleep(800);
        } catch (_) {}
    }

    // Step 3: locate first valid comment textbox in one round-trip
    const TEXTBOX_SELECTORS = [
        'div[role="textbox"][aria-label*="Viết bình luận"]',
        'div[role="textbox"][aria-label*="Write a comment"]',
        'div[role="textbox"][aria-label*="Bình luận"]',
        'div[role="textbox"][aria-label*="comment" i]',
        'div[role="textbox"][contenteditable="true"]',
    ];

    const vpWidth = page.viewportSize()?.width || 1280;
    const found = await page.evaluate(({ selectors, vpW }) => {
        document.querySelectorAll('[data-fb-auto-box]').forEach(el => {
            el.removeAttribute('data-fb-auto-box');
        });

        const isValid = (el) => {
            let p = el;
            while (p) {
                const pagelet = (p.getAttribute?.('data-pagelet') || '').toLowerCase();
                const ariaLabel = (p.getAttribute?.('aria-label') || '').toLowerCase();
                const tag = p.tagName?.toLowerCase() || '';
                if (
                    pagelet.includes('messenger') ||
                    pagelet.includes('chat') ||
                    ariaLabel === 'messenger' ||
                    ariaLabel === 'chats' ||
                    tag === 'aside'
                ) {
                    return false;
                }
                p = p.parentElement;
            }
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                return false;
            }
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) return false;
            if (rect.left > vpW * 0.72) return false;
            return true;
        };

        for (const sel of selectors) {
            const els = document.querySelectorAll(sel);
            for (let i = 0; i < els.length; i++) {
                if (isValid(els[i])) {
                    els[i].setAttribute('data-fb-auto-box', '1');
                    return true;
                }
            }
        }
        return false;
    }, { selectors: TEXTBOX_SELECTORS, vpW: vpWidth });

    if (!found) {
        throw new Error('Không tìm được ô comment hợp lệ (đã loại trừ Messenger)');
    }

    const box = page.locator('[data-fb-auto-box="1"]').first();
    await box.scrollIntoViewIfNeeded();
    return box;
}

// ─────────────────────────────────────────────
//  HUMAN-LIKE SCROLL
// ─────────────────────────────────────────────
async function humanScroll(page) {
    const steps = rand(2, 4);
    for (let i = 0; i < steps; i++) {
        const y = rand(200, 500);
        try {
            await page.evaluate(dy => window.scrollBy({ top: dy, behavior: 'smooth' }), y);
        } catch (_) {}
        await sleep(rand(800, 2000));
    }
    if (Math.random() < 0.3) {
        try {
            await page.evaluate(() => window.scrollBy({ top: -250, behavior: 'smooth' }));
        } catch (_) {}
        await sleep(rand(500, 1200));
    }
}

// ─────────────────────────────────────────────
//  DO COMMENT
// ─────────────────────────────────────────────
async function doComment(page, { link, profileImage, comments }, idx, total) {
    log(`→ [${idx + 1}/${total}] ${link}`);

    // Reset DOM + hint V8 GC before loading next link
    await page.goto('about:blank', { waitUntil: 'commit' }).catch(() => {});
    try {
        await page.evaluate(() => {
            if (typeof window.gc === 'function') window.gc();
        });
    } catch (_) {}

    try {
        await page.goto(link, { timeout: 60_000, waitUntil: 'domcontentloaded' });
    } catch (_) {
        log('⚠️ Timeout load trang, thử tiếp...');
    }

    await sleep(rand(1800, 3000));
    await humanScroll(page);
    await closeOpenChats(page);

    const hasImage = !!(profileImage && fs.existsSync(profileImage));
    const hasComments = comments.length > 0;
    if (profileImage && !hasImage) {
        log(`⚠️ Ảnh không tìm thấy tại path: ${profileImage}`);
    }

    let mode = 'TEXT';
    if (hasImage && hasComments) {
        const r = Math.random() * 100;
        mode = r < 5 ? 'IMG' : r < 10 ? 'BOTH' : 'TEXT';
    } else if (hasImage) {
        mode = 'IMG';
    } else if (!hasComments) {
        log('⚠️ Không có comment text lẫn ảnh, bỏ qua link này.');
        return false;
    }

    if (mode === 'IMG' || mode === 'BOTH') {
        try {
            const fileInput = page.locator("input[type='file']").last();
            await fileInput.setInputFiles(profileImage, { timeout: 10_000 });
            log('📸 Đang up ảnh...');
            await sleep(rand(6000, 10000));
        } catch (e) {
            log(`⚠️ Không up được ảnh (bài có thể khóa ảnh): ${e.message}`);
            if (mode === 'IMG') return false;
            mode = 'TEXT';
        }
    }

    let box;
    try {
        box = await findCommentBox(page);
    } catch (e) {
        log(`⚠️ ${e.message}`);
        if (await isCommentBlocked(page)) {
            log('🚫 TÀI KHOẢN BỊ KHÓA COMMENT TẠM THỜI TẠI BÀI NÀY! Chuyển status sang BLOCK.');
            return 'BLOCK';
        }
        return false;
    }

    try {
        await box.click({ force: true, timeout: 4000 });
        await sleep(rand(500, 1000));
    } catch (e) {
        log(`⚠️ Không click được ô comment: ${e.message}`);
        if (await isCommentBlocked(page)) {
            log('🚫 BỊ KHÓA COMMENT! Chuyển status sang BLOCK.');
            return 'BLOCK';
        }
        return false;
    }

    const commentText = hasComments ? comments[rand(0, comments.length - 1)] : '';
    if (mode !== 'IMG' && commentText) {
        log('✍️ Đang gõ comment...');
        const delay = rand(40, 130);
        try {
            await box.pressSequentially(commentText, { delay });
        } catch (e) {
            log(`⚠️ Lỗi khi gõ text: ${e.message}`);
            return false;
        }
        await sleep(rand(600, 1200));
    }

    try {
        await page.keyboard.press('Enter');
        await sleep(rand(1500, 2500));

        const submitBtn = page.locator('div[role="main"]')
            .locator('[aria-label="Bình luận"], [aria-label="Comment"]')
            .last();
        if (await submitBtn.isVisible({ timeout: 1500 })) {
            await submitBtn.click({ force: true });
            await sleep(1000);
        }

        if (await isCommentBlocked(page)) {
            log('🚫 TÀI KHOẢN BỊ KHÓA COMMENT SAU KHI GỬI. Hủy bỏ.');
            return 'BLOCK';
        }

        log('✅ Comment thành công.');
        return true;
    } catch (e) {
        log(`⚠️ Lỗi khi submit: ${e.message}`);
        return false;
    }
}

// ─────────────────────────────────────────────
//  MAIN BOT LOOP
// ─────────────────────────────────────────────
async function runBot(config) {
    const {
        profileName, proxyObj, profileImage,
        webAppUrl, startTime, endTime,
        minPost, maxPost, userDataDir,
    } = config;

    liveSchedule = {
        startTime: startTime || '',
        endTime: endTime || '',
        minPost: parseInt(minPost, 10) || 180,
        maxPost: parseInt(maxPost, 10) || 360,
    };

    if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });

    const playwrightProxy = buildProxy(proxyObj);
    const MAX_API_RETRIES = 5;

    let cycle = 1;
    let apiRetries = 0;
    let failMemory = {};
    const blockMemory = new Set();
    let blockMemoryDate = new Date().toDateString();
    let lastLinkSnapshot = '';

    const jitter = rand(0, 8000);
    log(`⏱ Khởi động sau ${(jitter / 1000).toFixed(1)}s...`);
    await sleep(jitter);

    setStatus('running');

    while (isRunning) {
        if (isPaused) {
            setStatus('paused');
            await waitWhilePaused();
            if (!isRunning) break;
            setStatus('running');
            continue;
        }

        if (!isTimeAllowed(liveSchedule.startTime, liveSchedule.endTime)) {
            setStatus('sleeping');
            log(`🌙 Ngoài khung giờ (${liveSchedule.startTime}–${liveSchedule.endTime}). Ngủ 10 phút...`);
            isSleepingOutsideHours = true;
            try {
                await sleepLong(600_000);
            } finally {
                isSleepingOutsideHours = false;
            }
            continue;
        }

        // Daily reset of temporary BLOCK memory
        const todayStr = new Date().toDateString();
        if (todayStr !== blockMemoryDate) {
            if (blockMemory.size > 0) {
                log(`🌅 Sang ngày mới – reset ${blockMemory.size} link BLOCK tạm.`);
                blockMemory.clear();
            }
            blockMemoryDate = todayStr;
        }

        // Fetch data from Google Sheet
        log(`🔄 Kéo data từ Google Sheet (Vòng ${cycle})...`);
        let sheetData;
        try {
            const res = await fetchWithTimeout(webAppUrl, 30_000);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            sheetData = await res.json();

            if (!sheetData || typeof sheetData !== 'object' || !sheetData.profiles) {
                throw new Error('Response không đúng format (thiếu .profiles)');
            }
            apiRetries = 0;
            reportFetchTime(webAppUrl, profileName);
        } catch (e) {
            apiRetries++;
            const waitMin = Math.min(2 * apiRetries, 30);
            log(`❌ Lỗi fetch Sheet (lần ${apiRetries}/${MAX_API_RETRIES}): ${e.message}. Ngủ ${waitMin} phút...`);

            if (apiRetries >= MAX_API_RETRIES) {
                log(`🛑 Đã thử ${MAX_API_RETRIES} lần liên tiếp mà không được. Thoát tiến trình.`);
                setStatus('error');
                process.exit(1);
            }
            await sleepLong(waitMin * 60_000);
            continue;
        }

        const links = sheetData.profiles[profileName] || [];
        const comments = sheetData.comments || [];

        const currentSnapshot = links.join('|');
        if (currentSnapshot !== lastLinkSnapshot) {
            if (lastLinkSnapshot !== '') log('🔄 Data mới từ Sheet – reset bộ nhớ fail.');
            failMemory = {};
            lastLinkSnapshot = currentSnapshot;
        }

        if (links.length === 0) {
            log('📭 Không có link nào cho profile này. Ngủ 5 phút...');
            setStatus('sleeping');
            await sleepLong(300_000);
            continue;
        }

        log(`📥 Tải được ${links.length} link.`);

        let browser;
        try {
            log('🌐 Khởi động Chrome...');
            setStatus('running');
            browser = await chromium.launchPersistentContext(userDataDir, {
                headless: false,
                channel: 'chrome',
                viewport: {
                    width: 1280 + Math.floor(Math.random() * 120),
                    height: 720 + Math.floor(Math.random() * 80),
                },
                args: WORKER_CHROME_ARGS,
                proxy: playwrightProxy,
            });

            let page = browser.pages()[0] || await browser.newPage();
            await setupPage(page);
            let linksOnCurrentPage = 0;

            try {
                await page.goto('https://www.facebook.com', { timeout: 60_000, waitUntil: 'domcontentloaded' });
            } catch (_) {}
            await sleep(rand(3000, 5000));

            const loggedIn = await checkSession(page);
            if (!loggedIn) {
                log('🔐 SESSION HẾT HẠN hoặc bị Checkpoint! Cần đăng nhập lại thủ công.');
                log('👆 Nhấn "🌐 Mở" để đăng nhập, sau đó chạy lại.');
                setStatus('error');
                await browser.close().catch(() => {});
                process.exit(2);
            }
            log('✅ Session hợp lệ.');

            let successCount = 0;
            let failCount = 0;

            for (let i = 0; i < links.length; i++) {
                if (!isRunning) break;

                if (page.isClosed() || page._crashed) {
                    log('🔌 Trình duyệt bị Crash (OOM). Hủy chu kỳ hiện tại để nạp lại...');
                    break;
                }

                if (isPaused && isRunning) {
                    setStatus('paused');
                    await waitWhilePaused();
                    if (!isRunning) break;
                    setStatus('running');
                }

                if (!isTimeAllowed(liveSchedule.startTime, liveSchedule.endTime)) {
                    log('⏰ Tới giờ nghỉ, dừng vòng này.');
                    break;
                }

                const link = links[i];
                if (blockMemory.has(link)) {
                    log(`⛔ Bỏ qua link đã bị đánh dấu BLOCK trước đó: ${link}`);
                    continue;
                }

                // Recycle page periodically to drop accumulated renderer memory (open new before closing old!)
                if (linksOnCurrentPage >= PAGE_RECYCLE_EVERY) {
                    log(`♻️ Tái tạo tab mới sau ${linksOnCurrentPage} bài để xả RAM...`);
                    const newPage = await browser.newPage();
                    await setupPage(newPage);
                    const oldPage = page;
                    page = newPage;
                    linksOnCurrentPage = 0;
                    await oldPage.close().catch(() => {});
                }

                const ok = await doComment(page, {
                    link,
                    profileImage,
                    comments,
                }, i, links.length).catch(e => {
                    log(`💥 Lỗi không xử lý được link ${i + 1}: ${e.message}`);
                    return false;
                });
                linksOnCurrentPage++;

                if (page.isClosed() || page._crashed) {
                    log('🔌 Trình duyệt bị Crash (OOM) trong lúc xử lý. Hủy chu kỳ hiện tại để nạp lại...');
                    break;
                }

                if (ok === true) {
                    successCount++;
                    delete failMemory[link];
                } else if (ok === 'BLOCK') {
                    failCount++;
                    log('🛑 Đánh dấu link này là BLOCK để vòng sau bỏ qua.');
                    reportLinkBlock(webAppUrl, profileName, link);
                    blockMemory.add(link);
                } else {
                    failCount++;
                    if (failMemory[link] !== undefined && failMemory[link] === cycle - 1) {
                        log('🚫 Link fail 2 vòng liên tiếp, ghi FAIL lên Sheet...');
                        reportLinkFail(webAppUrl, profileName, link);
                        delete failMemory[link];
                    } else {
                        failMemory[link] = cycle;
                        log(`⚠️ Link fail lần 1 (vòng ${cycle}), chờ xác nhận vòng sau.`);
                    }
                }

                if (i < links.length - 1 && isRunning) {
                    const wait = rand(liveSchedule.minPost, liveSchedule.maxPost);
                    log(`⏳ Nghỉ ${wait}s...`);
                    await sleep(wait * 1000);
                }
            }

            log(`📊 Vòng ${cycle} hoàn thành: ✅ ${successCount} OK | ❌ ${failCount} lỗi`);
        } catch (e) {
            log(`💥 Lỗi trình duyệt: ${e.message}`);
        } finally {
            if (browser) {
                log('🧹 Đóng Chrome, giải phóng RAM...');
                try { await browser.close(); } catch (_) {}
            }
        }

        if (!isRunning) break;

        const loopWait = rand(30, 90) * 60; // 30–90 phút
        log(`💤 Xong vòng ${cycle}. Ngủ ${Math.round(loopWait / 60)} phút rồi chạy lại...`);
        setStatus('sleeping');
        await sleepLong(loopWait * 1000);
        cycle++;
    }

    log('👋 Worker kết thúc.');
    setStatus('stopped');
    process.exit(0);
}

// ─────────────────────────────────────────────
//  IPC FROM PARENT
// ─────────────────────────────────────────────
process.on('message', async (msg) => {
    switch (msg?.type) {
        case 'start':
            if (hasStarted) return;
            hasStarted = true;
            await runBot(msg.config);
            break;
        case 'stop':
            isRunning = false;
            isPaused = false;
            wakeAll();
            break;
        case 'pause':
            isPaused = true;
            wakeAll();
            break;
        case 'resume':
            isPaused = false;
            isRunning = true;
            wakeAll();
            break;
        case 'update-schedule': {
            if (typeof msg.startTime === 'string') liveSchedule.startTime = msg.startTime;
            if (typeof msg.endTime === 'string') liveSchedule.endTime = msg.endTime;
            const nextMin = parseInt(msg.minPost, 10);
            const nextMax = parseInt(msg.maxPost, 10);
            if (nextMin > 0) liveSchedule.minPost = nextMin;
            if (nextMax > 0) liveSchedule.maxPost = nextMax;
            log(`🔄 Cập nhật lịch chạy: ${liveSchedule.startTime}–${liveSchedule.endTime} | Nghỉ ${liveSchedule.minPost}–${liveSchedule.maxPost}s`);
            // Only wake immediately if sleeping outside active hours; never interrupt an active post delay
            if (isSleepingOutsideHours) {
                wakeAll();
            }
            break;
        }
    }
});

process.on('uncaughtException', (err) => {
    process.send?.({ type: 'log', msg: `💥 [UNCAUGHT] ${err.message}\n${err.stack}` });
    process.exit(1);
});

process.on('unhandledRejection', (reason) => {
    process.send?.({ type: 'log', msg: `💥 [UNHANDLED REJECTION] ${reason}` });
});
