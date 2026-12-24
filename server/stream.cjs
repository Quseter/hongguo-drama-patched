// Web-shell online playback: turns a resolved play source into something a browser <video> can use.
//  - direct sources (plain H.264/H.265 MP4, no content key) are proxied with Range passthrough;
//  - encrypted, ByteVC2 or HLS sources are prepared into a cached local MP4 first, reusing the same
//    decryption/conversion helpers as the download pipeline, and served with Range from disk.
// Progress is pushed through `broadcast` as `online-play-progress`, mirroring the desktop channel.
'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const axios = require('axios');
const hongguo = require('../core/native/hongguo');
const { webMediaRequestOptions } = require('../core/native/web-media-guard');
const { convertBytevc2 } = require('../core/native/bytevc2');
const { remuxHls } = require('../core/native/hls-media');
const { localMediaEnv } = require('../core/native/child-env');
const { DOWNLOAD_QUALITY_OPTIONS } = require('../core/native/download-quality');
const { fail, safeError } = require('./storage.cjs');

const REMUX_FORMATS = new Set(['hls', 'webm', 'mov', 'flv', 'ts', 'mkv']);
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 250;
const DEFAULT_CACHE_MB = 1024;
const MIN_CACHE_MB = 32;

function sendJson(response, status, value) {
    if (response.headersSent) return;
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value));
}

function isHlsUrl(url) {
    try { return /\.m3u8?$/i.test(new URL(url).pathname); } catch { return false; }
}

function isDirectSource(codec, info) {
    return !info.spadeA && !info.contentKey && codec !== 'bytevc2'
        && !REMUX_FORMATS.has(String(info.format || '').toLowerCase()) && !isHlsUrl(info.url);
}

function runTool(executable, args, signal, timeout = 180000) {
    return new Promise((resolve, reject) => execFile(executable, args, {
        signal, timeout, maxBuffer: 4 * 1024 * 1024, env: localMediaEnv(),
    }, (error, stdout, stderr) => {
        if (error) reject(fail(`媒体工具执行失败（${typeof error.code === 'number' ? error.code : error.code || '未知'}）`));
        else resolve({ stdout, stderr });
    }));
}

/** Default request options: the same media guard the desktop client applies before touching a CDN. */
function guardedRequestOptions(info) {
    const url = new URL(info.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('无效播放地址');
    const web = info.source === 'web';
    const safe = info.source === 'dramabox'
        ? require('../core/native/dramabox').mediaRequestOptions(url.href)
        : { ...webMediaRequestOptions(url.href), ...(String(info.vid || '').startsWith('custom:') ? { proxy: false } : {}) };
    return {
        ...safe,
        headers: {
            'User-Agent': info.userAgent || (web ? hongguo.WEB_UA : hongguo.UA),
            'Accept-Encoding': 'identity',
            ...((info.referer || web) ? { Referer: info.referer || hongguo.WEB_REFERER } : {}),
        },
    };
}

function serveFileRange(request, response, file, contentType = 'video/mp4') {
    let stat;
    try { stat = fs.lstatSync(file); } catch { return sendJson(response, 409, { success: false, error: '文件不可用' }); }
    if (!stat.isFile() || stat.size <= 0) return sendJson(response, 409, { success: false, error: '文件不可用' });
    const size = stat.size;
    let start = 0, end = size - 1, status = 200;
    const header = String(request.headers.range || '').trim();
    if (header) {
        const range = /^bytes=(\d*)-(\d*)$/.exec(header);
        if (!range || (range[1] === '' && range[2] === '')) {
            response.writeHead(416, { 'Content-Range': `bytes */${size}` });
            return response.end();
        }
        if (range[1] === '') start = Math.max(0, size - Number(range[2]));
        else start = Number(range[1]);
        if (range[1] !== '' && range[2] !== '') end = Math.min(size - 1, Number(range[2]));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
            response.writeHead(416, { 'Content-Range': `bytes */${size}` });
            return response.end();
        }
        status = 206;
    }
    response.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (request.method === 'HEAD') return response.end();
    const stream = fs.createReadStream(file, { start, end });
    response.once('close', () => stream.destroy());
    stream.on('error', () => response.destroy());
    stream.pipe(response);
}

