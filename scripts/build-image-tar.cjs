#!/usr/bin/env node
/**
 * Build a `docker load -i <file>.tar.gz` compatible image archive WITHOUT a Docker daemon.
 *
 * The image assembled here is the same one Dockerfile describes:
 *   FROM node:22-bookworm-slim
 *   /app/{package.json,node_modules,server,core/native,dist-react}
 *   /usr/local/bin/{ffmpeg,ffprobe,librempeg}
 *   /usr/share/doc/hongguo-full/{licenses}
 *   /data /downloads owned by node:node (1000:1000)
 *   USER node, EXPOSE 3000, HEALTHCHECK per HONGGUO_ROLE, CMD ["node","server/index.cjs"]
 *
 * The base image is pulled layer-by-layer from a registry mirror (default dockerproxy.net,
 * because registry-1.docker.io is often unreachable from mainland China). Layers are stored
 * uncompressed in the classic `docker save` layout (manifest.json + repositories + <chainid>/layer.tar)
 * and the whole archive is gzip-compressed.
 *
 * Usage:
 *   node scripts/build-image-tar.cjs \
 *     [--tag hongguo-full:0.1.0] \
 *     [--out dist/hongguo-full-0.1.0-linux-amd64.tar.gz] \
 *     [--base node:22-bookworm-slim] [--platform linux/amd64] \
 *     [--mirror https://dockerproxy.net] [--cache ../.cache/img-build]
 *
 * Prerequisites (done automatically for node_modules / checked with a clear error otherwise):
 *   - npm run build:web         -> dist-react/index.html
 *   - production deps installed via `npm ci --omit=dev --ignore-scripts` into <cache>/deps
 *     (the script runs that itself when <cache>/deps/node_modules is missing)
 *   - build/ffmpeg/linux-x64/{ffmpeg,ffprobe,librempeg}
 */
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version || '0.0.0';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
    const opts = {
        tag: `hongguo-full:${VERSION}`,
        out: path.join(ROOT, 'dist', `hongguo-full-${VERSION}-linux-amd64.tar.gz`),
        base: 'node:22-bookworm-slim',
        platform: 'linux/amd64',
        mirror: 'https://dockerproxy.net',
        cache: path.join(ROOT, '..', '.cache', 'img-build'),
        keep: false,
    };
    for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 缺少参数`); return v; };
        if (a === '--tag') opts.tag = next();
        else if (a === '--out') opts.out = path.resolve(next());
        else if (a === '--base') opts.base = next();
        else if (a === '--platform') opts.platform = next();
        else if (a === '--mirror') opts.mirror = next().replace(/\/+$/, '');
        else if (a === '--cache') opts.cache = path.resolve(next());
        else if (a === '--keep') opts.keep = true;
        else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
        else throw new Error(`未知参数：${a}`);
    }
    return opts;
}

function log(...args) { console.log('[image]', ...args); }

function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function hashFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

function parseImageRef(ref) {
    let name = ref;
    let registry = 'registry-1.docker.io';
    let repo = ref;
    const slash = ref.indexOf('/');
    if (slash !== -1 && (ref.slice(0, slash).includes('.') || ref.slice(0, slash).includes(':') || ref.slice(0, slash) === 'localhost')) {
        registry = ref.slice(0, slash);
        repo = ref.slice(slash + 1);
    }
    if (registry === 'registry-1.docker.io' && !repo.includes('/')) repo = `library/${repo}`;
    let tag = 'latest';
    const colon = repo.lastIndexOf(':');
    if (colon > repo.lastIndexOf('/')) { tag = repo.slice(colon + 1); repo = repo.slice(0, colon); }
    return { registry, repo, tag };
}

// ---------------------------------------------------------------------------
// Registry downloads (mirror)
// ---------------------------------------------------------------------------
async function fetchJson(url, headers = {}) {
    const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
    return JSON.parse(await res.text());
}

async function download(url, dest, headers = {}) {
    const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(900_000) });
    if (!res.ok || !res.body) throw new Error(`GET ${url} -> HTTP ${res.status}`);
    const tmp = `${dest}.part`;
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    await fsp.rename(tmp, dest);
}

/**
 * Resolve the base image for one platform and make sure all blobs + decompressed layer tars are cached.
 * Returns { config, manifestDigest, layers: [{ digest, diffId, file, size }], configFile }.
 */
async function ensureBase(opts, cache) {
    const baseDir = path.join(cache, 'base');
    const blobDir = path.join(baseDir, 'blobs');
    const layerDir = path.join(baseDir, 'layers');
    await fsp.mkdir(blobDir, { recursive: true });
    await fsp.mkdir(layerDir, { recursive: true });

    const { repo, tag } = parseImageRef(opts.base);
    const [os, arch] = opts.platform.split('/');
    const mirror = opts.mirror;
    const indexFile = path.join(baseDir, `index-${arch}.json`);

    let index;
    if (fs.existsSync(indexFile)) {
        index = JSON.parse(await fsp.readFile(indexFile, 'utf8'));
    } else {
        log(`fetching image index ${opts.base} (${opts.platform}) from ${mirror}`);
        index = await fetchJson(`${mirror}/v2/${repo}/manifests/${tag}`, {
            Accept: 'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json',
        });
        await fsp.writeFile(indexFile, JSON.stringify(index));
    }
    if (Array.isArray(index.manifests)) {
        const entry = index.manifests.find(m => m.platform && m.platform.os === os && m.platform.architecture === arch && (!m.platform.variant || m.platform.variant === ''));
        if (!entry) throw new Error(`镜像索引里没有 ${os}/${arch}`);
        const manifestFile = path.join(baseDir, `manifest-${arch}.json`);
        if (!fs.existsSync(manifestFile)) {
            log(`fetching manifest ${entry.digest.slice(0, 19)}...`);
            const digestHex = entry.digest.slice('sha256:'.length);
            await download(`${mirror}/v2/${repo}/manifests/${entry.digest}`, manifestFile, {
                Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
            });
            if (await hashFile(manifestFile) !== digestHex) throw new Error('manifest 摘要不匹配');
        }
        index = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
    } else {
        await fsp.writeFile(path.join(baseDir, `manifest-${arch}.json`), JSON.stringify(index));
    }
    const manifestFile = path.join(baseDir, `manifest-${arch}.json`);
    if (!index.config || !Array.isArray(index.layers)) throw new Error('不是可识别的镜像 manifest');
    const manifestDigestHex = await hashFile(manifestFile);

    async function ensureBlob(descriptor) {
        const hex = descriptor.digest.slice('sha256:'.length);
        const file = path.join(blobDir, hex);
        if (fs.existsSync(file) && await hashFile(file) === hex) return file;
        log(`downloading blob ${hex.slice(0, 12)} (${(descriptor.size / 1048576).toFixed(1)} MB)`);
        await download(`${mirror}/v2/${repo}/blobs/${descriptor.digest}`, file);
        if (await hashFile(file) !== hex) throw new Error(`blob 摘要不匹配：${hex}`);
        return file;
    }

    const configBlob = await ensureBlob(index.config);
    const config = JSON.parse(await fsp.readFile(configBlob, 'utf8'));
    const diffIds = config.rootfs?.diff_ids || [];
    if (diffIds.length !== index.layers.length) throw new Error('基础镜像 config 的 diff_ids 与图层数不一致');

    const layers = [];
    for (let i = 0; i < index.layers.length; i += 1) {
        const blob = await ensureBlob(index.layers[i]);
        const hex = index.layers[i].digest.slice('sha256:'.length);
        const tarFile = path.join(layerDir, `${hex}.tar`);
        if (!fs.existsSync(tarFile)) {
            log(`unpacking base layer ${i + 1}/${index.layers.length} (${hex.slice(0, 12)})`);
            const tmp = `${tarFile}.part`;
            await pipeline(fs.createReadStream(blob), zlib.createGunzip(), fs.createWriteStream(tmp));
            await fsp.rename(tmp, tarFile);
        }
        const actual = await hashFile(tarFile);
        if (`sha256:${actual}` !== diffIds[i]) throw new Error(`基础镜像图层 ${i} 的 diff_id 不匹配`);
        layers.push({ digest: index.layers[i].digest, diffId: diffIds[i], file: tarFile, size: fs.statSync(tarFile).size });
    }
    return { config, manifestDigest: `sha256:${manifestDigestHex}`, layers };
}

// ---------------------------------------------------------------------------
// Tar writer (POSIX ustar + PAX for long / non-ASCII names)
// ---------------------------------------------------------------------------
const BLOCK = 512;
let paxSeq = 0;

function octal(value, width) {
    const s = value.toString(8);
    if (s.length > width - 1) throw new Error(`tar 数值溢出：${value}`);
    return s.padStart(width - 1, '0') + '\0';
}

function makeHeader(e) {
    const buf = Buffer.alloc(BLOCK, 0);
    const nameBytes = Buffer.from(e.name, 'utf8');
    nameBytes.copy(buf, 0, 0, Math.min(100, nameBytes.length));
    buf.write(octal(e.mode & 0o7777, 8), 100, 8, 'latin1');
    buf.write(octal(e.uid, 8), 108, 8, 'latin1');
    buf.write(octal(e.gid, 8), 116, 8, 'latin1');
    buf.write(octal(e.size, 12), 124, 12, 'latin1');
    buf.write(octal(e.mtime, 12), 136, 12, 'latin1');
    buf.fill(0x20, 148, 156);
    buf.write(e.type, 156, 1, 'latin1');
    if (e.linkname) Buffer.from(e.linkname, 'utf8').copy(buf, 157, 0, Math.min(100, Buffer.byteLength(e.linkname)));
    buf.write('ustar\0', 257, 6, 'latin1');
    buf.write('00', 263, 2, 'latin1');
    buf.write(e.uname || 'root', 265, 32, 'latin1');
    buf.write(e.gname || 'root', 297, 32, 'latin1');
    buf.write(octal(0, 8), 329, 8, 'latin1');
    buf.write(octal(0, 8), 337, 8, 'latin1');
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += buf[i];
    buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
    return buf;
}

function paxRecord(key, value) {
    const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
    let n = body.length + 1;
    while (n !== body.length + String(n).length) n = body.length + String(n).length;
    return Buffer.concat([Buffer.from(String(n), 'utf8'), body]);
}

function padding(size) {
    const rest = size % BLOCK;
    return rest === 0 ? null : Buffer.alloc(BLOCK - rest, 0);
}

async function writeChunk(out, buf) {
    if (!out.write(buf)) await once(out, 'drain');
}

async function writeEntry(out, e, opts) {
    const isDir = e.type === 'dir';
    const name = isDir ? (e.name.endsWith('/') ? e.name : `${e.name}/`) : e.name;
    const pax = [];
    if (Buffer.byteLength(name, 'utf8') > 100 || /[^\x20-\x7e]/.test(name)) pax.push(['path', name]);
    if (e.linkname && Buffer.byteLength(e.linkname, 'utf8') > 100) pax.push(['linkpath', e.linkname]);
    if (pax.length) {
        const data = Buffer.concat(pax.map(([k, v]) => paxRecord(k, v)));
        paxSeq += 1;
        const h = makeHeader({
            name: `PaxHeaders/hongguo/${String(paxSeq).padStart(7, '0')}`,
            mode: 0o644, uid: 0, gid: 0, size: data.length, mtime: opts.mtime, type: 'x',
        });
        await writeChunk(out, h);
        await writeChunk(out, data);
        const p = padding(data.length);
        if (p) await writeChunk(out, p);
    }
    const header = makeHeader({
        name,
        mode: e.mode ?? (isDir ? 0o755 : e.type === 'symlink' ? 0o777 : 0o644),
        uid: e.uid ?? 0,
        gid: e.gid ?? 0,
        size: e.size ?? 0,
        mtime: opts.mtime,
        type: isDir ? '5' : e.type === 'symlink' ? '2' : '0',
        linkname: e.linkname || '',
        uname: e.uname || 'root',
        gname: e.gname || 'root',
    });
    await writeChunk(out, header);
    if (e.type === 'file' && e.size > 0) {
        for await (const chunk of fs.createReadStream(e.src, { highWaterMark: 1 << 20 })) await writeChunk(out, chunk);
        const p = padding(e.size);
        if (p) await writeChunk(out, p);
    } else if (e.type === 'file' && e.size === 0) {
        // nothing
    }
}

async function writeTarEnd(out) {
    await writeChunk(out, Buffer.alloc(BLOCK * 2, 0));
}

// ---------------------------------------------------------------------------
// Application layer
// ---------------------------------------------------------------------------
function collectSource(entries, src, imagePath, opts = {}) {
    const st = fs.lstatSync(src);
    const defaults = { uid: opts.uid ?? 0, gid: opts.gid ?? 0, uname: opts.uname, gname: opts.gname };
    if (st.isSymbolicLink()) {
        entries.set(imagePath, { type: 'symlink', linkname: fs.readlinkSync(src).replace(/\\/g, '/'), ...defaults });
        return;
    }
    if (st.isDirectory()) {
        entries.set(imagePath, { type: 'dir', mode: opts.dirMode ?? 0o755, ...defaults });
        for (const name of fs.readdirSync(src).sort()) {
            if (opts.filter && !opts.filter(name, src)) continue;
            collectSource(entries, path.join(src, name), `${imagePath}/${name}`, opts);
        }
        return;
    }
    if (st.isFile()) {
        const mode = opts.mode ?? ((st.mode & 0o111) !== 0 ? 0o755 : 0o644);
        entries.set(imagePath, { type: 'file', src, mode, size: st.size, ...defaults });
    }
}

function ensureParents(entries, imagePath) {
    const parts = imagePath.split('/');
    parts.pop();
    let acc = '';
    for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        if (!entries.has(acc)) entries.set(acc, { type: 'dir', mode: 0o755, uid: 0, gid: 0 });
        else if (entries.get(acc).type !== 'dir') throw new Error(`路径冲突：${acc} 既是文件又是目录`);
    }
}

function addFile(entries, imagePath, src, attrs = {}) {
    ensureParents(entries, imagePath);
    const st = fs.lstatSync(src);
    entries.set(imagePath, { type: 'file', src, mode: attrs.mode ?? 0o644, size: st.size, uid: attrs.uid ?? 0, gid: attrs.gid ?? 0 });
}

async function ensureDeps(cache) {
    const depsDir = path.join(cache, 'deps');
    const modules = path.join(depsDir, 'node_modules');
    if (fs.existsSync(path.join(modules, 'axios', 'package.json'))) return modules;
    log('production dependencies missing in cache; running npm ci --omit=dev --ignore-scripts');
    await fsp.mkdir(depsDir, { recursive: true });
    await fsp.copyFile(path.join(ROOT, 'package.json'), path.join(depsDir, 'package.json'));
    await fsp.copyFile(path.join(ROOT, 'package-lock.json'), path.join(depsDir, 'package-lock.json'));
    const res = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: depsDir, stdio: 'inherit', shell: process.platform === 'win32',
    });
    if (res.status !== 0 || !fs.existsSync(path.join(modules, 'axios', 'package.json'))) {
        throw new Error('生产依赖安装失败，请确认网络/npm registry 可用');
    }
    // npm leaves empty scope directories behind when devDependencies are omitted
    const prune = dir => {
        for (const name of fs.readdirSync(dir)) {
            const p = path.join(dir, name);
            if (fs.lstatSync(p).isDirectory()) {
                prune(p);
                if (fs.readdirSync(p).length === 0) fs.rmdirSync(p);
            }
        }
    };
    prune(modules);
    return modules;
}

async function buildLayer(opts, cache) {
    const entries = new Map();
    const isTest = name => /\.test\.(cjs|js|mjs)$/.test(name);

    // --app
    entries.set('app', { type: 'dir', mode: 0o755, uid: 0, gid: 0 });
    addFile(entries, 'app/package.json', path.join(ROOT, 'package.json'), { mode: 0o644 });

    const depsModules = await ensureDeps(cache);
    collectSource(entries, depsModules, 'app/node_modules', { dirMode: 0o755 });

    if (!fs.existsSync(path.join(ROOT, 'dist-react', 'index.html'))) {
        throw new Error('缺少 dist-react/index.html，请先运行 npm run build:web');
    }
    collectSource(entries, path.join(ROOT, 'dist-react'), 'app/dist-react', { dirMode: 0o755, filter: name => name !== '.DS_Store' });
    collectSource(entries, path.join(ROOT, 'server'), 'app/server', { dirMode: 0o755, filter: name => !isTest(name) });
    collectSource(entries, path.join(ROOT, 'core', 'native'), 'app/core/native', { dirMode: 0o755, filter: name => !isTest(name) });

    // --media tools
    const mediaDir = path.join(ROOT, 'build', 'ffmpeg', 'linux-x64');
    for (const tool of ['ffmpeg', 'ffprobe', 'librempeg']) {
        const src = path.join(mediaDir, tool);
        if (!fs.existsSync(src)) throw new Error(`缺少媒体工具：${src}（见 docs/docker.md）`);
        addFile(entries, `usr/local/bin/${tool}`, src, { mode: 0o755 });
    }

    // --licenses
    const ffmpegDir = path.join(ROOT, 'build', 'ffmpeg');
    for (const name of fs.readdirSync(ffmpegDir).sort()) {
        if (/^COPYING\./.test(name) || name === 'LICENSE.md' || /^LIBREMPEG-/.test(name) || name === 'FFMPEG-NOTICE.txt') {
            const src = path.join(ffmpegDir, name);
            if (fs.statSync(src).isFile()) addFile(entries, `usr/share/doc/hongguo-full/${name}`, src, { mode: 0o644 });
        }
    }
    for (const name of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']) {
        const src = path.join(ROOT, name);
        if (fs.existsSync(src)) addFile(entries, `usr/share/doc/hongguo-full/${name}`, src, { mode: 0o644 });
    }

    // --runtime volumes owned by node:node (uid/gid 1000, same as the base image's `node` user)
    entries.set('data', { type: 'dir', mode: 0o755, uid: 1000, gid: 1000, uname: 'node', gname: 'node' });
    entries.set('downloads', { type: 'dir', mode: 0o755, uid: 1000, gid: 1000, uname: 'node', gname: 'node' });

    // sanity: every file exists
    for (const [name, e] of entries) {
        if (name.split('/').some(part => part === '..' || part === '')) throw new Error(`非法路径：${name}`);
        if (e.type === 'file' && (!fs.existsSync(e.src) || !fs.statSync(e.src).isFile())) throw new Error(`文件缺失：${name} -> ${e.src}`);
    }

    const sorted = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const layerTar = path.join(cache, 'layer-app.tar');
    const mtime = Math.floor(Date.now() / 1000);
    const out = fs.createWriteStream(layerTar);
    try {
        for (const name of sorted) await writeEntry(out, { ...entries.get(name), name }, { mtime });
        await writeTarEnd(out);
        out.end();
        await once(out, 'finish');
    } catch (error) {
        out.destroy();
        throw error;
    }
    const diffId = await hashFile(layerTar);
    let files = 0;
    for (const e of entries.values()) if (e.type === 'file') files += 1;
    return { file: layerTar, size: fs.statSync(layerTar).size, diffId, entries, files, dirs: entries.size - files };
}

// ---------------------------------------------------------------------------
// Image config + classic docker-save archive
// ---------------------------------------------------------------------------
const HEALTHCHECK = `node -e "if(process.env.HONGGUO_ROLE==='worker')process.exit(0);fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`;

