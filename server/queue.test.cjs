'use strict';
// Queue + HTTP download flow tests. Media is faked so the tests never touch the network or ffmpeg.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('./storage.cjs');
const { Queue } = require('./queue.cjs');
const { Library } = require('./library.cjs');
const { createApp } = require('./index.cjs');

const TOKEN = 'q'.repeat(40);
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

const EPISODES = [
    { vid: '1001', vid_index: 1, title: '开端' },
    { vid: '1002', vid_index: 2, title: '发展' },
    { vid: '1003', vid_index: 3, title: '结局' },
];

function fakeMedia(overrides = {}) {
    const calls = { download: [] };
    const media = {
        calls,
        series: async id => ({ series_id: String(id), series_title: '测试短剧', cover: 'https://example.com/cover.jpg', total: 3, episodes: EPISODES.map(ep => ({ ...ep })) }),
        download: async (task, store, signal, update) => {
            calls.download.push(task.vid);
            update(20);
            await tick(5);
            if (signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR' });
            update(60);
            await tick(5);
            if (signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR' });
            const output = store.output(task);
            fs.writeFileSync(output, Buffer.from(`fake-video:${task.vid}`));
            update(99);
        },
        merge: async (task, store, signal, update) => {
            update(10, { stage: 'joining', stageText: '正在合并', done: 1, method: '无损快速合并' });
            await tick(5);
            if (signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR' });
            const parts = (task.sources || []).map(source => fs.readFileSync(path.join(store.root, source.path)));
            fs.writeFileSync(store.output(task), Buffer.concat(parts));
            update(98, { stage: 'completed', stageText: '合并完成', done: task.total || task.taskIds.length, method: '无损快速合并' });
        },
        verify: async () => ({ w: 1080, h: 1920, duration: 10 }),
        tools: { ffmpeg: '', ffprobe: '', librempeg: '' },
        ...overrides,
    };
    return media;
}

function settingsWith(values = {}) {
    const current = { max_concurrent: 2, max_concurrent_transcode: 1, download_quality: 'auto', ...values };
    return { get: () => ({ ...current }), update: patch => Object.assign(current, patch) };
}

async function waitFor(check, { timeout = 4000, interval = 15 } = {}) {
    const started = Date.now();
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() - started > timeout) throw new Error('waitFor timed out');
        await tick(interval);
    }
}

function setup(t, options = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-queue-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const library = new Library({ dataRoot, root: downloadRoot });
    store.library = library;
    const events = [];
    const media = options.media || fakeMedia();
    const queue = new Queue({
        store, library, media, settings: settingsWith(options.settings), autoStart: options.autoStart === true, pollMs: 0,
        ...(options.retryDelays ? { retryDelays: options.retryDelays } : {}),
        fileUrl: id => `http://files.test/${id}`,
        broadcast: (event, data) => events.push({ event, data }),
    });
    t.after(async () => {
        await queue.close();
        library.close();
        store.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    return { root, dataRoot, downloadRoot, store, library, queue, media, events };
}

test('queue: enqueue dedupes, drains to completion and emits desktop-shaped events', async t => {
    const { store, library, queue, events } = setup(t);
    const first = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1, title: '开端' }, { vid: '1002', vid_index: 2, title: '发展' }], quality: 'auto' });
    assert.equal(first.added, 2);
    assert.equal(first.requested, 2);
    const again = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1, title: '开端' }, { vid: '1003', vid_index: 3, title: '结局' }], quality: 'auto' });
    assert.equal(again.added, 1, 'existing queued episode is reused, only the new one is added');
    assert.equal(store.tasks.filter(task => task.type === 'download').length, 3);

    queue.drain();
    // Finished downloads leave 下载任务 (stage 1) and become 已下载 library rows (stage 2).
    await waitFor(() => library.count() === 3);
    assert.equal(queue.listTasks().length, 0, 'completed tasks are no longer listed as queue tasks');
    const entries = library.all().sort((a, b) => a.episodeIndex - b.episodeIndex);
    assert.equal(entries.length, 3);
    for (const entry of entries) {
        assert.equal(entry.seriesId, '123');
        assert.ok(fs.existsSync(path.join(store.root, entry.path)));
        assert.equal(entry.size > 0, true);
    }
    const listed = await queue.libraryList();
    assert.equal(listed.length, 1, '已下载 groups the season into one row');
    assert.equal(listed[0].total, 3);
    assert.equal(listed[0].series_name, '测试短剧');
    assert.deepEqual(listed[0].episodes.map(ep => ep.vid_index), [1, 2, 3]);
    assert.equal(events.filter(e => e.event === 'download-task-added').length, 3);
    assert.equal(events.filter(e => e.event === 'download-progress').length > 0, true);
    assert.equal(events.filter(e => e.event === 'download-completed').length, 3);
    assert.equal(events.some(e => e.event === 'download-queue-changed'), true);
    assert.equal(events.some(e => e.event === 'library-changed'), true);

    // completed episodes are not downloaded again (served from the library)
    const third = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' });
    assert.equal(third.added, 0);
    assert.equal(third.reused, 1);
    assert.equal(library.count(), 3);

    // invalid input is rejected
    await assert.rejects(() => queue.enqueue({ seriesId: '123', seriesTitle: 'x', episodes: [{ vid: '9999', vid_index: 9 }] }), /不属于本剧/);
    await assert.rejects(() => queue.enqueue({ seriesId: 'abc', episodes: [{ vid: '1001', vid_index: 1 }] }), /只支持红果剧集标识/);
    await assert.rejects(() => queue.enqueue({ seriesId: '123', episodes: [] }), /未选择集数/);
});

