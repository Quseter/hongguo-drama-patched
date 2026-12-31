// Generates poster + tvshow.nfo in 分集版/<剧名>/ and poster + season.nfo in 分集版/<剧名>/<剧名> 第NN季/.
// Merged outputs also get poster + season.nfo in 合集版/<剧名>/ (poster comes from the first season).
// Runs best-effort in the background so downloads never fail when metadata or cover fetching is unavailable.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');
const {
    formatChineseDate, statusLabel, buildTvshowNfo, buildSeasonNfo, buildMergedSeasonNfo, detectImage,
} = require('../core/native/nfo');
const { normalizeCoverUrl } = require('../core/native/cover-url');

const MAX_POSTER_BYTES = 12 * 1024 * 1024;
const POSTER_EXTS = ['jpg', 'png', 'webp'];

async function defaultFetchMetadata(seriesId) {
    const { fetchPublicDetails } = require('../core/native/public-details');
    const result = await fetchPublicDetails(String(seriesId), '', { reviewsLimit: 1 });
    if (!result?.success) throw new Error(result?.error || '公开详情不可用');
    return {
        description: typeof result.description === 'string' ? result.description : '',
        cover: normalizeCoverUrl(result.cover),
        tags: Array.isArray(result.tags) ? result.tags : [],
        publishedAt: result.published_at || null,
        completionStatus: result.completion_status || 'unknown',
        episodeLabel: result.episode_label || '',
        seriesTitle: result.series_title || '',
    };
}

async function defaultDownloadPoster(url) {
    const normalized = normalizeCoverUrl(url);
    if (!normalized) return null;
    const response = await axios.get(normalized, {
        responseType: 'arraybuffer',
        timeout: 20000,
        maxRedirects: 3,
        maxContentLength: MAX_POSTER_BYTES,
        validateStatus: status => status === 200,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8',
            Referer: 'https://hongguoduanju.com/',
        },
    });
    const buffer = Buffer.from(response.data || []);
    if (!buffer.length || buffer.length > MAX_POSTER_BYTES) return null;
    const ext = detectImage(buffer);
    if (!ext) return null;
    return { buffer, ext };
}

function writeFileAtomic(file, data) {
    const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, data, { mode: 0o644 });
    fs.renameSync(temporary, file);
}

function findPoster(dir) {
    for (const ext of POSTER_EXTS) {
        const file = path.join(dir, `poster.${ext}`);
        try { if (fs.statSync(file).isFile()) return file; } catch {}
    }
    return null;
}

function removeOtherPosters(dir, keepExt) {
    for (const ext of POSTER_EXTS) {
        if (ext === keepExt) continue;
        try { fs.unlinkSync(path.join(dir, `poster.${ext}`)); } catch {}
    }
}

function writePoster(dir, poster) {
    if (!poster?.buffer || !poster.ext) return false;
    removeOtherPosters(dir, poster.ext);
    writeFileAtomic(path.join(dir, `poster.${poster.ext}`), poster.buffer);
    return true;
}

