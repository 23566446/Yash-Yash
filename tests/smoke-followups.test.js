const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const authScript = fs.readFileSync(path.join(repoRoot, 'js/auth.js'), 'utf8');
const sessionScript = fs.readFileSync(path.join(repoRoot, 'js/auth-session.js'), 'utf8');
const apiScript = fs.readFileSync(path.join(repoRoot, 'js/api.js'), 'utf8');
const mainScript = fs.readFileSync(path.join(repoRoot, 'js/main.js'), 'utf8');

function createJwt(payload) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function makeElement(overrides = {}) {
    const classes = new Set(overrides.classes || []);
    const listeners = {};
    return {
        value: '',
        textContent: '',
        hidden: Boolean(overrides.hidden),
        disabled: Boolean(overrides.disabled),
        focused: false,
        listeners,
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            toggle: (name, force) => {
                if (force === undefined) {
                    if (classes.has(name)) classes.delete(name);
                    else classes.add(name);
                } else if (force) {
                    classes.add(name);
                } else {
                    classes.delete(name);
                }
            },
            contains: name => classes.has(name)
        },
        addEventListener(event, handler) {
            if (!listeners[event]) listeners[event] = [];
            listeners[event].push(handler);
        },
        dispatchEvent(event) {
            for (const handler of listeners[event.type] || []) {
                handler(event);
            }
        },
        focus() {
            this.focused = true;
        },
        ...overrides
    };
}

function setupAuthEnv({ elements = {}, storage = new Map(), fetchImpl, setTimeoutImpl, clearTimeoutImpl } = {}) {
    const redirects = [];
    const window = {
        YashYashConfig: { API_URL: 'https://example.test' },
        location: {
            href: 'login.html',
            replace: target => redirects.push(target)
        }
    };
    const localStorage = {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key)
    };
    const document = {
        getElementById: id => elements[id] || null
    };
    const sandbox = {
        console,
        window,
        document,
        localStorage,
        fetch: fetchImpl || (async () => ({ ok: true, status: 200, text: async () => '{}' })),
        AbortController,
        atob: str => Buffer.from(str, 'base64').toString('binary'),
        setTimeout: setTimeoutImpl || setTimeout,
        clearTimeout: clearTimeoutImpl || clearTimeout
    };
    vm.runInNewContext(authScript, sandbox);
    return { sandbox, window, storage, redirects, elements };
}