test('queue: failure is recorded, retry requeues, stop and pause/resume behave like the desktop queue', async t => {
    let failures = 1;
    const media = fakeMedia({
        download: async (task, store, signal, update) => {
            update(30);
            if (task.vid === '1003' && failures > 0) { failures -= 1; throw new Error('模拟取源失败'); }
            if (task.vid === '1002') {
                await tick(150);
                if (signal.aborted) throw new Error('任务已取消');
            }
            if (signal.aborted) throw new Error('任务已取消');
            fs.writeFileSync(store.output(task), Buffer.from(`fake:${task.vid}`));
            update(100);
        },
    });
    const { store, queue, events } = setup(t, { media, settings: { max_concurrent: 1 } });
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1003', vid_index: 3, title: '结局' }] });
    queue.drain();
    await waitFor(() => queue.listTasks().every(task => ['completed', 'failed'].includes(task.status)));
    const failed = queue.listTasks().find(task => task.status === 'failed');
    assert.ok(failed);
    assert.match(failed.error, /模拟取源失败/);
    assert.equal(events.some(e => e.event === 'download-failed' && e.data.id === failed.id), true);

    const retried = queue.retry(failed.id);
    assert.equal(retried.success, true);
    assert.equal(retried.count, 1);
    queue.drain();
    await waitFor(() => queue.listTasks().every(task => task.status === 'completed'));

    // stop a queued task
    const queued = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1002', vid_index: 2, title: '发展' }] });
    const queuedId = queued.tasks[0].id;
    const stopped = queue.stop(queuedId);
    assert.equal(stopped.success, true);
    assert.equal(store.get(queuedId).status, 'cancelled');
    assert.equal(queue.listTasks().find(task => task.id === queuedId).status, 'stopped');
    assert.equal(queue.stop(queuedId).success, false, 'stopped tasks cannot be stopped again');

    // retry it, let it start, then pause all while it is running
    assert.equal(queue.retry(queuedId).success, true);
    queue.drain();
    await waitFor(() => store.get(queuedId).status === 'running');
    const paused = queue.pauseAll();
    assert.equal(paused.success, true);
    assert.equal(paused.count, 1);
    await waitFor(() => store.get(queuedId).status === 'cancelled');
    assert.equal(queue.queueStatus().active, 0);
    await tick(30);
    assert.equal(store.get(queuedId).status, 'cancelled', 'aborted run must not overwrite the paused state');

    const resumed = queue.resumeAll();
    assert.equal(resumed.success, true);
    assert.equal(resumed.count, 1);
    queue.drain();
    await waitFor(() => queue.library.get(queuedId) !== null);
    assert.equal(events.filter(e => e.event === 'download-completed' && e.data.id === queuedId).length, 1);
});

test('queue: storage usage, series library and file deletion', async t => {
    const { store, library, queue } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);

    const usage = await queue.storageUsage();
    assert.equal(usage.success, true);
    assert.equal(usage.totalFiles, 2);
    assert.ok(usage.totalBytes > 0);
    assert.equal(usage.series.length, 1);
    assert.equal(usage.series[0].series_id, '123');
    assert.equal(usage.series[0].files, 2);

    const series = await queue.seriesList({ downloadedOnly: true });
    assert.equal(series.length, 1);
    assert.equal(series[0].completed, 2);
    assert.equal(series[0].series_title, '测试短剧');
    assert.deepEqual(series[0].episodes.map(ep => ep.status), ['completed', 'completed']);

    const entries = library.all().sort((a, b) => a.episodeIndex - b.episodeIndex);
    const removedFile = path.join(store.root, entries[0].path);
    const keptFile = path.join(store.root, entries[1].path);
    const removed = queue.removeTasks([entries[0].id], { deleteFiles: true });
    assert.equal(removed.success, true);
    assert.equal(removed.count, 1);
    assert.equal(removed.fileCount, 1);
    assert.ok(removed.freed > 0);
    assert.equal(library.get(entries[0].id), null);
    assert.equal(fs.existsSync(removedFile), false);
    assert.equal(fs.existsSync(keptFile), true);

    const episodeDelete = queue.deleteEpisodeFile('123', 2);
    assert.equal(episodeDelete.success, true);
    assert.equal(episodeDelete.freed > 0, true);
    assert.equal(library.count(), 0);
    assert.equal(queue.listTasks().length, 0);
});

test('merge: start, run, publish and optionally delete sources', async t => {
    const { store, library, queue, events } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);

    const started = await queue.startMerge('123', '', { compatible: false });
    assert.equal(started.success, true);
    assert.equal(started.count, 2);
    assert.equal(events.some(e => e.event === 'merge-task-added'), true);
    await assert.rejects(() => queue.startMerge('123', '', {}), /已有合并任务/);

    queue.drain();
    await waitFor(() => queue.mergeTasks().some(task => task.id === started.id && task.status === 'completed'));
    const mergeTask = queue.mergeTasks().find(task => task.id === started.id);
    assert.equal(mergeTask.progress, 100);
    assert.equal(mergeTask.done, 2);
    const mergedFile = store.output(store.get(started.id));
    assert.equal(fs.readFileSync(mergedFile, 'utf8'), 'fake-video:1001fake-video:1002');
    assert.equal(events.some(e => e.event === 'merge-completed' && e.data.id === started.id), true);
    assert.equal((await queue.storageUsage()).series[0].merged, 1);
    // Stage 3: merged episodes are archived in the library (hidden by default in 已下载, still indexed).
    assert.equal(library.count(), 2);
    assert.equal(library.all().every(entry => entry.merged === 1 && entry.mergeId === started.id), true);
    const listed = await queue.libraryList();
    assert.equal(listed[0].mergedAll, true);
    assert.equal(listed[0].merged, 2);

    // completed merge records can be removed
    assert.equal(queue.deleteMergeTask(started.id).success, true);
    assert.equal(queue.mergeTasks().length, 0);

    // deleteSources removes the source downloads after a successful merge
    const second = await queue.startMerge('123', '', { deleteSources: true });
    assert.equal(second.success, true);
    queue.drain();
    await waitFor(() => queue.mergeTasks().some(task => task.id === second.id && task.status === 'completed'));
    assert.equal(queue.listTasks().length, 0);
    assert.equal(library.count(), 0, 'deleted sources leave the library');
    const completed = events.find(e => e.event === 'merge-completed' && e.data.id === second.id);
    assert.equal(completed.data.cleanedCount, 2);
});

test('merge: require1080 refuses low resolution episodes', async t => {
    const media = fakeMedia({ verify: async () => ({ w: 720, h: 1280, duration: 10 }) });
    const { library, queue } = setup(t, { media });
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);
    await assert.rejects(() => queue.startMerge('123', '', { require1080: true }), /未达到 1080P/);
    assert.equal(queue.mergeTasks().length, 0);
});

