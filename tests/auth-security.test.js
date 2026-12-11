const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'yashyash-test-secret';

const {
    app,
    User,
    License,
    migratePlaintextPasswords,
    authLimiters,
    createToken
} = require('../server');
const { createSlidingWindowLimiter, isBcryptHash } = require('../lib/auth-security');

function makeQueryResult(value) {
    const promise = Promise.resolve(value);
    promise.select = () => Promise.resolve(value);
    return promise;
}

async function withServer(run) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        await run(baseUrl);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

async function requestJson(baseUrl, path, { method = 'GET', body, headers = {}, ip } = {}) {
    const reqHeaders = { ...headers };
    if (ip) reqHeaders['X-Forwarded-For'] = ip;
    let payload;
    if (body !== undefined) {
        reqHeaders['Content-Type'] = 'application/json';
        payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: reqHeaders,
        body: payload
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
}

test('startup migration hashes plaintext passwords idempotently and login only accepts bcrypt', async (t) => {
    authLimiters.resetAll();

    const preHashed = await bcrypt.hash('existing-secure-pw', 10);
    const docs = [
        {
            _id: '507f1f77bcf86cd799439011',
            account: 'legacyShort',
            password: '1234',
            nickname: 'Legacy',
            gender: 'male',
            role: 'user',
            tokenVersion: 0,
            saves: 0,
            async save() {
                this.saves += 1;
                return this;
            }
        },
        {
            _id: '507f1f77bcf86cd799439012',
            account: 'alreadyHashed',
            password: preHashed,
            nickname: 'Hashed',
            gender: 'female',
            role: 'user',
            tokenVersion: 0,
            saves: 0,
            async save() {
                this.saves += 1;
                return this;
            }
        }
    ];

    let selectedPasswordField = false;
    t.mock.method(User, 'find', () => {
        const promise = Promise.resolve(docs);
        promise.select = (fields) => {
            if (fields === '+password') selectedPasswordField = true;
            return Promise.resolve(docs);
        };
        return promise;
    });

    const firstCount = await migratePlaintextPasswords(User);
    assert.equal(selectedPasswordField, true);
    assert.equal(firstCount, 1);
    assert.equal(isBcryptHash(docs[0].password), true);
    assert.equal(docs[0].password.startsWith('$2b$10$') || docs[0].password.startsWith('$2a$10$'), true);
    assert.equal(docs[0].saves, 1);
    assert.equal(docs[1].password, preHashed);
    assert.equal(docs[1].saves, 0);

    // 冪等性檢查：再次執行不會重複雜湊
    const secondCount = await migratePlaintextPasswords(User);
    assert.equal(secondCount, 0);
    assert.equal(docs[0].saves, 1);

    // 登入端點：短於 8 碼的既有帳號遷移後仍可登入；未經遷移的明文密碼不再被接受
    const unmigratedPlaintextUser = {
        _id: '507f1f77bcf86cd799439013',
        account: 'unmigrated',
        password: 'raw-plaintext-password',
        nickname: 'Raw',
        role: 'user',
        tokenVersion: 0
    };
    t.mock.method(User, 'findOne', ({ account }) => {
        if (account === 'legacyShort') return makeQueryResult(docs[0]);
        if (account === 'unmigrated') return makeQueryResult(unmigratedPlaintextUser);
        return makeQueryResult(null);
    });

    await withServer(async (baseUrl) => {
        const okRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: '198.51.100.10',
            body: { account: 'legacyShort', password: '1234' }
        });
        assert.equal(okRes.status, 200);
        assert.equal(typeof okRes.data.token, 'string');
        assert.equal(okRes.data.user.account, 'legacyShort');

        // 確認明文分支已移除，即使資料庫中有明文也回 401
        const rejectedPlainRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: '198.51.100.11',
            body: { account: 'unmigrated', password: 'raw-plaintext-password' }
        });
        assert.equal(rejectedPlainRes.status, 401);
    });
});

