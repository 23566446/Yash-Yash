const express = require('express');
const http = require('http');
const crypto = require('crypto');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { Server } = require('socket.io');
const itineraryXlsx = require('./lib/itinerary-xlsx');
const { shouldNotifyProposalPending } = require('./lib/notification-utils');
const { buildTripContext } = require('./lib/ai-context');
const { validateQuestion, createRateWindow } = require('./lib/ai-utils');
const aiProvider = require('./lib/ai-provider');
const { tokenVersionOf, isTokenVersionCurrent, sessionMetadata } = require('./lib/session-utils');
const {
    MIN_PASSWORD_LENGTH,
    migratePlaintextPasswords,
    createAuthLimiters,
    getClientIp,
    accountRateKey,
    isPlainObject
} = require('./lib/auth-security');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);
const httpServer = http.createServer(app);
const PRODUCTION_ORIGINS = ['https://23566446.github.io'];

function buildTrustedOrigins(env = process.env) {
    const origins = new Set(PRODUCTION_ORIGINS);
    const rawExtra = typeof env?.CORS_ORIGINS === 'string' ? env.CORS_ORIGINS : '';
    for (const entry of rawExtra.split(',')) {
        const trimmed = entry.trim().replace(/\/+$/, '');
        if (!trimmed) continue;
        try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
            }
        } catch {
            // Ignore malformed CORS origin entries
        }
    }
    return Array.from(origins);
}

function isTrustedOrigin(requestOrigin, env = process.env) {
    if (!requestOrigin) return true;
    return buildTrustedOrigins(env).includes(requestOrigin);
}

const io = new Server(httpServer, {
    cors: {
        origin: (requestOrigin, callback) => callback(null, isTrustedOrigin(requestOrigin)),
        methods: ['GET', 'POST']
    }
});

