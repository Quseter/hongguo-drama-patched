// Stage-2 "已下载" library: one indexed row per downloaded episode file under 分集版/.
// It is the large, mostly-static counterpart of the task queue: written through when a download
// finishes / is renamed / is merged, and reconciled against the folder tree by scan().
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { safeSeriesName } = require('../core/native/title-meta');

const SIDECAR = '.hongguo-series.json';
const EPISODE_FILE = /^(.+?)S(\d{1,3})E(\d{1,4})\.mp4$/i;
const SEASON_FOLDER = /^(.*?)\s*第(\d{1,3})季$/;

function parseSeasonFolder(name) {
  const match = SEASON_FOLDER.exec(String(name || '').trim());
  return match ? { seriesName: match[1].trim(), season: Number(match[2]) } : null;
}
function parseEpisodeFile(name) {
  const match = EPISODE_FILE.exec(String(name || '').trim());
  return match ? { episodeNumber: Number(match[3]), width: match[3].length, fileSeason: Number(match[2]) } : null;
}
function nowIso() { return new Date().toISOString(); }

class Library {
  constructor({ dataRoot, root }) {
    this.dataRoot = path.resolve(dataRoot);
    this.root = path.resolve(root);
    fs.mkdirSync(this.dataRoot, { recursive: true });
    this.dbFile = path.join(this.dataRoot, 'library.db');
    this.db = new DatabaseSync(this.dbFile);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('CREATE TABLE IF NOT EXISTS episodes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE, data TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS ignored (path TEXT PRIMARY KEY, at TEXT NOT NULL)');
  }

  close() { try { this.db.close(); } catch {} }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  all() { return this.db.prepare('SELECT data FROM episodes ORDER BY seq').all().map(row => JSON.parse(row.data)); }
  get(id) { const row = this.db.prepare('SELECT data FROM episodes WHERE id = ?').get(id); return row ? JSON.parse(row.data) : null; }
  byPath(rel) { const row = this.db.prepare('SELECT data FROM episodes WHERE path = ?').get(rel); return row ? JSON.parse(row.data) : null; }
  count() { return this.db.prepare('SELECT count(*) AS n FROM episodes').get().n; }

  put(entry) {
    this.tx(() => {
      this.db.prepare('DELETE FROM episodes WHERE path = ? AND id != ?').run(entry.path, entry.id);
      this.db.prepare('INSERT INTO episodes (id, path, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, data = excluded.data')
        .run(entry.id, entry.path, JSON.stringify(entry));
      this.db.prepare('DELETE FROM ignored WHERE path = ?').run(entry.path);
    });
    return entry;
  }

  remove(ids) {
    const valid = (ids || []).filter(id => typeof id === 'string' && id);
    if (!valid.length) return 0;
    return this.tx(() => {
      const del = this.db.prepare('DELETE FROM episodes WHERE id = ?');
      let removed = 0;
      for (const id of valid) removed += del.run(id).changes ? 1 : 0;
      return removed;
    });
  }

  // Removing an index entry without deleting the file must not resurrect it on the next scan.
  ignorePaths(paths) {
    const valid = (paths || []).filter(Boolean);
    if (!valid.length) return;
    this.tx(() => {
      const insert = this.db.prepare('INSERT OR REPLACE INTO ignored (path, at) VALUES (?, ?)');
      for (const rel of valid) insert.run(rel, nowIso());
    });
  }
  ignoredPaths() {
    return new Set(this.db.prepare('SELECT path FROM ignored').all().map(row => row.path));
  }

  markMerged(ids, mergeId, at = nowIso()) {
    const targets = (ids || []).filter(Boolean).map(id => this.get(id)).filter(Boolean);
    if (!targets.length) return 0;
    this.tx(() => {
      for (const entry of targets) {
        entry.merged = 1; entry.mergedAt = at; entry.mergeId = String(mergeId || ''); entry.updatedAt = nowIso();
        this.db.prepare('UPDATE episodes SET data = ? WHERE id = ?').run(JSON.stringify(entry), entry.id);
      }
    });
    return targets.length;
  }