class Streams {
    constructor({
        settings, broadcast = () => {}, media = {}, streamUrl = id => `/api/stream/${id}`,
        dataRoot, dir = null, maxCacheBytes = null, resolvePlay = null,
        requestOptions = null, prepareDisk = null,
    }) {
        this.settings = settings;
        this.broadcast = (event, data) => { try { broadcast(event, data); } catch {} };
        this.media = media || {};
        this.streamUrl = streamUrl;
        this.dir = path.resolve(dir || process.env.STREAM_DIR || path.join(dataRoot || path.join(__dirname, '..', 'data'), 'stream-cache'));
        const rawMb = maxCacheBytes != null ? Number(maxCacheBytes) / 1024 ** 2 : Number(process.env.HONGGUO_STREAM_CACHE_MB || DEFAULT_CACHE_MB);
        const mb = Number.isFinite(rawMb) ? Math.max(MIN_CACHE_MB, rawMb) : DEFAULT_CACHE_MB;
        this.maxCacheBytes = Math.floor(mb * 1024 ** 2);
        this.resolvePlay = resolvePlay || ((vid, sid, options) => hongguo.fetchPlayUrlSingle(vid, sid, options));
        this.requestOptions = requestOptions || guardedRequestOptions;
        this.prepareDisk = prepareDisk || this.defaultPrepareDisk.bind(this);
        this.sessions = new Map();
        this.cache = new Map();
        this.jobs = new Map();
        this.usedBytes = 0;
        this.stopped = false;
        // Cache files from a previous run are unreachable (sessions live in memory), so start clean.
        fs.rmSync(this.dir, { recursive: true, force: true });
        fs.mkdirSync(this.dir, { recursive: true });
    }

    quality(value, vid) {
        const quality = value == null || value === '' ? 'auto' : String(value);
        if (!DOWNLOAD_QUALITY_OPTIONS.includes(quality)) throw new Error('在线播放清晰度无效，请选择自动、1080p、720p、540p 或 360p');
        if (quality !== 'auto' && /^(xifan|hema|reelshort|dramabox|custom):/.test(String(vid))) throw new Error('此来源暂不支持指定在线播放清晰度，请选择自动');
        return quality;
    }

    cacheKey(vid, quality, preferH264) {
        return `${vid}|${quality}|${preferH264 ? 'h264' : 'auto'}`;
    }

    emitTo(session, payload) {
        this.broadcast('online-play-progress', {
            vid: session.vid, seriesId: session.seriesId, vidIndex: session.vidIndex, requestId: session.requestId,
            received: 0, total: 0, percent: 0, phase: 'downloading', ...payload,
        });
    }

    async prepare(payload = {}) {
        const {
            vid, seriesId = '', vidIndex = 0, requestId = '', force = false,
            allowLowerQuality = false, preferH264 = false, contentType = '', prefetch = false, quality: rawQuality,
        } = payload || {};
        if (!vid) return { success: false, error: '缺少 vid' };
        let quality;
        try { quality = this.quality(rawQuality, vid); } catch (error) { return { success: false, error: safeError(error) }; }
        const sourceVid = String(vid);
        const key = this.cacheKey(sourceVid, quality, preferH264 === true);
        const streamId = crypto.randomUUID();
        const session = {
            id: streamId, vid: sourceVid, seriesId: String(seriesId || ''), vidIndex: Number(vidIndex) || 0,
            requestId: String(requestId || ''), key, prefetch: prefetch === true, entry: null, job: null,
        };
        this.sessions.set(streamId, session);
        try {
            let entry = force ? null : this.cache.get(key) || null;
            let wasCached = false;
            if (entry) {
                if (entry.mode === 'disk' && !(fs.existsSync(entry.file) && fs.statSync(entry.file).size === entry.size)) {
                    this.dropCache(key);
                    entry = null;
                } else {
                    wasCached = true;
                }
            }
            if (!entry) {
                entry = await this.joinJob(key, sourceVid, quality, payload, session);
                if (!this.sessions.has(streamId)) throw new Error('已取消播放');
            }
            session.entry = entry;
            entry.lastUsed = Date.now();
            return {
                success: true,
                url: this.streamUrl(streamId),
                streamId,
                size: entry.size || 0,
                cached: wasCached,
                streaming: entry.mode === 'remote',
                codec: entry.codec || '',
                playSource: entry.playSource || '',
                extension: entry.extension || 'mp4',
            };
        } catch (error) {
            this.sessions.delete(streamId);
            return { success: false, error: safeError(error), ...(error?.code ? { code: error.code } : {}) };
        }
    }

