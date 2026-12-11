const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'yashyash-test-secret';

const {
    app,
    User,
    License,
    Trip,
    Proposal,
    Photo,
    Expense,
    aiProvider,
    authLimiters,
    createToken,
    generateLicenseKey,
    buildTrustedOrigins,
    isTripCreator,
    isTripCreatorOrAdmin,
    logAiProviderError,
    ALBUM_LIMITS
} = require('../server');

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

async function requestJson(baseUrl, urlPath, { method = 'GET', body, headers = {}, ip } = {}) {
    const reqHeaders = { ...headers };
    if (ip) reqHeaders['X-Forwarded-For'] = ip;
    let payload;
    if (body !== undefined) {
        reqHeaders['Content-Type'] = 'application/json';
        payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: payload
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, data };
}

function makeFindChain(items) {
    return {
        sort() { return this; },
        skip(offset) {
            this._skip = offset;
            return this;
        },
        limit(count) {
            const start = this._skip || 0;
            return Promise.resolve(items.slice(start, start + count));
        }
    };
}

test('generateLicenseKey uses CSPRNG with high entropy and no Math.random', () => {
    const originalRandom = Math.random;
    Math.random = () => {
        throw new Error('Math.random must not be called');
    };
    try {
        const keys = new Set();
        for (let i = 0; i < 20; i++) {
            const key = generateLicenseKey();
            assert.match(key, /^YASH-[0-9A-F]{24}$/);
            keys.add(key);
        }
        assert.equal(keys.size, 20);
    } finally {
        Math.random = originalRandom;
    }
});

test('concurrent registration claiming single-use license succeeds for only one user via atomic findOneAndUpdate', async (t) => {
    authLimiters.resetAll();

    const licenseDoc = {
        _id: '507f1f77bcf86cd799439101',
        key: 'YASH-AABBCCDDEEFF001122334455',
        limit: 1,
        used: 0
    };
    const savedAccounts = [];
    let findOneAndUpdateFilter = null;

    t.mock.method(User, 'findOne', async ({ account }) => {
        // Simulated slight async delay before insert so both requests race on license claim
        await new Promise(resolve => setTimeout(resolve, 15));
        return savedAccounts.find(u => u.account === account) || null;
    });
    t.mock.method(User.prototype, 'save', async function () {
        savedAccounts.push({ account: this.account, _id: this._id });
        return this;
    });
    t.mock.method(License, 'findOneAndUpdate', async (filter, update) => {
        if (filter.key === licenseDoc.key) {
            findOneAndUpdateFilter = filter;
            if (filter.$expr && licenseDoc.used < licenseDoc.limit) {
                licenseDoc.used += update.$inc.used;
                return { ...licenseDoc };
            }
            return null;
        }
        if (filter._id === licenseDoc._id && update.$inc?.used === -1 && licenseDoc.used > 0) {
            licenseDoc.used -= 1;
            return { ...licenseDoc };
        }
        return null;
    });

    await withServer(async (baseUrl) => {
        const [res1, res2] = await Promise.all([
            requestJson(baseUrl, '/api/register', {
                method: 'POST',
                ip: '198.51.100.71',
                body: {
                    account: 'racer1',
                    password: 'strongPassword123',
                    nickname: 'Racer 1',
                    gender: 'male',
                    licenseKey: licenseDoc.key
                }
            }),
            requestJson(baseUrl, '/api/register', {
                method: 'POST',
                ip: '198.51.100.72',
                body: {
                    account: 'racer2',
                    password: 'strongPassword123',
                    nickname: 'Racer 2',
                    gender: 'female',
                    licenseKey: licenseDoc.key
                }
            })
        ]);

        const statuses = [res1.status, res2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [201, 403]);
        assert.equal(licenseDoc.used, 1);
        assert.equal(savedAccounts.length, 1);
        assert.ok(findOneAndUpdateFilter.$expr);
    });
});