// 安全標頭與 CORS 中間件（調高限制以支持大頭照）
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.use(cors({
    origin: (requestOrigin, callback) => callback(null, isTrustedOrigin(requestOrigin)),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition']
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

const MONGO_URI = process.env.MONGO_URI;

// 資料模型
const User = mongoose.model('User', new mongoose.Schema({
    account: { type: String, required: true, unique: true },
    password: { type: String, required: true, select: false },
    nickname: String,
    gender: String,
    role: { type: String, default: 'user' },
    avatar: { type: String, default: "" },
    tokenVersion: { type: Number, default: 0 }
}));

function getJwtSecret() {
    return process.env.JWT_SECRET;
}
const BCRYPT_ROUNDS = 12;
const authLimiters = createAuthLimiters();
const aiRateWindow = createRateWindow();
const RASTER_DATA_URL = /^data:image\/(jpeg|png|webp|gif|heic|heif|avif);base64,[A-Za-z0-9+/=\s]+$/i;
function validImageData(value, maxLength) { return typeof value === 'string' && value.length <= maxLength && RASTER_DATA_URL.test(value); }

function toPublicUser(user) {
    return {
        _id: user._id,
        account: user.account,
        nickname: user.nickname,
        gender: user.gender,
        role: user.role,
        avatar: user.avatar || ''
    };
}

function createToken(user) {
    const secret = getJwtSecret();
    if (!secret) throw new Error('JWT_SECRET is not configured');
    return jwt.sign({ sub: user._id.toString(), account: user.account, role: user.role, ver: tokenVersionOf(user.tokenVersion) }, secret, { expiresIn: '7d' });
}

async function authenticateToken(req, res, next) {
    const authorization = req.headers.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
    if (!token) return res.status(401).json({ message: '需要登入驗證' });
    const secret = getJwtSecret();
    if (!secret) return res.status(500).json({ message: '伺服器驗證設定未完成' });

    try {
        const payload = jwt.verify(token, secret);
        const user = await User.findById(payload.sub);
        if (!user || !isTokenVersionCurrent(payload, user)) return res.status(401).json({ message: '驗證已失效，請重新登入' });
        req.user = user;
        req.authPayload = payload;
        next();
    } catch (error) {
        return res.status(401).json({ message: '驗證已失效，請重新登入' });
    }
}

function requireAdmin(req, res, next) {
    if (req.user?.role !== 'admin') return res.status(403).json({ message: '需要管理員權限' });
    next();
}

function isTripParticipant(trip, user) {
    return trip.participants.includes(user.account);
}

function getLegacyProposalCreatorAccount(proposal) {
    return proposal?.creatorAccount || proposal?.votes?.[0] || '';
}

function isProposalCreator(proposal, user) {
    if (!proposal || !user) return false;
    if (proposal.creatorId) {
        return String(proposal.creatorId) === String(user._id);
    }
    const legacyAccount = getLegacyProposalCreatorAccount(proposal);
    return Boolean(legacyAccount && legacyAccount === user.account);
}

function getLegacyTripCreatorAccount(trip) {
    return trip?.creatorAccount || trip?.participants?.[0] || '';
}

function isTripCreator(trip, user) {
    if (!trip || !user) return false;
    if (trip.creatorId) {
        return String(trip.creatorId) === String(user._id);
    }
    const legacyAccount = getLegacyTripCreatorAccount(trip);
    return Boolean(legacyAccount && legacyAccount === user.account);
}

function isTripCreatorOrAdmin(trip, user) {
    return user?.role === 'admin' || isTripCreator(trip, user);
}

async function getAuthorizedTrip(req, res, creatorOnly = false, participantOnly = true) {
    let trip;
    try { trip = await Trip.findById(req.params.id); } catch (error) { return res.status(404).json({ message: '找不到該行程' }), null; }
    if (!trip) return res.status(404).json({ message: '找不到該行程' }), null;
    const allowed = creatorOnly ? isTripCreatorOrAdmin(trip, req.user) : participantOnly ? isTripParticipant(trip, req.user) : isTripParticipant(trip, req.user) || isTripCreatorOrAdmin(trip, req.user);
    if (!allowed) return res.status(403).json({ message: '你沒有權限存取這個內容' }), null;
    return trip;
}

const Proposal = mongoose.model('Proposal', new mongoose.Schema({
    creator: String,
    creatorId: String,
    creatorAccount: String,
    title: { type: String, default: '' },
    destination: { type: String, default: '' },
    start: String,
    end: String,
    min: Number,
    votes: [String],
    status: { type: String, default: 'voting' }
}));

const Trip = mongoose.model('Trip', new mongoose.Schema({
    title: String,
    destination: { type: String, default: '' },
    startDate: String,
    endDate: String,
    participants: [String],
    creator: String,
    creatorId: String,
    creatorAccount: String,
    days: [{
        dayNumber: Number,
        locations: [{ name: String, addr: String, mapUrl: String, lat: Number, lng: Number, note: String, time: String }]
    }],
    chatMessages: Array
}));

function resolveTripTitle(title, destination, startDate) {
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (cleanTitle) return cleanTitle;
    const cleanDestination = typeof destination === 'string' ? destination.trim() : '';
    if (!cleanDestination) return '';
    const cleanStart = typeof startDate === 'string' ? startDate.trim() : '';
    return cleanStart ? `${cleanDestination} ${cleanStart}` : cleanDestination;
}

const License = mongoose.model('License', new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    limit: { type: Number, required: true },
    used: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
}));

const Setting = mongoose.model('Setting', new mongoose.Schema({
    key: String,
    value: String
}));

const ExpenseSchema = new mongoose.Schema({
    tripId: String,
    payer: String,
    payerName: String,
    amount: Number,
    currency: String,
    category: String,
    note: String,
    splitWith: [String],
    createdAt: { type: Date, default: Date.now }
});
ExpenseSchema.index({ tripId: 1, createdAt: -1 });
const Expense = mongoose.model('Expense', ExpenseSchema);

const PhotoSchema = new mongoose.Schema({
    tripId: String,
    uploader: String,
    uploaderAccount: String,
    imageData: String,
    dayIndex: Number,
    order: Number,
    createdAt: { type: Date, default: Date.now }
});
PhotoSchema.index({ tripId: 1, dayIndex: 1, order: 1 });
const Photo = mongoose.model('Photo', PhotoSchema);

// ========== API 路由 ==========

// Lightweight readiness endpoint used by the login page to wake Render.
app.get('/api/health', (req, res) => {
    const database = mongoose.connection.readyState === 1 ? 'connected' : 'disconnected';
    res.status(database === 'connected' ? 200 : 503).json({
        status: database === 'connected' ? 'ok' : 'unavailable',
        database
    });
});

const DEFAULT_PHOTO_PAGE_LIMIT = 12;
const MAX_PHOTO_PAGE_LIMIT = 20;
const MAX_TRIP_PHOTOS = 100;
const MAX_TOTAL_PHOTOS = 500;

function generateLicenseKey() {
    return 'YASH-' + crypto.randomBytes(12).toString('hex').toUpperCase();
}

// [註冊]
app.post('/api/register', async (req, res) => {
    try {
        const ip = getClientIp(req);
        if (!authLimiters.registerIp.allow(ip)) {
            return res.status(429).json({ message: '註冊請求過於頻繁，請於 15 分鐘後再試' });
        }
        const body = isPlainObject(req.body) ? req.body : {};
        const { account, password, nickname, gender, licenseKey } = body;
        if (!getJwtSecret()) return res.status(500).json({ message: '伺服器驗證設定未完成' });
        if (
            typeof account !== 'string' ||
            typeof password !== 'string' ||
            typeof nickname !== 'string' ||
            typeof licenseKey !== 'string' ||
            (gender !== undefined && typeof gender !== 'string')
        ) {
            return res.status(400).json({ message: '註冊資料格式不正確' });
        }
        if (!account.trim() || !nickname.trim() || nickname.length > 50 || !licenseKey.trim()) {
            return res.status(400).json({ message: '帳號、密碼、暱稱與金鑰為必填' });
        }
        if (password.length < MIN_PASSWORD_LENGTH) {
            return res.status(400).json({ message: '密碼長度至少需 8 個字元' });
        }

        const existingUser = await User.findOne({ account });
        if (existingUser) return res.status(400).json({ message: "帳號已存在" });

        const license = await License.findOneAndUpdate(
            { key: licenseKey.trim(), $expr: { $lt: ['$used', '$limit'] } },
            { $inc: { used: 1 } },
            { new: true }
        );
        if (!license) return res.status(403).json({ message: "金鑰無效或已達使用上限" });

        let userSaved = false;
        try {
            const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
            const newUser = new User({ account, password: passwordHash, nickname, gender, role: 'user' });
            await newUser.save();
            userSaved = true;
            res.status(201).json({ message: "註冊成功", user: toPublicUser(newUser), token: createToken(newUser) });
        } catch (saveError) {
            if (!userSaved) {
                await License.findOneAndUpdate(
                    { _id: license._id, used: { $gt: 0 } },
                    { $inc: { used: -1 } }
                ).catch(() => {});
            }
            if (saveError?.code === 11000) {
                return res.status(400).json({ message: "帳號已存在" });
            }
            throw saveError;
        }
    } catch (error) { res.status(500).json({ message: "伺服器錯誤" }); }
});

// [登入]
app.post('/api/login', async (req, res) => {
    try {
        const ip = getClientIp(req);
        if (!authLimiters.loginIp.allow(ip)) {
            return res.status(429).json({ message: '登入請求過於頻繁，請於 15 分鐘後再試' });
        }
        const body = isPlainObject(req.body) ? req.body : {};
        const { account, password } = body;
        if (typeof account !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ message: '帳號與密碼格式不正確' });
        }
        if (!account.trim() || !password) {
            return res.status(400).json({ message: '請輸入帳號與密碼' });
        }

        const key = accountRateKey(ip, account);
        if (authLimiters.loginAccount.isLimited(key)) {
            return res.status(429).json({ message: '此帳號嘗試登入失敗次數過多，請於 15 分鐘後再試' });
        }

        if (!getJwtSecret()) return res.status(500).json({ message: '伺服器驗證設定未完成' });
        const user = await User.findOne({ account }).select('+password');
        if (!user) {
            authLimiters.loginAccount.record(key);
            return res.status(401).json({ message: "帳號或密碼錯誤" });
        }

        const passwordMatches = typeof user.password === 'string' && await bcrypt.compare(password, user.password);
        if (!passwordMatches) {
            authLimiters.loginAccount.record(key);
            return res.status(401).json({ message: "帳號或密碼錯誤" });
        }

        authLimiters.loginAccount.clear(key);
        res.json({ message: "登入成功", user: toPublicUser(user), token: createToken(user) });
    } catch (error) { res.status(500).json({ message: "伺服器錯誤" }); }
});

// [變更角色權限]
app.put('/api/admin/change-role', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const body = isPlainObject(req.body) ? req.body : {};
        const { targetUserId, newRole } = body;
        if (typeof targetUserId !== 'string' || !mongoose.isValidObjectId(targetUserId)) {
            return res.status(400).json({ message: "使用者資料不合法" });
        }
        if (!['user', 'admin'].includes(newRole)) return res.status(400).json({ message: "權限資料不合法" });

        const target = await User.findById(targetUserId);
        if (!target) return res.status(404).json({ message: "找不到使用者" });
        if (target.account === 'admin') return res.status(403).json({ message: "不可更動超級管理員權限" });

        if (target.role === 'admin' && newRole !== 'admin') {
            const adminCount = await User.countDocuments({ role: 'admin' });
            if (adminCount <= 1) {
                return res.status(400).json({ message: "系統至少需保留一位管理員，無法降級最後一位管理員" });
            }
        }

        const updatedUser = await User.findByIdAndUpdate(targetUserId, { role: newRole }, { new: true });
        if (target.role === 'admin' && newRole !== 'admin') {
            const remainingAdmins = await User.countDocuments({ role: 'admin' });
            if (remainingAdmins === 0) {
                await User.findByIdAndUpdate(targetUserId, { role: 'admin' });
                return res.status(400).json({ message: "系統至少需保留一位管理員，無法降級最後一位管理員" });
            }
        }
        res.json({ message: "權限更新成功", user: toPublicUser(updatedUser) });
    } catch (e) { res.status(500).json({ message: "更新失敗" }); }
});