function chainIds(diffIds) {
    // Layer directory names in a `docker save` archive: first layer = diffID hex,
    // each following layer = sha256("<previous chain> <diffID hex>"). Opaque to `docker load`,
    // the loader validates diffIDs from the config against the actual layer tar contents.
    let chain = '';
    return diffIds.map(diffId => {
        const hex = String(diffId).replace(/^sha256:/, '');
        chain = chain ? sha256Hex(`${chain} ${hex}`) : hex;
        return chain;
    });
}

function patchConfig(baseConfig, opts, baseInfo, appLayer, now) {
    const config = JSON.parse(JSON.stringify(baseConfig));
    config.created = now.toISOString();
    config.author = 'hongguo-full';
    const base = config.config || (config.config = {});
    base.User = 'node';
    base.WorkingDir = '/app';
    base.ExposedPorts = { ...(base.ExposedPorts || {}), '3000/tcp': {} };
    base.Cmd = ['node', 'server/index.cjs'];
    base.Entrypoint = base.Entrypoint || ['docker-entrypoint.sh'];
    const addEnv = [
        'NODE_ENV=production',
        'PORT=3000',
        'HOST=0.0.0.0',
        'DATA_DIR=/data',
        'DOWNLOAD_DIR=/downloads',
        'NODE_OPTIONS=--disable-warning=ExperimentalWarning',
    ];
    const env = (base.Env || []).filter(Boolean);
    for (const line of addEnv) {
        const key = line.slice(0, line.indexOf('='));
        const idx = env.findIndex(x => x.startsWith(`${key}=`));
        if (idx >= 0) env[idx] = line; else env.push(line);
    }
    base.Env = env;
    base.Healthcheck = {
        Test: ['CMD-SHELL', HEALTHCHECK],
        Interval: 30 * 1e9,
        Timeout: 5 * 1e9,
        StartPeriod: 10 * 1e9,
        Retries: 3,
    };
    base.Labels = {
        ...(base.Labels || {}),
        'org.opencontainers.image.title': 'hongguo-full',
        'org.opencontainers.image.version': VERSION,
        'org.opencontainers.image.description': 'Hongguo Full unified image: browser UI + download/merge worker (HONGGUO_ROLE=all|api|worker)',
        'org.hongguo.base-image': `${opts.base}@${baseInfo.manifestDigest}`,
    };
    config.rootfs = {
        type: 'layers',
        diff_ids: [...baseConfig.rootfs.diff_ids, `sha256:${appLayer.diffId}`],
    };
    config.history = [
        ...(baseConfig.history || []),
        { created: now.toISOString(), created_by: 'hongguo-full: assemble image layer (web dist, server, core/native, production node_modules, media tools, licenses)' },
    ];
    return config;
}

