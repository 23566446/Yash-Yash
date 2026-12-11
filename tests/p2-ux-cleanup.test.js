const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'yashyash-test-secret';

const {
    app,
    Proposal,
    Trip,
    resolveTripTitle
} = require('../server');

const repoRoot = path.resolve(__dirname, '..');

async function withServer(run) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        await run(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

test('P2 cleanup: app.js removed, package.json main is server.js, window.open uses noopener,noreferrer', () => {
    assert.equal(fs.existsSync(path.join(repoRoot, 'app.js')), false);
    const htmlFiles = fs.readdirSync(repoRoot).filter(name => name.endsWith('.html'));
    for (const file of htmlFiles) {
        const content = fs.readFileSync(path.join(repoRoot, file), 'utf8');
        assert.equal(/\bsrc=["'][^"']*app\.js["']/.test(content), false, `${file} should not load app.js`);
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.main, 'server.js');

    const detailsJs = fs.readFileSync(path.join(repoRoot, 'js/trip-details.js'), 'utf8');
    const openCalls = detailsJs.match(/window\.open\([^\n;]+\)/g) || [];
    assert.ok(openCalls.length >= 1);
    for (const call of openCalls) {
        assert.match(call, /noopener/);
        assert.match(call, /noreferrer/);
    }
});

test('Express global error middleware handles malformed JSON and mongoose.connect has .catch()', async () => {
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.js'), 'utf8');
    assert.match(serverSrc, /mongoose\.connect\(MONGO_URI\)\.catch\(/);

    await withServer(async baseUrl => {
        const res = await fetch(`${baseUrl}/api/proposals`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{bad json'
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.message, '請求 JSON 格式不正確');
    });
});

test('Trip and Proposal schemas support optional title and destination with default title generation', () => {
    assert.equal(resolveTripTitle('東京賞櫻', '東京', '2026-04-01'), '東京賞櫻');
    assert.equal(resolveTripTitle('   ', '大阪', '2026-05-10'), '大阪 2026-05-10');
    assert.equal(resolveTripTitle('', '', '2026-05-10'), '');

    const legacyTrip = new Trip({ title: '舊行程', startDate: '2026-06-01', endDate: '2026-06-03' });
    assert.equal(legacyTrip.destination, '');
    const modernTrip = new Trip({ title: '京都 2026-07-01', destination: '京都', startDate: '2026-07-01', endDate: '2026-07-03' });
    assert.equal(modernTrip.destination, '京都');

    const legacyProposal = new Proposal({ start: '2026-06-01', end: '2026-06-03', min: 2 });
    assert.equal(legacyProposal.title, '');
    assert.equal(legacyProposal.destination, '');

    const createTripHtml = fs.readFileSync(path.join(repoRoot, 'create-trip.html'), 'utf8');
    assert.match(createTripHtml, /id="trip-title"/);
    assert.match(createTripHtml, /id="trip-destination"/);
});

test('UX polish: ledger WCAG AA contrast, mobile FAB spacing, header delete button, and cold-start hint', () => {
    const ledgerCss = fs.readFileSync(path.join(repoRoot, 'css/ledger.css'), 'utf8');
    const productCss = fs.readFileSync(path.join(repoRoot, 'css/product.css'), 'utf8');
    const ledgerHtml = fs.readFileSync(path.join(repoRoot, 'trip-ledger.html'), 'utf8');
    const ledgerJs = fs.readFileSync(path.join(repoRoot, 'js/trip-ledger.js'), 'utf8');
    const mainJs = fs.readFileSync(path.join(repoRoot, 'js/main.js'), 'utf8');
    const authJs = fs.readFileSync(path.join(repoRoot, 'js/auth.js'), 'utf8');
    const authSessionJs = fs.readFileSync(path.join(repoRoot, 'js/auth-session.js'), 'utf8');

    assert.match(ledgerCss, /#2B2B2B/i);
    assert.match(ledgerCss, /#FFFFFF/i);
    assert.match(productCss, /#2B2B2B/i);
    assert.match(productCss, /#FFFFFF/i);
    assert.match(ledgerHtml, /#FFFFFF/i);
    assert.equal(ledgerJs.includes('#ffcccc'), false);

    assert.match(productCss, /\.home-page #announcement-board\s*\{\s*padding-bottom:\s*96px;/);
    assert.match(mainJs, /headerActions\.appendChild\(del\)/);
    assert.equal(mainJs.includes('actions.appendChild(del)'), false);

    assert.match(authJs, /伺服器喚醒中，首次連線約需 30–45 秒，請稍候…/);
    assert.match(authJs, /2000/);
    assert.match(authSessionJs, /2000/);
    assert.match(productCss, /伺服器喚醒中，首次連線約需 30–45 秒，請稍候…/);
});