// [更新個人資料]
app.put('/api/users/update', authenticateToken, async (req, res) => {
    try {
        const body = isPlainObject(req.body) ? req.body : {};
        const { nickname, password, gender, avatar } = body;
        if (
            typeof nickname !== 'string' ||
            !nickname.trim() ||
            nickname.length > 50 ||
            (gender !== undefined && typeof gender !== 'string') ||
            (avatar !== undefined && avatar !== '' && !validImageData(avatar, 7 * 1024 * 1024))
        ) {
            return res.status(400).json({ message: '個人資料不合法' });
        }
        if (password !== undefined && typeof password !== 'string') {
            return res.status(400).json({ message: '密碼格式不正確' });
        }
        let updateData = { nickname, gender, avatar };
        let passwordChanged = false;
        if (typeof password === 'string' && password.trim() !== "") {
            if (password.length < MIN_PASSWORD_LENGTH) {
                return res.status(400).json({ message: '密碼長度至少需 8 個字元' });
            }
            updateData.password = await bcrypt.hash(password, BCRYPT_ROUNDS);
            passwordChanged = true; 
        }
        const update = { $set: updateData };
        if (passwordChanged) update.$inc = { tokenVersion: 1 };
        const user = await User.findByIdAndUpdate(req.user._id, update, { new: true });
        if (passwordChanged) {
            io.to(`user:${user.account}`).emit('session:revoked');
            io.in(`user:${user.account}`).disconnectSockets(true);
        }
        res.json({ message: "更新成功", user: toPublicUser(user), logoutRequired: passwordChanged });
    } catch (error) { res.status(500).json({ message: "更新失敗" }); }
});

// [需登入] 依帳號批次取得使用者公開基本資料（僅帳號與暱稱，不含頭像）
// GET /api/users/by-accounts?accounts=a,b,c
app.get('/api/users/by-accounts', authenticateToken, async (req, res) => {
    try {
        const raw = req.query.accounts === undefined ? '' : req.query.accounts;
        if (typeof raw !== 'string') {
            return res.status(400).json({ message: '帳號查詢參數格式不正確' });
        }
        const accounts = raw.split(',').map(s => s.trim()).filter(Boolean);
        if (accounts.length === 0) return res.json([]);
        if (accounts.length > 20) {
            return res.status(400).json({ message: '單次最多只能查詢 20 筆帳號' });
        }

        const uniqueAccounts = Array.from(new Set(accounts));
        const users = await User.find(
            { account: { $in: uniqueAccounts } },
            { account: 1, nickname: 1, _id: 0 }
        );
        const map = new Map(users.map(u => [u.account, u]));

        // 依照輸入順序回傳，缺資料的用 fallback
        res.json(accounts.map(acc => {
            const u = map.get(acc);
            if (!u) return { account: acc, nickname: acc };
            return { account: u.account, nickname: u.nickname || u.account };
        }));
    } catch (e) {
        res.status(500).json({ message: "讀取使用者資料失敗" });
    }
});

// [需登入] 取得單一使用者公開資料（含頭像）
app.get('/api/users/:account', authenticateToken, async (req, res) => {
    try {
        const account = req.params.account;
        if (typeof account !== 'string' || !account.trim()) {
            return res.status(400).json({ message: '帳號參數不合法' });
        }
        const user = await User.findOne(
            { account },
            { account: 1, nickname: 1, avatar: 1, _id: 0 }
        );
        if (!user) return res.status(404).json({ message: '找不到使用者' });
        res.json({
            account: user.account,
            nickname: user.nickname || user.account,
            avatar: user.avatar || ''
        });
    } catch (e) {
        res.status(500).json({ message: "讀取使用者資料失敗" });
    }
});

// [管理員 API：獲取使用者、金鑰、重設密碼、刪除]
app.get('/api/admin/users', authenticateToken, requireAdmin, async (req, res) => {
    try {
        res.json((await User.find()).map(toPublicUser));
    } catch (error) { res.status(500).json({ message: '讀取使用者失敗' }); }
});

app.get('/api/session', authenticateToken, (req, res) => {
    res.json({ ...toPublicUser(req.user), session: sessionMetadata(req.authPayload) });
});

app.post('/api/session/logout-all', authenticateToken, async (req, res) => {
    try {
        await User.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } });
        io.to(`user:${req.user.account}`).emit('session:revoked');
        io.in(`user:${req.user.account}`).disconnectSockets(true);
        res.json({ message: '已登出所有裝置' });
    } catch (error) {
        res.status(500).json({ message: '無法登出所有裝置' });
    }
});

app.get('/api/home-bootstrap', authenticateToken, async (req, res) => {
    try {
        const [marquee, rawProposals, trips] = await Promise.all([
            Setting.findOne({ key: 'marquee' }, { value: 1, _id: 0 }).lean(),
            Proposal.find({}, { creator: 1, creatorId: 1, creatorAccount: 1, title: 1, destination: 1, start: 1, end: 1, min: 1, votes: 1, status: 1 }).lean(),
            Trip.find(
                { participants: req.user.account },
                { title: 1, destination: 1, startDate: 1, endDate: 1, participants: 1, creator: 1, creatorId: 1, creatorAccount: 1 }
            ).lean()
        ]);

        const proposals = rawProposals.map(proposal => ({
            ...proposal,
            creatorAccount: proposal.creatorAccount || proposal.votes?.[0] || ''
        }));
        const notifications = proposals.filter(proposal => proposal.status === 'pending' && isProposalCreator(proposal, req.user));

        res.json({
            user: { ...toPublicUser(req.user), session: sessionMetadata(req.authPayload) },
            home: {
                marqueeText: marquee?.value || '歡迎來到 YashYash，祝您旅途愉快！',
                proposals,
                trips,
                notifications
            }
        });
    } catch (error) {
        console.error('Home bootstrap failed');
        res.status(500).json({ message: '首頁資料載入失敗' });
    }
});
app.get('/api/admin/licenses', authenticateToken, requireAdmin, async (req, res) => {
    try {
        res.json(await License.find().sort({ createdAt: -1 }));
    } catch (error) { res.status(500).json({ message: '讀取金鑰失敗' }); }
});
app.post('/api/admin/licenses', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const limit = parseInt(req.body.limit, 10);
        if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ message: '使用次數不合法' });
        const key = generateLicenseKey();
        const newL = new License({ key, limit });
        await newL.save();
        res.json(newL);
    } catch (error) { res.status(500).json({ message: '建立金鑰失敗' }); }
});
app.delete('/api/admin/licenses/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const result = await License.findByIdAndDelete(req.params.id);
        if (!result) return res.status(404).json({ message: "找不到該金鑰" });
        res.json({ message: "金鑰已刪除" });
    } catch (e) { res.status(500).json({ message: "伺服器刪除出錯" }); }
});
function rateLimitResetIp(req, res, next) {
    const ip = getClientIp(req);
    if (!authLimiters.resetIp.allow(ip)) {
        return res.status(429).json({ message: '重設密碼請求過於頻繁，請於 15 分鐘後再試' });
    }
    next();
}