  // Entry for a finished download task. `fileRel` is relative to the download root (store.root).
  entryFromTask(store, task, fileRel) {
    const meta = store.metaOf(task);
    const size = Number(String(task.artifact || '').split(':')[2]) || 0;
    return {
      id: task.id, path: fileRel, seriesId: String(task.seriesId || ''), vid: String(task.vid || ''),
      episodeIndex: Number(task.episodeIndex) || 0, episodeNumber: store.episodeNumberOf(task),
      episodeWidth: store.episodeWidthOf(task), episodeOffset: meta.episodeOffset, episodeTotal: Number(task.episodeTotal) || 0,
      seriesTitle: String(meta.rawSeriesName || task.seriesTitle || meta.seriesName || ''), seriesName: meta.seriesName, season: meta.season,
      episodeTitle: String(task.episodeTitle || ''), quality: String(task.quality || 'auto'), cover: String(task.cover || ''),
      size, mtimeMs: 0, merged: 0, mergedAt: '', mergeId: '',
      createdAt: task.createdAt || nowIso(), updatedAt: nowIso(),
    };
  }

  // Metadata sidecar inside the season folder so a later folder scan can still recover seriesId/cover.
  writeSidecar(root, entry) {
    try {
      const dir = path.dirname(path.join(root, entry.path));
      if (!fs.existsSync(dir)) return;
      const payload = { seriesId: entry.seriesId || '', seriesTitle: entry.seriesTitle || '', seriesName: entry.seriesName || '', season: entry.season || 1, cover: entry.cover || '' };
      fs.writeFileSync(path.join(dir, SIDECAR), JSON.stringify(payload), { mode: 0o644 });
    } catch {}
  }

  // Move completed download records from tasks.db into the library (one-time, idempotent) and
  // convert unfinished merge tasks from taskIds to library sources.
  migrateFromTasks(store) {
    const completed = store.tasks.filter(task => task.type === 'download' && task.status === 'completed');
    let migrated = 0;
    if (completed.length) {
      const ids = [];
      this.tx(() => {
        for (const task of completed) {
          ids.push(task.id);
          const rel = store.relativeArtifactPath(task);
          if (this.byPath(rel)) continue; // a file path can only appear once in the library
          const entry = this.entryFromTask(store, task, rel);
          this.db.prepare('DELETE FROM episodes WHERE path = ? AND id != ?').run(entry.path, entry.id);
          this.db.prepare('INSERT INTO episodes (id, path, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, data = excluded.data')
            .run(entry.id, entry.path, JSON.stringify(entry));
          migrated += 1;
        }
      });
      store.remove(ids);
    }
    // Completed merges: mark their source episodes as merged/archived (hidden by default in 已下载).
    for (const task of store.tasks) {
      if (task.type !== 'merge') continue;
      const sources = this.sourcesForMerge(task, store);
      if (!sources.length) continue;
      if (!Array.isArray(task.sources)) store.write({ ...task, sources });
      if (task.status === 'completed') {
        const at = task.updatedAt || task.createdAt || nowIso();
        this.markMerged(sources.map(item => item.id), task.id, at);
      }
    }
    return { migrated };
  }

  // Resolve merge task sources: explicit `sources` array, or legacy `taskIds` (old download task ids).
  sourcesForMerge(task, store) {
    if (Array.isArray(task.sources) && task.sources.length) return task.sources;
    const out = [];
    for (const id of task.taskIds || []) {
      const entry = this.get(id);
      if (entry) { out.push({ id: entry.id, path: entry.path, episodeIndex: entry.episodeIndex, episodeNumber: entry.episodeNumber, quality: entry.quality || 'auto' }); continue; }
      // Fallback for a task that was mid-merge during the upgrade: derive from the task record.
      let legacy = null;
      try { legacy = store.row(id); } catch {}
      if (legacy && legacy.type === 'download') {
        out.push({ id: legacy.id, path: store.relativeArtifactPath(legacy), episodeIndex: legacy.episodeIndex, episodeNumber: store.episodeNumberOf(legacy), quality: legacy.quality || 'auto' });
      }
    }
    return out;
  }

