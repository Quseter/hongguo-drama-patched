'use strict';
// Poster + tvshow.nfo / season.nfo generation tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('./storage.cjs');
const { Library } = require('./library.cjs');
const { createArtifactsService } = require('./artifacts.cjs');
const { buildTvshowNfo, buildSeasonNfo, buildMergedSeasonNfo, formatChineseDate, statusLabel } = require('../core/native/nfo');
const { parsePublicDetails } = require('../core/native/public-details');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00]);
const JPEG2 = Buffer.concat([JPEG, Buffer.from('season-one')]);
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, { timeout = 4000, interval = 15 } = {}) {
    const started = Date.now();
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() - started > timeout) throw new Error('waitFor timed out');
        await tick(interval);
    }
}

test('nfo: builders emit the expected tvshow and season XML with escaping', () => {
    const tvshow = buildTvshowNfo({
        title: 'nova：新星', plot: 'A & B <剧情>', status: '完结', premiered: '2026-10-22', year: '2026',
        genres: ['成长', '女性成长', '恩怨谋略'], thumb: 'https://img.example/poster.jpg?a=1&b=2',
        seriesId: '7699513062054710296', season: -1, episode: -1,
    });
    assert.equal(tvshow, [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<tvshow>',
        '<title>nova：新星</title>',
        '<plot>A &amp; B &lt;剧情&gt;</plot>',
        '<status>完结</status>',
        '<premiered>2026-10-22</premiered>',
        '<year>2026</year>',
        '<genre>成长</genre>',
        '<genre>女性成长</genre>',
        '<genre>恩怨谋略</genre>',
        '<thumb>https://img.example/poster.jpg?a=1&amp;b=2</thumb>',
        '<uniqueid type="hongguo">7699513062054710296</uniqueid>',
        '<season>-1</season>',
        '<episode>-1</episode>',
        '</tvshow>',
        '',
    ].join('\n'));

    const season = buildSeasonNfo({
        title: '第01季', season: 1, plot: '剧情', premiered: '2026-10-22', year: '2026',
        thumb: 'https://img.example/poster.jpg?a=1&b=2', seriesId: '7699513062054710296',
    });
    assert.match(season, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<season>\n<plot>剧情<\/plot>\n<title>第01季<\/title>/);
    assert.match(season, /<premiered>2026-10-22<\/premiered>\n<releasedate>2026-10-22<\/releasedate>\n<year>2026<\/year>\n<seasonnumber>1<\/seasonnumber>/);
    assert.ok(season.includes('<thumb>https://img.example/poster.jpg?a=1&amp;b=2</thumb>'));

    const merged = buildMergedSeasonNfo({
        title: 'nova：新星', plot: 'A & B', status: '完结', premiered: '2026-10-22', year: '2026',
        genres: ['成长', '女性成长'], thumb: 'https://img.example/poster.jpg?a=1&b=2', seriesId: '7699513062054710296',
    });
    assert.equal(merged, [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<season>',
        '<title>nova：新星</title>',
        '<plot>A &amp; B</plot>',
        '<status>完结</status>',
        '<premiered>2026-10-22</premiered>',
        '<year>2026</year>',
        '<genre>成长</genre>',
        '<genre>女性成长</genre>',
        '<thumb>https://img.example/poster.jpg?a=1&amp;b=2</thumb>',
        '<uniqueid type="hongguo">7699513062054710296</uniqueid>',
        '</season>',
        '',
    ].join('\n'));

    assert.equal(formatChineseDate(1792857780000), '2026-10-25');
    assert.equal(formatChineseDate(null), '');
    assert.equal(statusLabel('completed', '全71集'), '完结');
    assert.equal(statusLabel('ongoing', '更新至12集'), '连载中');
});

test('nfo: public details expose tags for tvshow genres', () => {
    const detail = { series_id: '7699513062054710296', series_name: 'nova：新星', series_intro: '简介',
        series_cover: 'https://p3-reading-sign.fqnovelpic.com/novel-pic/abc~tplv-81nmtwyey9-superreso-aifit:1200:0.image',
        tags: ['成长', '女性成长', '恩怨谋略'], episode_right_text: '全71集', first_visible_time: '1792857780' };
    const html = `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: { seriesDetail: detail } } })};`;
    const parsed = parsePublicDetails(html, '7699513062054710296');
    assert.equal(parsed.success, true);
    assert.deepEqual(parsed.tags, ['成长', '女性成长', '恩怨谋略']);
    assert.equal(parsed.completion_status, 'completed');
    assert.equal(parsed.published_at, 1792857780000);
    assert.equal(parsed.description, '简介');
});