app.put('/api/admin/reset-password', rateLimitResetIp, authenticateToken, requireAdmin, async (req, res) => {
    try {
        const ip = getClientIp(req);
        const key = accountRateKey(ip, req.user.account);
        if (authLimiters.resetAccount.isLimited(key)) {
            return res.status(429).json({ message: '重設密碼錯誤次數過多，請於 15 分鐘後再試' });
        }

        const body = isPlainObject(req.body) ? req.body : {};
        const { targetUserId, newPassword } = body;
        if (typeof targetUserId !== 'string' || !mongoose.isValidObjectId(targetUserId)) {
            authLimiters.resetAccount.record(key);
            return res.status(400).json({ message: '使用者資料不合法' });
        }
        if (typeof newPassword !== 'string') {
            authLimiters.resetAccount.record(key);
            return res.status(400).json({ message: '密碼格式不正確' });
        }
        if (newPassword.length < MIN_PASSWORD_LENGTH) {
            authLimiters.resetAccount.record(key);
            return res.status(400).json({ message: '密碼長度至少需 8 個字元' });
        }
        const target = await User.findById(targetUserId);
        if (!target) {
            authLimiters.resetAccount.record(key);
            return res.status(404).json({ message: '找不到使用者' });
        }
        await User.findByIdAndUpdate(targetUserId, { $set: { password: await bcrypt.hash(newPassword, BCRYPT_ROUNDS) }, $inc: { tokenVersion: 1 } });
        authLimiters.resetAccount.clear(key);
        io.to(`user:${target.account}`).emit('session:revoked');
        io.in(`user:${target.account}`).disconnectSockets(true);
        res.json({ message: "密碼重設成功" });
    } catch (error) { res.status(500).json({ message: '密碼重設失敗' }); }
});
app.delete('/api/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: '使用者資料不合法' });
        }
        const target = await User.findById(req.params.id);
        if (!target) return res.status(404).json({ message: '找不到使用者' });
        if (target.account === 'admin') return res.status(403).json({ message: "不可刪除管理員" });
        if (target.role === 'admin') {
            const adminCount = await User.countDocuments({ role: 'admin' });
            if (adminCount <= 1) {
                return res.status(400).json({ message: '系統至少需保留一位管理員，無法刪除最後一位管理員' });
            }
        }
        await User.findByIdAndDelete(req.params.id);
        res.json({ message: "已移除使用者" });
    } catch (error) { res.status(500).json({ message: '刪除使用者失敗' }); }
});

// [公告欄與行程 API]
app.get('/api/proposals', authenticateToken, async (req, res) => {
    const proposals = await Proposal.find();
    res.json(proposals);
});
app.post('/api/proposals', authenticateToken, async (req, res) => {
    if (!req.body.start || !req.body.end || Number.isNaN(Date.parse(req.body.start)) || Number.isNaN(Date.parse(req.body.end)) || new Date(req.body.end) < new Date(req.body.start) || !Number.isInteger(req.body.min) || req.body.min < 1) return res.status(400).json({ message: "提案資料不合法" });
    if (req.body.title !== undefined && req.body.title !== null && typeof req.body.title !== 'string') return res.status(400).json({ message: '行程標題不合法' });
    if (req.body.destination !== undefined && req.body.destination !== null && typeof req.body.destination !== 'string') return res.status(400).json({ message: '目的地不合法' });
    const destination = typeof req.body.destination === 'string' ? req.body.destination.trim() : '';
    const rawTitle = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    if (rawTitle.length > 100 || destination.length > 100) return res.status(400).json({ message: '行程標題或目的地不可超過 100 字' });
    const resolvedTitle = resolveTripTitle(rawTitle, destination, req.body.start);
    if (resolvedTitle.length > 100) return res.status(400).json({ message: '行程標題不可超過 100 字' });
    const newP = new Proposal({
        title: resolvedTitle,
        destination,
        start: req.body.start,
        end: req.body.end,
        min: req.body.min,
        creator: req.user.nickname || req.user.account,
        creatorId: req.user._id.toString(),
        creatorAccount: req.user.account,
        votes: [req.user.account],
        status: 'voting'
    });
    await newP.save(); 
    res.status(201).json(newP);
});

app.put('/api/proposals/:id', authenticateToken, async (req, res) => {
    try {
        const { start, end, min } = req.body;
        const prop = await Proposal.findById(req.params.id);
        if (!prop) return res.status(404).json({ message: "找不到該提案" });
        if (req.user.role !== 'admin' && !isProposalCreator(prop, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });

        if (start) prop.start = start;
        if (end) prop.end = end;
        if (min !== undefined) prop.min = parseInt(min);

        if (prop.votes.length >= prop.min) {
            prop.status = 'pending';
        } else {
            prop.status = 'voting';
        }

        await prop.save();
        res.json(prop);
    } catch (error) {
        console.error("更新提案失敗:", error);
        res.status(500).json({ message: "修改失敗" });
    }
});

app.delete('/api/proposals/:id', authenticateToken, async (req, res) => {
    const prop = await Proposal.findById(req.params.id);
    if (!prop) return res.status(404).json({ message: '找不到提案' });
    if (req.user.role !== 'admin' && !isProposalCreator(prop, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });
    await prop.deleteOne();
    res.json({ message: "OK" });
});

app.post('/api/proposals/vote', authenticateToken, async (req, res) => {
    const { proposalId } = req.body;
    const prop = await Proposal.findById(proposalId);
    if (!prop) return res.status(404).json({ message: '找不到提案' });
    if (!prop.votes.includes(req.user.account)) {
        const previousStatus = prop.status;
        prop.votes.push(req.user.account);
        if (prop.votes.length >= prop.min) {
            prop.status = 'pending'; 
        }
        await prop.save();
        if (shouldNotifyProposalPending(previousStatus, prop.status)) {
            let creatorAccount = prop.creatorAccount;
            if (!creatorAccount && prop.creatorId) {
                const creatorUser = await User.findById(prop.creatorId);
                creatorAccount = creatorUser?.account || '';
            }
            if (!creatorAccount && !prop.creatorId) {
                creatorAccount = getLegacyProposalCreatorAccount(prop);
            }
            if (creatorAccount) io.to(`user:${creatorAccount}`).emit('notification:proposal-pending', { proposalId: prop._id.toString() });
        }
        res.json({ message: "投票成功", status: prop.status });
    } else {
        res.status(400).json({ message: "已投過票" });
    }
});