    joinJob(key, vid, quality, payload, session) {
        const cached = !payload.force && this.cache.get(key);
        if (cached) return Promise.resolve(cached);
        let job = this.jobs.get(key);
        if (!job || (payload.force === true && !job.force)) {
            const controller = new AbortController();
            job = { key, force: payload.force === true, controller, subscribers: new Set(), progress: null };
            job.promise = (async () => {
                const entry = await this.build(key, vid, quality, payload, job);
                entry.key = key;
                entry.vid = String(vid);
                entry.lastUsed = Date.now();
                if (!controller.signal.aborted && !this.stopped) this.putCache(key, entry);
                return entry;
            })().finally(() => {
                if (this.jobs.get(key) === job) this.jobs.delete(key);
            });
            // The job may be cancelled from release(); avoid unhandled rejection when nobody is waiting anymore.
            job.promise.catch(() => {});
            this.jobs.set(key, job);
        }
        job.subscribers.add(session);
        session.job = job;
        if (job.progress) this.emitTo(session, job.progress);
        return job.promise.finally(() => {
            job.subscribers.delete(session);
            if (session.job === job) session.job = null;
            if (!job.subscribers.size && !job.controller.signal.aborted) job.controller.abort();
        });
    }

    async build(key, vid, quality, payload, job) {
        const signal = job.controller.signal;
        const emit = data => {
            job.progress = data;
            for (const s of job.subscribers) this.emitTo(s, data);
        };
        emit({ percent: 0, phase: 'preparing', received: 0, total: 0 });
        const seriesId = payload.seriesId != null ? String(payload.seriesId) : '';
        const info = await this.resolvePlay(String(vid), seriesId, {
            quality,
            contentType: payload.contentType || '',
            allowLowerQuality: payload.allowLowerQuality === true,
            preferH264: payload.preferH264 === true,
            force: job.force === true,
            sdkPriority: true,
            signal,
        });
        if (signal.aborted) throw new Error('已取消播放');
        if (!info?.url || info.locked || (info.vid && String(info.vid) !== String(vid))) {
            throw Object.assign(fail(info?.error || '未取得完整可用片源'), { code: info?.code });
        }
        const codec = String(info.codec || '').toLowerCase();
        const base = {
            vid: String(vid), seriesId, vidIndex: Number(payload.vidIndex) || 0,
            playSource: String(info.source || ''), codec: codec === 'bytevc2' ? 'h264' : codec,
        };
        if (isDirectSource(codec, info)) {
            emit({ percent: 100, phase: 'ready', received: 0, total: 0 });
            return { ...base, mode: 'remote', info: { ...info, vid: String(info.vid || vid), codec }, extension: 'mp4', contentType: 'video/mp4', size: Number(info.size) || 0 };
        }
        return this.buildLocal(base, info, codec, job, emit, signal);
    }

    async buildLocal(base, info, codec, job, emit, signal) {
        const workDir = await fsp.mkdtemp(path.join(this.dir, 'job-'));
        const entry = { ...base, mode: 'disk', file: path.join(workDir, 'video.mp4'), workDir, extension: 'mp4', contentType: 'video/mp4', size: 0 };
        try {
            await this.prepareDisk({ info, codec, entry, workDir, output: entry.file, signal, emit, vid: base.vid });
            if (signal.aborted) throw new Error('已取消播放');
            let stat;
            try { stat = await fsp.stat(entry.file); } catch { stat = null; }
            if (!stat || stat.size <= 0) throw new Error('视频文件准备失败');
            entry.size = stat.size;
            emit({ percent: 100, phase: 'ready', received: stat.size, total: stat.size });
            return entry;
        } catch (error) {
            await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
            throw error;
        }
    }

    toolPaths() {
        const tools = this.media?.tools || {};
        return {
            ffmpeg: tools.ffmpeg || process.env.FFMPEG_PATH || '/usr/local/bin/ffmpeg',
            librempeg: tools.librempeg || process.env.LIBREMPEG_PATH || '/usr/local/bin/librempeg',
        };
    }

