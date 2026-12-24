'use strict';
// Online playback tests: stream sessions, signed stream URLs with Range, local preparation cache and playback positions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('./index.cjs');

const TOKEN = 'p'.repeat(40);

function start(dataRoot, streamOptions) {
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false, streamOptions });
    return new Promise(resolve => app.server.listen(0, '127.0.0.1', () => {
        const { port } = app.server.address();
        resolve({ app, base: `http://127.0.0.1:${port}` });
    }));
}

async function call(base, channel, args = []) {
    const response = await fetch(`${base}/api/rpc/${channel}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ args }),
    });
    return (await response.json()).result;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function collectEvents(base) {
    const controller = new AbortController();
    const events = [];
    const response = await fetch(`${base}/api/events?token=${TOKEN}`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    (async () => {
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let index;
                while ((index = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, index);
                    buffer = buffer.slice(index + 2);
                    for (const line of block.split('\n')) {
                        if (!line.startsWith('data: ')) continue;
                        try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore keep-alive noise */ }
                    }
                }
            }
        } catch { /* aborted by the test */ }
    })();
    return { events, close: () => controller.abort() };
}

function startUpstream(buffer) {
    const requests = [];
    const server = http.createServer((request, response) => {
        requests.push({ method: request.method, url: request.url, range: request.headers.range || '', userAgent: request.headers['user-agent'] || '' });
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
        if (range) {
            const start = range[1] === '' ? Math.max(0, buffer.length - Number(range[2])) : Number(range[1]);
            const end = range[1] !== '' && range[2] !== '' ? Math.min(buffer.length - 1, Number(range[2])) : buffer.length - 1;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= buffer.length) {
                response.writeHead(416, { 'Content-Range': `bytes */${buffer.length}` });
                return response.end();
            }
            response.writeHead(206, {
                'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
                'Content-Range': `bytes ${start}-${end}/${buffer.length}`, 'Accept-Ranges': 'bytes',
            });
            return request.method === 'HEAD' ? response.end() : response.end(buffer.subarray(start, end + 1));
        }
        response.writeHead(200, {
            'Content-Type': 'video/mp4', 'Content-Length': buffer.length, 'Accept-Ranges': 'bytes',
        });
        return request.method === 'HEAD' ? response.end() : response.end(buffer);
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        server, url: `http://127.0.0.1:${server.address().port}/video.mp4`, requests,
    })));
}