app.post('/api/trips/confirm', authenticateToken, async (req, res) => {
    try {
        const { proposalId, action, title, destination } = req.body;
        const prop = await Proposal.findById(proposalId);
        if (!prop) return res.status(404).json({ message: "找不到提案" });
        if (req.user.role !== 'admin' && !isProposalCreator(prop, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });

        if (action === 'confirm') {
            if (title !== undefined && title !== null && typeof title !== 'string') return res.status(400).json({ message: '行程名稱不合法' });
            if (destination !== undefined && destination !== null && typeof destination !== 'string') return res.status(400).json({ message: '目的地不合法' });
            const resolvedDestination = (typeof destination === 'string' ? destination.trim() : '') || (typeof prop.destination === 'string' ? prop.destination.trim() : '');
            if (resolvedDestination.length > 100) return res.status(400).json({ message: '目的地不可超過 100 字' });
            const resolvedTitle = resolveTripTitle(
                (typeof title === 'string' && title.trim()) ? title : prop.title,
                resolvedDestination,
                prop.start
            );
            if (!resolvedTitle || resolvedTitle.length > 100) return res.status(400).json({ message: '行程名稱不合法' });
            const today = new Date().toISOString().split('T')[0];
            const exist = await Trip.findOne({ title: resolvedTitle, endDate: { $gte: today } });
            if (exist) return res.status(400).json({ message: `名稱「${resolvedTitle}」已被使用，請換一個名字。` });

            const start = new Date(prop.start);
            const end = new Date(prop.end);
            const diff = Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24)) + 1;

            const legacyCreatorAccount = getLegacyProposalCreatorAccount(prop);
            let resolvedCreatorId = prop.creatorId ? String(prop.creatorId) : '';
            if (!resolvedCreatorId && legacyCreatorAccount) {
                const creatorUser = await User.findOne({ account: legacyCreatorAccount });
                if (creatorUser?._id) resolvedCreatorId = creatorUser._id.toString();
            }
            if (!resolvedCreatorId) resolvedCreatorId = req.user._id.toString();

            const t = new Trip({
                title: resolvedTitle,
                destination: resolvedDestination,
                startDate: prop.start,
                endDate: prop.end,
                participants: prop.votes,
                creator: prop.creator,
                creatorId: resolvedCreatorId,
                creatorAccount: prop.creatorAccount || legacyCreatorAccount || req.user.account,
                days: Array.from({ length: diff }, (_, i) => ({ dayNumber: i + 1, locations: [] }))
            });
            await t.save();
        }
        await Proposal.findByIdAndDelete(proposalId);
        res.json({ message: "OK" });
    } catch (e) { res.status(500).json({ message: "建立失敗" }); }
});

app.get('/api/my-trips', authenticateToken, async (req, res) => {
    try {
        const trips = await Trip.find(
            { participants: req.user.account },
            { title: 1, destination: 1, startDate: 1, endDate: 1, participants: 1, creator: 1, creatorId: 1, creatorAccount: 1 }
        ).lean();
        res.json(trips);
    } catch (e) { res.status(500).send("讀取失敗"); }
});

app.get('/api/trips/:id', authenticateToken, async (req, res) => {
    const trip = await getAuthorizedTrip(req, res, false, false);
    if (trip) res.json(trip);
});

const itineraryUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 5, parts: 6 },
    fileFilter: (req, file, done) => done(null, /\.xlsx$/i.test(file.originalname) && !/\.(xls|xlsm)$/i.test(file.originalname))
}).single('file');

function receiveItinerary(req, res, next) {
    itineraryUpload(req, res, error => {
        if (error?.code === 'LIMIT_FILE_SIZE') return importProblem(res, 413, 'XLSX_TOO_LARGE', 'XLSX 檔案不可超過 2 MB');
        if (error) return importProblem(res, 400, 'XLSX_INVALID_FILE', '上傳格式不合法');
        if (!req.file) return importProblem(res, 400, 'XLSX_INVALID_FILE', '請選擇 .xlsx 檔案');
        next();
    });
}

function importProblem(res, status, code, message) {
    return res.status(status).json({ message, code });
}

function reportImportError(res, error, stage, uploadBytes) {
    const report = itineraryXlsx.buildImportErrorReport(error, stage, uploadBytes);
    console.error('Itinerary import:', report.log);
    return importProblem(res, report.status, report.body.code, report.body.message);
}

function sendWorkbook(res, workbook, filename) {
    return workbook.xlsx.writeBuffer().then(buffer => {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        const asciiFilename = filename.replace(/[^\x20-\x7e]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
        res.send(Buffer.from(buffer));
    });
}

app.get('/api/trips/:id/itinerary/template.xlsx', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        await sendWorkbook(res, itineraryXlsx.buildWorkbook(trip, false), 'YashYash_Itinerary_Template.xlsx');
    } catch { res.status(500).json({ message: '範本產生失敗' }); }
});

app.get('/api/trips/:id/itinerary/export.xlsx', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        await sendWorkbook(res, itineraryXlsx.buildWorkbook(trip), itineraryXlsx.safeFilename(trip.title));
    } catch { res.status(500).json({ message: '匯出失敗' }); }
});

app.post('/api/trips/:id/itinerary/import/preview', authenticateToken, receiveItinerary, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const rows = await itineraryXlsx.parseWorkbook(req.file.buffer, trip);
        res.json({ rows, summary: {
            total: rows.length,
            resolved: rows.filter(row => !row.errors.length && row.lat != null).length,
            unresolved: rows.filter(row => !row.errors.length && row.lat == null).length,
            warnings: rows.reduce((total, row) => total + row.warnings.length, 0),
            errors: rows.reduce((total, row) => total + row.errors.length, 0)
        }, existingCount: trip.days.reduce((total, day) => total + day.locations.length, 0), tripVersion: trip.__v });
    } catch (error) { reportImportError(res, error, 'preview', req.file?.size); }
});

app.post('/api/trips/:id/itinerary/import', authenticateToken, receiveItinerary, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const previewVersion = itineraryXlsx.requirePreviewVersion(req.body.previewVersion, trip.__v);
        const rows = await itineraryXlsx.parseWorkbook(req.file.buffer, trip);
        if (!rows.length) return importProblem(res, 400, 'XLSX_ROW_INVALID', '檔案沒有可匯入的地點');
        if (rows.some(row => row.errors.includes('不允許公式儲存格'))) return importProblem(res, 400, 'XLSX_FORMULA_NOT_ALLOWED', '檔案含有不允許的公式儲存格');
        if (rows.some(row => row.errors.length)) return importProblem(res, 400, 'XLSX_ROW_INVALID', '檔案仍有欄位錯誤');
        if (rows.some(row => row.warnings.length) && req.body.acknowledgeWarnings !== 'true') return importProblem(res, 400, 'XLSX_ROW_INVALID', '請先確認匯入警告');
        let decisions;
        try { decisions = JSON.parse(req.body.decisions || '{}'); } catch { return importProblem(res, 400, 'XLSX_ROW_INVALID', '地點確認資料不合法'); }
        if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions) || Object.keys(decisions).length > rows.length) return importProblem(res, 400, 'XLSX_ROW_INVALID', '地點確認資料不合法');
        if (rows.every(row => decisions[row.rowNumber]?.exclude === true)) return importProblem(res, 400, 'XLSX_ROW_INVALID', '請至少選擇一個要匯入的地點');
        const mode = req.body.mode;
        const days = itineraryXlsx.applyImport(
            { days: trip.days.map(day => day.toObject()) },
            rows, mode, decisions
        );
        if (mode === 'replace' && req.body.confirmReplace !== 'true') return importProblem(res, 400, 'XLSX_ROW_INVALID', '請確認取代現有行程');
        const updated = await Trip.findOneAndUpdate(
            { _id: trip._id, __v: previewVersion, participants: req.user.account },
            { $set: { days }, $inc: { __v: 1 } },
            { new: true, runValidators: true }
        );
        if (!updated) return importProblem(res, 409, 'IMPORT_VERSION_CONFLICT', '行程已被其他人修改，請重新預覽');
        res.json(updated);
    } catch (error) { reportImportError(res, error, 'final', req.file?.size); }
});