test('nfo: schedule writes season files, first-season show poster/tvshow and falls back on metadata errors', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-nfo-'));
    const store = new Storage(path.join(root, 'data'), path.join(root, 'downloads'));
    t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    const calls = [];
    const service = createArtifactsService({
        concurrency: 2,
        fetchMetadata: async seriesId => {
            calls.push(seriesId);
            if (seriesId === '400') throw new Error('offline');
            if (seriesId === '100') return { description: '总剧情', tags: ['成长', '女性成长'], cover: 'https://img.example/s1.jpg',
                publishedAt: Date.parse('2026-10-25T00:00:00+08:00'), completionStatus: 'completed', episodeLabel: '全71集' };
            return { description: '第二季剧情', tags: ['悬疑'], cover: 'https://img.example/s2.jpg',
                publishedAt: Date.parse('2026-11-01T00:00:00+08:00'), completionStatus: 'ongoing', episodeLabel: '更新至8集' };
        },
        downloadPoster: async url => {
            if (url.includes('s1')) return { buffer: JPEG2, ext: 'jpg' };
            return { buffer: JPEG, ext: 'jpg' };
        },
    });

    // Season 2 first: show poster falls back to current season; tvshow uses season 2 data.
    service.schedule({ store, seriesId: '200', seriesName: 'nova：新星', season: 2, cover: 'https://img.example/s2.jpg', description: '备用' });
    await service.whenIdle();
    const showDir = path.join(store.root, '分集版', 'nova：新星');
    const season2Dir = path.join(showDir, 'nova：新星 第02季');
    assert.equal(fs.existsSync(path.join(season2Dir, 'season.nfo')), true);
    assert.deepEqual(fs.readFileSync(path.join(season2Dir, 'poster.jpg')), JPEG);
    assert.deepEqual(fs.readFileSync(path.join(showDir, 'poster.jpg')), JPEG);
    const season2 = fs.readFileSync(path.join(season2Dir, 'season.nfo'), 'utf8');
    assert.ok(season2.includes('<title>第02季</title>'));
    assert.ok(season2.includes('<seasonnumber>2</seasonnumber>'));
    assert.ok(season2.includes('<plot>第二季剧情</plot>'));
    assert.ok(season2.includes('<premiered>2026-11-01</premiered>'));
    assert.ok(season2.includes('<thumb>https://img.example/s2.jpg</thumb>'));
    const tvshow2 = fs.readFileSync(path.join(showDir, 'tvshow.nfo'), 'utf8');
    assert.ok(tvshow2.includes('<title>nova：新星</title>'));
    assert.ok(tvshow2.includes('<status>连载中</status>'));
    assert.ok(tvshow2.includes('<genre>悬疑</genre>'));
    assert.ok(tvshow2.includes('<uniqueid type="hongguo">200</uniqueid>'));
    assert.ok(tvshow2.includes('<season>-1</season>'));
    assert.ok(tvshow2.includes('<episode>-1</episode>'));

    // Season 1 later replaces the show poster with first-season poster and updates tvshow.nfo.
    service.schedule({ store, seriesId: '100', seriesName: 'nova：新星', season: 1, cover: 'https://img.example/s1.jpg' });
    await service.whenIdle();
    const season1Dir = path.join(showDir, 'nova：新星 第01季');
    assert.deepEqual(fs.readFileSync(path.join(season1Dir, 'poster.jpg')), JPEG2);
    assert.deepEqual(fs.readFileSync(path.join(showDir, 'poster.jpg')), JPEG2);
    const tvshow1 = fs.readFileSync(path.join(showDir, 'tvshow.nfo'), 'utf8');
    assert.ok(tvshow1.includes('<plot>总剧情</plot>'));
    assert.ok(tvshow1.includes('<status>完结</status>'));
    assert.ok(tvshow1.includes('<genre>成长</genre>'));
    assert.ok(tvshow1.includes('<genre>女性成长</genre>'));
    assert.ok(tvshow1.includes('<thumb>https://img.example/s1.jpg</thumb>'));

    // Metadata failure still produces NFO files using fallback info.
    service.schedule({ store, seriesId: '400', seriesName: '离线剧', season: 1, cover: 'https://img.example/x.jpg', description: '离线简介' });
    await service.whenIdle();
    const offlineSeason = fs.readFileSync(path.join(store.root, '分集版', '离线剧', '离线剧 第01季', 'season.nfo'), 'utf8');
    assert.ok(offlineSeason.includes('<plot>离线简介</plot>'));
    assert.ok(offlineSeason.includes('<premiered></premiered>'));
    const offlineShow = fs.readFileSync(path.join(store.root, '分集版', '离线剧', 'tvshow.nfo'), 'utf8');
    assert.ok(offlineShow.includes('<status>完结</status>'));
    assert.ok(offlineShow.includes('<uniqueid type="hongguo">400</uniqueid>'));

    // Complete files are skipped without refetching metadata.
    const before = calls.length;
    const secondService = createArtifactsService({ fetchMetadata: async () => { throw new Error('must not fetch'); }, downloadPoster: async () => null });
    secondService.schedule({ store, seriesId: '100', seriesName: 'nova：新星', season: 1 });
    await secondService.whenIdle();
    assert.equal(calls.length, before);
});