test('queue: API and worker instances sharing one store never double-download', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-multi-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const storeA = new Storage(dataRoot, downloadRoot);
    const storeB = new Storage(dataRoot, downloadRoot);
    const library = new Library({ dataRoot, root: downloadRoot });
    storeA.library = library; storeB.library = library;
    let calls = 0;
    const media = fakeMedia({
        download: async (task, store, signal, update) => {
            calls += 1;
            update(40);
            await tick(15);
            fs.writeFileSync(store.output(task), Buffer.from('multi:' + task.vid));
            update(100);
        },
    });
    const queueA = new Queue({ store: storeA, library, media, settings: settingsWith({ max_concurrent: 2 }), autoStart: false });
    const queueB = new Queue({ store: storeB, library, media, settings: settingsWith({ max_concurrent: 2 }), autoStart: false });
    t.after(async () => {
        await queueA.close(); await queueB.close();
        library.close(); storeA.close(); storeB.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    const submitted = await queueA.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: EPISODES, quality: 'auto' });
    assert.equal(submitted.added, 3);
    queueA.drain(); queueB.drain();
    await waitFor(() => library.count() === 3);
    assert.equal(calls, 3, 'each episode is downloaded exactly once across both instances');
    assert.equal(queueA.listTasks().length, 0);
    assert.equal(queueB.listTasks().length, 0);
});

test('http: download channels, task events, signed file URLs with range support', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-http-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot, autoStart: false, pollMs: 0, media: fakeMedia() });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    t.after(async () => {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });

    const call = async (channel, args = []) => {
        const response = await fetch(base + '/api/rpc/' + channel, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
            body: JSON.stringify({ args }),
        });
        return (await response.json()).result;
    };

    const queued = await call('hongguo-download-batch', [{ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1, title: '开端' }, { vid: '1002', vid_index: 2, title: '发展' }], quality: 'auto' }]);
    assert.deepEqual(queued, { success: true, count: 2, requested: 2, reused: 0, renamed: 0 });

    const status0 = await call('get-queue-status');
    assert.equal(status0.queued, 2);
    assert.equal(status0.maxConcurrent, 3, 'default settings carry max_concurrent = 3');

    app.queue.drain();
    const groups = await waitFor(async () => {
        const list = await call('get-library');
        return list.length === 1 && list[0].total === 2 ? list : null;
    });
    const entryIds = groups[0].episodes.map(ep => ep.id);
    assert.equal((await call('get-queue-status')).active, 0);
    assert.equal((await call('get-download-tasks')).length, 0, 'finished downloads moved to 已下载');

    const episodes = await call('get-series-episodes', ['123']);
    assert.equal(episodes.success, true);
    assert.equal(episodes.data.episodes[0].status, 'completed');
    assert.equal(episodes.data.episodes[2].status, 'missing');
    const fileUrl = episodes.data.episodes[0].fileUrl;
    assert.match(fileUrl, /^\/api\/files\/[a-f0-9-]{36}\?sig=[a-f0-9]{40}$/);

    const full = await fetch(base + fileUrl);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal(await full.text(), 'fake-video:1001');

    const partial = await fetch(base + fileUrl, { headers: { Range: 'bytes=0-3' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 0-3/15');
    assert.equal(await partial.text(), 'fake');

    const denied = await fetch(base + fileUrl.replace(/sig=[a-f0-9]+/, 'sig=' + '0'.repeat(40)));
    assert.equal(denied.status, 401);
    const deniedMissing = await fetch(base + '/api/files/' + entryIds[0]);
    assert.equal(deniedMissing.status, 401);

    const storage = await call('get-storage-usage');
    assert.equal(storage.success, true);
    assert.equal(storage.totalFiles, 2);
    const summary = await call('get-series-list', [{ downloadedOnly: true }]);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].completed, 2);
    const ffmpeg = await call('get-ffmpeg-status');
    assert.equal(ffmpeg.success, true);

    // pause/stop/delete over RPC
    const single = await call('download-single-episode', ['123', 3, 'auto']);
    assert.equal(single.success, true);
    const singleTask = app.store.tasks.find(task => task.episodeIndex === 3);
    const stopped = await call('stop-download', [singleTask.id]);
    assert.equal(stopped.success, true);
    assert.equal((await call('get-download-tasks')).find(task => task.id === singleTask.id).status, 'stopped');
    const deleted = await call('delete-tasks', [[entryIds[0]], { deleteFiles: true }]);
    assert.equal(deleted.success, true);
    assert.equal(deleted.count, 1);
    assert.equal(deleted.fileCount, 1);
    const afterDelete = await call('get-download-tasks');
    assert.equal(afterDelete.length, 1, 'only the stopped single-episode task remains in 下载任务');
    assert.equal(afterDelete[0].status, 'stopped');
    const afterLibrary = await call('get-library');
    assert.equal(afterLibrary[0].total, 1, 'one completed episode left in 已下载');
    const merged = await call('merge-series', ['123', '', {}]);
    assert.equal(merged.success, true);
    assert.equal(merged.count, 1, 'only the remaining completed episode is merged');
    assert.equal((await call('get-merge-tasks')).length, 1);
    app.queue.drain();
    await waitFor(async () => (await call('get-merge-tasks'))[0]?.status === 'completed');
    const cancelled = await call('cancel-merge', [merged.id]);
    assert.equal(cancelled.success, false, 'finished merges cannot be cancelled');
    assert.equal((await call('delete-merge-task', [merged.id])).success, true);
    assert.equal((await call('get-merge-tasks')).length, 0);
});

test('queue: api role consumes downloads automatically and reports byte progress', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-api-role-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const baseMedia = fakeMedia();
    const media = {
        ...baseMedia,
        download: async (task, store, signal, update) => {
            update(10, { receivedBytes: 100, totalBytes: 1000 });
            await tick(20);
            update(50, { receivedBytes: 500, totalBytes: 1000 });
            await tick(20);
            fs.writeFileSync(store.output(task), Buffer.from('role-api-video'));
            update(99, { receivedBytes: 1000, totalBytes: 1000 });
        },
    };
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot, role: 'api', media });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    t.after(async () => {
        await app.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    const call = async (channel, args = []) => {
        const response = await fetch(base + '/api/rpc/' + channel, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
            body: JSON.stringify({ args }),
        });
        return (await response.json()).result;
    };

    const queued = await call('hongguo-download-batch', [{ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1, title: '开端' }], quality: 'auto' }]);
    assert.equal(queued.success, true);
    // No manual drain(): the api role must consume its own queue and move the result into the library.
    const groups = await waitFor(async () => {
        const list = await call('get-library');
        return list.length === 1 && list[0].total === 1 ? list : null;
    });
    assert.equal(groups[0].episodes[0].size, 'role-api-video'.length);
    assert.equal(groups[0].series_name, '测试短剧');
    assert.equal((await call('get-download-tasks')).length, 0);
});