app.post('/api/trips/:id/location', authenticateToken, async (req, res) => {
    try {
        const t = await getAuthorizedTrip(req, res);
        if (!t) return;
        if (!Number.isInteger(req.body.dayIndex) || !t.days[req.body.dayIndex]) return res.status(400).json({ message: '日期資料不合法' });
        const l = req.body.location;
        if (!l || typeof l.name !== 'string' || !l.name.trim() || l.name.length > 200 || typeof l.addr !== 'string' || l.addr.length > 500 || !Number.isFinite(l.lat) || !Number.isFinite(l.lng) || l.lat < -90 || l.lat > 90 || l.lng < -180 || l.lng > 180) return res.status(400).json({ message: '地點資料不合法' });
        t.days[req.body.dayIndex].locations.push({ name: l.name, addr: l.addr, lat: l.lat, lng: l.lng, note: typeof l.note === 'string' ? l.note.slice(0, 500) : '', time: typeof l.time === 'string' ? l.time.slice(0, 50) : '' });
        await t.save();
        res.json(t);
    } catch (e) { res.status(500).json({ message: "新增地點失敗" }); }
});

app.put('/api/trips/:id/location', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const { dayIndex, locationIndex, name, time, note } = req.body;
        if (!Number.isInteger(dayIndex) || !Number.isInteger(locationIndex) || dayIndex < 0 || locationIndex < 0
            || !trip.days[dayIndex]?.locations[locationIndex]
            || typeof name !== 'string' || !name.trim() || name.length > 200
            || typeof time !== 'string' || time.length > 50
            || typeof note !== 'string' || note.length > 3000) {
            return res.status(400).json({ message: '地點編輯資料不合法' });
        }
        const location = trip.days[dayIndex].locations[locationIndex];
        location.name = name;
        location.time = time;
        location.note = note;
        await trip.save();
        res.json(trip);
    } catch { res.status(500).json({ message: '更新地點失敗' }); }
});

app.post('/api/trips/:id/location/delete', authenticateToken, async (req, res) => {
    try {
        const t = await getAuthorizedTrip(req, res);
        if (!t) return;
        if (!Number.isInteger(req.body.dayIndex) || !Number.isInteger(req.body.locationIndex) || !t.days[req.body.dayIndex]?.locations[req.body.locationIndex]) return res.status(400).json({ message: '景點資料不合法' });
        t.days[req.body.dayIndex].locations.splice(req.body.locationIndex, 1);
        await t.save();
        res.json(t);
    } catch (e) { res.status(500).json({ message: "刪除地點失敗" }); }
});

app.post('/api/trips/:id/location/reorder', authenticateToken, async (req, res) => {
    try {
        const { dayIndex, oldIndex, newIndex } = req.body;
        if (![dayIndex, oldIndex, newIndex].every(Number.isInteger) || dayIndex < 0 || oldIndex < 0 || newIndex < 0) {
            return res.status(400).json({ message: "排序資料不合法" });
        }

        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const locations = trip.days?.[dayIndex]?.locations;
        if (!Array.isArray(locations) || oldIndex >= locations.length || newIndex >= locations.length) {
            return res.status(400).json({ message: "排序索引不合法" });
        }

        const [location] = locations.splice(oldIndex, 1);
        locations.splice(newIndex, 0, location);
        await trip.save();
        res.json({ message: "景點排序已更新", trip });
    } catch (error) {
        console.error('Location reorder failed:', error);
        res.status(500).json({ message: "更新景點排序失敗" });
    }
});

// ========== 【新增】修改行程日期 API ==========
app.put('/api/trips/:id/dates', authenticateToken, async (req, res) => {
    try {
        const body = isPlainObject(req.body) ? req.body : {};
        const { startDate, endDate, confirmTruncate } = body;

        console.log(`📅 收到日期修改請求 - Trip ID: ${req.params.id}`);
        console.log(`新開始日期: ${startDate}`);
        console.log(`新結束日期: ${endDate}`);

        if (typeof startDate !== 'string' || typeof endDate !== 'string' || !startDate.trim() || !endDate.trim()) {
            return res.status(400).json({ message: "開始日期和結束日期都必填" });
        }

        const startMs = Date.parse(startDate);
        const endMs = Date.parse(endDate);
        if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
            return res.status(400).json({ message: "日期格式不合法" });
        }
        if (endMs < startMs) {
            return res.status(400).json({ message: "結束日期不能早於開始日期" });
        }

        const trip = await getAuthorizedTrip(req, res, true);
        if (!trip) return;

        const newDayCount = Math.ceil((endMs - startMs) / (1000 * 60 * 60 * 24)) + 1;
        const previousDayCount = Array.isArray(trip.days) ? trip.days.length : 0;

        console.log(`原本天數: ${previousDayCount}, 新天數: ${newDayCount}`);

        if (newDayCount < previousDayCount) {
            const removedDays = trip.days.slice(newDayCount);
            const removedLocations = removedDays.reduce(
                (sum, day) => sum + (Array.isArray(day?.locations) ? day.locations.length : 0),
                0
            );
            if (removedLocations > 0 && confirmTruncate !== true) {
                return res.status(409).json({
                    code: 'DATES_TRUNCATION_CONFIRMATION_REQUIRED',
                    message: `縮短行程將刪除第 ${newDayCount + 1} 至 ${previousDayCount} 天共 ${removedLocations} 個既有景點，請確認後再執行`,
                    removedDays: removedDays.length,
                    removedLocations
                });
            }
        }

        // 更新日期
        trip.startDate = startDate;
        trip.endDate = endDate;

        // 調整天數陣列
        if (newDayCount > previousDayCount) {
            for (let i = previousDayCount + 1; i <= newDayCount; i++) {
                trip.days.push({ dayNumber: i, locations: [] });
            }
            console.log(`✅ 新增了 ${newDayCount - previousDayCount} 天`);
        } else if (newDayCount < previousDayCount) {
            trip.days = trip.days.slice(0, newDayCount);
            console.log(`✅ 移除了多餘的 ${previousDayCount - newDayCount} 天`);
        } else {
            console.log(`✅ 天數不變，僅更新日期`);
        }

        await trip.save();

        console.log(`✅ 日期修改成功 - 新天數: ${trip.days.length}`);
        res.json({
            message: "日期更新成功",
            trip
        });
    } catch (error) {
        console.error("❌ 修改日期失敗:", error);
        res.status(500).json({ message: "修改日期失敗", error: error.message });
    }
});

