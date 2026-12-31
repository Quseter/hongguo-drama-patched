// Hongguo full: unified web shell server. Serves dist-react, the /api/rpc channel bridge and /api/files.
'use strict';
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSettings } = require('./settings.cjs');
const { createHandlers } = require('./handlers.cjs');
const { Storage, safeError } = require('./storage.cjs');
const { Library } = require('./library.cjs');
const { Queue } = require('./queue.cjs');
const { Streams } = require('./stream.cjs');
const { createHistory } = require('./history.cjs');
const { createAccount } = require('./account.cjs');
const { createLogger, installConsoleTee } = require('./logger.cjs');
const search = require('./search.cjs').search;
const defaultMedia = require('./media.cjs');
const version = require('../package.json').version;

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
};

function sendJson(response, status, value, extraHeaders = null) {
    if (response.headersSent) return;
    const raw = JSON.stringify(value);
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(extraHeaders || {}) };
    // Task listings for large libraries are tens of MB of very repetitive JSON. gzip (fast level)
    // cuts them by roughly 10x, which keeps 下载管理 / 已下载分集 responsive over Wi-Fi and mobile.
    const accept = String(response.req?.headers?.['accept-encoding'] || '');
    if (!headers['Content-Encoding'] && raw.length >= 2048 && /\bgzip\b/i.test(accept)) {
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        response.writeHead(status, headers);
        response.end(zlib.gzipSync(raw, { level: 1 }));
        return;
    }
    response.writeHead(status, headers);
    response.end(raw);
}

// 256 KB is plenty for settings/control calls, but download submissions carry the per-episode
// descriptors for up to 1000 episodes (title, cover, status, fileUrl, ...) and screenshots send
// base64 PNG data, so RPC needs a larger allowance. A malformed or abusive body is still rejected
// with 413 instead of being buffered without bound.
const RPC_BODY_LIMIT = 16 * 1024 * 1024;

async function readJson(request, limit = 256 * 1024) {
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
        throw Object.assign(new Error('请求必须使用 application/json'), { status: 415 });
    }
    let bytes = 0;
    let overflow = false;
    const chunks = [];
    for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > limit) {
            // Keep draining (discarding) instead of aborting mid-body: an unread request body
            // leaves the keep-alive socket half-consumed and the 413 never reaches the client.
            overflow = true;
            chunks.length = 0;
            if (bytes > limit * 2 + 1024 * 1024) { request.destroy(); break; }
            continue;
        }
        chunks.push(chunk);
    }
    if (overflow) throw Object.assign(new Error('请求过大'), { status: 413, closeConnection: true });
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
        throw Object.assign(new Error('JSON 格式无效'), { status: 400 });
    }
}

// Browsers send Origin on every POST. Compare it with the Host the request arrived on, but tolerate the
// rewrites done by NAS reverse proxies / remote-access gateways (极空间远程访问、内网穿透、HTTPS 反代):
//  - X-Forwarded-Host / X-Original-Host may carry the public host the browser sees;
//  - port or scheme may differ between browser origin and upstream Host;
//  - requests that clearly came through a proxy (X-Forwarded-For / X-Real-IP / Via) are trusted,
//    because browsers cannot set those headers from cross-site JavaScript.
function stripHost(value) {
    return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
}

function sameOriginRequest(request, origin) {
    if (!['http:', 'https:'].includes(origin.protocol)) return false;
    const originHost = String(origin.host || '').toLowerCase();
    const originName = stripHost(originHost);
    const headers = request.headers || {};
    const candidates = [];
    for (const header of ['host', 'x-forwarded-host', 'x-original-host']) {
        const raw = headers[header];
        if (!raw) continue;
        for (const part of String(raw).split(',')) if (part.trim()) candidates.push(part.trim().toLowerCase());
    }
    for (const candidate of candidates) {
        if (candidate === originHost) return true;
        if (stripHost(candidate) === originName) return true;
    }
    return Boolean(headers['x-forwarded-host'] || headers['x-original-host'] || headers['x-real-ip'] || headers['x-forwarded-for'] || headers.via);
}

