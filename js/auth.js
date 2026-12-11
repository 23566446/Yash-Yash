const API_URL = window.YashYashConfig.API_URL;
const HEALTH_RETRY_DELAYS = [0, 3000, 6000, 10000, 15000];
const COLD_START_HINT = '伺服器喚醒中，首次連線約需 30–45 秒，請稍候…';
const SLOW_HINT_DELAY_MS = 2000;
const LOGIN_SLOW_HINT_DELAY_MS = 3000;
const AUTH_REQUEST_TIMEOUT_MS = 45000;
const TOKEN_EXPIRY_LEEWAY_MS = 30000;
let backendReady = false;
let readinessRequest = null;

function parseJwtPayload(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        return JSON.parse(atob(padded));
    } catch {
        return null;
    }
}

function hasValidLocalToken() {
    const token = localStorage.getItem('yashyash_token');
    if (!token) return false;
    const payload = parseJwtPayload(token);
    if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp * 1000 > Date.now() + TOKEN_EXPIRY_LEEWAY_MS) {
        return true;
    }
    localStorage.removeItem('yashyash_token');
    localStorage.removeItem('yashyash_user');
    return false;
}

function updateServerStatus(message, showRetry = false) {
    const status = document.getElementById('server-status');
    const retryButton = document.getElementById('retry-server-btn');
    if (status) {
        status.textContent = message;
        status.classList.toggle('hidden', !message);
    }
    if (retryButton) retryButton.classList.toggle('hidden', !showRetry);
}

function showAuthError(message) {
    const errorBox = document.getElementById('auth-error');
    if (!errorBox) return;
    errorBox.textContent = message || '';
    errorBox.classList.toggle('hidden', !message);
}

async function parseResponsePayload(response) {
    const text = await response.text().catch(() => '');
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function formatAuthError(response, data, fallback) {
    if (response.status === 429) return '嘗試次數過多，請稍後再試';
    if (response.status >= 500) return '伺服器暫時忙碌中，請稍後再試';
    if (data && typeof data.message === 'string' && data.message.trim()) return data.message;
    return fallback;
}

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function wakeBackend() {
    if (readinessRequest) return readinessRequest;

    const loginButton = document.getElementById('login-btn');
    if (loginButton) loginButton.disabled = true;
    updateServerStatus('正在連線伺服器…');
    const slowHintTimer = setTimeout(() => {
        if (!backendReady) updateServerStatus(COLD_START_HINT);
    }, SLOW_HINT_DELAY_MS);

    readinessRequest = (async () => {
        for (let attempt = 0; attempt < HEALTH_RETRY_DELAYS.length; attempt += 1) {
            if (attempt > 0) {
                updateServerStatus(COLD_START_HINT);
                await wait(HEALTH_RETRY_DELAYS[attempt]);
            }

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 8000);
            try {
                const response = await fetch(`${API_URL}/api/health`, { signal: controller.signal });
                if (response.ok) {
                    backendReady = true;
                    updateServerStatus('伺服器已連線');
                    if (loginButton) loginButton.disabled = false;
                    return true;
                }
            } catch (error) {
                console.info('Backend is still waking up');
            } finally {
                clearTimeout(timeout);
            }
        }

        updateServerStatus('暫時無法連線伺服器', true);
        return false;
    })();

    try {
        return await readinessRequest;
    } finally {
        clearTimeout(slowHintTimer);
        readinessRequest = null;
        if (loginButton) loginButton.disabled = false;
    }
}

if (document.getElementById('acc')) {
    if (hasValidLocalToken()) {
        window.location.replace('index.html');
    } else {
        document.getElementById('retry-server-btn')?.addEventListener('click', wakeBackend);
        wakeBackend();
    }
}

// --- 註冊功能 ---
async function register() {
    const account = document.getElementById('reg-acc').value;
    const password = document.getElementById('reg-pw').value;
    const nickname = document.getElementById('reg-nick').value;
    const gender = document.getElementById('reg-gen').value;
    const licenseKey = document.getElementById('reg-license').value;

    showAuthError('');
    if (!account || !password || !nickname || !licenseKey) {
        showAuthError('請填寫所有欄位，包含許可證金鑰');
        return;
    }

    const registerButton = document.getElementById('register-btn');
    if (registerButton) registerButton.disabled = true;
    updateServerStatus('正在註冊…');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
    const slowTimer = setTimeout(() => updateServerStatus(COLD_START_HINT), LOGIN_SLOW_HINT_DELAY_MS);

    try {
        const response = await fetch(`${API_URL}/api/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                account,
                password,
                nickname,
                gender,
                licenseKey: licenseKey.trim()
            }),
            signal: controller.signal
        });

        const data = await parseResponsePayload(response);

        if (response.ok && data && data.token && data.user) {
            localStorage.setItem('yashyash_user', JSON.stringify(data.user));
            localStorage.setItem('yashyash_token', data.token);
            window.location.href = 'index.html';
        } else if (response.ok) {
            showAuthError('伺服器回應格式異常，請稍後再試');
        } else {
            showAuthError(formatAuthError(response, data, '註冊失敗，請檢查輸入資料'));
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            showAuthError('連線逾時（超過 45 秒），伺服器可能正在喚醒，請再試一次');
        } else {
            showAuthError('伺服器連線失敗，請稍後再試');
        }
    } finally {
        clearTimeout(timeoutId);
        clearTimeout(slowTimer);
        if (registerButton) registerButton.disabled = false;
        updateServerStatus('');
    }
}

// --- 登入功能 ---
async function login() {
    const account = document.getElementById('acc').value;
    const password = document.getElementById('pw').value;

    showAuthError('');
    if (!account || !password) {
        showAuthError('請輸入帳號密碼');
        return;
    }

    const loginButton = document.getElementById('login-btn');
    if (loginButton) loginButton.disabled = true;
    updateServerStatus('正在登入…');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
    const slowLoginTimer = setTimeout(() => updateServerStatus(COLD_START_HINT), LOGIN_SLOW_HINT_DELAY_MS);

    try {
        const response = await fetch(`${API_URL}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ account, password }),
            signal: controller.signal
        });

        if (response.status < 500) backendReady = true;
        const data = await parseResponsePayload(response);

        if (response.ok && data && data.token && data.user) {
            localStorage.setItem('yashyash_user', JSON.stringify(data.user));
            localStorage.setItem('yashyash_token', data.token);
            window.location.href = 'index.html';
        } else if (response.ok) {
            showAuthError('伺服器回應格式異常，請稍後再試');
        } else {
            showAuthError(formatAuthError(response, data, '登入失敗，請稍後再試'));
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            showAuthError('連線逾時（超過 45 秒），伺服器可能正在喚醒，請再試一次');
        } else {
            showAuthError('伺服器連線失敗，請稍後再試');
        }
    } finally {
        clearTimeout(timeoutId);
        clearTimeout(slowLoginTimer);
        if (loginButton) loginButton.disabled = false;
        updateServerStatus(backendReady ? '伺服器已連線' : '', !backendReady);
    }
}