app.delete('/api/trips/:id', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res, true);
        if (!trip) return;
        await Trip.findByIdAndDelete(req.params.id);
        res.json({ message: "OK" });
    } catch (e) { res.status(500).json({ message: "刪除失敗" }); }
});

app.get('/api/notifications', authenticateToken, async (req, res) => {
    const proposals = await Proposal.find({ status: 'pending' });
    const mine = proposals.filter(proposal => isProposalCreator(proposal, req.user));
    res.json(mine);
});

// [聊天室 API]
app.get('/api/trips/:id/chat', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        res.json(trip.chatMessages || []);
    } catch (e) { res.status(500).send("讀取聊天紀錄失敗"); }
});

app.post('/api/trips/:id/chat', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        if (typeof req.body.text !== 'string' || !req.body.text.trim() || req.body.text.length > 500) return res.status(400).json({ message: '訊息資料不合法' });
        const newMessage = { messageId: crypto.randomUUID(), sender: req.user.nickname || req.user.account, senderAccount: req.user.account, text: req.body.text, avatar: req.user.avatar || '', time: new Date() };
        trip.chatMessages.push(newMessage);
        await trip.save();
        io.to(`trip:${trip._id}`).emit('trip:message', newMessage);
        res.status(201).json(newMessage);
    } catch (e) { res.status(500).send("傳送失敗"); }
});

// [支出記帳 API]
app.get('/api/trips/:id/expenses', authenticateToken, async (req, res) => {
    try {
        if (!await getAuthorizedTrip(req, res)) return;
        const expenses = await Expense.find({ tripId: req.params.id }).sort({ createdAt: -1 });
        res.json(expenses);
    } catch (e) { res.status(500).send("讀取失敗"); }
});

app.post('/api/trips/:id/expenses', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const { amount, currency, category, note, splitWith } = req.body;
        if (!Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Array.isArray(splitWith) || splitWith.length === 0 || new Set(splitWith).size !== splitWith.length || splitWith.some(account => !trip.participants.includes(account)) || typeof currency !== 'string' || currency.length < 1 || currency.length > 10 || (typeof category !== 'string' && category !== undefined) || (category?.length || 0) > 50 || (typeof note !== 'string' && note !== undefined) || (note?.length || 0) > 500) return res.status(400).json({ message: '支出資料不合法' });
        const newExpense = new Expense({ tripId: req.params.id, amount: Number(amount), currency, category, note, splitWith, payer: req.user.account, payerName: req.user.nickname || req.user.account });
        await newExpense.save();
        res.status(201).json(newExpense);
    } catch (e) { res.status(500).send("儲存失敗"); }
});

app.delete('/api/expenses/:id', authenticateToken, async (req, res) => {
    try {
        const exp = await Expense.findById(req.params.id);
        if (!exp) return res.status(404).json({ message: "找不到該支出" });
        const trip = await Trip.findById(exp.tripId);
        if (!trip) return res.status(404).json({ message: '找不到該行程' });
        if (exp.payer !== req.user.account && !isTripCreatorOrAdmin(trip, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });
        await Expense.findByIdAndDelete(req.params.id);
        res.json({ message: "已刪除" });
    } catch (e) { res.status(500).json({ message: "刪除失敗" }); }
});

function logAiProviderError(error, category, logger = console) {
    const status = error?.providerStatus || null;
    const code = error?.providerCode || null;
    const payload = { category, status, code };
    if (category === 'AI_BILLING_ERROR') {
        logger.error('AI provider quota exhausted (429):', { ...payload, reason: 'insufficient_quota' });
        return;
    }
    if (status === 429 || category === 'AI_RATE_LIMIT') {
        (logger.warn || logger.error)('AI provider rate limit (429):', { ...payload, reason: 'rate_limited' });
        return;
    }
    if (status === 401 || category === 'AI_AUTH_ERROR') {
        logger.error('AI provider authentication failed (401):', { ...payload, reason: 'unauthorized_or_invalid_api_key' });
        return;
    }
    if (status === 404 || category === 'AI_MODEL_ERROR') {
        logger.error('AI provider resource or model not found (404):', { ...payload, reason: 'model_or_endpoint_not_found' });
        return;
    }
    logger.error('AI provider error:', payload);
}

app.post('/api/trips/:id/ai', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const validation = validateQuestion(req.body.question);
        if (!validation.ok) return res.status(400).json({ message: '問題內容不合法' });
        if (!aiProvider.isConfigured()) return res.status(503).json({ message: 'AI 助手尚未設定', category: 'AI_NOT_CONFIGURED' });
        if (!aiRateWindow.allow(req.user.account)) return res.status(429).json({ message: 'AI 請求過於頻繁，請稍後再試' });

        const expenses = await Expense.find({ tripId: trip._id.toString() }).sort({ createdAt: -1 });
        const answer = await aiProvider.answerTripQuestion(validation.value, buildTripContext(trip, expenses));
        res.json({ answer });
    } catch (error) {
        const category = error.category || 'AI_PROVIDER_FAILURE';
        const response = aiProvider.AI_ERROR_RESPONSES[category] || aiProvider.AI_ERROR_RESPONSES.AI_PROVIDER_FAILURE;
        logAiProviderError(error, category);
        res.status(response.status).json({ message: response.message, category });
    }
});