test('nfo: merged output gets the first-season poster and a series-title season.nfo', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-nfo-merge-'));
    const store = new Storage(path.join(root, 'data'), path.join(root, 'downloads'));
    t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    const service = createArtifactsService({
        fetchMetadata: async () => ({
            description: '天才制作人周念…', tags: ['成长', '女性成长', '姐妹情'], cover: 'https://img.example/s1.jpg',
            publishedAt: Date.parse('2026-10-22T00:00:00+08:00'), completionStatus: 'completed', episodeLabel: '全71集',
        }),
        downloadPoster: async url => ({ buffer: url.includes('s1') ? JPEG2 : JPEG, ext: 'jpg' }),
    });

    // Season 1 artifacts exist first (as produced by the downloads).
    service.schedule({ store, seriesId: '7699513062054710296', seriesName: 'nova：新星', season: 1 });
    await service.whenIdle();

    service.scheduleMerged({ store, seriesId: '7699513062054710296', seriesName: 'nova：新星' });
    await service.whenIdle();

    const mergedDir = path.join(store.root, '合集版', 'nova：新星');
    assert.deepEqual(fs.readdirSync(mergedDir).sort(), ['poster.jpg', 'season.nfo']);
    assert.deepEqual(fs.readFileSync(path.join(mergedDir, 'poster.jpg')), JPEG2, 'merged poster is the first-season poster');
    const nfo = fs.readFileSync(path.join(mergedDir, 'season.nfo'), 'utf8');
    assert.ok(nfo.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<season>\n<title>nova：新星</title>'));
    assert.ok(nfo.includes('<plot>天才制作人周念…</plot>'));
    assert.ok(nfo.includes('<status>完结</status>'));
    assert.ok(nfo.includes('<premiered>2026-10-22</premiered>'));
    assert.ok(nfo.includes('<year>2026</year>'));
    assert.ok(nfo.includes('<genre>成长</genre>\n<genre>女性成长</genre>\n<genre>姐妹情</genre>'));
    assert.ok(nfo.includes('<thumb>https://img.example/s1.jpg</thumb>'));
    assert.ok(nfo.includes('<uniqueid type="hongguo">7699513062054710296</uniqueid>'));
    assert.ok(nfo.includes('</season>\n'));

    // Once complete, scheduling again is a no-op (no metadata refetch).
    const second = createArtifactsService({ fetchMetadata: async () => { throw new Error('must not fetch'); }, downloadPoster: async () => null });
    second.scheduleMerged({ store, seriesId: '7699513062054710296', seriesName: 'nova：新星' });
    await second.whenIdle();

    // Merged before season 1 exists: falls back to the metadata cover; when season 1 arrives later the merged poster is replaced.
    service.scheduleMerged({ store, seriesId: '555', seriesName: '离线合并剧' });
    await service.whenIdle();
    const fallbackDir = path.join(store.root, '合集版', '离线合并剧');
    assert.deepEqual(fs.readdirSync(fallbackDir).sort(), ['poster.jpg', 'season.nfo']);
    assert.equal(fs.readFileSync(path.join(fallbackDir, 'season.nfo'), 'utf8').includes('<title>离线合并剧</title>'), true);
    service.schedule({ store, seriesId: '555', seriesName: '离线合并剧', season: 1, cover: 'https://img.example/s1.jpg' });
    await service.whenIdle();
    assert.deepEqual(fs.readFileSync(path.join(fallbackDir, 'poster.jpg')), JPEG2, 'first-season poster replaces the fallback merged poster');
});