test('storage: artifact survives NAS ctime bumps but rejects a size change', async t => {
    const crypto = require('node:crypto');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-artifact-'));
    const store = new Storage(path.join(root, 'data'), path.join(root, 'downloads'));
    t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    const now = new Date().toISOString();
    const task = {
        id: crypto.randomUUID(), type: 'download', seriesId: '123', seriesTitle: '测试短剧', cover: '', vid: '1001',
        episodeIndex: 1, episodeTitle: '开端', quality: 'auto', status: 'queued', progress: 0, error: '', createdAt: now, updatedAt: now,
    };
    store.insert(task);
    store.save();
    const file = store.output(task);
    fs.writeFileSync(file, 'video-bytes');
    store.complete(store.get(task.id));
    const stored = store.get(task.id);
    assert.equal(stored.status, 'completed');
    assert.equal(store.artifact(stored).stat.size, 11);

    // Simulates 极空间 indexing: ctime changes while the file content stays intact.
    fs.chmodSync(file, 0o600);
    assert.equal(store.artifact(store.get(task.id)).stat.size, 11);

    // A truncated/replaced file is still rejected.
    fs.appendFileSync(file, 'x');
    assert.throws(() => store.artifact(store.get(task.id)), error => error.code === 'ARTIFACT_INVALID');
});

test('merge: multi-series batch queues in order and runs one merge at a time', async t => {
    const { store, library, queue, events } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '第一部', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }], quality: 'auto' });
    await queue.enqueue({ seriesId: '456', seriesTitle: '第二部', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }, { vid: '1003', vid_index: 3 }], quality: 'auto' });
    queue.drain();
    await waitFor(() => library.count() === 5);

    const batch = await queue.startMergeMany([{ seriesId: '123' }, { seriesId: '456' }], {});
    assert.equal(batch.success, true);
    assert.equal(batch.count, 2);
    assert.equal(batch.episodeCount, 5);
    assert.deepEqual(batch.items.map(item => item.seriesId), ['123', '456']);
    const queued = queue.mergeTasks();
    assert.equal(queued.length, 2);
    assert.equal(queued.every(task => task.status === 'queued'), true);

    // Same series cannot be added twice in one batch.
    await assert.rejects(() => queue.startMergeMany([{ seriesId: '123' }, { seriesId: '123' }], {}), /不能重复/);

    queue.drain();
    await waitFor(() => queue.mergeTasks().every(task => task.status === 'completed'));
    const completedOrder = events.filter(event => event.event === 'merge-completed').map(event => event.data.id);
    assert.deepEqual(completedOrder, batch.items.map(item => item.id), 'merges finish strictly in the submitted order');
    assert.equal(fs.readFileSync(store.output(store.get(batch.items[0].id)), 'utf8'), 'fake-video:1001fake-video:1002');
    assert.equal(fs.readFileSync(store.output(store.get(batch.items[1].id)), 'utf8'), 'fake-video:1001fake-video:1002fake-video:1003');

    // Explicit episode subset merges only the selected episodes, in episode order.
    const ep2 = library.all().find(entry => entry.seriesId === '456' && entry.episodeIndex === 2);
    const ep3 = library.all().find(entry => entry.seriesId === '456' && entry.episodeIndex === 3);
    const subset = await queue.startMergeMany([{ seriesId: '456', taskIds: [ep3.id, ep2.id] }], {});
    assert.equal(subset.items[0].total, 2);
    queue.drain();
    const subsetId = subset.items[0].id;
    await waitFor(() => queue.mergeTasks().some(task => task.id === subsetId && task.status === 'completed'));
    assert.equal(fs.readFileSync(store.output(store.get(subsetId)), 'utf8'), 'fake-video:1002fake-video:1003');
});

test('naming: confirmed metadata drives localized episode and merge paths without ids', async t => {
    const { store, library, queue, dataRoot, downloadRoot } = setup(t);
    await queue.enqueue({
        seriesId: '123', seriesTitle: '原始 标题 第二季', seriesName: '我的剧名', season: 2, episodeOffset: 10,
        episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }], quality: 'auto',
    });
    const tasks = store.tasks.filter(task => task.type === 'download').sort((a, b) => a.episodeIndex - b.episodeIndex);
    assert.equal(tasks[0].seriesName, '我的剧名');
    assert.equal(tasks[0].season, 2);
    assert.equal(tasks[0].episodeOffset, 10);
    assert.equal(store.relativeArtifactPath(tasks[0]), path.join('分集版', '我的剧名', '我的剧名 第02季', '我的剧名S02E11.mp4'));
    assert.equal(store.relativeArtifactPath(tasks[1]), path.join('分集版', '我的剧名', '我的剧名 第02季', '我的剧名S02E12.mp4'));
    assert.equal(store.relativeArtifactPath(tasks[0]).includes(tasks[0].id), false);

    queue.drain();
    await waitFor(() => library.count() === 2);
    const entry = library.get(tasks[0].id);
    assert.equal(entry.path, path.join('分集版', '我的剧名', '我的剧名 第02季', '我的剧名S02E11.mp4'));
    assert.equal(entry.episodeNumber, 11);
    assert.equal(entry.season, 2);
    assert.equal(fs.existsSync(path.join(store.root, entry.path)), true);
    const listed = await queue.libraryList();
    assert.equal(listed[0].episodes[0].episode_code, 'S02E11');

    const merged = await queue.startMerge('123', '', {});
    assert.equal(merged.outputName, '我的剧名S00E02.mp4');
    assert.equal(merged.output, path.join('合集版', '我的剧名', '我的剧名S00E02.mp4'));
    queue.drain();
    await waitFor(() => queue.mergeTasks().some(task => task.id === merged.id && task.status === 'completed'));
    assert.equal(fs.existsSync(store.filePath(store.get(merged.id))), true);

    // Merged outputs from older versions named S01Exx are migrated to S00Exx on startup.
    const oldRel = path.join('合集版', '我的剧名', '我的剧名S01E02.mp4');
    const oldFile = path.join(store.root, oldRel);
    fs.renameSync(store.filePath(store.get(merged.id)), oldFile);
    store.write({ ...store.get(merged.id), output: oldRel, outputName: '我的剧名S01E02.mp4' });
    store.close();
    const reopened = new Storage(dataRoot, downloadRoot);
    try {
        const row = reopened.get(merged.id);
        assert.equal(row.output, path.join('合集版', '我的剧名', '我的剧名S00E02.mp4'));
        assert.equal(row.outputName, '我的剧名S00E02.mp4');
        assert.equal(fs.existsSync(path.join(reopened.root, row.output)), true);
        assert.equal(fs.existsSync(oldFile), false);
    } finally { reopened.close(); }
});