// [相簿 API]
app.get('/api/trips/:id/photos', authenticateToken, async (req, res) => {
    try {
        if (!await getAuthorizedTrip(req, res)) return;
        if ((req.query.page !== undefined && typeof req.query.page !== 'string') ||
            (req.query.limit !== undefined && typeof req.query.limit !== 'string')) {
            return res.status(400).json({ message: '分頁參數格式不正確' });
        }
        const parsedPage = parseInt(req.query.page, 10);
        const parsedLimit = parseInt(req.query.limit, 10);
        const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
        const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1
            ? Math.min(parsedLimit, MAX_PHOTO_PAGE_LIMIT)
            : DEFAULT_PHOTO_PAGE_LIMIT;

        const [total, photos] = await Promise.all([
            Photo.countDocuments({ tripId: req.params.id }),
            Photo.find({ tripId: req.params.id })
                .sort({ dayIndex: 1, order: 1, createdAt: 1, _id: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
        ]);
        const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
        res.json({
            items: photos,
            page,
            limit,
            total,
            totalPages,
            hasMore: page * limit < total
        });
    } catch (e) { res.status(500).send("讀取失敗"); }
});

app.post('/api/trips/:id/photos', authenticateToken, async (req, res) => {
    try {
        const trip = await getAuthorizedTrip(req, res);
        if (!trip) return;
        const { imageData, dayIndex, order } = req.body;
        if (!validImageData(imageData, 3 * 1024 * 1024) || !Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= trip.days.length || (order !== undefined && (!Number.isInteger(order) || order < 0))) return res.status(400).json({ message: '照片資料不合法' });

        const [tripPhotoCount, totalPhotoCount] = await Promise.all([
            Photo.countDocuments({ tripId: req.params.id }),
            Photo.countDocuments({})
        ]);
        if (tripPhotoCount >= MAX_TRIP_PHOTOS) {
            return res.status(400).json({ message: `此行程相簿已達上限（最多 ${MAX_TRIP_PHOTOS} 張）` });
        }
        if (totalPhotoCount >= MAX_TOTAL_PHOTOS) {
            return res.status(400).json({ message: `系統相簿總容量已達上限（最多 ${MAX_TOTAL_PHOTOS} 張）` });
        }

        const newPhoto = new Photo({ tripId: req.params.id, imageData, dayIndex, order: order === undefined ? 999 : order, uploader: req.user.nickname || req.user.account, uploaderAccount: req.user.account });
        await newPhoto.save();
        res.status(201).json(newPhoto);
    } catch (e) { res.status(500).send("儲存失敗"); }
});

app.put('/api/photos/reorder', authenticateToken, async (req, res) => {
    try {
        const { photoOrders } = req.body;
        if (!Array.isArray(photoOrders) || photoOrders.length === 0) return res.status(400).json({ message: '照片資料不合法' });
        const first = await Photo.findById(photoOrders[0].id);
        if (!first) return res.status(404).json({ message: "找不到照片" });
        const trip = await Trip.findById(first.tripId);
        if (!trip) return res.status(404).json({ message: '找不到該行程' });
        if (!isTripParticipant(trip, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });
        for (const item of photoOrders) {
            if (!Number.isInteger(item.order) || item.order < 0 || !Number.isInteger(item.dayIndex) || item.dayIndex < 0 || item.dayIndex >= trip.days.length) return res.status(400).json({ message: '照片排序資料不合法' });
            const photo = await Photo.findById(item.id);
            if (!photo || photo.tripId !== first.tripId) return res.status(400).json({ message: '照片資料不合法' });
        }
        for (const item of photoOrders) {
            await Photo.findByIdAndUpdate(item.id, { order: item.order, dayIndex: item.dayIndex });
        }
        res.json({ message: "排序與分類已更新" });
    } catch (e) { res.status(500).send("更新失敗"); }
});

app.delete('/api/photos/:id', authenticateToken, async (req, res) => {
    try {
        const photo = await Photo.findById(req.params.id);
        if (!photo) return res.status(404).json({ message: "找不到照片" });
        const trip = await Trip.findById(photo.tripId);
        if (!trip) return res.status(404).json({ message: '找不到該行程' });
        if (photo.uploaderAccount !== req.user.account && !isTripCreatorOrAdmin(trip, req.user)) return res.status(403).json({ message: '你沒有權限存取這個內容' });
        await Photo.findByIdAndDelete(req.params.id);
        res.json({ message: "照片已刪除" });
    } catch (error) {
        console.error('Photo delete failed:', error);
        res.status(500).json({ message: "刪除照片失敗" });
    }
});

// [跑馬燈 API]
app.get('/api/settings/marquee', async (req, res) => {
    const marquee = await Setting.findOne({ key: 'marquee' });
    res.json({ text: marquee ? marquee.value : "歡迎來到 YashYash，祝您旅途愉快！" });
});

app.put('/api/settings/marquee', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { text } = req.body;
        if (typeof text !== 'string' || !text.trim() || text.length > 500) return res.status(400).json({ message: '公告內容不合法' });
        await Setting.findOneAndUpdate({ key: 'marquee' }, { value: text }, { upsert: true });
        res.json({ message: "跑馬燈更新成功" });
    } catch (error) { res.status(500).json({ message: '跑馬燈更新失敗' }); }
});

// Express 全域錯誤處理中介層
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
        return res.status(400).json({ message: '請求 JSON 格式不正確' });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
        return res.status(413).json({ message: '請求內容過大' });
    }
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500);
    console.error('❌ 未捕捉的伺服器錯誤:', err?.message || err);
    res.status(status).json({ message: status >= 500 ? '伺服器發生錯誤，請稍後再試' : (err?.message || '請求失敗') });
});

const PORT = process.env.PORT || 3000;
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token;
        const secret = getJwtSecret();
        if (!token || !secret) return next(new Error('unauthorized'));
        const payload = jwt.verify(token, secret);
        const user = await User.findById(payload.sub);
        if (!user || !isTokenVersionCurrent(payload, user)) return next(new Error('unauthorized'));
        socket.user = user;
        next();
    } catch (error) {
        next(new Error('unauthorized'));
    }
});

io.on('connection', socket => {
    socket.join(`user:${socket.user.account}`);
    socket.on('trip:join', async (tripId, acknowledge = () => {}) => {
        const respond = typeof acknowledge === 'function' ? acknowledge : () => {};
        try {
            if (!mongoose.isValidObjectId(tripId)) return respond({ ok: false, message: '無法加入行程聊天室' });
            const trip = await Trip.findById(tripId);
            if (!trip || !isTripParticipant(trip, socket.user)) return respond({ ok: false, message: '無法加入行程聊天室' });
            await socket.join(`trip:${trip._id}`);
            respond({ ok: true });
        } catch (error) {
            respond({ ok: false, message: '無法加入行程聊天室' });
        }
    });
});

async function startServer() {
    await mongoose.connect(MONGO_URI).catch((err) => {
        console.error('❌ MongoDB 連線失敗:', err?.message || err);
        throw err;
    });
    console.log("✅ 成功連上 MongoDB!");
    const migratedCount = await migratePlaintextPasswords(User);
    if (migratedCount > 0) {
        console.log(`🔒 已遷移 ${migratedCount} 筆明文密碼`);
    }
    await new Promise((resolve) => {
        httpServer.listen(PORT, () => {
            console.log(`🚀 YashYash 伺服器運作中: ${PORT}`);
            resolve();
        });
    });
}

if (require.main === module) {
    startServer().catch((err) => {
        console.error('❌ 伺服器啟動失敗:', err);
        process.exit(1);
    });
}

module.exports = {
    app,
    httpServer,
    User,
    License,
    Trip,
    Proposal,
    Photo,
    Expense,
    aiProvider,
    migratePlaintextPasswords,
    authLimiters,
    createToken,
    startServer,
    generateLicenseKey,
    buildTrustedOrigins,
    isTripCreator,
    isTripCreatorOrAdmin,
    isProposalCreator,
    resolveTripTitle,
    logAiProviderError,
    ALBUM_LIMITS: {
        DEFAULT_PHOTO_PAGE_LIMIT,
        MAX_PHOTO_PAGE_LIMIT,
        MAX_TRIP_PHOTOS,
        MAX_TOTAL_PHOTOS
    }
};