test('home logout uses custom modal above FAB with Esc/overlay cancel and clean logout', () => {
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    const styleCss = fs.readFileSync(path.join(repoRoot, 'css/style.css'), 'utf8');
    const productCss = fs.readFileSync(path.join(repoRoot, 'css/product.css'), 'utf8');

    assert.match(indexHtml, /id="logout-confirm-modal"/);
    assert.match(indexHtml, /id="logout-cancel-btn"/);
    assert.match(indexHtml, /id="logout-confirm-btn"/);

    const fabZ = Number(styleCss.match(/\.fab\s*\{[\s\S]*?z-index:\s*(\d+)/)[1]);
    const modalZ = Number(productCss.match(/\.confirm-modal-overlay\s*\{[^}]*z-index:\s*(\d+)/)[1]);
    assert.ok(modalZ > fabZ, `modal z-index (${modalZ}) must exceed FAB z-index (${fabZ})`);

    const logoutFnMatch = mainScript.match(/function logout\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(logoutFnMatch);
    assert.equal(logoutFnMatch[0].includes('confirm('), false);

    const storage = new Map([['yashyash_token', 'tok'], ['yashyash_user', '{"account":"alice"}']]);
    const docListeners = {};
    let clearCalls = 0;
    const modal = makeElement({ hidden: true });
    const cancelBtn = makeElement();
    const confirmBtn = makeElement();
    const menuLogout = makeElement();
    const menuOpen = makeElement({ attributes: {} });
    menuOpen.setAttribute = () => {};
    const sideMenu = makeElement({ attributes: {} });
    sideMenu.setAttribute = () => {};
    const menuClose = makeElement();
    const drawerOverlay = makeElement({ hidden: true });
    const elements = {
        'logout-confirm-modal': modal,
        'logout-cancel-btn': cancelBtn,
        'logout-confirm-btn': confirmBtn,
        'menu-logout': menuLogout,
        'menu-open': menuOpen,
        'menu-close': menuClose,
        'side-menu': sideMenu,
        'drawer-overlay': drawerOverlay
    };
    const bodyClasses = new Set();
    const sandbox = {
        console,
        window: {
            YashYashConfig: { API_URL: 'https://example.test' },
            YashYashSession: {
                ready: new Promise(() => {}),
                clear: () => {
                    clearCalls += 1;
                    storage.delete('yashyash_token');
                    storage.delete('yashyash_user');
                }
            }
        },
        document: {
            body: {
                classList: {
                    contains: name => bodyClasses.has(name),
                    toggle: (name, force) => (force ? bodyClasses.add(name) : bodyClasses.delete(name))
                }
            },
            getElementById: id => elements[id] || null,
            addEventListener(event, handler) {
                if (!docListeners[event]) docListeners[event] = [];
                docListeners[event].push(handler);
            }
        },
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, val) => storage.set(key, val),
            removeItem: key => storage.delete(key)
        },
        location: { href: 'index.html' },
        confirm: () => {
            throw new Error('native confirm must not be called on logout');
        }
    };

    vm.runInNewContext(mainScript, sandbox);

    // Click menu-logout -> opens modal
    menuLogout.dispatchEvent({ type: 'click' });
    assert.equal(modal.hidden, false);
    assert.equal(clearCalls, 0);

    // Esc closes modal without logging out
    docListeners.keydown.forEach(fn => fn({ key: 'Escape' }));
    assert.equal(modal.hidden, true);
    assert.equal(clearCalls, 0);

    // Reopen and click overlay backdrop -> closes modal
    menuLogout.dispatchEvent({ type: 'click' });
    assert.equal(modal.hidden, false);
    modal.dispatchEvent({ type: 'click', target: modal, currentTarget: modal });
    assert.equal(modal.hidden, true);
    assert.equal(clearCalls, 0);

    // Reopen and click cancel -> closes modal
    menuLogout.dispatchEvent({ type: 'click' });
    cancelBtn.dispatchEvent({ type: 'click' });
    assert.equal(modal.hidden, true);
    assert.equal(clearCalls, 0);

    // Reopen and click confirm -> clears session
    menuLogout.dispatchEvent({ type: 'click' });
    confirmBtn.dispatchEvent({ type: 'click' });
    assert.equal(clearCalls, 1);
    assert.equal(storage.has('yashyash_token'), false);
});

test('login.html performs local JWT expiry pre-check without network requests', () => {
    const validToken = createJwt({ sub: '1', exp: Math.floor((Date.now() + 120000) / 1000) });
    let fetchCalls = 0;
    const validEnv = setupAuthEnv({
        elements: { acc: makeElement() },
        storage: new Map([['yashyash_token', validToken]]),
        fetchImpl: async () => {
            fetchCalls += 1;
            return { ok: true, status: 200, text: async () => '{}' };
        }
    });
    assert.deepEqual(validEnv.redirects, ['index.html']);
    assert.equal(fetchCalls, 0);

    // Expiring within 30s leeway, expired, and malformed tokens are cleared locally and stay on login.html
    const nearExpiryToken = createJwt({ sub: '1', exp: Math.floor((Date.now() + 10000) / 1000) });
    const expiredToken = createJwt({ sub: '1', exp: Math.floor((Date.now() - 10000) / 1000) });
    for (const badToken of [nearExpiryToken, expiredToken, 'not-a-jwt']) {
        const urls = [];
        const storage = new Map([['yashyash_token', badToken], ['yashyash_user', '{"account":"a"}']]);
        const env = setupAuthEnv({
            elements: {
                acc: makeElement(),
                'login-btn': makeElement({ disabled: true }),
                'server-status': makeElement(),
                'retry-server-btn': makeElement({ classes: ['hidden'] })
            },
            storage,
            fetchImpl: async url => {
                urls.push(url);
                return { ok: true, status: 200, text: async () => '{}' };
            }
        });
        assert.deepEqual(env.redirects, []);
        assert.equal(storage.has('yashyash_token'), false);
        assert.equal(storage.has('yashyash_user'), false);
        assert.equal(urls.some(u => u.includes('/api/session')), false);
    }
});