test('naming: title season recognition defaults to season 1 and pads episodes by max episode number', async t => {
    const { titleMeta } = {};
    const meta = require('../core/native/title-meta');
    assert.deepEqual([meta.parseSeriesTitle('闪婚老伴是豪门 第二季').name, meta.parseSeriesTitle('闪婚老伴是豪门 第二季').season], ['闪婚老伴是豪门', 2]);
    assert.deepEqual([meta.parseSeriesTitle('某某（第12季）').name, meta.parseSeriesTitle('某某（第12季）').season], ['某某', 12]);
    assert.deepEqual([meta.parseSeriesTitle('某某 Season 2').name, meta.parseSeriesTitle('某某 Season 2').season], ['某某', 2]);
    assert.deepEqual([meta.parseSeriesTitle('普通剧名').name, meta.parseSeriesTitle('普通剧名').season], ['普通剧名', 1]);
    assert.equal(meta.parseSeriesTitle('普通剧名').seasonFound, false);

    const { store, queue } = setup(t);
    await queue.enqueue({
        seriesId: '123', seriesTitle: '普通剧名', seriesName: '普通剧名', season: 1, episodeOffset: 0,
        episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto',
    });
    const task = store.tasks.find(item => item.type === 'download');
    // fake media reports total = 3, so max episode is 3 → 2-digit padding (minimum 2 digits).
    assert.equal(store.relativeArtifactPath(task), path.join('分集版', '普通剧名', '普通剧名 第01季', '普通剧名S01E01.mp4'));

    // A 100+ episode series pads to 3 digits.
    const many = [];
    for (let i = 1; i <= 3; i++) many.push({ vid: String(1000 + i), vid_index: 100 + i });
    const detailMedia = {
        series: async id => ({ series_id: String(id), series_title: '长剧', total: 120, episodes: many }),
        download: async (task, st) => { fs.writeFileSync(st.output(task), 'x'); updateNoop(); },
        merge: async () => {}, verify: async () => ({ w: 1080, h: 1920, duration: 10 }), tools: { ffmpeg: '', ffprobe: '', librempeg: '' },
    };
    function updateNoop() {}
    const wideQueue = new Queue({ store, media: detailMedia, settings: settingsWith(), autoStart: false, pollMs: 0 });
    t.after(async () => { await wideQueue.close(); });
    await wideQueue.enqueue({ seriesId: '777', seriesTitle: '长剧', seriesName: '长剧', season: 1, episodeOffset: 0, episodes: [{ vid: '1001', vid_index: 101 }], quality: 'auto' });
    const wideTask = store.tasks.find(item => item.seriesId === '777');
    assert.equal(store.relativeArtifactPath(wideTask), path.join('分集版', '长剧', '长剧 第01季', '长剧S01E101.mp4'));
});

test('storage: legacy layout files are migrated to localized names on startup', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-migrate-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const id = require('node:crypto').randomUUID();
    const now = new Date().toISOString();
    const legacyDir = path.join(downloadRoot, '测试剧 第三季_123');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, `第001集_${id}.mp4`);
    fs.writeFileSync(legacyFile, 'legacy-video-bytes');
    const stat = fs.lstatSync(legacyFile);
    const legacyTask = {
        id, type: 'download', seriesId: '123', seriesTitle: '测试剧 第三季', cover: '', vid: '1001', episodeIndex: 1,
        episodeTitle: '开端', quality: 'auto', status: 'completed', progress: 100, error: '', createdAt: now, updatedAt: now,
        artifact: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
    };
    store.insert(legacyTask);
    store.save();
    store.close();

    const migrated = new Storage(dataRoot, downloadRoot);
    t.after(() => { migrated.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    const task = migrated.get(id);
    assert.equal(task.status, 'completed');
    assert.equal(task.seriesName, '测试剧');
    assert.equal(task.season, 3);
    assert.equal(task.episodeOffset, 0);
    const expected = path.join('分集版', '测试剧', '测试剧 第03季', '测试剧S03E01.mp4');
    assert.equal(migrated.relativeArtifactPath(task), expected);
    assert.equal(fs.existsSync(path.join(downloadRoot, expected)), true);
    assert.equal(fs.readFileSync(path.join(downloadRoot, expected), 'utf8'), 'legacy-video-bytes');
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(migrated.artifact(task).stat.size, 18);
});

test('download task listings only include unfinished work while finished downloads live in the library', async t => {
    const { library, queue } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);

    // 下载任务 lists queue rows only; the folder-backed library answers 已下载 without touching tasks.
    assert.equal(queue.listTasks().length, 0);
    const listed = await queue.libraryList();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].total, 2);
    assert.equal(listed[0].mergedAll, false);

    // The folder scan is idempotent: everything already indexed, nothing added or removed.
    const scan = await queue.rescanLibrary();
    assert.equal(scan.success, true);
    assert.equal(scan.added, 0);
    assert.equal(scan.removed, 0);
    assert.equal(scan.total, 2);
});