test('register and reset-password enforce minimum 8-character password while login does not', async (t) => {
    authLimiters.resetAll();

    const adminUser = {
        _id: '507f1f77bcf86cd799439001',
        account: 'admin',
        nickname: 'Admin',
        role: 'admin',
        tokenVersion: 0
    };
    const targetUser = {
        _id: '507f1f77bcf86cd799439002',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    const adminToken = createToken(adminUser);

    t.mock.method(User, 'findById', async (id) => {
        if (id === adminUser._id) return adminUser;
        if (id === targetUser._id) return targetUser;
        return null;
    });
    t.mock.method(License, 'findOne', async () => {
        throw new Error('License.findOne should not run on short password');
    });

    await withServer(async (baseUrl) => {
        const regRes = await requestJson(baseUrl, '/api/register', {
            method: 'POST',
            ip: '198.51.100.20',
            body: {
                account: 'newuser',
                password: 'short7!',
                nickname: 'New User',
                gender: 'female',
                licenseKey: 'YASH-12345678'
            }
        });
        assert.equal(regRes.status, 400);
        assert.match(regRes.data.message, /8/);

        const resetRes = await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip: '198.51.100.20',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: {
                targetUserId: targetUser._id,
                newPassword: 'short7!'
            }
        });
        assert.equal(resetRes.status, 400);
        assert.match(resetRes.data.message, /8/);
    });
});

test('sliding window rate limiter isolates accounts, clears on login success, enforces IP cap, and cleans up expired entries', async (t) => {
    authLimiters.resetAll();

    const aliceHash = await bcrypt.hash('alice-correct-pw', 10);
    const bobHash = await bcrypt.hash('bob-correct-pw', 10);

    t.mock.method(User, 'findOne', ({ account }) => {
        if (account === 'alice' || account === 'Alice') {
            return makeQueryResult({
                _id: '507f1f77bcf86cd799439021',
                account: 'alice',
                password: aliceHash,
                nickname: 'Alice',
                role: 'user',
                tokenVersion: 0
            });
        }
        if (account === 'bob') {
            return makeQueryResult({
                _id: '507f1f77bcf86cd799439022',
                account: 'bob',
                password: bobHash,
                nickname: 'Bob',
                role: 'user',
                tokenVersion: 0
            });
        }
        return makeQueryResult(null);
    });

    await withServer(async (baseUrl) => {
        const clientIp = '203.0.113.50';

        // 連續 10 次輸錯密碼回 401
        for (let i = 0; i < 10; i += 1) {
            const failRes = await requestJson(baseUrl, '/api/login', {
                method: 'POST',
                ip: clientIp,
                body: { account: i % 2 === 0 ? 'alice' : 'Alice', password: 'wrong-password' }
            });
            assert.equal(failRes.status, 401);
        }

        // 第 11 次觸發 429
        const lockedRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: clientIp,
            body: { account: 'alice', password: 'alice-correct-pw' }
        });
        assert.equal(lockedRes.status, 429);

        // 同一 IP 下其他帳號不受影響
        const bobRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: clientIp,
            body: { account: 'bob', password: 'bob-correct-pw' }
        });
        assert.equal(bobRes.status, 200);

        // 另一帳號失敗 5 次後登入成功，應清除失敗計數
        const otherIp = '203.0.113.51';
        for (let i = 0; i < 5; i += 1) {
            const failRes = await requestJson(baseUrl, '/api/login', {
                method: 'POST',
                ip: otherIp,
                body: { account: 'bob', password: 'wrong' }
            });
            assert.equal(failRes.status, 401);
        }
        const okRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: otherIp,
            body: { account: 'bob', password: 'bob-correct-pw' }
        });
        assert.equal(okRes.status, 200);
        assert.equal(authLimiters.loginAccount.isLimited(`${otherIp}:bob`), false);

        // 純 IP 上限（每 15 分鐘 30 次）
        const floodIp = '203.0.113.52';
        for (let i = 0; i < 30; i += 1) {
            const res = await requestJson(baseUrl, '/api/login', {
                method: 'POST',
                ip: floodIp,
                body: { account: `user${i}`, password: 'wrong' }
            });
            assert.equal(res.status, 401);
        }
        const ipBlockedRes = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: floodIp,
            body: { account: 'freshUser', password: 'wrong' }
        });
        assert.equal(ipBlockedRes.status, 429);

        // 註冊端點 IP 上限（每 15 分鐘 15 次）
        const regFloodIp = '203.0.113.53';
        for (let i = 0; i < 15; i += 1) {
            const res = await requestJson(baseUrl, '/api/register', {
                method: 'POST',
                ip: regFloodIp,
                body: { account: 'u', password: '123', nickname: 'n', licenseKey: 'k' }
            });
            assert.equal(res.status, 400);
        }
        const regBlockedRes = await requestJson(baseUrl, '/api/register', {
            method: 'POST',
            ip: regFloodIp,
            body: { account: 'u', password: '123', nickname: 'n', licenseKey: 'k' }
        });
        assert.equal(regBlockedRes.status, 429);
    });

    // 滑動視窗過期清理測試
    let fakeNow = 1_000_000;
    const limiter = createSlidingWindowLimiter({
        limit: 2,
        windowMs: 15 * 60 * 1000,
        cleanupIntervalMs: 0,
        now: () => fakeNow
    });
    assert.equal(limiter.allow('ip1:acc'), true);
    assert.equal(limiter.allow('ip1:acc'), true);
    assert.equal(limiter.allow('ip1:acc'), false);
    assert.equal(limiter.size(), 1);
    fakeNow += 15 * 60 * 1000 + 1;
    limiter.cleanup();
    assert.equal(limiter.size(), 0);
    assert.equal(limiter.allow('ip1:acc'), true);
});