function createApp({
    token, dataRoot, downloadRoot, webRoot = path.join(__dirname, '..', 'dist-react'),
    autoStart = true, pollMs = 0, media = defaultMedia, role = 'all', streamOptions = null, accountOptions = null, allowNoAuth = false, nfoService = null,
}) {
    // The access token is optional: omit HONGGUO_TOKEN (or set HONGGUO_NO_AUTH=1) to run without a login gate
    // on a trusted LAN. File/stream URLs are still HMAC-signed with a fixed internal key.
    const authDisabled = allowNoAuth || token === undefined || token === null || token === '';
    if (!authDisabled && (typeof token !== 'string' || token.length < 32 || token.length > 256 || /\s/.test(token))) {
        throw new Error('HONGGUO_TOKEN 需为 32 至 256 字符且不含空白；留空或设置 HONGGUO_NO_AUTH=1 可关闭访问令牌');
    }
    // Danmaku requests reuse one anonymous device identity per data dir (upstream assigns shards by it).
    try { require('../core/native/danmaku').setDeviceIdentityFile(path.join(dataRoot, 'danmaku-client.json')); } catch { /* optional until first danmaku call */ }
    const digest = authDisabled ? null : crypto.createHash('sha256').update(`Bearer ${token}`).digest();
    const tokenDigest = authDisabled
        ? crypto.createHash('sha256').update('hongguo-full:no-auth').digest()
        : crypto.createHash('sha256').update(token).digest();
    const authorized = request => authDisabled || crypto.timingSafeEqual(digest, crypto.createHash('sha256').update(String(request.headers.authorization || '')).digest());
    const authorizedQuery = url => {
        if (authDisabled) return true;
        const value = url.searchParams.get('token');
        if (!value) return false;
        return crypto.timingSafeEqual(tokenDigest, crypto.createHash('sha256').update(value).digest());
    };

    const settings = createSettings({ dataRoot, downloadRoot });
    const store = new Storage(dataRoot, downloadRoot);
    // Stage-2 library: folder-backed index of downloaded episodes (library.db). Finished download rows
    // are migrated out of the task queue once, and merge tasks are rewired to library sources.
    const library = new Library({ dataRoot, root: downloadRoot });
    store.library = library;
    try {
        const migrated = library.migrateFromTasks(store);
        if (migrated.migrated) console.log(`[library] 已把 ${migrated.migrated} 条已完成下载记录迁入已下载书库`);
    } catch (error) {
        console.warn(`[library] 已下载书库迁移失败：${error?.message || error}`);
    }
    const history = createHistory({ dataRoot });
    const signFile = taskId => crypto.createHmac('sha256', tokenDigest).update(`file:${taskId}`).digest('hex').slice(0, 40);
    const fileUrl = taskId => `/api/files/${taskId}?sig=${signFile(taskId)}`;
    const signatureValid = (taskId, signature) => {
        const expected = Buffer.from(signFile(taskId));
        const given = Buffer.from(String(signature || ''));
        return given.length === expected.length && crypto.timingSafeEqual(expected, given);
    };
    const signStream = streamId => crypto.createHmac('sha256', tokenDigest).update(`stream:${streamId}`).digest('hex').slice(0, 40);
    const signatureValidStream = (streamId, signature) => {
        const expected = Buffer.from(signStream(streamId));
        const given = Buffer.from(String(signature || ''));
        return given.length === expected.length && crypto.timingSafeEqual(expected, given);
    };
    const streamUrl = streamId => `/api/stream/${streamId}?sig=${signStream(streamId)}`;

    const clients = new Set();
    let stopped = false;

    function broadcast(event, data) {
        if (!clients.size) return;
        const payload = `data: ${JSON.stringify({ event, data })}\n\n`;
        for (const client of clients) {
            try { client.write(payload); } catch { clients.delete(client); }
        }
    }

    const queue = new Queue({
        store, library, media, settings, broadcast,
        // The api role is the single-container default and also consumes downloads/merges; only worker-role
        // processes defer to polling and never host HTTP.
        fileUrl, autoStart: autoStart && role !== 'worker', pollMs: role === 'worker' ? pollMs : 0, artifacts: nfoService,
    });
    const streams = new Streams({ settings, broadcast, media, streamUrl, dataRoot, ...(streamOptions || {}) });
    // The account session lives in DATA_DIR and is only referenced by the API process (workers only download/merge).
    const account = role === 'worker' ? null : createAccount({
        dataRoot, broadcast, history,
        seriesDetail: async seriesId => queue.seriesEpisodes(seriesId),
        ...(accountOptions || {}),
    });
    const handlers = createHandlers({ settings, search, media, dataRoot, downloadRoot, version, queue, fileUrl, streams, history, account, broadcast });

    function serveStatic(request, response, pathname) {
        if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { success: false, error: '方法不允许' });
        let relative;
        try { relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); } catch { return sendJson(response, 400, { success: false, error: '路径无效' }); }
        const target = path.resolve(webRoot, `.${relative}`);
        if (!target.startsWith(path.resolve(webRoot) + path.sep) && target !== path.join(path.resolve(webRoot), 'index.html')) {
            return sendJson(response, 404, { success: false, error: '页面不存在' });
        }
        let file = target;
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
            file = path.join(webRoot, 'index.html');
            if (!fs.existsSync(file)) return sendJson(response, 404, { success: false, error: '前端尚未构建，请先运行 npm run build:web' });
        }
        response.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('Cache-Control', path.basename(file) === 'index.html' ? 'no-store' : 'public, max-age=3600');
        response.writeHead(200);
        if (request.method === 'HEAD') return response.end();
        fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
    }

    function serveArtifact(request, response, taskId) {
        let file = null;
        let task = null;
        try { task = store.get(taskId); } catch {}
        if (task) {
            if (task.status !== 'completed') return sendJson(response, 409, { success: false, error: '文件尚未完成' });
            try { file = store.artifact(task).file; } catch (error) { return sendJson(response, 409, { success: false, error: safeError(error) }); }
        } else {
            // Finished downloads live in the library (folder-backed index), not in the task queue.
            const entry = library.get(taskId);
            if (!entry) return sendJson(response, 404, { success: false, error: '任务不存在' });
            file = path.join(store.root, entry.path);
        }
        let stat;
        try { stat = fs.lstatSync(file); } catch { return sendJson(response, 409, { success: false, error: '文件不可用' }); }
        let start = 0, end = stat.size - 1, status = 200;
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range || '').trim());
        if (range) {
            const [, rawStart, rawEnd] = range;
            if (rawStart === '' && rawEnd === '') {
                response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
                return response.end();
            }
            if (rawStart === '') start = Math.max(0, stat.size - Number(rawEnd));
            else start = Number(rawStart);
            if (rawEnd !== '' && rawStart !== '') end = Math.min(stat.size - 1, Number(rawEnd));
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
                response.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
                return response.end();
            }
            status = 206;
        }
        const headers = {
            'Content-Type': 'video/mp4',
            'Content-Length': end - start + 1,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `inline; filename="${taskId}.mp4"`,
            ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}),
        };
        response.writeHead(status, headers);
        if (request.method === 'HEAD') return response.end();
        const stream = fs.createReadStream(file, { start, end, autoClose: true });
        response.once('close', () => stream.destroy());
        stream.on('error', () => response.destroy());
        stream.pipe(response);
    }

    const server = http.createServer(async (request, response) => {
        try {
            const url = new URL(request.url, 'http://localhost');
            const route = url.pathname;
            if (request.method === 'GET' && route === '/health') return sendJson(response, stopped ? 503 : 200, { status: stopped ? 'stopping' : 'ok', version, role });
            if (request.method === 'GET' && route === '/api/auth') {
                // Public probe so the browser shell knows whether to show the token gate.
                return sendJson(response, 200, { success: true, required: !authDisabled });
            }
            if (request.method === 'GET' && route === '/api/events') {
                if (!authorizedQuery(url) && !authorized(request)) return sendJson(response, 401, { success: false, error: '访问令牌无效' });
                response.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-store',
                    Connection: 'keep-alive',
                    'X-Accel-Buffering': 'no',
                });
                response.write(': connected\n\n');
                clients.add(response);
                const timer = setInterval(() => { try { response.write(': ping\n\n'); } catch {} }, 15000);
                if (timer.unref) timer.unref();
                request.on('close', () => { clearInterval(timer); clients.delete(response); });
                return;
            }
            const streamRoute = /^\/api\/stream\/([a-f0-9-]{36})$/.exec(route);
            if (streamRoute && ['GET', 'HEAD'].includes(request.method)) {
                if (!signatureValidStream(streamRoute[1], url.searchParams.get('sig')) && !authorized(request)) {
                    return sendJson(response, 401, { success: false, error: '播放地址无效或已过期' });
                }
                if (stopped) return sendJson(response, 503, { success: false, error: '服务正在停止' });
                return streams.serve(request, response, streamRoute[1]);
            }
            const fileRoute = /^\/api\/files\/([a-f0-9-]{36})$/.exec(route);
            if (fileRoute && ['GET', 'HEAD'].includes(request.method)) {
                if (!signatureValid(fileRoute[1], url.searchParams.get('sig')) && !authorized(request)) {
                    return sendJson(response, 401, { success: false, error: '文件地址无效或已过期' });
                }
                return serveArtifact(request, response, fileRoute[1]);
            }
            if (!route.startsWith('/api/')) return serveStatic(request, response, route);
            if (!authorized(request)) return sendJson(response, 401, { success: false, error: '访问令牌无效' });
            if (stopped) return sendJson(response, 503, { success: false, error: '服务正在停止' });
            if (request.headers.origin) {
                let origin;
                try { origin = new URL(request.headers.origin); } catch {
                    console.warn(`[origin] rejected invalid Origin=${request.headers.origin} Host=${request.headers.host || ''}`);
                    return sendJson(response, 403, { success: false, error: '来源无效' });
                }
                if (!sameOriginRequest(request, origin)) {
                    console.warn(`[origin] rejected Origin=${request.headers.origin} Host=${request.headers.host || ''} X-Forwarded-Host=${request.headers['x-forwarded-host'] || ''}`);
                    return sendJson(response, 403, { success: false, error: '只允许同源请求' });
                }
            }
            const rpc = /^\/api\/rpc\/([a-z0-9-]{1,64})$/.exec(route);
            if (rpc && request.method === 'POST') {
                const body = await readJson(request, RPC_BODY_LIMIT);
                const args = Array.isArray(body?.args) ? body.args : [];
                const handler = handlers[rpc[1]];
                if (!handler) {
                    // Unknown channels degrade to a structured failure instead of null: callers read `result.success`,
                    // so returning null used to crash the UI with "Cannot read properties of null (reading 'success')".
                    return sendJson(response, 200, {
                        success: true,
                        result: { success: false, unsupported: true, error: '该功能在 Web 版暂不可用' },
                        handled: false,
                    });
                }
                try {
                    const result = await handler(...args);
                    return sendJson(response, 200, { success: true, result, handled: true });
                } catch (error) {
                    const message = String(error?.message || error || '处理失败');
                    console.warn(`[rpc] ${rpc[1]} failed: ${message}`);
                    return sendJson(response, 200, { success: false, error: message });
                }
            }
            return sendJson(response, 404, { success: false, error: '接口不存在' });
        } catch (error) {
            if (error?.closeConnection) {
                sendJson(response, error.status || 500, { success: false, error: String(error?.message || error || '服务错误') }, { Connection: 'close' });
                return;
            }
            return sendJson(response, error.status || 500, { success: false, error: String(error?.message || error || '服务错误') });
        }
    });
    server.requestTimeout = 120000;
    server.headersTimeout = 20000;

    queue.start();
    if (nfoService) queue.scheduleExistingArtifacts();

    async function close() {
        if (stopped) return;
        stopped = true;
        await queue.close();
        await streams.close();
        for (const client of clients) { try { client.end(); } catch {} }
        clients.clear();
        await new Promise(resolve => (server.listening ? server.close(resolve) : resolve()));
        server.closeIdleConnections?.();
        library.close();
        store.close();
    }

    return {
        server, settings, handlers, broadcast, close, queue, store, library, streams, history, account,
        start: () => server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1'),
    };
}

