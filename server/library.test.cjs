'use strict';
// Stage-2 library tests: migration from tasks.db, folder scan discovery/reconciliation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Storage } = require('./storage.cjs');
const { Library } = require('./library.cjs');

function setup(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-library-'));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    const store = new Storage(dataRoot, downloadRoot);
    const library = new Library({ dataRoot, root: downloadRoot });
    store.library = library;
    t.after(() => {
        library.close(); store.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    return { root, dataRoot, downloadRoot, store, library };
}

function insertCompletedTask(store, downloadRoot, { id, seriesId = '123', seriesTitle = '测试短剧', vid = '1001', episodeIndex = 1, season = 1, archived = false }) {
    const now = new Date().toISOString();
    const task = {
        id, type: 'download', seriesId, seriesTitle, vid, episodeIndex, episodeTitle: '第' + episodeIndex + '集标题',
        quality: 'auto', status: 'completed', progress: 100, error: '', createdAt: now, updatedAt: now,
        ...(archived ? { archived: true, archivedAt: now } : {}),
    };
    const rel = store.relativeArtifactPath(task);
    const file = path.join(downloadRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'video-' + vid);
    const stat = fs.lstatSync(file);
    task.artifact = stat.dev + ':' + stat.ino + ':' + stat.size + ':' + stat.mtimeMs + ':' + stat.ctimeMs;
    store.insert(task);
    store.save();
    return { task, rel, file };
}

test('library: startup migration moves completed downloads out of tasks.db and marks merged episodes', async t => {
    const { store, library, downloadRoot } = setup(t);
    const a = insertCompletedTask(store, downloadRoot, { id: crypto.randomUUID(), vid: '1001', episodeIndex: 1 });
    const b = insertCompletedTask(store, downloadRoot, { id: crypto.randomUUID(), vid: '1002', episodeIndex: 2, archived: true });
    const mergeId = crypto.randomUUID();
    const now = new Date().toISOString();
    store.insert({ id: mergeId, type: 'merge', seriesId: '123', seriesTitle: '测试短剧', seriesName: '测试短剧', season: 1, episodeOffset: 0,
        taskIds: [a.task.id, b.task.id], total: 2, status: 'completed', progress: 100, output: path.join('合集版', '测试短剧', '测试短剧S00E01.mp4'), outputName: '测试短剧S00E01.mp4', createdAt: now, updatedAt: now });
    store.save();
    // A queued merge from before the upgrade still only references taskIds.
    const pendingMergeId = crypto.randomUUID();
    store.insert({ id: pendingMergeId, type: 'merge', seriesId: '123', seriesTitle: '测试短剧', seriesName: '测试短剧', season: 1, episodeOffset: 0,
        taskIds: [b.task.id], total: 1, status: 'queued', progress: 0, createdAt: now, updatedAt: now });
    store.save();

    const result = library.migrateFromTasks(store);
    assert.equal(result.migrated, 2);
    assert.equal(store.tasks.filter(task => task.type === 'download').length, 0, 'completed downloads leave the task table');
    const entries = library.all().sort((x, y) => x.episodeIndex - y.episodeIndex);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].id, a.task.id);
    assert.equal(entries[0].path, a.rel);
    assert.equal(entries[0].seriesId, '123');
    assert.equal(entries[0].size, 'video-1001'.length);
    assert.equal(entries[0].merged, 1, 'episodes of a completed merge are archived');
    assert.equal(entries[0].mergeId, mergeId);
    assert.equal(entries[1].merged, 1);
    const completedMerge = store.get(mergeId);
    assert.equal(completedMerge.sources.length, 2);
    assert.equal(completedMerge.sources[0].path, a.rel);
    const pendingMerge = store.get(pendingMergeId);
    assert.equal(pendingMerge.sources.length, 1);
    assert.equal(pendingMerge.sources[0].id, b.task.id);
    // Idempotent: running again changes nothing.
    assert.equal(library.migrateFromTasks(store).migrated, 0);
    assert.equal(library.count(), 2);
    store.close();
    library.close();
});

test('library: folder scan discovers unindexed files, honours sidecar metadata and drops removed files', async t => {
    const { library, downloadRoot } = setup(t);
    const seasonDir = path.join(downloadRoot, '分集版', '扫描剧', '扫描剧 第02季');
    fs.mkdirSync(seasonDir, { recursive: true });
    fs.writeFileSync(path.join(seasonDir, '.hongguo-series.json'), JSON.stringify({ seriesId: '456', seriesTitle: '扫描剧', seriesName: '扫描剧', season: 2, cover: 'https://img.example/c.jpg' }));
    fs.writeFileSync(path.join(seasonDir, '扫描剧S02E01.mp4'), 'one');
    fs.writeFileSync(path.join(seasonDir, '扫描剧S02E02.mp4'), 'two');
    fs.writeFileSync(path.join(seasonDir, 'poster.jpg'), 'poster');
    // A second show without a sidecar: metadata is derived from the folder/file names.
    const bareDir = path.join(downloadRoot, '分集版', '无标记剧', '无标记剧 第01季');
    fs.mkdirSync(bareDir, { recursive: true });
    fs.writeFileSync(path.join(bareDir, '无标记剧S01E005.mp4'), 'five');

    const first = await library.scan();
    assert.equal(first.added, 3);
    assert.equal(first.removed, 0);
    assert.equal(first.total, 3);
    const entries = library.all().sort((x, y) => x.seriesName.localeCompare(y.seriesName) || x.episodeIndex - y.episodeIndex);
    const scanned = entries.filter(entry => entry.seriesName === '扫描剧');
    assert.equal(scanned.length, 2);
    assert.equal(scanned[0].seriesId, '456');
    assert.equal(scanned[0].season, 2);
    assert.equal(scanned[0].episodeIndex, 1);
    assert.equal(scanned[0].cover, 'https://img.example/c.jpg');
    assert.equal(scanned[0].size, 3);
    const bare = entries.find(entry => entry.seriesName === '无标记剧');
    assert.equal(bare.seriesId, '');
    assert.equal(bare.season, 1);
    assert.equal(bare.episodeIndex, 5);
    assert.equal(bare.episodeNumber, 5);
    assert.equal(bare.episodeWidth, 3);

    // Idempotent: nothing new the second time.
    const second = await library.scan();
    assert.equal(second.added, 0);
    assert.equal(second.removed, 0);
    assert.equal(second.total, 3);

    // A file deleted from the folder leaves the index on the next scan.
    fs.rmSync(path.join(bareDir, '无标记剧S01E005.mp4'));
    const third = await library.scan();
    assert.equal(third.removed, 1);
    assert.equal(third.total, 2);

    // A file hidden by the user (removed from 已下载 without deleting it) must not come back.
    library.ignorePaths([scanned[0].path]);
    library.remove([scanned[0].id]);
    const fourth = await library.scan();
    assert.equal(fourth.added, 0, 'ignored file is not re-added');
    assert.equal(fourth.total, 1);
});