test('NoSQL injection objects like {"$ne": ""} are rejected with 400 before Mongoose queries', async (t) => {
    authLimiters.resetAll();

    const adminUser = {
        _id: '507f1f77bcf86cd799439001',
        account: 'admin',
        nickname: 'Admin',
        role: 'admin',
        tokenVersion: 0
    };
    const adminToken = createToken(adminUser);

    let dbQueryCalled = false;
    t.mock.method(User, 'findOne', () => {
        dbQueryCalled = true;
        return makeQueryResult(null);
    });
    t.mock.method(License, 'findOne', () => {
        dbQueryCalled = true;
        return Promise.resolve(null);
    });
    t.mock.method(User, 'findById', async (id) => {
        if (id === adminUser._id) return adminUser;
        dbQueryCalled = true;
        return null;
    });

    await withServer(async (baseUrl) => {
        // 登入傳入 {"$ne": ""}
        const loginInjectAccount = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: '198.51.100.60',
            body: { account: { $ne: '' }, password: 'secret' }
        });
        assert.equal(loginInjectAccount.status, 400);

        const loginInjectPassword = await requestJson(baseUrl, '/api/login', {
            method: 'POST',
            ip: '198.51.100.60',
            body: { account: 'admin', password: { $ne: '' } }
        });
        assert.equal(loginInjectPassword.status, 400);

        // 註冊傳入 {"$ne": ""}（帳號與註冊碼）
        const regInjectAccount = await requestJson(baseUrl, '/api/register', {
            method: 'POST',
            ip: '198.51.100.61',
            body: {
                account: { $ne: '' },
                password: 'validPassword123',
                nickname: 'Test',
                licenseKey: 'YASH-12345678'
            }
        });
        assert.equal(regInjectAccount.status, 400);

        const regInjectLicense = await requestJson(baseUrl, '/api/register', {
            method: 'POST',
            ip: '198.51.100.61',
            body: {
                account: 'validuser',
                password: 'validPassword123',
                nickname: 'Test',
                licenseKey: { $ne: '' }
            }
        });
        assert.equal(regInjectLicense.status, 400);

        // 重設密碼傳入 {"$ne": ""}
        const resetInjectTarget = await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip: '198.51.100.62',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: {
                targetUserId: { $ne: '' },
                newPassword: 'validPassword123'
            }
        });
        assert.equal(resetInjectTarget.status, 400);

        const resetInjectPw = await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip: '198.51.100.62',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: {
                targetUserId: '507f1f77bcf86cd799439002',
                newPassword: { $ne: '' }
            }
        });
        assert.equal(resetInjectPw.status, 400);
    });

    assert.equal(dbQueryCalled, false);
});