  // Reconcile the index with the files under 分集版/. Only directories are listed (no per-file stat
  // for already indexed episodes) so it stays cheap on NAS mounts. Never deletes media files.
  async scan() {
    const base = path.join(this.root, '分集版');
    let showDirs;
    try { showDirs = await fs.promises.readdir(base, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { added: 0, removed: 0, total: this.count(), missingRoot: true };
      throw error;
    }
    const found = new Map();
    for (const show of showDirs) {
      if (!show.isDirectory() || show.name.startsWith('.')) continue;
      const showPath = path.join(base, show.name);
      let seasonDirs;
      try { seasonDirs = await fs.promises.readdir(showPath, { withFileTypes: true }); } catch { continue; }
      for (const seasonDir of seasonDirs) {
        if (!seasonDir.isDirectory() || seasonDir.name.startsWith('.')) continue;
        const seasonPath = path.join(showPath, seasonDir.name);
        let files;
        try { files = await fs.promises.readdir(seasonPath, { withFileTypes: true }); } catch { continue; }
        let sidecar = null;
        if (files.some(file => file.isFile() && file.name === SIDECAR)) {
          try { sidecar = JSON.parse(await fs.promises.readFile(path.join(seasonPath, SIDECAR), 'utf8')); } catch {}
        }
        const folder = parseSeasonFolder(seasonDir.name);
        for (const file of files) {
          if (!file.isFile() || file.name.startsWith('.') || !/\.mp4$/i.test(file.name)) continue;
          found.set(path.join('分集版', show.name, seasonDir.name, file.name), { showName: show.name, seasonPath, fileName: file.name, sidecar, folder });
        }
      }
    }
    const existing = new Map(this.all().map(entry => [entry.path, entry]));
    const ignored = this.ignoredPaths();
    const save = [], removeIds = [];
    let added = 0, refreshed = 0;
    for (const [rel, info] of found) {
      const prev = existing.get(rel);
      if (prev) {
        existing.delete(rel);
        if (!prev.size) {
          try { const stat = await fs.promises.stat(path.join(this.root, rel)); prev.size = stat.size; prev.mtimeMs = stat.mtimeMs; save.push(prev); refreshed += 1; } catch {}
        }
        continue;
      }
      if (ignored.has(rel)) continue; // removed by the user from 已下载 without deleting the file
      const parsed = parseEpisodeFile(info.fileName) || {};
      let stat;
      try { stat = await fs.promises.stat(path.join(this.root, rel)); } catch { continue; }
      if (!stat.isFile()) continue;
      const seriesName = safeSeriesName(info.sidecar?.seriesName || info.folder?.seriesName || info.showName);
      const season = Number(info.sidecar?.season) || info.folder?.season || parsed.fileSeason || 1;
      const episodeNumber = parsed.episodeNumber || 0;
      const seriesId = /^\d{1,30}$/.test(String(info.sidecar?.seriesId || '')) ? String(info.sidecar.seriesId) : '';
      save.push({
        id: crypto.randomUUID(), path: rel, seriesId, vid: '',
        episodeIndex: episodeNumber, episodeNumber, episodeWidth: Math.max(2, parsed.width || 2),
        episodeOffset: 0, episodeTotal: 0,
        seriesTitle: String(info.sidecar?.seriesTitle || seriesName), seriesName, season,
        episodeTitle: '', quality: 'auto', cover: String(info.sidecar?.cover || info.sidecar?.thumb || ''),
        size: stat.size, mtimeMs: stat.mtimeMs, merged: 0, mergedAt: '', mergeId: '',
        createdAt: nowIso(), updatedAt: nowIso(),
      });
      added += 1;
    }
    for (const [rel, entry] of existing) { if (!found.has(rel)) removeIds.push(entry.id); }
    const vanishedIgnored = [...ignored].filter(rel => !found.has(rel));
    if (save.length) this.tx(() => {
      for (const entry of save) {
        this.db.prepare('DELETE FROM episodes WHERE path = ? AND id != ?').run(entry.path, entry.id);
        this.db.prepare('INSERT INTO episodes (id, path, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, data = excluded.data')
          .run(entry.id, entry.path, JSON.stringify(entry));
      }
    });
    if (removeIds.length) this.remove(removeIds);
    if (vanishedIgnored.length) this.tx(() => { const del = this.db.prepare('DELETE FROM ignored WHERE path = ?'); for (const rel of vanishedIgnored) del.run(rel); });
    return { added, removed: removeIds.length, refreshed, total: this.count() };
  }
}

module.exports = { Library, SIDECAR };