test('auth.js avoids alert(), enforces 45s timeout with 3s hint, safely parses 401/429/502, and re-enables button on failure', async () => {
    assert.equal(authScript.includes('alert('), false);

    // 1. wakeBackend failure re-enables login button
    const loginBtnWake = makeElement({ disabled: true });
    const wakeEnv = setupAuthEnv({
        elements: {
            'login-btn': loginBtnWake,
            'server-status': makeElement(),
            'retry-server-btn': makeElement({ classes: ['hidden'] })
        },
        fetchImpl: async () => { throw new Error('offline'); },
        setTimeoutImpl: fn => {
            // Execute immediately only for short health delays/timeouts? Let's test via direct call with patched wait
            return setTimeout(fn, 0);
        }
    });
    wakeEnv.sandbox.wait = async () => {};
    const awake = await wakeEnv.sandbox.wakeBackend();
    assert.equal(awake, false);
    assert.equal(loginBtnWake.disabled, false);

    // 2. 401 JSON, 429 rate-limit, 502 HTML, and 45s timeout AbortError
    const cases = [
        {
            name: '401 wrong password',
            fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: '帳號或密碼錯誤' }) }),
            expectedError: '帳號或密碼錯誤'
        },
        {
            name: '429 rate limit',
            fetchImpl: async () => ({ ok: false, status: 429, text: async () => 'Too Many Requests' }),
            expectedError: '嘗試次數過多，請稍後再試'
        },
        {
            name: '502 HTML from Render',
            fetchImpl: async () => ({ ok: false, status: 502, text: async () => '<html><body>502 Bad Gateway</body></html>' }),
            expectedError: '伺服器暫時忙碌中，請稍後再試'
        },
        {
            name: 'AbortError timeout',
            fetchImpl: async () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                throw err;
            },
            expectedError: '連線逾時（超過 45 秒），伺服器可能正在喚醒，請再試一次'
        }
    ];

    for (const c of cases) {
        const scheduledTimers = [];
        const clearedTimers = new Set();
        let nextTimerId = 1;
        let trackLoginTimers = false;
        const acc = makeElement({ value: 'alice' });
        const pw = makeElement({ value: 'wrong-pass' });
        const loginBtn = makeElement({ disabled: false });
        const statusEl = makeElement();
        const errorEl = makeElement({ classes: ['hidden'] });
        let capturedSignal = null;

        const env = setupAuthEnv({
            elements: {
                acc,
                pw,
                'login-btn': loginBtn,
                'server-status': statusEl,
                'auth-error': errorEl,
                'retry-server-btn': makeElement({ classes: ['hidden'] })
            },
            fetchImpl: async (url, options) => {
                if (url.endsWith('/api/health')) {
                    return { ok: true, status: 200, text: async () => '{}' };
                }
                capturedSignal = options?.signal || null;
                return c.fetchImpl(url, options);
            },
            setTimeoutImpl: (fn, delay) => {
                const id = nextTimerId++;
                if (trackLoginTimers) {
                    scheduledTimers.push({ id, delay });
                    if (delay === 3000) fn();
                }
                return id;
            },
            clearTimeoutImpl: id => {
                if (trackLoginTimers) clearedTimers.add(id);
            }
        });

        await Promise.resolve();
        trackLoginTimers = true;
        await env.sandbox.login();
        assert.ok(capturedSignal, `${c.name}: AbortController signal must be passed`);
        const timeoutTimer = scheduledTimers.find(t => t.delay === 45000);
        const hintTimer = scheduledTimers.find(t => t.delay === 3000);
        assert.ok(timeoutTimer, `${c.name}: must schedule 45000ms timeout`);
        assert.ok(hintTimer, `${c.name}: must schedule 3000ms slow hint`);
        assert.ok(clearedTimers.has(timeoutTimer.id), `${c.name}: finally must clear 45000ms timeout`);
        assert.ok(clearedTimers.has(hintTimer.id), `${c.name}: finally must clear 3000ms slow hint`);
        assert.equal(loginBtn.disabled, false, `${c.name}: login button must be re-enabled`);
        assert.equal(errorEl.textContent, c.expectedError);
        assert.equal(errorEl.classList.contains('hidden'), false);
    }
});