    async downloadToFile(info, dest, signal, onProgress) {
        const url = new URL(info.url);
        const base = this.requestOptions(info);
        let response;
        try {
            response = await axios({
                method: 'GET', url: url.href, responseType: 'stream', timeout: 60000, ...base, signal,
                headers: { ...(base.headers || {}) },
            });
        } catch (error) {
            error?.response?.data?.destroy?.();
            throw new Error(`片源请求失败（HTTP ${error?.response?.status || '网络错误'}）`);
        }
        try {
            const size = Number(response.headers['content-length']) || 0;
            const type = String(response.headers['content-type'] || '');
            if (response.status !== 200 || /text\/|json/i.test(type) || size > MAX_BYTES) throw new Error('片源响应不是完整视频或超过大小上限');
            let received = 0, last = 0;
            const meter = new Transform({
                transform(chunk, _encoding, callback) {
                    received += chunk.length;
                    if (received > MAX_BYTES) return callback(new Error('视频超过大小上限'));
                    const now = Date.now();
                    if (now - last >= PROGRESS_INTERVAL_MS) { last = now; onProgress?.(received, size); }
                    callback(null, chunk);
                },
            });
            await pipeline(response.data, meter, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal });
            if (!received || (size > 0 && received !== size)) throw new Error('视频传输不完整');
            return received;
        } catch (error) {
            response.data?.destroy?.();
            throw error;
        }
    }

    /** Default local preparation: download → decrypt / convert ByteVC2 / remux HLS into a plain H.264 MP4. */
    async defaultPrepareDisk({ info, codec, workDir, output, signal, emit }) {
        const { ffmpeg, librempeg } = this.toolPaths();
        const key = info.contentKey || (info.spadeA ? hongguo.deriveKey(info.spadeA)?.toString('hex') : null);
        if ((info.spadeA && !key) || (key && !/^[a-f\d]{32}$/i.test(key))) throw new Error('解密信息无效');
        const format = String(info.format || '').toLowerCase();
        emit({ percent: 0, phase: 'downloading', received: 0, total: 0 });
        if (REMUX_FORMATS.has(format) || isHlsUrl(info.url)) {
            const base = this.requestOptions(info);
            await remuxHls({
                url: info.url, output, ffmpeg, signal, headers: base.headers || {}, useProxy: base.proxy !== false,
                onProgress: received => emit({ percent: 50, phase: 'remuxing', received, total: 0 }),
            });
            return;
        }
        const input = path.join(workDir, 'input.mp4');
        await this.downloadToFile(info, input, signal, (received, total) => {
            const percent = total ? Math.floor(received / total * 70) : 0;
            emit({ phase: 'downloading', received, total, percent });
        });
        if (signal.aborted) throw new Error('已取消播放');
        if (codec === 'bytevc2') {
            let duration = Number(info.duration) || 0;
            if (!(duration > 0) && typeof this.media?.probe === 'function') {
                try {
                    const meta = await this.media.probe(null, input, null, signal);
                    duration = Number(meta?.duration) || 0;
                } catch { /* fall through to the explicit error below */ }
            }
            if (!(duration > 0)) throw new Error('ByteVC2 片源缺少时长信息，无法转码');
            await convertBytevc2({
                executable: librempeg, input, output, contentKey: key, duration, signal, maxBytes: MAX_BYTES,
                onPhase: phase => emit({ phase: phase === 'queued' ? 'queued' : 'transcoding', percent: 72, received: 0, total: 0 }),
                onProgress: seconds => emit({ phase: 'transcoding', percent: 72 + Math.floor(Math.min(1, seconds / duration) * 27), received: 0, total: 0 }),
            });
        } else if (key) {
            emit({ phase: 'decrypting', percent: 74, received: 0, total: 0 });
            await runTool(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-protocol_whitelist', 'file,pipe',
                '-decryption_key', key, '-i', input, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy',
                '-movflags', '+faststart', '-f', 'mp4', output], signal, 180000);
        } else {
            throw new Error('片源需要本地准备但缺少可用的转换方式');
        }
        await fsp.rm(input, { force: true }).catch(() => {});
    }

    async requestRemote(info, { range, method = 'GET', signal } = {}) {
        const url = new URL(info.url);
        const base = this.requestOptions(info);
        const config = {
            method, url: url.href, responseType: 'stream', timeout: 60000, ...base,
            headers: { ...(base.headers || {}), ...(range ? { Range: range } : {}) },
            validateStatus: status => [200, 206, 416].includes(status),
            signal,
        };
        try {
            return await axios(config);
        } catch (error) {
            error?.response?.data?.destroy?.();
            if (signal?.aborted) throw error;
            const text = base.headers || {};
            if (error?.response?.status === 403 && (info.source === 'app' || info.source === 'api' || !info.source)) {
                const headers = { ...config.headers };
                if (text.Referer) delete headers.Referer;
                else headers.Referer = hongguo.VIDEO_REFERER;
                try { return await axios({ ...config, headers }); }
                catch (retryError) { retryError?.response?.data?.destroy?.(); throw retryError; }
            }
            throw error;
        }
    }

    async serveRemote(request, response, session, entry) {
        let upstream;
        try {
            upstream = await this.requestRemote(entry.info, { range: request.headers.range, method: request.method });
        } catch (error) {
            return sendJson(response, 502, { success: false, error: `片源请求失败：${safeError(error)}` });
        }
        const status = upstream.status;
        const type = String(upstream.headers['content-type'] || '');
        const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
        for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            if (upstream.headers[name]) headers[name] = upstream.headers[name];
        }
        if (!headers['content-type']) headers['content-type'] = 'video/mp4';
        if (status !== 200 && status !== 206) {
            upstream.data?.destroy?.();
            response.writeHead(status === 416 ? 416 : 502, headers);
            return response.end();
        }
        if (/(?:text\/html|application\/json)/i.test(type)) {
            upstream.data?.destroy?.();
            return sendJson(response, 502, { success: false, error: '片源返回了错误页面，请重新获取片源' });
        }
        response.writeHead(status, headers);
        if (request.method === 'HEAD') { upstream.data?.destroy?.(); return response.end(); }
        const onClose = () => { if (!response.writableFinished) { try { upstream.data.destroy(); } catch {} } };
        response.once('close', onClose);
        upstream.data.on('error', () => response.destroy());
        upstream.data.pipe(response);
    }

    async serve(request, response, streamId) {
        if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { success: false, error: '方法不允许' });
        const session = this.sessions.get(streamId);
        if (!session) return sendJson(response, 404, { success: false, error: '播放会话不存在或已释放' });
        const entry = session.entry;
        if (!entry) return sendJson(response, 409, { success: false, error: '片源尚未准备完成' });
        entry.lastUsed = Date.now();
        if (entry.mode === 'disk') return serveFileRange(request, response, entry.file, entry.contentType || 'video/mp4');
        return this.serveRemote(request, response, session, entry);
    }

    promote(payload = {}) {
        for (const session of this.sessions.values()) {
            if (payload.requestId && session.requestId === payload.requestId && session.job?.progress) {
                this.emitTo(session, session.job.progress);
            }
        }
        return { success: true };
    }

    release(payload = {}) {
        for (const [id, session] of [...this.sessions]) {
            if ((payload.streamId && id === payload.streamId) || (payload.requestId && session.requestId && payload.requestId === session.requestId)) {
                this.sessions.delete(id);
                if (session.entry) session.entry.lastUsed = Date.now();
                if (session.job) {
                    const job = session.job;
                    job.subscribers.delete(session);
                    if (!job.subscribers.size && !job.controller.signal.aborted) job.controller.abort();
                }
            }
        }
        return { success: true };
    }

    putCache(key, entry) {
        const existing = this.cache.get(key);
        if (existing && existing !== entry) this.dropCache(key);
        this.cache.set(key, entry);
        if (entry.mode === 'disk' && entry.size) this.usedBytes += entry.size;
        this.trim();
    }

    dropCache(key) {
        const entry = this.cache.get(key);
        if (!entry) return;
        this.cache.delete(key);
        if (entry.mode === 'disk') {
            if (entry.size) this.usedBytes = Math.max(0, this.usedBytes - entry.size);
            const target = entry.workDir || (entry.file ? path.dirname(entry.file) : null);
            const root = path.resolve(this.dir);
            if (target && path.resolve(target).startsWith(root + path.sep)) {
                try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
            }
        }
    }

    trim() {
        if (this.usedBytes <= this.maxCacheBytes) return;
        const live = new Set([...this.sessions.values()].map(session => session.entry).filter(Boolean));
        const candidates = [...this.cache.entries()]
            .filter(([, entry]) => entry.mode === 'disk' && !live.has(entry))
            .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0));
        for (const [key] of candidates) {
            if (this.usedBytes <= this.maxCacheBytes) break;
            this.dropCache(key);
        }
    }

    cacheStatus() {
        const items = [...this.cache.values()].map(entry => ({
            vid: entry.vid || '', size: entry.size || 0, vidIndex: entry.vidIndex || 0, seriesId: entry.seriesId || '',
        }));
        return { success: true, count: items.length, bytes: this.usedBytes, items };
    }

    clear() {
        for (const job of this.jobs.values()) {
            try { job.controller.abort(); } catch {}
            job.subscribers.clear();
        }
        const live = new Set([...this.sessions.values()].map(session => session.entry).filter(Boolean));
        for (const [key, entry] of [...this.cache.entries()]) {
            if (!live.has(entry)) this.dropCache(key);
        }
        return { success: true };
    }

    async close() {
        if (this.stopped) return;
        this.stopped = true;
        for (const job of this.jobs.values()) {
            try { job.controller.abort(); } catch {}
            job.subscribers.clear();
        }
        this.sessions.clear();
        await Promise.race([
            Promise.allSettled([...this.jobs.values()].map(job => job.promise)),
            new Promise(resolve => { const timer = setTimeout(resolve, 2000); if (timer.unref) timer.unref(); }),
        ]);
        for (const key of [...this.cache.keys()]) this.dropCache(key);
        try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
    }
}

module.exports = { Streams, serveFileRange };
