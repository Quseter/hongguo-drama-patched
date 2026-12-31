'use strict';
// RPC bridge tests: boot the web-shell server on an ephemeral port and exercise the channel contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./index.cjs');

const TOKEN = 't'.repeat(40);

function start(dataRoot) {
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false });
    return new Promise(resolve => app.server.listen(0, '127.0.0.1', () => {
        const { port } = app.server.address();
        resolve({ app, base: `http://127.0.0.1:${port}` });
    }));
}

async function call(base, channel, args = [], token = TOKEN) {
    const response = await fetch(`${base}/api/rpc/${channel}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ args }),
    });
    return { status: response.status, body: await response.json() };
}

test('rpc bridge: auth, unknown channel fallback, settings round-trip', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-'));
    const { app, base } = await start(dataRoot);
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

    const health = await fetch(`${base}/health`).then(r => r.json());
    assert.equal(health.status, 'ok');

    const denied = await call(base, 'get-settings', [], 'x'.repeat(40));
    assert.equal(denied.status, 401);

    const info = await call(base, 'get-app-info');
    assert.equal(info.body.success, true);
    assert.equal(info.body.result.version, require('../package.json').version);

    const unknown = await call(base, 'enter-native-picture-in-picture');
    assert.equal(unknown.body.success, true);
    assert.equal(unknown.body.handled, false);
    assert.equal(unknown.body.result.success, false);
    assert.equal(unknown.body.result.unsupported, true);

    const saved = await call(base, 'save-settings', [{ lights_off_mode: true, max_concurrent: 5 }]);
    assert.equal(saved.body.result.success, true);
    assert.equal(saved.body.result.lights_off_mode, true);
    assert.equal(saved.body.result.max_concurrent, 5);
    assert.equal(saved.body.result.proxy_password, undefined);
    const reread = await call(base, 'get-settings');
    assert.equal(reread.body.result.lights_off_mode, true);
    assert.equal(reread.body.result.max_concurrent, 5);
    assert.ok(fs.existsSync(path.join(dataRoot, 'settings.json')));

    // Formerly-null desktop channels now answer with structured success payloads.
    const layout = await call(base, 'set-window-layout', ['portrait']);
    assert.deepEqual(layout.body.result, { success: true, mode: 'portrait' });
    const taste = await call(base, 'save-taste-preferences', [{ preferTags: '甜宠，逆袭', blockTags: ['虐恋'] }]);
    assert.equal(taste.body.result.success, true);
    assert.deepEqual(taste.body.result.preferTags, ['甜宠', '逆袭']);
    assert.deepEqual(taste.body.result.blockTags, ['虐恋']);
    const afterTaste = await call(base, 'get-settings');
    assert.deepEqual(afterTaste.body.result.taste_prefer_tags, ['甜宠', '逆袭']);
});

test('rpc bridge: no token configured disables the auth gate', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-noauth-'));
    const app = createApp({ token: '', dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${app.server.address().port}`;

    const auth = await fetch(`${base}/api/auth`).then(r => r.json());
    assert.deepEqual(auth, { success: true, required: false });

    const settings = await call(base, 'get-settings', [], '');
    assert.equal(settings.status, 200);
    assert.equal(settings.body.success, true);

    const events = await fetch(`${base}/api/events`);
    assert.equal(events.status, 200);
    await events.body.cancel();

    const signed = await call(base, 'get-app-info', [], '');
    assert.equal(signed.body.result.platform, 'web');
});

test('rpc bridge: token mode keeps the gate and reports it', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-auth-'));
    const { app, base } = await start(dataRoot);
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
    const auth = await fetch(`${base}/api/auth`).then(r => r.json());
    assert.deepEqual(auth, { success: true, required: true });
    const events = await fetch(`${base}/api/events`);
    assert.equal(events.status, 401);
});