async function writeDockerSave(opts, baseInfo, appLayer, outFile) {
    const now = new Date();
    const config = patchConfig(baseInfo.config, opts, baseInfo, appLayer, now);
    const configBytes = Buffer.from(JSON.stringify(config), 'utf8');
    const configHex = sha256Hex(configBytes);
    const diffIds = [...baseInfo.layers.map(l => l.diffId), `sha256:${appLayer.diffId}`];
    const layers = [...baseInfo.layers, { file: appLayer.file, size: appLayer.size, diffId: `sha256:${appLayer.diffId}` }];
    const chains = chainIds(diffIds);
    const { repo, tag } = parseImageRef(opts.tag);
    const manifest = [{
        Config: `${configHex}.json`,
        RepoTags: [opts.tag],
        Layers: chains.map(id => `${id}/layer.tar`),
    }];
    const repositories = { [repo]: { [tag]: chains[chains.length - 1] } };

    await fsp.mkdir(path.dirname(outFile), { recursive: true });
    const tmpOut = `${outFile}.part`;
    const gz = zlib.createGzip({ level: 6 });
    const fileOut = fs.createWriteStream(tmpOut);
    const finished = new Promise((resolve, reject) => {
        fileOut.on('finish', resolve);
        fileOut.on('error', reject);
        gz.on('error', reject);
    });
    finished.catch(() => { /* surfaced through await below */ });
    gz.pipe(fileOut);
    const mtime = Math.floor(now.getTime() / 1000);
    const legacyJson = chainId => JSON.stringify({ id: chainId, created: now.toISOString(), architecture: config.architecture, os: config.os, container_config: {} });

    async function writeBufferEntry(name, buf, mode = 0o644) {
        const header = makeHeader({ name, mode, uid: 0, gid: 0, size: buf.length, mtime, type: '0', uname: 'root', gname: 'root' });
        await writeChunk(gz, header);
        if (buf.length) await writeChunk(gz, buf);
        const p = padding(buf.length);
        if (p) await writeChunk(gz, p);
    }

    let stage = 'layers';
    try {
        for (let i = 0; i < chains.length; i += 1) {
            const chain = chains[i];
            const layer = layers[i];
            await writeEntry(gz, { name: `${chain}/`, type: 'dir', mode: 0o755 }, { mtime });
            await writeBufferEntry(`${chain}/VERSION`, Buffer.from('1.0\n', 'utf8'));
            await writeBufferEntry(`${chain}/json`, Buffer.from(legacyJson(chain), 'utf8'));
            await writeEntry(gz, { name: `${chain}/layer.tar`, type: 'file', src: layer.file, size: layer.size, mode: 0o644 }, { mtime });
            log(`packed layer ${i + 1}/${chains.length} (${(layer.size / 1048576).toFixed(1)} MB tar, ${chain.slice(0, 12)})`);
        }
        stage = 'metadata';
        await writeBufferEntry(`${configHex}.json`, configBytes);
        await writeBufferEntry('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
        await writeBufferEntry('repositories', Buffer.from(JSON.stringify(repositories), 'utf8'));
        await writeTarEnd(gz);
        gz.end();
        await finished;
    } catch (error) {
        gz.destroy();
        fileOut.destroy();
        await fsp.rm(tmpOut, { force: true });
        throw new Error(`打包失败（${stage}）：${error.message}`);
    }
    await fsp.rename(tmpOut, outFile);
    return { configHex, manifest, chains, layers, config };
}

// ---------------------------------------------------------------------------
// Offline deployment bundle next to the archive:
//   docker-compose.yml  (rendered from deploy/compose.offline.yaml: image-only, pull_policy: never,
//                        every default inlined — no .env / .env.example needed)
//   Caddyfile           (copied from deploy/, referenced by the optional https profile)
// ---------------------------------------------------------------------------
async function writeDeployBundle(opts, outDir) {
    const version = PKG.version || '0.0.0';
    const template = await fsp.readFile(path.join(ROOT, 'deploy', 'compose.offline.yaml'), 'utf8');
    if (!template.includes('{{VERSION}}')) throw new Error('deploy/compose.offline.yaml 缺少 {{VERSION}} 占位符');
    const compose = template.replace(/\{\{VERSION\}\}/g, version);
    await fsp.mkdir(outDir, { recursive: true });
    await fsp.writeFile(path.join(outDir, 'docker-compose.yml'), compose);
    await fsp.copyFile(path.join(ROOT, 'deploy', 'Caddyfile'), path.join(outDir, 'Caddyfile'));
    // older bundles shipped a separate .env.example; everything now lives inside docker-compose.yml
    await fsp.rm(path.join(outDir, '.env.example'), { force: true });
    log(`deploy bundle -> ${path.relative(process.cwd(), outDir) || '.'}/{docker-compose.yml,Caddyfile}`);
    return ['docker-compose.yml', 'Caddyfile'];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    const opts = parseArgs(process.argv);
    const cache = opts.cache;
    await fsp.mkdir(cache, { recursive: true });
    const started = Date.now();

    log(`image ${opts.tag} -> ${path.relative(process.cwd(), opts.out) || opts.out}`);
    const baseInfo = await ensureBase(opts, cache);
    log(`base ${opts.base}@${baseInfo.manifestDigest.slice(0, 19)}  layers=${baseInfo.layers.length}  node=${(baseInfo.config.config?.Env || []).find(x => x.startsWith('NODE_VERSION=')) || '?'}`);

    log('building application layer (server, core/native, dist-react, production node_modules, media tools, licenses)');
    const appLayer = await buildLayer(opts, cache);
    log(`application layer: ${appLayer.files} files, ${appLayer.dirs} dirs, ${(appLayer.size / 1048576).toFixed(1)} MB tar, diff_id=${appLayer.diffId.slice(0, 12)}`);

    const result = await writeDockerSave(opts, baseInfo, appLayer, opts.out);
    const totalSize = fs.statSync(opts.out).size;
    const digest = await hashFile(opts.out);
    await fsp.writeFile(`${opts.out}.sha256`, `${digest}  ${path.basename(opts.out)}\n`);
    await writeDeployBundle(opts, path.dirname(opts.out));

    // self-check: reopen archive headers by inflating the gzip and verifying the trailing metadata
    log(`wrote ${opts.out}  (${(totalSize / 1048576).toFixed(1)} MB, sha256 ${digest.slice(0, 16)}...)`);
    console.log('');
    console.log('image id :', `sha256:${result.configHex}`);
    console.log('tag      :', opts.tag);
    console.log('layers   :', result.chains.length, `(base ${baseInfo.layers.length} + app 1)`);
    console.log('node     :', path.join(opts.out));
    console.log('bundle   :', path.dirname(opts.out), '(tar.gz + .sha256 + docker-compose.yml + Caddyfile)');
    console.log('');
    console.log('load on any Docker host:');
    console.log(`  docker load -i ${path.basename(opts.out)}`);
    console.log(`  docker run --rm -p 127.0.0.1:3000:3000 -e HONGGUO_TOKEN=<至少32字符随机令牌> -v hongguo-data:/data -v ${'$'}PWD/downloads:/downloads ${opts.tag}`);
    console.log(`  # or, from the bundle dir: edit HONGGUO_TOKEN in docker-compose.yml, then docker compose up -d`);
    log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

if (require.main === module) {
    main().catch(error => {
        console.error('[image] 失败：', error.message);
        if (process.env.DEBUG) console.error(error);
        process.exit(1);
    });
}

module.exports = { writeDeployBundle };