const unescapeXmlValue = value => String(value || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// Minimal NFO reader so 合集版 season.nfo can be generated from the first season's season.nfo / tvshow.nfo.
function readNfoFile(file) {
    try {
        if (!fs.existsSync(file)) return null;
        const xml = fs.readFileSync(file, 'utf8');
        const tag = name => {
            const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`));
            return match ? unescapeXmlValue(match[1]).trim() : '';
        };
        const tags = name => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'g'))]
            .map(match => unescapeXmlValue(match[1]).trim()).filter(Boolean);
        return { xml, tag, tags };
    } catch { return null; }
}

function firstSeasonSeriesId(store, name) {
    try {
        if (store.library) {
            const entries = store.library.all()
                .filter(entry => entry.seriesId && entry.seriesName === name && Number(entry.season) === 1)
                .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
            return entries.length ? String(entries[0].seriesId) : '';
        }
        const seasonOne = store.tasks
            .filter(task => task.type === 'download' && task.seriesId)
            .map(task => ({ task, meta: store.metaOf(task) }))
            .filter(({ meta }) => meta.seriesName === name && meta.season === 1)
            .sort((a, b) => (Date.parse(b.task.updatedAt) || 0) - (Date.parse(a.task.updatedAt) || 0));
        return seasonOne.length ? String(seasonOne[0].task.seriesId) : '';
    } catch { return ''; }
}

// Fields for 合集版/<剧名>/season.nfo: prefer the first season's season.nfo + tvshow.nfo, fall back to metadata.
function mergedNfoFields(store, name, fallback = {}) {
    const dirs = store.artifactDirs(name, 1);
    const seasonNfo = readNfoFile(path.join(store.root, dirs.season, 'season.nfo'));
    const showNfo = readNfoFile(path.join(store.root, dirs.show, 'tvshow.nfo'));
    const plot = seasonNfo?.tag('plot') || showNfo?.tag('plot') || fallback.plot || '';
    const premiered = seasonNfo?.tag('premiered') || seasonNfo?.tag('releasedate') || showNfo?.tag('premiered') || fallback.premiered || '';
    const year = seasonNfo?.tag('year') || showNfo?.tag('year') || fallback.year || (premiered ? premiered.slice(0, 4) : '');
    const thumb = seasonNfo?.tag('thumb') || showNfo?.tag('thumb') || fallback.thumb || '';
    const status = showNfo?.tag('status') || fallback.status || '完结';
    const showGenres = showNfo?.tags('genre') || [];
    const genres = showGenres.length ? showGenres : (fallback.genres || []);
    const seriesId = showNfo?.tag('uniqueid') || fallback.seriesId || firstSeasonSeriesId(store, name) || '';
    return { title: name, plot, status, premiered, year, genres, thumb, seriesId };
}

function mergedNfoText(store, name, fallback = {}) {
    return buildMergedSeasonNfo(mergedNfoFields(store, name, fallback));
}

// Keep 合集版/<剧名>/poster (and season.nfo) in sync with the first season's season.nfo / tvshow.nfo.
function syncMergedPoster(store, seriesName) {
    try {
        const name = store.artifactDirs(seriesName, 1).seriesName;
        const mergedDir = path.join(store.root, '合集版', name);
        const mergedNfoPath = path.join(mergedDir, 'season.nfo');
        if (!fs.existsSync(mergedNfoPath)) return;
        const seasonDir = path.join(store.root, store.artifactDirs(name, 1).season);
        const firstPoster = findPoster(seasonDir);
        if (firstPoster) {
            const ext = path.extname(firstPoster).slice(1);
            const target = path.join(mergedDir, `poster.${ext}`);
            const bytes = fs.readFileSync(firstPoster);
            if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) {
                removeOtherPosters(mergedDir, ext);
                writeFileAtomic(target, bytes);
            }
        }
        const existing = readNfoFile(mergedNfoPath);
        const nfo = mergedNfoText(store, name, {
            plot: existing?.tag('plot') || '',
            status: existing?.tag('status') || '完结',
            premiered: existing?.tag('premiered') || '',
            year: existing?.tag('year') || '',
            genres: existing?.tags('genre') || [],
            thumb: existing?.tag('thumb') || '',
            seriesId: existing?.tag('uniqueid') || '',
        });
        if (existing?.xml !== nfo) writeFileAtomic(mergedNfoPath, nfo);
    } catch {}
}

function createArtifactsService({ fetchMetadata = defaultFetchMetadata, downloadPoster = defaultDownloadPoster, concurrency = 2 } = {}) {
    const scheduled = new Map(); // key -> promise
    const done = new Set();
    const mergedScheduled = new Map(); // key -> promise
    const mergedDone = new Set();
    const queue = [];
    let active = 0;

    const pathsFor = (store, seriesName, season) => {
        const dirs = store.artifactDirs(seriesName, season);
        return {
            dirs,
            showDir: store.ensureDirectory(dirs.show),
            seasonDir: store.ensureDirectory(dirs.season),
        };
    };

    const hasCompleteArtifacts = (store, dirs) => {
        try {
            const showDir = path.join(store.root, dirs.show);
            const seasonDir = path.join(store.root, dirs.season);
            return fs.existsSync(path.join(showDir, 'tvshow.nfo')) && !!findPoster(showDir)
                && fs.existsSync(path.join(seasonDir, 'season.nfo')) && !!findPoster(seasonDir);
        } catch {
            return false;
        }
    };

    const hasCompleteMerged = (store, seriesName) => {
        try {
            const dir = path.join(store.root, '合集版', seriesName);
            return fs.existsSync(path.join(dir, 'season.nfo')) && !!findPoster(dir);
        } catch {
            return false;
        }
    };

    const unescapeXml = value => String(value || '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

    // First-season poster file and cover URL (合集版/<剧名>/poster 与 season.nfo 的 thumb 都以第 1 季为准).
    function firstSeasonArtifacts(store, seriesName) {
        const dirs = store.artifactDirs(seriesName, 1);
        const seasonDir = path.join(store.root, dirs.season);
        const showDir = path.join(store.root, dirs.show);
        let posterFile = null;
        try { posterFile = findPoster(seasonDir); } catch {}
        if (!posterFile) { try { posterFile = findPoster(showDir); } catch {} }
        let cover = '';
        const thumbOf = file => {
            try {
                if (!fs.existsSync(file)) return '';
                const match = fs.readFileSync(file, 'utf8').match(/<thumb>([\s\S]*?)<\/thumb>/);
                return match ? unescapeXml(match[1]).trim() : '';
            } catch { return ''; }
        };
        cover = thumbOf(path.join(seasonDir, 'season.nfo')) || thumbOf(path.join(showDir, 'tvshow.nfo'));
        if (!cover) {
            try {
                if (store.library) {
                    const seasonOne = store.library.all()
                        .filter(entry => entry.cover && entry.seriesName === dirs.seriesName && Number(entry.season) === 1)
                        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
                    if (seasonOne.length) cover = String(seasonOne[0].cover).trim();
                } else {
                    const seasonOne = store.tasks
                        .filter(task => task.type === 'download' && task.cover)
                        .map(task => ({ task, meta: store.metaOf(task) }))
                        .filter(({ meta }) => meta.seriesName === dirs.seriesName && meta.season === 1)
                        .sort((a, b) => (Date.parse(b.task.updatedAt) || 0) - (Date.parse(a.task.updatedAt) || 0));
                    if (seasonOne.length) cover = String(seasonOne[0].task.cover).trim();
                }
            } catch {}
        }
        return { posterFile, cover };
    }

    async function generate({ store, seriesId, seriesName, season, cover = '', description = '', totalEpisodes = 0 }) {
        const meta = store.metaOf({ seriesTitle: seriesName || '未命名短剧', seriesName, season });
        let fetched = null;
        try {
            if (/^\d{1,30}$/.test(String(seriesId || ''))) fetched = await fetchMetadata(String(seriesId));
        } catch (error) {
            console.warn(`[nfo] 读取元数据失败（${seriesId || seriesName}）：${error?.message || error}`);
        }
        const plot = String(fetched?.description || description || '').trim();
        const tags = Array.isArray(fetched?.tags) ? fetched.tags : [];
        const publishedAt = fetched?.publishedAt || null;
        const premiered = formatChineseDate(publishedAt);
        const year = premiered ? premiered.slice(0, 4) : '';
        const status = statusLabel(fetched?.completionStatus, fetched?.episodeLabel || '');
        const coverUrl = normalizeCoverUrl(fetched?.cover || cover || '');
        const { dirs, showDir, seasonDir } = pathsFor(store, meta.seriesName, meta.season);

        let poster = null;
        if (coverUrl) {
            try { poster = await downloadPoster(coverUrl); } catch (error) {
                console.warn(`[nfo] 海报下载失败（${seriesId || seriesName}）：${error?.message || error}`);
            }
        }
        const seasonNfo = buildSeasonNfo({
            title: `第${dirs.seasonText}季`, season: meta.season, plot, premiered, year, thumb: coverUrl, seriesId: String(seriesId || ''),
        });
        writeFileAtomic(path.join(seasonDir, 'season.nfo'), seasonNfo);
        if (poster) writePoster(seasonDir, poster);

        const showPosterExists = !!findPoster(showDir);
        const tvshowPath = path.join(showDir, 'tvshow.nfo');
        const shouldWriteShow = meta.season === 1 || !fs.existsSync(tvshowPath);
        if (shouldWriteShow) {
            const tvshow = buildTvshowNfo({
                title: meta.seriesName, plot, status, premiered, year, genres: tags, thumb: coverUrl,
                seriesId: String(seriesId || ''), season: -1, episode: -1,
            });
            writeFileAtomic(tvshowPath, tvshow);
        }
        if (meta.season === 1) {
            if (poster) writePoster(showDir, poster);
            syncMergedPoster(store, meta.seriesName);
        } else if (!showPosterExists) {
            // Prefer the first season's poster for the show poster; fall back to the current season only when unavailable.
            let copied = false;
            try {
                const firstSeasonDir = path.join(store.root, store.artifactDirs(meta.seriesName, 1).season);
                const firstPoster = findPoster(firstSeasonDir);
                if (firstPoster) {
                    const ext = path.extname(firstPoster).slice(1);
                    removeOtherPosters(showDir, ext);
                    fs.copyFileSync(firstPoster, path.join(showDir, `poster.${ext}`));
                    copied = true;
                }
            } catch {}
            if (!copied && poster) writePoster(showDir, poster);
        }
        done.add(`${seriesId || ''}|${meta.seriesName}|${meta.season}`);
        return { paths: dirs, posterWritten: !!poster };
    }

    function pump() {
        while (active < Math.max(1, concurrency) && queue.length) {
            const job = queue.shift();
            active += 1;
            Promise.resolve().then(job.run).catch(error => {
                console.warn(`[nfo] 生成失败（${job.label}）：${error?.message || error}`);
            }).finally(() => {
                active -= 1;
                job.finish();
                pump();
            });
        }
    }

    function schedule({ store, seriesId, seriesName, season, cover, description, totalEpisodes } = {}) {
        if (!store) return null;
        const meta = store.metaOf({ seriesTitle: seriesName || '未命名短剧', seriesName, season });
        const key = `${seriesId || ''}|${meta.seriesName}|${meta.season}`;
        if (scheduled.has(key)) return scheduled.get(key);
        const dirs = store.artifactDirs(meta.seriesName, meta.season);
        if (done.has(key) || hasCompleteArtifacts(store, dirs)) {
            done.add(key);
            if (meta.season === 1) syncMergedPoster(store, meta.seriesName);
            return Promise.resolve(null);
        }
        let resolveJob;
        const promise = new Promise(resolve => { resolveJob = resolve; });
        scheduled.set(key, promise);
        queue.push({
            label: `${meta.seriesName} 第${dirs.seasonText}季`,
            run: async () => {
                try { await generate({ store, seriesId, seriesName: meta.seriesName, season: meta.season, cover, description, totalEpisodes }); }
                finally { scheduled.delete(key); }
            },
            finish: () => resolveJob(null),
        });
        pump();
        return promise;
    }

    // ── merged outputs (合集版/<剧名>/): poster + season.nfo based on the first season's season.nfo ──
    async function generateMerged({ store, seriesId, seriesName, cover = '' }) {
        const name = store.artifactDirs(seriesName || '未命名短剧', 1).seriesName;
        const mergedDir = store.ensureDirectory(path.join('合集版', name));
        const dirs = store.artifactDirs(name, 1);
        const hasLocalNfo = !!(readNfoFile(path.join(store.root, dirs.season, 'season.nfo')) || readNfoFile(path.join(store.root, dirs.show, 'tvshow.nfo')));
        let fetched = null;
        try {
            if (!hasLocalNfo && /^\d{1,30}$/.test(String(seriesId || ''))) fetched = await fetchMetadata(String(seriesId));
        } catch (error) {
            console.warn(`[nfo] 读取元数据失败（${seriesId || seriesName}）：${error?.message || error}`);
        }
        const first = firstSeasonArtifacts(store, name);
        const premiered = formatChineseDate(fetched?.publishedAt);
        const fallback = {
            plot: String(fetched?.description || '').trim(),
            status: statusLabel(fetched?.completionStatus, fetched?.episodeLabel || ''),
            premiered,
            year: premiered ? premiered.slice(0, 4) : '',
            genres: Array.isArray(fetched?.tags) ? fetched.tags : [],
            thumb: normalizeCoverUrl(fetched?.cover || cover || ''),
            seriesId: String(seriesId || ''),
        };
        const nfo = mergedNfoText(store, name, fallback);
        // The merged folder mirrors the first season: its cover URL first, then metadata cover.
        const coverUrl = normalizeCoverUrl(first.cover || fallback.thumb || '');
        const nfoPath = path.join(mergedDir, 'season.nfo');
        let currentNfo = '';
        try { currentNfo = fs.readFileSync(nfoPath, 'utf8'); } catch {}
        if (currentNfo !== nfo) writeFileAtomic(nfoPath, nfo);
        let wrotePoster = false;
        if (first.posterFile) {
            try {
                const ext = path.extname(first.posterFile).slice(1);
                removeOtherPosters(mergedDir, ext);
                writeFileAtomic(path.join(mergedDir, `poster.${ext}`), fs.readFileSync(first.posterFile));
                wrotePoster = true;
            } catch (error) {
                console.warn(`[nfo] 复制第 1 季海报失败（${name}）：${error?.message || error}`);
            }
        }
        if (!wrotePoster && coverUrl) {
            let poster = null;
            try { poster = await downloadPoster(coverUrl); } catch (error) {
                console.warn(`[nfo] 海报下载失败（${seriesId || seriesName}）：${error?.message || error}`);
            }
            if (poster) wrotePoster = writePoster(mergedDir, poster);
        }
        mergedDone.add(`${seriesId || ''}|${name}`);
        return { dir: path.join('合集版', name), posterWritten: wrotePoster };
    }

    function scheduleMerged({ store, seriesId, seriesName, cover = '' } = {}) {
        if (!store) return null;
        const name = store.artifactDirs(seriesName || '未命名短剧', 1).seriesName;
        const key = `${seriesId || ''}|${name}`;
        if (mergedDone.has(key)) return Promise.resolve(null);
        if (mergedScheduled.has(key)) return mergedScheduled.get(key);
        if (hasCompleteMerged(store, name)) {
            mergedDone.add(key);
            syncMergedPoster(store, name);
            return Promise.resolve(null);
        }
        let resolveJob;
        const promise = new Promise(resolve => { resolveJob = resolve; });
        mergedScheduled.set(key, promise);
        queue.push({
            label: `合集版 ${name}`,
            run: async () => {
                try { await generateMerged({ store, seriesId, seriesName: name, cover }); }
                finally { mergedScheduled.delete(key); }
            },
            finish: () => resolveJob(null),
        });
        pump();
        return promise;
    }

    function whenIdle() {
        if (!scheduled.size && !mergedScheduled.size && !queue.length && active === 0) return Promise.resolve();
        return Promise.all([...scheduled.values(), ...mergedScheduled.values()]).then(() => whenIdle());
    }

    return { schedule, scheduleMerged, whenIdle };
}

module.exports = { createArtifactsService, defaultFetchMetadata, defaultDownloadPoster, writeFileAtomic, findPoster };
