const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const albumScript = fs.readFileSync(path.join(__dirname, '..', 'js', 'trip-album.js'), 'utf8');

function makeDomNode(tag) {
    return {
        tag,
        style: {},
        dataset: {},
        className: '',
        textContent: '',
        disabled: false,
        children: [],
        listeners: {},
        append(...nodes) {
            this.children.push(...nodes);
        },
        appendChild(node) {
            this.children.push(node);
        },
        replaceChildren(...nodes) {
            this.children = nodes;
        },
        addEventListener(event, handler) {
            if (!this.listeners[event]) this.listeners[event] = [];
            this.listeners[event].push(handler);
        }
    };
}

test('trip-album multi-page append deduplicates overlapping photo IDs, disables load-more while loading, and hides button when hasMore becomes false', async () => {
    const paginationEl = makeDomNode('div');
    const wrapperEl = makeDomNode('div');
    const grids = new Map();

    const page1Items = Array.from({ length: 12 }, (_, idx) => ({
        _id: `p${idx + 1}`,
        dayIndex: 0,
        order: idx,
        imageData: `data:image/png;base64,P${idx + 1}`
    }));

    // Include duplicate p12 from page 1 alongside new photos p13 and p14
    const page2Items = [
        { _id: 'p12', dayIndex: 0, order: 11, imageData: 'data:image/png;base64,P12' },
        { _id: 'p13', dayIndex: 0, order: 12, imageData: 'data:image/png;base64,P13' },
        { _id: 'p14', dayIndex: 0, order: 13, imageData: 'data:image/png;base64,P14' }
    ];

    let resolvePage2;
    const page2Deferred = new Promise(resolve => {
        resolvePage2 = resolve;
    });
    const requestedUrls = [];

    const sandbox = {
        console,
        window: {
            location: { search: '?id=trip-1' },
            YashYashConfig: { API_URL: 'https://api.example' },
            YashYashSession: { ready: Promise.resolve({ _id: 'u1', account: 'alice', role: 'user' }) },
            safeImageSource: src => src
        },
        document: {
            getElementById(id) {
                if (id === 'album-pagination') return paginationEl;
                if (id === 'days-album-wrapper') return wrapperEl;
                if (id.startsWith('grid-day-')) {
                    if (!grids.has(id)) grids.set(id, makeDomNode('div'));
                    return grids.get(id);
                }
                return null;
            },
            querySelector: () => null,
            createElement: makeDomNode
        },
        Sortable: class { destroy() {} },
        URLSearchParams,
        apiFetch: async url => {
            requestedUrls.push(url);
            if (url.includes('page=1')) {
                return {
                    ok: true,
                    status: 200,
                    async json() {
                        return {
                            items: page1Items,
                            page: 1,
                            limit: 12,
                            total: 14,
                            totalPages: 2,
                            hasMore: true
                        };
                    }
                };
            }
            if (url.includes('page=2')) {
                return page2Deferred;
            }
            throw new Error(`Unexpected url: ${url}`);
        }
    };

    vm.runInNewContext(albumScript, sandbox);
    vm.runInNewContext(
        "tripData = { title: 'Test', startDate: '2026-05-01', days: [{ dayNumber: 1 }] }; currentUser = { _id: 'u1', account: 'alice', role: 'user' };",
        sandbox
    );

    await sandbox.loadPhotos();
    assert.equal(vm.runInNewContext('allPhotos.length', sandbox), 12);
    assert.equal(vm.runInNewContext('hasMorePhotos', sandbox), true);
    assert.equal(paginationEl.children.length, 2);
    assert.equal(paginationEl.children[1].textContent, '載入更多照片');
    assert.equal(paginationEl.children[1].disabled, false);

    // Start page 2 append and inspect in-flight button state before resolving
    const appendPromise = sandbox.loadPhotos({ append: true });
    assert.equal(vm.runInNewContext('isLoadingPhotos', sandbox), true);
    assert.equal(paginationEl.children.length, 2);
    assert.equal(paginationEl.children[1].disabled, true);
    assert.equal(paginationEl.children[1].textContent, '載入中...');

    resolvePage2({
        ok: true,
        status: 200,
        async json() {
            return {
                items: page2Items,
                page: 2,
                limit: 12,
                total: 14,
                totalPages: 2,
                hasMore: false
            };
        }
    });

    await appendPromise;

    const allPhotos = vm.runInNewContext('allPhotos', sandbox);
    assert.equal(allPhotos.length, 14);
    assert.deepEqual(
        Array.from(allPhotos, photo => photo._id),
        Array.from({ length: 14 }, (_, idx) => `p${idx + 1}`)
    );
    assert.equal(vm.runInNewContext('hasMorePhotos', sandbox), false);
    assert.equal(vm.runInNewContext('isLoadingPhotos', sandbox), false);
    assert.equal(paginationEl.children.length, 1);
    assert.match(paginationEl.children[0].textContent, /14 \/ 14/);
    assert.equal(requestedUrls.length, 2);
});