test('last admin cannot self-demote or self-delete, while multi-admin demote/delete succeeds', async (t) => {
    const soleAdmin = {
        _id: '507f1f77bcf86cd799439201',
        account: 'boss',
        nickname: 'Boss',
        role: 'admin',
        tokenVersion: 0
    };
    const secondAdmin = {
        _id: '507f1f77bcf86cd799439202',
        account: 'deputy',
        nickname: 'Deputy',
        role: 'admin',
        tokenVersion: 0
    };

    let adminCount = 1;
    let roleUpdated = false;
    let userDeleted = false;

    t.mock.method(User, 'findById', async (id) => {
        if (id === soleAdmin._id) return soleAdmin;
        if (id === secondAdmin._id && adminCount === 2) return secondAdmin;
        return null;
    });
    t.mock.method(User, 'countDocuments', async (query) => {
        if (query?.role === 'admin') return adminCount;
        return 0;
    });
    t.mock.method(User, 'findByIdAndUpdate', async (id, update) => {
        roleUpdated = true;
        return { ...secondAdmin, role: update.role };
    });
    t.mock.method(User, 'findByIdAndDelete', async () => {
        userDeleted = true;
        return secondAdmin;
    });

    const bossToken = createToken(soleAdmin);

    await withServer(async (baseUrl) => {
        const demoteRes = await requestJson(baseUrl, '/api/admin/change-role', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${bossToken}` },
            body: { targetUserId: soleAdmin._id, newRole: 'user' }
        });
        assert.equal(demoteRes.status, 400);
        assert.match(demoteRes.data.message, /管理員/);
        assert.equal(roleUpdated, false);

        const deleteRes = await requestJson(baseUrl, `/api/admin/users/${soleAdmin._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${bossToken}` }
        });
        assert.equal(deleteRes.status, 400);
        assert.match(deleteRes.data.message, /管理員/);
        assert.equal(userDeleted, false);

        // With 2 admins, demoting or deleting the second admin is allowed
        adminCount = 2;
        const okDemote = await requestJson(baseUrl, '/api/admin/change-role', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${bossToken}` },
            body: { targetUserId: secondAdmin._id, newRole: 'user' }
        });
        assert.equal(okDemote.status, 200);
        assert.equal(roleUpdated, true);

        const okDelete = await requestJson(baseUrl, `/api/admin/users/${secondAdmin._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${bossToken}` }
        });
        assert.equal(okDelete.status, 200);
        assert.equal(userDeleted, true);
    });
});

test('trip creator authorization uses explicit creatorId and falls back read-only for legacy trips', async (t) => {
    const ownerUser = {
        _id: '507f1f77bcf86cd799439301',
        account: 'owner',
        nickname: 'Owner',
        role: 'user',
        tokenVersion: 0
    };
    const otherUser = {
        _id: '507f1f77bcf86cd799439302',
        account: 'bob',
        nickname: 'Bob',
        role: 'user',
        tokenVersion: 0
    };

    let modernSaves = 0;
    const modernTrip = {
        _id: '507f1f77bcf86cd799439311',
        title: 'Modern Trip',
        startDate: '2026-05-01',
        endDate: '2026-05-02',
        creatorId: ownerUser._id,
        creatorAccount: ownerUser.account,
        // Even if participants[0] is another user, explicit creatorId governs
        participants: [otherUser.account, ownerUser.account],
        days: [{ dayNumber: 1, locations: [] }, { dayNumber: 2, locations: [] }],
        async save() { modernSaves += 1; return this; }
    };

    let legacySaves = 0;
    const legacyTrip = {
        _id: '507f1f77bcf86cd799439312',
        title: 'Legacy Trip',
        startDate: '2026-05-01',
        endDate: '2026-05-02',
        participants: [ownerUser.account, otherUser.account],
        days: [{ dayNumber: 1, locations: [] }, { dayNumber: 2, locations: [] }],
        async save() { legacySaves += 1; return this; }
    };

    assert.equal(isTripCreator(modernTrip, ownerUser), true);
    assert.equal(isTripCreator(modernTrip, otherUser), false);
    assert.equal(isTripCreator(legacyTrip, ownerUser), true);
    assert.equal(isTripCreator(legacyTrip, otherUser), false);
    assert.equal(isTripCreatorOrAdmin(modernTrip, { _id: 'x', account: 'adm', role: 'admin' }), true);

    t.mock.method(User, 'findById', async (id) => {
        if (id === ownerUser._id) return ownerUser;
        if (id === otherUser._id) return otherUser;
        return null;
    });
    t.mock.method(Trip, 'findById', async (id) => {
        if (id === modernTrip._id) return modernTrip;
        if (id === legacyTrip._id) return legacyTrip;
        return null;
    });
    t.mock.method(Trip, 'findByIdAndDelete', async (id) => ({ _id: id }));

    const ownerToken = createToken(ownerUser);
    const otherToken = createToken(otherUser);

    await withServer(async (baseUrl) => {
        // Reading legacy trip does NOT write back creatorAccount
        const getLegacy = await requestJson(baseUrl, `/api/trips/${legacyTrip._id}`, {
            headers: { Authorization: `Bearer ${ownerToken}` }
        });
        assert.equal(getLegacy.status, 200);
        assert.equal(legacySaves, 0);
        assert.equal(legacyTrip.creatorAccount, undefined);

        // Modern trip rejects participants[0] when creatorId belongs to ownerUser
        const delModernDenied = await requestJson(baseUrl, `/api/trips/${modernTrip._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${otherToken}` }
        });
        assert.equal(delModernDenied.status, 403);

        const delModernAllowed = await requestJson(baseUrl, `/api/trips/${modernTrip._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${ownerToken}` }
        });
        assert.equal(delModernAllowed.status, 200);
        assert.equal(modernSaves, 0);

        // Legacy trip without creatorId authorizes participants[0] and rejects participants[1]
        const delLegacyDenied = await requestJson(baseUrl, `/api/trips/${legacyTrip._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${otherToken}` }
        });
        assert.equal(delLegacyDenied.status, 403);

        const delLegacyAllowed = await requestJson(baseUrl, `/api/trips/${legacyTrip._id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${ownerToken}` }
        });
        assert.equal(delLegacyAllowed.status, 200);
    });
});