test('auth-session syncs cross-tab logout via storage filter, disconnects socket, prevents duplicate redirects, and apiFetch clears token on 401', async () => {
    const storage = new Map([['yashyash_token', 'tok'], ['yashyash_user', '{"account":"alice"}']]);
    const redirects = [];
    const windowListeners = {};
    let disconnectCalls = 0;

    const window = {
        YashYashConfig: { API_URL: 'https://example.test' },
        YashYashRealtime: { disconnect: () => { disconnectCalls += 1; } },
        location: { pathname: '/index.html', replace: path => redirects.push(path), href: 'index.html' },
        addEventListener(event, handler) {
            if (!windowListeners[event]) windowListeners[event] = [];
            windowListeners[event].push(handler);
        },
        dispatchEvent() {}
    };
    const localStorage = {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key)
    };
    const document = {
        getElementById: () => null,
        body: { dataset: {}, classList: { remove() {} } }
    };

    vm.runInNewContext(sessionScript, {
        window,
        document,
        localStorage,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ account: 'alice' }) }),
        CustomEvent: class {}
    });
    await window.YashYashSession.ready;

    // Non-logout storage events must be ignored
    windowListeners.storage.forEach(fn => fn({ key: 'yashyash_user', newValue: null }));
    windowListeners.storage.forEach(fn => fn({ key: 'yashyash_token', newValue: 'new-token' }));
    assert.equal(disconnectCalls, 0);
    assert.deepEqual(redirects, []);

    // Token removal storage event triggers logout once, even if fired repeatedly
    windowListeners.storage.forEach(fn => fn({ key: 'yashyash_token', newValue: null }));
    windowListeners.storage.forEach(fn => fn({ key: null, newValue: null }));
    assert.equal(disconnectCalls, 1);
    assert.deepEqual(redirects, ['login.html']);
    assert.equal(storage.has('yashyash_token'), false);
    assert.equal(storage.has('yashyash_user'), false);

    // apiFetch 401 on protected page clears token before redirecting
    const apiStorage = new Map([['yashyash_token', 'expired'], ['yashyash_user', '{"account":"alice"}']]);
    const apiRedirects = [];
    let apiDisconnects = 0;
    const apiWindow = {
        location: {
            pathname: '/trip-details.html',
            set href(val) {
                assert.equal(apiStorage.has('yashyash_token'), false, 'token must be cleared before redirect');
                apiRedirects.push(val);
            }
        },
        YashYashRealtime: { disconnect: () => { apiDisconnects += 1; } }
    };
    const apiSandbox = {
        window: apiWindow,
        localStorage: {
            getItem: key => apiStorage.get(key) ?? null,
            setItem: (key, val) => apiStorage.set(key, val),
            removeItem: key => apiStorage.delete(key)
        },
        Headers,
        fetch: async () => ({ ok: false, status: 401 })
    };
    vm.runInNewContext(apiScript, apiSandbox);
    await apiWindow.apiFetch('https://example.test/api/trips/1');
    assert.equal(apiDisconnects, 1);
    assert.deepEqual(apiRedirects, ['login.html']);
});

test('sw.js bumps cache version past v23', () => {
    const swSrc = fs.readFileSync(path.join(repoRoot, 'sw.js'), 'utf8');
    const match = swSrc.match(/CACHE_NAME\s*=\s*['"]yashyash-v(\d+)['"]/);
    assert.ok(match);
    assert.ok(Number(match[1]) >= 24);
});