test('nfo: merged output is scheduled after a merge completes (and at startup for existing merges)', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-nfo-merge-queue-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const library = new Library({ dataRoot, root: downloadRoot });
    store.library = library;
    const { Queue } = require('./queue.cjs');
    const calls = { scheduled: [], merged: [], season: [] };
    const artifacts = {
        schedule: item => { calls.scheduled.push(item); calls.season.push(item); return Promise.resolve(null); },
        scheduleMerged: item => { calls.merged.push(item); return Promise.resolve(null); },
    };
    const media = {
        series: async id => ({ series_id: String(id), series_title: '测试剧', cover: 'https://img.example/c.jpg', total: 2,
            episodes: [{ vid: '11', vid_index: 1 }, { vid: '12', vid_index: 2 }] }),
        download: async (task, s) => { fs.writeFileSync(s.output(task), Buffer.from('fake-video')); },
        merge: async (task, s) => {
            const parts = task.sources.map(source => fs.readFileSync(path.join(s.root, source.path)));
            fs.writeFileSync(s.output(task), Buffer.concat(parts));
        },
        verify: async () => ({ w: 1080, h: 1920, duration: 1 }), tools: {},
    };
    const settings = { get: () => ({ max_concurrent: 1 }), update: () => {} };
    const queue = new Queue({ store, library, media, settings, autoStart: false, pollMs: 0, artifacts });
    t.after(async () => { await queue.close(); library.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });

    await queue.enqueue({ seriesId: '123', seriesTitle: '测试剧', seriesName: '测试剧', season: 1, episodes: [{ vid: '11', vid_index: 1 }, { vid: '12', vid_index: 2 }], quality: 'auto' });
    queue.drain();
    await waitFor(() => library.count() === 2);
    calls.season.length = 0;

    const started = await queue.startMerge('123', '', {});
    queue.drain();
    await waitFor(() => queue.mergeTasks().some(task => task.id === started.id && task.status === 'completed'));
    assert.equal(calls.merged.length, 1);
    assert.equal(calls.merged[0].seriesId, '123');
    assert.equal(calls.merged[0].seriesName, '测试剧');
    assert.equal(calls.season.some(item => item.season === 1), true, 'season 1 artifacts are ensured before the merged folder');

    // Startup backfill also covers completed merges from older versions.
    calls.merged.length = 0;
    queue.scheduleExistingArtifacts();
    assert.equal(calls.merged.length, 1);
    assert.equal(calls.merged[0].seriesName, '测试剧');
});

test('nfo: queue schedules artifacts on enqueue and startup backfill scans existing downloads', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-nfo-queue-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const { Queue } = require('./queue.cjs');
    const scheduled = [];
    const artifacts = { schedule: item => { scheduled.push(item); return Promise.resolve(null); } };
    const media = {
        series: async id => ({ series_id: String(id), series_title: '测试剧 第二季', cover: 'https://img.example/c.jpg', description: '简介',
            total: 2, episodes: [{ vid: '11', vid_index: 1, title: '一' }, { vid: '12', vid_index: 2, title: '二' }] }),
        download: async () => {}, merge: async () => {}, verify: async () => ({ w: 1080, h: 1920, duration: 1 }), tools: {},
    };
    const settings = { get: () => ({ max_concurrent: 1 }), update: () => {} };
    const queue = new Queue({ store, media, settings, autoStart: false, pollMs: 0, artifacts });
    t.after(async () => { await queue.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试剧 第二季', seriesName: '测试剧', season: 2, episodeOffset: 0,
        episodes: [{ vid: '11', vid_index: 1 }, { vid: '12', vid_index: 2 }], quality: 'auto' });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].seriesId, '123');
    assert.equal(scheduled[0].seriesName, '测试剧');
    assert.equal(scheduled[0].season, 2);
    assert.equal(scheduled[0].cover, 'https://img.example/c.jpg');
    assert.equal(scheduled[0].description, '简介');

    scheduled.length = 0;
    queue.scheduleExistingArtifacts();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].season, 2);
    assert.equal(scheduled[0].seriesName, '测试剧');
});