test('shortening trip dates protects existing locations unless explicitly confirmed', async (t) => {
    const ownerUser = {
        _id: '507f1f77bcf86cd799439401',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    let tripSaves = 0;
    const trip = {
        _id: '507f1f77bcf86cd799439411',
        title: 'Tokyo',
        startDate: '2026-06-01',
        endDate: '2026-06-03',
        creatorId: ownerUser._id,
        creatorAccount: ownerUser.account,
        participants: [ownerUser.account],
        days: [
            { dayNumber: 1, locations: [{ name: 'Spot 1' }] },
            { dayNumber: 2, locations: [] },
            { dayNumber: 3, locations: [{ name: 'Spot 2' }, { name: 'Spot 3' }] }
        ],
        async save() { tripSaves += 1; return this; }
    };

    t.mock.method(User, 'findById', async (id) => (id === ownerUser._id ? ownerUser : null));
    t.mock.method(Trip, 'findById', async (id) => (id === trip._id ? trip : null));

    const ownerToken = createToken(ownerUser);

    await withServer(async (baseUrl) => {
        // Without confirmTruncate -> blocked with 409 and locations preserved
        const blocked = await requestJson(baseUrl, `/api/trips/${trip._id}/dates`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${ownerToken}` },
            body: { startDate: '2026-06-01', endDate: '2026-06-02' }
        });
        assert.equal(blocked.status, 409);
        assert.equal(blocked.data.code, 'DATES_TRUNCATION_CONFIRMATION_REQUIRED');
        assert.equal(blocked.data.removedDays, 1);
        assert.equal(blocked.data.removedLocations, 2);
        assert.equal(trip.days.length, 3);
        assert.equal(tripSaves, 0);

        // With confirmTruncate: true -> allowed
        const confirmed = await requestJson(baseUrl, `/api/trips/${trip._id}/dates`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${ownerToken}` },
            body: { startDate: '2026-06-01', endDate: '2026-06-02', confirmTruncate: true }
        });
        assert.equal(confirmed.status, 200);
        assert.equal(confirmed.data.trip.days.length, 2);
        assert.equal(tripSaves, 1);

        // Removing Day 2 (which has 0 locations) requires no confirmTruncate
        const emptyDayShorten = await requestJson(baseUrl, `/api/trips/${trip._id}/dates`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${ownerToken}` },
            body: { startDate: '2026-06-01', endDate: '2026-06-01' }
        });
        assert.equal(emptyDayShorten.status, 200);
        assert.equal(emptyDayShorten.data.trip.days.length, 1);
        assert.equal(tripSaves, 2);
    });
});

test('album photos endpoint paginates bounded slices and enforces per-trip and total upload limits', async (t) => {
    const member = {
        _id: '507f1f77bcf86cd799439501',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    const trip = {
        _id: '507f1f77bcf86cd799439511',
        title: 'Album Trip',
        creatorId: member._id,
        participants: [member.account],
        days: [{ dayNumber: 1, locations: [] }]
    };
    const samplePhotos = Array.from({ length: 5 }, (_, idx) => ({
        _id: `photo-${idx + 1}`,
        tripId: trip._id,
        dayIndex: 0,
        order: idx,
        imageData: `data:image/png;base64,iVBORw0KGgo=${idx}`
    }));

    let tripCount = 5;
    let totalCount = 5;

    t.mock.method(User, 'findById', async (id) => (id === member._id ? member : null));
    t.mock.method(Trip, 'findById', async (id) => (id === trip._id ? trip : null));
    t.mock.method(Photo, 'countDocuments', async (filter = {}) => {
        if (filter.tripId) return tripCount;
        return totalCount;
    });
    t.mock.method(Photo, 'find', () => makeFindChain(samplePhotos));

    const token = createToken(member);

    await withServer(async (baseUrl) => {
        const page1 = await requestJson(baseUrl, `/api/trips/${trip._id}/photos?page=1&limit=2`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(page1.status, 200);
        assert.equal(page1.data.page, 1);
        assert.equal(page1.data.limit, 2);
        assert.equal(page1.data.total, 5);
        assert.equal(page1.data.totalPages, 3);
        assert.equal(page1.data.hasMore, true);
        assert.equal(page1.data.items.length, 2);

        const cappedLimit = await requestJson(baseUrl, `/api/trips/${trip._id}/photos?page=1&limit=999`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(cappedLimit.status, 200);
        assert.equal(cappedLimit.data.limit, ALBUM_LIMITS.MAX_PHOTO_PAGE_LIMIT);

        // Per-trip limit hit
        tripCount = ALBUM_LIMITS.MAX_TRIP_PHOTOS;
        const tripLimitRes = await requestJson(baseUrl, `/api/trips/${trip._id}/photos`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: { imageData: 'data:image/png;base64,AAAA', dayIndex: 0, order: 0 }
        });
        assert.equal(tripLimitRes.status, 400);
        assert.match(tripLimitRes.data.message, /100/);

        // Total album limit hit
        tripCount = 10;
        totalCount = ALBUM_LIMITS.MAX_TOTAL_PHOTOS;
        const totalLimitRes = await requestJson(baseUrl, `/api/trips/${trip._id}/photos`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: { imageData: 'data:image/png;base64,AAAA', dayIndex: 0, order: 0 }
        });
        assert.equal(totalLimitRes.status, 400);
        assert.match(totalLimitRes.data.message, /500/);
    });
});

test('trip-album frontend consumes paginated response and HTML includes official SortableJS SRI', async () => {
    const albumHtml = fs.readFileSync(path.join(__dirname, '..', 'trip-album.html'), 'utf8');
    const detailsHtml = fs.readFileSync(path.join(__dirname, '..', 'trip-details.html'), 'utf8');
    const expectedSri = 'integrity="sha256-ipiJrswvAR4VAx/th+6zWsdeYmVae0iJuiR+6OqHJHQ="';
    assert.ok(albumHtml.includes(expectedSri));
    assert.ok(detailsHtml.includes(expectedSri));
    assert.ok(albumHtml.includes('crossorigin="anonymous"'));
    assert.ok(detailsHtml.includes('crossorigin="anonymous"'));

    const albumScript = fs.readFileSync(path.join(__dirname, '..', 'js', 'trip-album.js'), 'utf8');
    const paginationEl = { style: {}, children: [], replaceChildren(...nodes) { this.children = nodes; }, appendChild(node) { this.children.push(node); } };
    const wrapperEl = { style: {}, children: [], replaceChildren(...nodes) { this.children = nodes; }, appendChild(node) { this.children.push(node); } };
    const makeDomNode = (tag) => ({
        tag,
        style: {},
        dataset: {},
        className: '',
        textContent: '',
        children: [],
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); },
        addEventListener() {}
    });
    const sandbox = {
        console,
        window: {
            location: { search: '?id=trip-1' },
            YashYashConfig: { API_URL: 'https://api.example' },
            YashYashSession: { ready: Promise.resolve({ _id: 'u1', account: 'alice', role: 'user' }) },
            safeImageSource: src => src
        },
        document: {
            getElementById: (id) => {
                if (id === 'album-pagination') return paginationEl;
                if (id === 'days-album-wrapper') return wrapperEl;
                if (id === 'grid-day-0') return makeDomNode('div');
                return null;
            },
            querySelector: () => null,
            createElement: makeDomNode
        },
        Sortable: class { destroy() {} },
        URLSearchParams,
        apiFetch: async () => ({
            ok: true,
            status: 200,
            async json() {
                return {
                    items: [{ _id: 'p1', dayIndex: 0, order: 0, imageData: 'data:image/png;base64,AAAA' }],
                    page: 1,
                    limit: 12,
                    total: 2,
                    totalPages: 1,
                    hasMore: true
                };
            }
        })
    };
    vm.runInNewContext(albumScript, sandbox);
    vm.runInNewContext("tripData = { title: 'Test', startDate: '2026-05-01', days: [{ dayNumber: 1 }] }; currentUser = { _id: 'u1', account: 'alice', role: 'user' };", sandbox);
    await sandbox.loadPhotos();
    assert.equal(vm.runInNewContext('allPhotos.length', sandbox), 1);
    assert.equal(vm.runInNewContext('hasMorePhotos', sandbox), true);
    assert.equal(wrapperEl.children.length, 1);
    assert.equal(paginationEl.children.length, 2);
    assert.match(paginationEl.children[0].textContent, /1 \/ 2/);
    assert.equal(paginationEl.children[1].textContent, '載入更多照片');
});

test('CORS removes hardcoded localhost:5500, adds env origins, sets security headers, and AI route logs distinguish 429 vs 401/404', async (t) => {
    assert.deepEqual(buildTrustedOrigins({}), ['https://23566446.github.io']);
    assert.deepEqual(
        buildTrustedOrigins({ CORS_ORIGINS: 'http://localhost:5500, https://staging.example.com/' }),
        ['https://23566446.github.io', 'http://localhost:5500', 'https://staging.example.com']
    );

    const prevCorsEnv = process.env.CORS_ORIGINS;
    delete process.env.CORS_ORIGINS;

    const user = {
        _id: '507f1f77bcf86cd799439601',
        account: 'alice',
        nickname: 'Alice',
        role: 'user',
        tokenVersion: 0
    };
    const trip = {
        _id: '507f1f77bcf86cd799439611',
        title: 'AI Trip',
        participants: ['alice'],
        days: []
    };

    t.mock.method(User, 'findById', async () => user);
    t.mock.method(Trip, 'findById', async () => trip);
    t.mock.method(Expense, 'find', () => ({ sort: async () => [] }));
    t.mock.method(aiProvider, 'isConfigured', () => true);

    const logged = [];
    const mockLogger = {
        warn: (msg, meta) => logged.push({ level: 'warn', msg, meta }),
        error: (msg, meta) => logged.push({ level: 'error', msg, meta })
    };
    logAiProviderError({ providerStatus: 429, providerCode: 'rate_limit_exceeded' }, 'AI_RATE_LIMIT', mockLogger);
    logAiProviderError({ providerStatus: 429, providerCode: 'insufficient_quota' }, 'AI_BILLING_ERROR', mockLogger);
    logAiProviderError({ providerStatus: 401, providerCode: 'invalid_api_key' }, 'AI_AUTH_ERROR', mockLogger);
    logAiProviderError({ providerStatus: 404, providerCode: 'model_not_found' }, 'AI_MODEL_ERROR', mockLogger);
    assert.match(logged[0].msg, /429/);
    assert.equal(logged[0].meta.reason, 'rate_limited');
    assert.match(logged[1].msg, /429/);
    assert.equal(logged[1].level, 'error');
    assert.equal(logged[1].meta.reason, 'insufficient_quota');
    assert.match(logged[2].msg, /401/);
    assert.match(logged[3].msg, /404/);

    const consoleWarns = [];
    const consoleErrors = [];
    t.mock.method(console, 'warn', (msg, meta) => consoleWarns.push({ msg, meta }));
    t.mock.method(console, 'error', (msg, meta) => consoleErrors.push({ msg, meta }));

    let nextErr;
    let configured = true;
    t.mock.method(aiProvider, 'isConfigured', () => configured);
    t.mock.method(aiProvider, 'answerTripQuestion', async () => {
        if (nextErr) throw nextErr;
        return '模擬 Gemini 回答';
    });

    const token = createToken(user);

    try {
        await withServer(async (baseUrl) => {
            const corsBlocked = await requestJson(baseUrl, '/api/health', {
                headers: { Origin: 'http://localhost:5500' }
            });
            assert.equal(corsBlocked.headers.get('access-control-allow-origin'), null);
            assert.equal(corsBlocked.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(corsBlocked.headers.get('x-frame-options'), 'DENY');
            assert.equal(corsBlocked.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

            const corsAllowedProd = await requestJson(baseUrl, '/api/health', {
                headers: { Origin: 'https://23566446.github.io' }
            });
            assert.equal(corsAllowedProd.headers.get('access-control-allow-origin'), 'https://23566446.github.io');

            nextErr = new aiProvider.AIProviderError('AI_RATE_LIMIT', 429, 'rate_limit_exceeded');
            const ai429 = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: { question: 'Day 1?' }
            });
            assert.equal(ai429.status, 429);
            assert.equal(ai429.data.message, 'AI 目前較忙碌，請稍後再試');
            assert.equal(consoleWarns.length, 1);
            assert.match(consoleWarns[0].msg, /429/);

            nextErr = new aiProvider.AIProviderError('AI_BILLING_ERROR', 429, 'insufficient_quota');
            const aiQuota = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: { question: 'Day 1?' }
            });
            assert.equal(aiQuota.status, 503);
            assert.equal(aiQuota.data.category, 'AI_BILLING_ERROR');
            assert.equal(aiQuota.data.message, 'AI 額度不足，請聯絡管理員');
            assert.match(consoleErrors[0].msg, /429/);
            assert.equal(consoleErrors[0].meta.reason, 'insufficient_quota');

            nextErr = new aiProvider.AIProviderError('AI_AUTH_ERROR', 401, 'invalid_api_key');
            const ai401 = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: { question: 'Day 1?' }
            });
            assert.equal(ai401.status, 503);
            assert.equal(ai401.data.message, 'AI 服務設定需要檢查');
            assert.match(consoleErrors[1].msg, /401/);

            nextErr = new aiProvider.AIProviderError('AI_MODEL_ERROR', 404, 'model_not_found');
            const ai404 = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: { question: 'Day 1?' }
            });
            assert.equal(ai404.status, 503);
            assert.equal(ai404.data.message, 'AI 模型設定需要檢查');
            assert.match(consoleErrors[2].msg, /404/);

            configured = false;
            const aiMissingKey = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: { question: 'Day 1?' }
            });
            assert.equal(aiMissingKey.status, 503);
            assert.equal(aiMissingKey.data.category, 'AI_NOT_CONFIGURED');
            assert.equal(aiMissingKey.data.message, 'AI 助手尚未設定');

            configured = true;
            nextErr = null;
            user.account = 'ai-rate-test-user';
            trip.participants = ['alice', 'ai-rate-test-user'];
            const rateLimitedToken = createToken(user);
            for (let i = 0; i < 6; i += 1) {
                const okRes = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${rateLimitedToken}` },
                    body: { question: `Day ${i + 1}?` }
                });
                assert.equal(okRes.status, 200);
                assert.equal(okRes.data.answer, '模擬 Gemini 回答');
            }
            const throttledRes = await requestJson(baseUrl, `/api/trips/${trip._id}/ai`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${rateLimitedToken}` },
                body: { question: 'Day 7?' }
            });
            assert.equal(throttledRes.status, 429);
            assert.equal(throttledRes.data.message, 'AI 請求過於頻繁，請稍後再試');
        });
    } finally {
        if (prevCorsEnv !== undefined) process.env.CORS_ORIGINS = prevCorsEnv;
    }
});