test('rpc bridge: same-origin check tolerates NAS reverse proxies but rejects foreign origins', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-origin-'));
    const { app, base } = await start(dataRoot);
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
    const post = async headers => {
        const response = await fetch(`${base}/api/rpc/get-settings`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers },
            body: JSON.stringify({ args: [] }),
        });
        return response.status;
    };

    // Same origin (with and without explicit port) is accepted.
    assert.equal(await post({ Origin: base }), 200);
    assert.equal(await post({ Origin: 'http://127.0.0.1' }), 200);

    // A foreign page is rejected.
    assert.equal(await post({ Origin: 'https://evil.example' }), 403);

    // Reverse proxy / 极空间远程访问: Host was rewritten upstream but X-Forwarded-Host carries the public origin.
    assert.equal(await post({ Origin: 'https://nas.example.com', 'X-Forwarded-Host': 'nas.example.com' }), 200);
    // Gateway forwarded requests through a proxy header (browsers cannot forge these from cross-site JS).
    assert.equal(await post({ Origin: 'https://nas.example.com', 'X-Forwarded-For': '192.168.1.20' }), 200);
});

test('rpc bridge: large download submissions fit the RPC body limit, oversized bodies still 413', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-body-'));
    const episodes = Array.from({ length: 300 }, (_, index) => ({
        vid: String(7000000000000000000n + BigInt(index + 1)), vid_index: index + 1, title: `第 ${index + 1} 集 ` + 'x'.repeat(1200),
    }));
    const media = {
        series: async id => ({
            series_id: String(id), series_title: '长剧', cover: 'https://example.com/cover.jpg', total: episodes.length,
            episodes: episodes.map(ep => ({ ...ep })),
        }),
        download: async (task, store) => { fs.writeFileSync(store.output(task), Buffer.from('video')); },
    };
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false, pollMs: 0, media });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

    const post = async payload => {
        const response = await fetch(`${base}/api/rpc/hongguo-download-batch`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify({ args: [payload] }),
        });
        return { status: response.status, body: await response.json() };
    };

    // Full descriptors with cover/status/fileUrl: what the pre-0.1.8 bundles send for a long series.
    const full = {
        seriesId: '123', seriesTitle: '长剧', quality: 'auto', seriesName: '长剧', season: 1, episodeOffset: 0,
        episodes: episodes.map(ep => ({
            ...ep, series_id: '123', series_title: '长剧', cover: 'https://example.com/cover.jpg',
            status: 'missing', progress: 0, fileUrl: null,
        })),
    };
    assert.ok(Buffer.byteLength(JSON.stringify({ args: [full] })) > 256 * 1024, 'fixture must exceed the old 256 KB limit');
    const accepted = await post(full);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.success, true);
    assert.deepEqual(accepted.body.result, { success: true, count: 300, requested: 300, reused: 0, renamed: 0 });

    const oversized = await post({ seriesId: '123', seriesTitle: '长剧', episodes: [], padding: 'x'.repeat(17 * 1024 * 1024) });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.success, false);
    assert.equal(oversized.body.error, '请求过大');
});

test('rpc bridge: large JSON responses are gzip-compressed only when the client accepts gzip', async t => {
    const http = require('node:http');
    const zlib = require('node:zlib');
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-rpc-gzip-'));
    const episodes = Array.from({ length: 60 }, (_, index) => ({ vid: String(7100000000000000000n + BigInt(index + 1)), vid_index: index + 1, title: `第 ${index + 1} 集` }));
    const media = {
        series: async id => ({ series_id: String(id), series_title: '长剧', cover: 'https://example.com/cover.jpg', total: episodes.length, episodes: episodes.map(ep => ({ ...ep })) }),
        download: async () => {},
    };
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false, media });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => { await app.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

    const queued = await call(base, 'hongguo-download-batch', [{ seriesId: '123', seriesTitle: '长剧', quality: 'auto', episodes }]);
    assert.equal(queued.body.result.count, 60);

    const raw = headers => new Promise((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port, path: '/api/rpc/get-download-tasks', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers } }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
        });
        request.on('error', reject);
        request.end(JSON.stringify({ args: [] }));
    });

    const gzipped = await raw({ 'Accept-Encoding': 'gzip' });
    assert.equal(gzipped.headers['content-encoding'], 'gzip');
    assert.ok(gzipped.body.length < 20 * 1024, `gzip body should be small (got ${gzipped.body.length} bytes)`);
    const parsed = JSON.parse(zlib.gunzipSync(gzipped.body).toString('utf8'));
    assert.equal(parsed.success, true);
    assert.equal(parsed.result.length, 60);

    const plain = await raw({});
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(plain.body.toString('utf8')).result.length, 60);
});