test('GET /api/users/by-accounts requires auth, caps at 20 accounts, omits avatar; single-user endpoint returns avatar', async (t) => {
    const callerUser = {
        _id: '507f1f77bcf86cd799439030',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    const token = createToken(callerUser);

    t.mock.method(User, 'findById', async (id) => (id === callerUser._id ? callerUser : null));
    let lastProjection = null;
    t.mock.method(User, 'find', (_filter, projection) => {
        lastProjection = projection;
        return Promise.resolve([
            { account: 'alice', nickname: 'Alice', avatar: 'data:image/png;base64,AAA' },
            { account: 'bob', nickname: 'Bob', avatar: 'data:image/png;base64,BBB' }
        ]);
    });
    t.mock.method(User, 'findOne', ({ account }) => {
        if (account === 'alice') {
            return Promise.resolve({ account: 'alice', nickname: 'Alice', avatar: 'data:image/png;base64,AAA' });
        }
        return Promise.resolve(null);
    });

    await withServer(async (baseUrl) => {
        // 未登入回 401
        const unauthBatch = await requestJson(baseUrl, '/api/users/by-accounts?accounts=alice,bob');
        assert.equal(unauthBatch.status, 401);

        const unauthSingle = await requestJson(baseUrl, '/api/users/alice');
        assert.equal(unauthSingle.status, 401);

        // 超過 20 筆被拒（400）
        const twentyOne = Array.from({ length: 21 }, (_, i) => `user${i}`).join(',');
        const overLimit = await requestJson(baseUrl, `/api/users/by-accounts?accounts=${twentyOne}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(overLimit.status, 400);
        assert.match(overLimit.data.message, /20/);

        // 剛好 20 筆通過且不含 avatar
        const twenty = Array.from({ length: 20 }, (_, i) => (i === 0 ? 'alice' : i === 1 ? 'bob' : `user${i}`)).join(',');
        const okBatch = await requestJson(baseUrl, `/api/users/by-accounts?accounts=${twenty}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(okBatch.status, 200);
        assert.equal(okBatch.data.length, 20);
        assert.deepEqual(okBatch.data[0], { account: 'alice', nickname: 'Alice' });
        assert.equal('avatar' in okBatch.data[0], false);
        assert.equal(lastProjection.avatar, undefined);

        // 單一使用者端點可取得頭像
        const singleRes = await requestJson(baseUrl, '/api/users/alice', {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(singleRes.status, 200);
        assert.deepEqual(singleRes.data, {
            account: 'alice',
            nickname: 'Alice',
            avatar: 'data:image/png;base64,AAA'
        });
    });
});

test('trip-details frontend fetches by-accounts with apiFetch in batches of 20 and hydrates avatars per user', async () => {
    const tripDetailsScript = fs.readFileSync(require.resolve('../js/trip-details'), 'utf8');
    const calls = [];
    const createdElements = [];

    function createMockEl(tag) {
        const el = {
            tagName: tag.toUpperCase(),
            className: '',
            id: '',
            title: '',
            src: '',
            alt: '',
            children: [],
            listeners: {},
            _text: '',
            get textContent() { return this._text; },
            set textContent(v) { this._text = v; this.children = []; },
            set innerHTML(_) { this.children = []; },
            appendChild(child) { this.children.push(child); return child; },
            replaceChildren(...nodes) { this.children = nodes; },
            addEventListener(ev, fn) { this.listeners[ev] = fn; },
            classList: { toggle() {}, add() {}, remove() {} }
        };
        createdElements.push(el);
        return el;
    }

    const container = createMockEl('div');
    container.id = 'trip-participants';

    const window = {
        YashYashConfig: { API_URL: 'https://api.example.test' },
        location: { search: '?id=trip1' },
        safeImageSource: (v, fallback) => (typeof v === 'string' && v.startsWith('data:image/') ? v : fallback),
        apiFetch: async (url) => {
            calls.push(url);
            if (url.includes('/api/users/by-accounts')) {
                const raw = decodeURIComponent(url.split('accounts=')[1] || '');
                const list = raw.split(',').filter(Boolean).map(acc => ({ account: acc, nickname: `Nick-${acc}` }));
                return { ok: true, status: 200, json: async () => list };
            }
            if (url.includes('/api/users/')) {
                const acc = decodeURIComponent(url.split('/api/users/')[1]);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        account: acc,
                        nickname: `Nick-${acc}`,
                        avatar: acc === 'u1' ? 'data:image/png;base64,U1' : ''
                    })
                };
            }
            return { ok: false, status: 404 };
        }
    };

    const document = {
        getElementById: (id) => {
            if (id === 'trip-participants') return container;
            if (id === 'trip-participant-popover') return null;
            return { addEventListener() {} };
        },
        querySelectorAll: () => [],
        createElement: (tag) => createMockEl(tag),
        addEventListener() {}
    };

    const context = {
        window,
        document,
        apiFetch: window.apiFetch,
        URLSearchParams,
        console,
        Map,
        Set,
        Array,
        Promise
    };
    vm.runInNewContext(tripDetailsScript, context);

    const accounts = Array.from({ length: 22 }, (_, i) => `u${i + 1}`);
    await context.renderTripParticipants(accounts);

    const batchCalls = calls.filter(u => u.includes('/api/users/by-accounts'));
    const singleCalls = calls.filter(u => u.includes('/api/users/') && !u.includes('by-accounts'));
    assert.equal(batchCalls.length, 2);
    assert.equal(singleCalls.length, 22);
    // 第一個可見頭像已載入圖片，第二個無頭像則保留首字母
    assert.equal(container.children[0].children[0].tagName, 'IMG');
    assert.equal(container.children[0].children[0].src, 'data:image/png;base64,U1');
    assert.equal(container.children[1].textContent, 'N');
});

test('reset-password enforces rate limit and users/update enforces password length only when non-empty', async (t) => {
    authLimiters.resetAll();

    const adminUser = {
        _id: '507f1f77bcf86cd799439001',
        account: 'AdminUser',
        nickname: 'Admin',
        role: 'admin',
        tokenVersion: 0
    };
    const targetUser = {
        _id: '507f1f77bcf86cd799439002',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    const adminToken = createToken(adminUser);

    t.mock.method(User, 'findById', async (id) => {
        if (id === adminUser._id) return adminUser;
        if (id === targetUser._id) return targetUser;
        return null;
    });
    t.mock.method(User, 'findByIdAndUpdate', async (id, update) => ({
        _id: id,
        account: id === adminUser._id ? adminUser.account : targetUser.account,
        nickname: update.$set?.nickname || targetUser.nickname,
        gender: update.$set?.gender || 'female',
        role: 'user',
        avatar: update.$set?.avatar || ''
    }));

    await withServer(async (baseUrl) => {
        const ip = '203.0.113.99';
        // 連續 10 次無效重設密碼請求後觸發 429
        for (let i = 0; i < 10; i += 1) {
            const failRes = await requestJson(baseUrl, '/api/admin/reset-password', {
                method: 'PUT',
                ip,
                headers: { Authorization: `Bearer ${adminToken}` },
                body: { targetUserId: targetUser._id, newPassword: 'short' }
            });
            assert.equal(failRes.status, 400);
        }
        const blockedRes = await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip,
            headers: { Authorization: `Bearer ${adminToken}` },
            body: { targetUserId: targetUser._id, newPassword: 'validPassword123' }
        });
        assert.equal(blockedRes.status, 429);

        // 另一 IP 重設成功會清除失敗計數
        const otherIp = '203.0.113.100';
        await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip: otherIp,
            headers: { Authorization: `Bearer ${adminToken}` },
            body: { targetUserId: targetUser._id, newPassword: 'short' }
        });
        const okReset = await requestJson(baseUrl, '/api/admin/reset-password', {
            method: 'PUT',
            ip: otherIp,
            headers: { Authorization: `Bearer ${adminToken}` },
            body: { targetUserId: targetUser._id, newPassword: 'validPassword123' }
        });
        assert.equal(okReset.status, 200);
        assert.equal(authLimiters.resetAccount.isLimited(`${otherIp}:adminuser`), false);

        // /api/users/update：空白密碼可只更新暱稱；非空但小於 8 碼被拒
        const nickOnlyRes = await requestJson(baseUrl, '/api/users/update', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: { nickname: 'AdminNew', password: '', gender: 'male' }
        });
        assert.equal(nickOnlyRes.status, 200);
        assert.equal(nickOnlyRes.data.logoutRequired, false);

        const shortPwRes = await requestJson(baseUrl, '/api/users/update', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: { nickname: 'AdminNew', password: 'short7!', gender: 'male' }
        });
        assert.equal(shortPwRes.status, 400);
        assert.match(shortPwRes.data.message, /8/);
    });
});