test('library: removing an index row keeps the file, scan does not re-add it, and merge still works', async t => {
    const { store, library, queue } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);
    const entries = library.all().sort((a, b) => a.episodeIndex - b.episodeIndex);
    const firstFile = path.join(store.root, entries[0].path);
    const keptFile = path.join(store.root, entries[1].path);
    const before = fs.readFileSync(firstFile, 'utf8');

    // Removing the index row without deleting the file keeps the media but hides it from 已下载.
    const removed = queue.removeTasks([entries[0].id], { deleteFiles: false });
    assert.equal(removed.success, true);
    assert.equal(removed.count, 1);
    assert.equal(removed.fileCount, 0);
    assert.equal(library.get(entries[0].id), null);
    assert.equal(fs.readFileSync(firstFile, 'utf8'), before);

    // A folder scan must not resurrect the removed episode, while the remaining one is still indexed.
    const scan = await queue.rescanLibrary();
    assert.equal(scan.added, 0);
    assert.equal(scan.removed, 0);
    assert.equal(library.count(), 1);

    // 合并整部剧 still sees and merges the remaining library episode.
    const started = await queue.startMerge('123', '', { compatible: false });
    assert.equal(started.success, true);
    assert.equal(started.count, 1);
    queue.drain();
    await waitFor(() => queue.mergeTasks().some(task => task.id === started.id && task.status === 'completed'));
    assert.equal(fs.readFileSync(store.output(store.get(started.id)), 'utf8'), 'fake-video:1002');

    // Asking for the removed episode again downloads it and brings it back into 已下载.
    const again = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' });
    assert.equal(again.added, 1);
    queue.drain();
    await waitFor(() => library.count() === 2);
    assert.equal(fs.existsSync(keptFile), true);
});

test('queue: removing a stopped task drops its queue record and resumeAll does not bring it back', async t => {
    const media = fakeMedia({ download: async () => { throw new Error('下载失败'); } });
    const { queue } = setup(t, { media });
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }] });
    queue.drain();
    await waitFor(() => queue.listTasks().some(task => task.status === 'failed'));
    const id = queue.listTasks()[0].id;
    assert.equal(queue.archiveTasks([id]).success, true);
    assert.equal(queue.listTasks().length, 0);
    assert.equal(queue.resumeAll().count, 0);
    assert.equal(queue.listTasks().length, 0);
});

test('queue: temporary source failures schedule bounded automatic retries and can be stopped or paused', async t => {
    const sourceError = () => Object.assign(new Error('本集取源失败：App：播放接口返回空响应，原因尚未确认；网页：官网公开片源不提供本集'), {
        code: 'SOURCE_UNAVAILABLE', sources: [
            { source: 'app_race', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
            { source: 'app', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
            { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
        ],
    });
    let attempts = 0;
    const media = fakeMedia({
        download: async (task, store, signal, update) => {
            update(10);
            if (task.vid === '1001') {
                attempts += 1;
                if (attempts === 1) throw sourceError();
            }
            if (task.vid === '1002' || task.vid === '1003') throw sourceError();
            fs.writeFileSync(store.output(task), Buffer.from(`fake:${task.vid}`));
            update(100);
        },
    });
    const { store, library, queue, events } = setup(t, { media, settings: { max_concurrent: 1 }, retryDelays: { rejection: [50, 90] } });

    // 1) transient empty response waits for its retry slot, then succeeds
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }] });
    queue.drain();
    const taskOf = vid => queue.listTasks().find(task => task.hongguoInfo?.vid === vid);
    await waitFor(() => taskOf('1001')?.status === 'failed' && taskOf('1001')?.retryAt);
    const waiting = taskOf('1001');
    assert.equal(waiting.sourceRetries, 1);
    assert.equal(waiting.sourceRetryLimit, 2);
    assert.match(waiting.error, /自动重试（1\/2）/);
    const failedEvent = events.find(e => e.event === 'download-failed' && e.data.id === waiting.id);
    assert.ok(failedEvent && failedEvent.data.retryAt > 0, 'download-failed event carries retryAt for the waiting UI');
    await tick(90);
    queue.drain();
    await waitFor(() => library.get(waiting.id) !== null);
    assert.equal(queue.listTasks().some(task => task.id === waiting.id), false, 'completed task leaves the queue');

    // 2) bounded retries: after the configured attempts the task stays failed without a retry slot
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => taskOf('1002')?.retryAt);
    assert.equal(taskOf('1002').sourceRetries, 1);
    await tick(80);
    queue.drain();
    await waitFor(() => taskOf('1002')?.retryAt && taskOf('1002').sourceRetries === 2);
    await tick(130);
    queue.drain();
    await waitFor(() => taskOf('1002')?.status === 'failed' && !taskOf('1002').retryAt);
    assert.equal(store.get(taskOf('1002').id).sourceRetries, 2);

    // 3) stopping a waiting task cancels its automatic retry
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1003', vid_index: 3 }] });
    queue.drain();
    await waitFor(() => taskOf('1003')?.retryAt);
    const id3 = taskOf('1003').id;
    const stopped = queue.stop(id3);
    assert.equal(stopped.success, true);
    assert.equal(store.get(id3).status, 'cancelled');
    assert.equal(store.get(id3).retryAt, undefined);
    assert.equal(taskOf('1003').status, 'stopped');
});

test('maintenance: backup + compact keeps records and archived history does not count toward the task limit', async t => {
    const { store, library, dataRoot, queue } = setup(t);
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }] });
    queue.drain();
    await waitFor(() => library.count() === 2);
    const ids = library.all().map(entry => entry.id);
    const paths = ids.map(id => path.join(store.root, library.get(id).path));
    const before = paths.map(file => fs.readFileSync(file, 'utf8'));

    // Simulate a task table whose archived history already fills the old 10k row ceiling.
    store.tx(() => {
        const insert = store.db.prepare('INSERT INTO tasks (id, status, type, data) VALUES (?, ?, ?, ?)');
        for (let i = 0; i < 9990; i += 1) {
            const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
            const row = JSON.stringify({ id, type: 'download', seriesId: '999', vid: '9' + i, episodeIndex: i + 1, quality: 'auto', status: 'completed', archived: true, progress: 100 });
            insert.run(id, 'completed', 'download', row);
        }
    });
    const counts = store.taskCounts();
    assert.deepEqual({ total: counts.total, archived: counts.archived, pending: counts.pending }, { total: 9990, archived: 9990, pending: 0 });

    // The queue is empty, so a new download can always be queued regardless of archived history.
    const more = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1003', vid_index: 3 }], quality: 'auto' });
    assert.equal(more.added, 1);

    const result = queue.maintainTasks();
    assert.equal(result.success, true);
    assert.ok(result.backup.file.startsWith('backups'));
    assert.equal(result.backup.count, 9991);
    assert.equal(fs.existsSync(path.join(dataRoot, result.backup.file)), true, 'backup file is written under data/backups');
    assert.equal(store.taskCounts().total, 9991, 'maintenance never deletes records');
    assert.deepEqual(paths.map(file => fs.readFileSync(file, 'utf8')), before, 'download files are untouched');

    // Removing the 已下载 rows keeps the files and leaves the queue untouched.
    assert.equal(queue.archiveTasks(ids).success, true);
    assert.equal(library.count(), 0);
    assert.equal(paths.every(file => fs.existsSync(file)), true);
    assert.equal(queue.listTasks().length, 1);
});

