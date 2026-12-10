const bcrypt = require('bcryptjs');

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$/;
const MIGRATION_BCRYPT_ROUNDS = 10;
const MIN_PASSWORD_LENGTH = 8;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

function isBcryptHash(value) {
    return typeof value === 'string' && BCRYPT_HASH_PATTERN.test(value);
}

/**
 * 冪等遷移資料庫中的明文密碼為 bcrypt（rounds = 10）。
 */
async function migratePlaintextPasswords(UserModel, bcryptLib = bcrypt) {
    const users = await UserModel.find({}).select('+password');
    let migrated = 0;
    for (const user of users) {
        if (typeof user.password === 'string' && !isBcryptHash(user.password)) {
            user.password = await bcryptLib.hash(user.password, MIGRATION_BCRYPT_ROUNDS);
            await user.save();
            migrated += 1;
        }
    }
    return migrated;
}

/**
 * 原生 Map 實作的滑動視窗速率限制器，搭配 unref() 定時清理過期紀錄。
 */
function createSlidingWindowLimiter({
    limit,
    windowMs = RATE_LIMIT_WINDOW_MS,
    cleanupIntervalMs = CLEANUP_INTERVAL_MS,
    now = Date.now
} = {}) {
    const hits = new Map();

    function pruneKey(key, cutoff) {
        const timestamps = hits.get(key);
        if (!timestamps) return [];
        const recent = timestamps.filter(ts => ts > cutoff);
        if (recent.length === 0) {
            hits.delete(key);
        } else if (recent.length !== timestamps.length) {
            hits.set(key, recent);
        }
        return recent;
    }

    function cleanup() {
        const cutoff = now() - windowMs;
        for (const key of hits.keys()) {
            pruneKey(key, cutoff);
        }
    }

    const timer = cleanupIntervalMs > 0 ? setInterval(cleanup, cleanupIntervalMs) : null;
    if (timer && typeof timer.unref === 'function') {
        timer.unref();
    }

    return {
        isLimited(key) {
            const cutoff = now() - windowMs;
            return pruneKey(key, cutoff).length >= limit;
        },
        record(key) {
            const currentTime = now();
            const cutoff = currentTime - windowMs;
            const recent = pruneKey(key, cutoff);
            recent.push(currentTime);
            hits.set(key, recent);
            return recent.length;
        },
        allow(key) {
            if (this.isLimited(key)) return false;
            this.record(key);
            return true;
        },
        clear(key) {
            hits.delete(key);
        },
        cleanup,
        reset() {
            hits.clear();
        },
        size() {
            return hits.size;
        },
        stop() {
            if (timer) clearInterval(timer);
        }
    };
}

function createAuthLimiters(options = {}) {
    const windowMs = options.windowMs ?? RATE_LIMIT_WINDOW_MS;
    const cleanupIntervalMs = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS;
    const now = options.now ?? Date.now;

    const loginIp = createSlidingWindowLimiter({ limit: 30, windowMs, cleanupIntervalMs, now });
    const loginAccount = createSlidingWindowLimiter({ limit: 10, windowMs, cleanupIntervalMs, now });
    const registerIp = createSlidingWindowLimiter({ limit: 15, windowMs, cleanupIntervalMs, now });
    const resetIp = createSlidingWindowLimiter({ limit: 30, windowMs, cleanupIntervalMs, now });
    const resetAccount = createSlidingWindowLimiter({ limit: 10, windowMs, cleanupIntervalMs, now });

    return {
        loginIp,
        loginAccount,
        registerIp,
        resetIp,
        resetAccount,
        resetAll() {
            loginIp.reset();
            loginAccount.reset();
            registerIp.reset();
            resetIp.reset();
            resetAccount.reset();
        },
        stopAll() {
            loginIp.stop();
            loginAccount.stop();
            registerIp.stop();
            resetIp.stop();
            resetAccount.stop();
        }
    };
}

function getClientIp(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

function accountRateKey(ip, account) {
    return `${ip || 'unknown'}:${account.toLowerCase()}`;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

module.exports = {
    BCRYPT_HASH_PATTERN,
    MIGRATION_BCRYPT_ROUNDS,
    MIN_PASSWORD_LENGTH,
    RATE_LIMIT_WINDOW_MS,
    isBcryptHash,
    migratePlaintextPasswords,
    createSlidingWindowLimiter,
    createAuthLimiters,
    getClientIp,
    accountRateKey,
    isPlainObject
};