test('stream: direct sources are proxied with Range, signed URLs and SSE progress', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-stream-'));
    const payload = Buffer.alloc(64 * 1024, 7);
    const upstream = await startUpstream(payload);
    const seen = [];
    const streamOptions = {
        resolvePlay: async (vid, sid, options) => { seen.push({ vid, sid, options }); return { url: upstream.url, codec: 'h264', source: 'app', vid: String(vid) }; },
        requestOptions: () => ({ headers: { 'User-Agent': 'hongguo-test-agent' } }),
    };
    const { app, base } = await start(dataRoot, streamOptions);
    const events = await collectEvents(base);
    t.after(async () => {
        events.close();
        await app.close();
        upstream.server.close();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const prepared = await call(base, 'prepare-online-play', [{
        vid: '7690411695105133592', seriesId: '7690406030894713881', vidIndex: 1, requestId: 'req-1', quality: 'auto',
    }]);
    assert.equal(prepared.success, true);
    assert.equal(prepared.streaming, true);
    assert.equal(prepared.codec, 'h264');
    assert.equal(prepared.cached, false);
    assert.match(prepared.url, /^\/api\/stream\/[a-f0-9-]{36}\?sig=[a-f0-9]{40}$/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.quality, 'auto');
    assert.equal(seen[0].options.sdkPriority, true);
    await sleep(80);
    const progress = events.events.filter(event => event.event === 'online-play-progress' && event.data.requestId === 'req-1');
    assert.ok(progress.length >= 1);
    assert.equal(progress.at(-1).data.phase, 'ready');

    // full body, without an Authorization header (video elements cannot send one)
    const full = await fetch(`${base}${prepared.url}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);

    // byte range
    const partial = await fetch(`${base}${prepared.url}`, { headers: { Range: 'bytes=10-19' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes 10-19/${payload.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), payload.subarray(10, 20));

    // HEAD and bad signature
    const head = await fetch(`${base}${prepared.url}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(payload.length));
    const denied = await fetch(`${base}/api/stream/${prepared.streamId}?sig=${'0'.repeat(40)}`);
    assert.equal(denied.status, 401);
    assert.ok(upstream.requests.some(request => request.userAgent === 'hongguo-test-agent'));

    // same vid again is served from the in-memory cache
    const again = await call(base, 'prepare-online-play', [{ vid: '7690411695105133592', seriesId: '1', vidIndex: 1, requestId: 'req-2', quality: 'auto' }]);
    assert.equal(again.success, true);
    assert.equal(again.cached, true);
    const status = await call(base, 'online-cache-status');
    assert.equal(status.count, 1);

    // release drops the session; the signed URL stops working
    const released = await call(base, 'release-online-play', [{ requestId: 'req-2' }]);
    assert.equal(released.success, true);
    const gone = await fetch(`${base}${again.url}`);
    assert.equal(gone.status, 404);
    // the first session is still alive until it is released too
    assert.equal((await fetch(`${base}${prepared.url}`)).status, 200);
    await call(base, 'release-online-play', [{ requestId: 'req-1' }]);
    assert.equal((await fetch(`${base}${prepared.url}`)).status, 404);

    const cleared = await call(base, 'clear-online-cache');
    assert.equal(cleared.success, true);
    assert.equal((await call(base, 'online-cache-status')).count, 0);
});

test('stream: local preparation caches the file, reports progress and serves ranges from disk', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-stream-disk-'));
    const payload = Buffer.alloc(48 * 1024, 3);
    const calls = [];
    const streamOptions = {
        resolvePlay: async vid => ({ url: 'https://example.invalid/encrypted.mp4', contentKey: 'a'.repeat(32), codec: 'bytevc2', source: 'app', vid: String(vid), duration: 12 }),
        prepareDisk: async ({ output, signal, emit }) => {
            calls.push(output);
            emit({ phase: 'downloading', percent: 30, received: 100, total: 300 });
            if (signal.aborted) throw new Error('已取消播放');
            await sleep(20);
            emit({ phase: 'transcoding', percent: 80 });
            fs.writeFileSync(output, payload);
        },
    };
    const { app, base } = await start(dataRoot, streamOptions);
    const events = await collectEvents(base);
    t.after(async () => {
        events.close();
        await app.close();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const prepared = await call(base, 'prepare-online-play', [{
        vid: '7000000000000000001', seriesId: '7000000000000000000', vidIndex: 2, requestId: 'disk-1', quality: '720p',
    }]);
    assert.equal(prepared.success, true);
    assert.equal(prepared.streaming, false);
    assert.equal(prepared.codec, 'h264');
    assert.equal(prepared.extension, 'mp4');
    assert.equal(prepared.size, payload.length);
    assert.equal(prepared.cached, false);
    assert.equal(calls.length, 1);

    await sleep(80);
    const progress = events.events.filter(event => event.event === 'online-play-progress' && event.data.requestId === 'disk-1').map(event => event.data.phase);
    assert.ok(progress.includes('downloading'));
    assert.ok(progress.includes('transcoding'));
    assert.equal(progress.at(-1), 'ready');

    const full = await fetch(`${base}${prepared.url}`);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);
    const partial = await fetch(`${base}${prepared.url}`, { headers: { Range: 'bytes=100-199' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes 100-199/${payload.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), payload.subarray(100, 200));
    const invalidRange = await fetch(`${base}${prepared.url}`, { headers: { Range: 'bytes=999999-' } });
    assert.equal(invalidRange.status, 416);

    // same key reuses the cached file and never re-prepares
    const again = await call(base, 'prepare-online-play', [{ vid: '7000000000000000001', seriesId: '7000000000000000000', vidIndex: 2, requestId: 'disk-2', quality: '720p' }]);
    assert.equal(again.success, true);
    assert.equal(again.cached, true);
    assert.equal(calls.length, 1);
    const status = await call(base, 'online-cache-status');
    assert.equal(status.count, 1);
    assert.equal(status.bytes, payload.length);
    assert.equal(status.items[0].vid, '7000000000000000001');

    // a different quality prepares a separate entry
    const hd = await call(base, 'prepare-online-play', [{ vid: '7000000000000000001', seriesId: '7000000000000000000', vidIndex: 2, requestId: 'disk-3', quality: '540p' }]);
    assert.equal(hd.success, true);
    assert.equal(calls.length, 2);
    assert.equal((await call(base, 'online-cache-status')).count, 2);

    // clearing after releasing every session removes the cached files
    await call(base, 'release-online-play', [{ streamId: prepared.streamId }]);
    await call(base, 'release-online-play', [{ streamId: again.streamId }]);
    await call(base, 'release-online-play', [{ streamId: hd.streamId }]);
    assert.equal((await call(base, 'clear-online-cache')).success, true);
    const cacheDir = path.join(dataRoot, 'stream-cache');
    assert.deepEqual(fs.readdirSync(cacheDir), []);
    assert.equal((await call(base, 'online-cache-status')).count, 0);
});

test('stream: release cancels an in-flight preparation, failures degrade cleanly', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-stream-cancel-'));
    let started = null;
    const mode = { value: 'slow' };
    const baseOptions = {
        resolvePlay: async (vid) => {
            if (mode.value === 'missing') return { url: null, error: '片源暂时不可用', code: 'SOURCE_UNAVAILABLE' };
            if (mode.value === 'tool-missing') {
                return { url: upstream.url, contentKey: 'b'.repeat(32), codec: 'hevc', source: 'app', vid: String(vid), duration: 5 };
            }
            return { url: 'https://example.invalid/slow.mp4', contentKey: 'c'.repeat(32), codec: 'hevc', source: 'app', vid: String(vid), duration: 5 };
        },
        requestOptions: () => ({ headers: {} }),
    };
    const streamOptions = {
        ...baseOptions,
        prepareDisk: ({ signal, emit }) => new Promise((resolve, reject) => {
            emit({ phase: 'downloading', percent: 10 });
            started?.();
            signal.addEventListener('abort', () => reject(new Error('已取消播放')), { once: true });
        }),
    };
    const payload = Buffer.alloc(4096, 9);
    const upstream = await startUpstream(payload);
    const missingTools = {
        tools: { ffmpeg: path.join(dataRoot, 'no-ffmpeg'), ffprobe: path.join(dataRoot, 'no-ffprobe'), librempeg: path.join(dataRoot, 'no-librempeg') },
        series: async () => { throw new Error('unused'); }, download: async () => {}, merge: async () => {}, verify: async () => ({}),
    };
    const { app, base } = await start(dataRoot, streamOptions);
    t.after(async () => {
        await app.close();
        upstream.server.close();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // release while the job is still preparing
    const pending = call(base, 'prepare-online-play', [{ vid: '8000000000000000001', seriesId: '8', vidIndex: 1, requestId: 'slow-1', quality: 'auto' }]);
    await new Promise(resolve => { started = resolve; });
    await call(base, 'release-online-play', [{ requestId: 'slow-1' }]);
    const cancelled = await pending;
    assert.equal(cancelled.success, false);
    assert.match(cancelled.error, /已取消播放/);
    assert.equal((await call(base, 'online-cache-status')).count, 0);

    // source resolution failure is returned as a soft error
    mode.value = 'missing';
    const missing = await call(base, 'prepare-online-play', [{ vid: '8000000000000000002', seriesId: '8', vidIndex: 1, requestId: 'miss-1', quality: 'auto' }]);
    assert.equal(missing.success, false);
    assert.match(missing.error, /片源暂时不可用/);

    // invalid quality and non-hongguo explicit quality are rejected before resolving
    const badQuality = await call(base, 'prepare-online-play', [{ vid: '8000000000000000002', quality: '4k' }]);
    assert.equal(badQuality.success, false);
    assert.match(badQuality.error, /清晰度/);
    const sourceQuality = await call(base, 'prepare-online-play', [{ vid: 'xifan:123', quality: '720p' }]);
    assert.equal(sourceQuality.success, false);
    assert.match(sourceQuality.error, /暂不支持指定在线播放清晰度/);

    // encrypted source with the default pipeline fails cleanly when the media tools are absent
    mode.value = 'tool-missing';
    const dataRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-stream-tool-'));
    const app2 = await startWithMedia(dataRoot2, baseOptions, missingTools);
    t.after(async () => {
        await app2.app.close();
        fs.rmSync(dataRoot2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const failed = await call(app2.base, 'prepare-online-play', [{ vid: '8000000000000000003', seriesId: '8', vidIndex: 1, requestId: 'tool-1', quality: 'auto' }]);
    assert.equal(failed.success, false);
    assert.match(failed.error, /媒体工具执行失败/);
});

function startWithMedia(dataRoot, streamOptions, media) {
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false, media, streamOptions });
    return new Promise(resolve => app.server.listen(0, '127.0.0.1', () => resolve({ app, base: `http://127.0.0.1:${app.server.address().port}` })));
}

test('playback positions: saved per series, survive restarts, syncOnly writes are ignored', async t => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-history-'));
    let { app, base } = await start(dataRoot, {});
    t.after(async () => {
        await app.close();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    assert.equal(await call(base, 'get-playback-position', ['7690406030894713881']), null);
    const saved = await call(base, 'save-playback-position', ['7690406030894713881', 2, 12.5, { duration: 100, ended: false }]);
    assert.equal(saved.success, true);
    const invalid = await call(base, 'save-playback-position', ['7690406030894713881', 0, -1, {}]);
    assert.equal(invalid.success, false);

    const position = await call(base, 'get-playback-position', ['7690406030894713881']);
    assert.equal(position.vid_index, 2);
    assert.equal(position.currentTime, 12.5);
    assert.equal(position.watched, true);

    // syncOnly reports must not touch the local position
    await call(base, 'save-playback-position', ['7690406030894713881', 5, 99, { syncId: 'abc', syncOnly: true }]);
    assert.equal((await call(base, 'get-playback-position', ['7690406030894713881'])).vid_index, 2);

    const progress = await call(base, 'get-series-progress');
    assert.equal(progress.success, true);
    assert.equal(progress.progress['7690406030894713881'].currentTime, 12.5);
    const warmed = await call(base, 'warm-series-progress', ['7690406030894713881']);
    assert.equal(warmed.progress.vid_index, 2);
    const history = await call(base, 'get-watch-history');
    assert.equal(history.success, true);
    assert.equal(history.results.length, 1);
    assert.equal(history.results[0].vid_index, 2);

    // restart keeps the position
    await app.close();
    ({ app, base } = await start(dataRoot, {}));
    const reloaded = await call(base, 'get-playback-position', ['7690406030894713881']);
    assert.equal(reloaded.vid_index, 2);
    assert.equal(reloaded.currentTime, 12.5);
});