test('enqueue: corrected name/season renames finished files and re-downloads missing ones', async t => {
    const { store, library, queue } = setup(t);
    const title = '全球杀机:我在宿舍杀穿诡异第五季';
    await queue.enqueue({ seriesId: '123', seriesTitle: title, episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }], quality: 'auto' });
    queue.drain();
    await waitFor(() => library.count() === 2);
    const entries = library.all().sort((a, b) => a.episodeIndex - b.episodeIndex);
    const [first, second] = entries;
    // ASCII colon in the API title becomes the full-width "：" so this season shares the show's folder.
    assert.equal(first.seriesName, '全球杀机：我在宿舍杀穿诡异');
    const firstPath = path.join(store.root, first.path);
    const oldShowDir = path.dirname(path.dirname(firstPath));
    assert.ok(firstPath.includes('全球杀机：我在宿舍杀穿诡异'));

    // Same name/season again: fully reused, no re-download.
    const same = await queue.enqueue({ seriesId: '123', seriesTitle: title, episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }], quality: 'auto' });
    assert.equal(same.added, 0);
    assert.equal(same.reused, 2);
    assert.equal(same.renamed, 0);
    assert.equal(queue.listTasks().length, 0);

    // Corrected name: one finished file is moved to the new path, the missing one is re-downloaded.
    fs.rmSync(firstPath);
    const corrected = await queue.enqueue({
        seriesId: '123', seriesTitle: title, seriesName: '改过的剧名', season: 5, episodeOffset: 0,
        episodes: [{ vid: '1001', vid_index: 1 }, { vid: '1002', vid_index: 2 }], quality: 'auto',
    });
    assert.equal(corrected.renamed, 1, 'the finished file is renamed to the corrected path');
    assert.equal(corrected.added, 1, 'the missing file is queued again');
    assert.equal(corrected.requeued, 1);
    queue.drain();
    await waitFor(() => library.count() === 2);
    const after = library.all();
    const moved = after.find(entry => entry.vid === '1002');
    const redownloaded = after.find(entry => entry.vid === '1001');
    assert.ok(moved.path.includes('改过的剧名'));
    assert.ok(redownloaded.path.includes('改过的剧名'));
    assert.equal(fs.readFileSync(path.join(store.root, redownloaded.path), 'utf8'), 'fake-video:1001');
    assert.equal(fs.existsSync(path.join(store.root, moved.path)), true);
    assert.equal(fs.existsSync(oldShowDir), false, 'the old empty show folder is cleaned up');
    assert.equal(queue.listTasks().length, 0);
    assert.equal(second.id, moved.id);
});

test('limit: finished downloads are library entries and never count toward the task limit', async t => {
    const { store, queue } = setup(t);
    store.tx(() => {
        const insert = store.db.prepare('INSERT INTO tasks (id, status, type, data) VALUES (?, ?, ?, ?)');
        for (let i = 0; i < 9995; i += 1) {
            const id = `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const row = JSON.stringify({ id, type: 'download', seriesId: '999', vid: `7${i}`, episodeIndex: i + 1, quality: 'auto', status: 'completed', progress: 100 });
            insert.run(id, 'completed', 'download', row);
        }
    });
    const counts = store.taskCounts();
    assert.deepEqual({ active: counts.active, pending: counts.pending }, { active: 9995, pending: 0 });

    // A library of ~10k finished episodes (the real 极空间 library) must still accept new downloads.
    const queued = await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' });
    assert.equal(queued.added, 1);

    // Unfinished records are the queue that the limit guards.
    const second = setup(t);
    second.store.tx(() => {
        const insert = second.store.db.prepare('INSERT INTO tasks (id, status, type, data) VALUES (?, ?, ?, ?)');
        for (let i = 0; i < 10000; i += 1) {
            const id = `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const row = JSON.stringify({ id, type: 'download', seriesId: '998', vid: `6${i}`, episodeIndex: i + 1, quality: 'auto', status: 'queued', progress: 0 });
            insert.run(id, 'queued', 'download', row);
        }
    });
    await assert.rejects(
        () => second.queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' }),
        error => error.status === 409 && /未完成的下载任务已达上限/.test(error.message),
    );

    // The cap is configurable through settings (max_queue_tasks, default 10000).
    const third = setup(t, { settings: { max_queue_tasks: 100 } });
    third.store.tx(() => {
        const insert = third.store.db.prepare('INSERT INTO tasks (id, status, type, data) VALUES (?, ?, ?, ?)');
        for (let i = 0; i < 100; i += 1) {
            const id = '40000000-0000-4000-8000-' + String(i).padStart(12, '0');
            const row = JSON.stringify({ id, type: 'download', seriesId: '997', vid: '5' + i, episodeIndex: i + 1, quality: 'auto', status: 'queued', progress: 0 });
            insert.run(id, 'queued', 'download', row);
        }
    });
    await assert.rejects(
        () => third.queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' }),
        error => error.status === 409 && /未完成的下载任务已达上限（100 条）/.test(error.message),
    );
});