test('nfo: merged season.nfo is generated from the first season season.nfo and tvshow.nfo without refetching', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-nfo-merge-local-'));
    const store = new Storage(path.join(root, 'data'), path.join(root, 'downloads'));
    t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    const dirs = store.artifactDirs('参照剧', 1);
    const showDir = store.ensureDirectory(dirs.show);
    const seasonDir = store.ensureDirectory(dirs.season);
    fs.writeFileSync(path.join(seasonDir, 'season.nfo'), [
        '<?xml version="1.0" encoding="utf-8"?>', '<season>',
        '<plot>来自第一季 season.nfo</plot>', '<title>第01季</title>',
        '<premiered>2026-01-02</premiered>', '<releasedate>2026-01-02</releasedate>',
        '<year>2026</year>', '<seasonnumber>1</seasonnumber>',
        '<thumb>https://img.example/season.jpg</thumb>', '</season>', '',
    ].join('\n'));
    fs.writeFileSync(path.join(showDir, 'tvshow.nfo'), [
        '<?xml version="1.0" encoding="utf-8"?>', '<tvshow>',
        '<title>参照剧</title>', '<plot></plot>', '<status>连载中</status>',
        '<premiered></premiered>', '<year></year>',
        '<genre>悬疑</genre>', '<genre>奇幻</genre>',
        '<thumb>https://img.example/show.jpg</thumb>',
        '<uniqueid type="hongguo">777</uniqueid>', '<season>-1</season>', '<episode>-1</episode>', '</tvshow>', '',
    ].join('\n'));
    fs.writeFileSync(path.join(seasonDir, 'poster.jpg'), JPEG2);

    let fetched = 0;
    const service = createArtifactsService({
        fetchMetadata: async () => { fetched += 1; throw new Error('must use season.nfo'); },
        downloadPoster: async () => null,
    });
    service.scheduleMerged({ store, seriesId: '999', seriesName: '参照剧' });
    await service.whenIdle();

    const mergedDir = path.join(store.root, '合集版', '参照剧');
    assert.equal(fetched, 0, 'merged nfo does not fetch metadata when first-season nfo files exist');
    const nfo = fs.readFileSync(path.join(mergedDir, 'season.nfo'), 'utf8');
    assert.ok(nfo.includes('<title>参照剧</title>'));
    assert.ok(nfo.includes('<plot>来自第一季 season.nfo</plot>'));
    assert.ok(nfo.includes('<status>连载中</status>'));
    assert.ok(nfo.includes('<premiered>2026-01-02</premiered>'));
    assert.ok(nfo.includes('<year>2026</year>'));
    assert.ok(nfo.includes('<genre>悬疑</genre>\n<genre>奇幻</genre>'));
    assert.ok(nfo.includes('<thumb>https://img.example/season.jpg</thumb>'));
    assert.ok(nfo.includes('<uniqueid type="hongguo">777</uniqueid>'));
    assert.deepEqual(fs.readFileSync(path.join(mergedDir, 'poster.jpg')), JPEG2);

    // An existing merged folder (complete) refreshes its season.nfo from the first season on scheduling.
    const secondService = createArtifactsService({
        fetchMetadata: async () => { throw new Error('must not fetch'); },
        downloadPoster: async () => null,
    });
    fs.writeFileSync(path.join(seasonDir, 'season.nfo'), fs.readFileSync(path.join(seasonDir, 'season.nfo'), 'utf8').replace('来自第一季 season.nfo', '更新后的第一季简介'));
    secondService.scheduleMerged({ store, seriesId: '999', seriesName: '参照剧' });
    await secondService.whenIdle();
    assert.ok(fs.readFileSync(path.join(mergedDir, 'season.nfo'), 'utf8').includes('<plot>更新后的第一季简介</plot>'), 'complete merged folders sync season.nfo from season.nfo');
});