if (require.main === module) {
    const dataRoot = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    const downloadRoot = process.env.DOWNLOAD_DIR || path.join(__dirname, '..', 'downloads');
    const logger = installConsoleTee(createLogger(dataRoot));
    process.on('uncaughtException', error => {
        console.error('未捕获异常：', error);
        process.exit(1);
    });
    process.on('unhandledRejection', reason => {
        console.error('未处理的 Promise 拒绝：', reason?.stack || reason);
    });
    try {
        const role = process.env.HONGGUO_ROLE || 'all';
        if (!['all', 'api', 'worker'].includes(role)) throw new Error('HONGGUO_ROLE 仅支持 all、api 或 worker');
        const noAuthFlag = String(process.env.HONGGUO_NO_AUTH || '').toLowerCase();
        const nfoService = role === 'worker' || String(process.env.HONGGUO_NFO || '').toLowerCase() === '0'
            ? null : require('./artifacts.cjs').createArtifactsService();
        const app = createApp({
            token: process.env.HONGGUO_TOKEN,
            dataRoot,
            downloadRoot,
            role,
            pollMs: role === 'worker' ? 3000 : 0,
            allowNoAuth: ['1', 'true', 'yes'].includes(noAuthFlag),
            nfoService,
        });
        console.log(`日志文件：${logger.file}`);
        const shutdown = () => { app.close().then(() => process.exit(0), () => process.exit(1)); };
        if (role === 'worker') {
            console.log('Hongguo worker started');
            for (const event of ['SIGTERM', 'SIGINT']) process.once(event, shutdown);
        } else {
            const port = Number(process.env.PORT || 3000);
            if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效');
            const host = process.env.HOST || '127.0.0.1';
            app.server.listen(port, host, () => console.log(`Hongguo Full web shell listening on http://${host}:${port} (role: ${role}, auth: ${String(process.env.HONGGUO_TOKEN || '').trim() ? 'token' : 'disabled'})`));
            app.server.on('error', error => { console.error(`服务启动失败：${error.code || error.message}`); process.exit(1); });
            for (const event of ['SIGTERM', 'SIGINT']) process.once(event, shutdown);
        }
    } catch (error) {
        console.error(safeError(error));
        process.exitCode = 1;
    }
}

module.exports = { createApp };