test('queue: registration HTTP 400 retries, exhausted source failures revive once after restart, permanent errors stay failed', async t => {
    const registrationError = () => Object.assign(new Error('本集取源失败：App 多节点竞速：匿名播放设备注册失败（HTTP 400）；App：匿名播放设备注册失败（HTTP 400）；网页：官网公开片源不提供本集，需在官方 App 观看'), {
        code: 'SOURCE_UNAVAILABLE', sources: [
            { source: 'app_race', code: 'HTTP_400', registrationFailure: 'HTTP_400', message: '匿名播放设备注册失败（HTTP 400）' },
            { source: 'app', code: 'HTTP_400', registrationFailure: 'HTTP_400', message: '匿名播放设备注册失败（HTTP 400）' },
            { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
        ],
    });
    let attempts = 0;
    const media = fakeMedia({
        download: async (task, store, signal, update) => {
            attempts += 1;
            if (attempts <= 3) throw registrationError();
            fs.writeFileSync(store.output(task), Buffer.from(`fake:${task.vid}`));
            update(100);
        },
    });
    const first = setup(t, { media, settings: { max_concurrent: 1 }, retryDelays: { rejection: [40, 60] } });
    await first.queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1001', vid_index: 1 }], quality: 'auto' });
    first.queue.drain();
    const taskOf = vid => first.queue.listTasks().find(task => task.hongguoInfo?.vid === vid);
    await waitFor(() => taskOf('1001')?.retryAt);
    assert.equal(taskOf('1001').sourceRetries, 1);
    assert.match(taskOf('1001').error, /自动重试（1\/2）/);
    await tick(60);
    first.queue.drain();
    await waitFor(() => taskOf('1001')?.retryAt && taskOf('1001').sourceRetries === 2);
    await tick(90);
    first.queue.drain();
    await waitFor(() => taskOf('1001')?.status === 'failed' && !taskOf('1001')?.retryAt);
    const failedId = taskOf('1001').id;
    assert.equal(first.store.get(failedId).sourceRetries, 2);

    // A permanent quality refusal is never revived.
    await first.queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', episodes: [{ vid: '1002', vid_index: 2 }], quality: '1080p' });
    const permanentId = first.queue.listTasks().find(task => task.hongguoInfo?.vid === '1002').id;
    first.store.update(first.store.get(permanentId), { status: 'failed', error: '本集取源失败（所选清晰度 1080p，未降级）：App：本集暂无满足 1080p 的片源', sourceRetries: 2, sourceRetryLimit: 2 });
    assert.equal(first.store.reviveExhaustedSourceRetries().length, 1, 'only the transient source failure is revived');

    // Restart: a new queue instance revives the exhausted task once and finishes it.
    const restarted = new Queue({
        store: first.store, library: first.library, media, settings: settingsWith({ max_concurrent: 1 }), autoStart: false, pollMs: 0,
        retryDelays: { rejection: [40, 60] }, broadcast: () => {}, fileUrl: id => `http://files.test/${id}`,
    });
    t.after(() => restarted.close());
    restarted.start();
    assert.equal(restarted.listTasks().find(task => task.id === failedId).status, 'pending');
    assert.equal(first.store.get(failedId).status, 'queued');
    const revivedTask = first.store.get(failedId);
    assert.equal(revivedTask.sourceAutoRevived, true);
    assert.equal(revivedTask.sourceRetries, 0);
    restarted.drain();
    await waitFor(() => first.library.get(failedId) !== null);
    assert.equal(first.store.get(permanentId).status, 'failed', 'permanent failure stays failed after restart');
    assert.equal(first.store.reviveExhaustedSourceRetries().length, 0, 'a task is revived at most once');
});

test('queue: repeated all-empty App responses trip the global source breaker, probe once, then recover on success', async t => {
    const outage = () => Object.assign(new Error('本集取源失败：App 多节点竞速：播放接口返回空响应，原因尚未确认；App：播放接口返回空响应，原因尚未确认；网页：官网公开片源不提供本集，需在官方 App 观看'), {
        code: 'SOURCE_UNAVAILABLE', sources: [
            { source: 'app_race', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
            { source: 'app', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
            { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
        ],
    });
    const sixEpisodes = [
        ...EPISODES.map(e => ({ ...e })),
        { vid: '1004', vid_index: 4, title: '番外一' }, { vid: '1005', vid_index: 5, title: '番外二' }, { vid: '1006', vid_index: 6, title: '番外三' },
    ];
    let attempts = 0;
    const media = fakeMedia({
        series: async id => ({ series_id: String(id), series_title: '测试短剧', cover: 'https://example.com/cover.jpg', total: 6, episodes: sixEpisodes.map(ep => ({ ...ep })) }),
        download: async (task, store, signal, update) => {
            attempts += 1;
            await tick(5);
            if (attempts <= 4) throw outage();
            fs.writeFileSync(store.output(task), Buffer.from(`fake:${task.vid}`));
            update(100);
        },
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-breaker-'));
    const dataRoot = path.join(root, 'data'), downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const library = new Library({ dataRoot, root: downloadRoot });
    store.library = library;
    const queue = new Queue({
        store, library, media, settings: settingsWith({ max_concurrent: 3 }), autoStart: false, pollMs: 0,
        retryDelays: { rejection: [5000, 5000] },
        sourceBreaker: { threshold: 2, initialMs: 80, maxMs: 120 },
        broadcast: () => {}, fileUrl: id => `http://files.test/${id}`,
    });
    t.after(async () => { await queue.close(); library.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); });
    await queue.enqueue({ seriesId: '123', seriesTitle: '测试短剧', quality: 'auto', episodes: sixEpisodes });
    queue.drain();
    await waitFor(() => attempts === 3 && queue.active.size === 0);
    assert.ok(queue.sourceCooldownUntil > Date.now(), 'breaker enters cooldown after repeated empty responses');
    assert.equal(attempts, 3, 'no new task is claimed while cooling down');
    queue.drain();
    await tick(20);
    assert.equal(attempts, 3);

    // After the cooldown only a single probe task runs; another empty answer doubles the cooldown.
    await tick(110);
    queue.drain();
    await waitFor(() => attempts === 4 && queue.active.size === 0);
    assert.ok(queue.sourceCooldownUntil > Date.now(), 'failed probe backs off again');
    assert.equal(queue.sourceProbe, false);
    assert.equal(queue.sourceCooldownMs, 120, 'cooldown doubles and respects the cap');
    queue.drain();
    await tick(20);
    assert.equal(attempts, 4, 'still cooling after the failed probe');

    // The next probe succeeds, the breaker lifts and the remaining queued episode completes too.
    await tick(150);
    queue.drain();
    await waitFor(() => library.count() === 2 && attempts === 6);
    assert.equal(queue.sourceProbe, false);
    assert.equal(queue.sourceCooldownMs, 0);
    assert.equal(queue.sourceStreak, 0);
});
