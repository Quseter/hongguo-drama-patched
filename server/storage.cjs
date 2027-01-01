// Task store backed by SQLite (WAL) so an API process and one or more worker
// processes can share /data safely. Legacy /data/tasks.json is imported once.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { DOWNLOAD_QUALITY_OPTIONS } = require('../core/native/download-quality');
const { parseSeriesTitle, safeSeriesName } = require('../core/native/title-meta');

const ID = /^[a-f0-9-]{36}$/;
const SERIES = /^\d{1,30}$/;
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
// Only unfinished task records (queued / running / failed / stopped, not archived) count toward
// MAX_TASKS: they are the active queue that the scheduler has to walk. Finished downloads are the
// library itself (已下载分集 / 合并) and stay available until the user deletes them; they only count
// toward the absolute MAX_RECORDS safety cap for the whole task database.
const MAX_TASKS = 10000;
const MAX_RECORDS = 60000;
const BACKUP_KEEP = 5;
const LEASE_MS = 60 * 1000;
const CORRUPT = '任务记录损坏，已停止启动以保护记录';

function fail(message, status = 400, code) { const error = Object.assign(new Error(message), { status }); if (code) error.code = code; return error; }

const EXHAUSTED_SOURCE_HINT = /(?:本集取源失败|官网公开片源不提供本集|播放接口返回空响应|匿名播放设备注册失败|请求失败（HTTP (?:404|408|5\d\d)）|网络|超时)/;
const EXHAUSTED_SOURCE_PERMANENT = /(?:不满足|未降级|暂未提供兼容|未选择允许降级|安全校验|仅提供预览|未返回本集片源模型|未返回目录|无法解析|存储|上限|取消|不支持|不可用|权限|目录已改变)/;
// A download that burned its whole automatic-retry budget on a transient source outage (empty App
// response, registration rejected, public page refusing the episode) can be revived once after an
// upgrade/restart so the user does not have to re-submit dozens of episodes by hand.
const SOURCE_REVIVE_GEN = 2;
function isExhaustedSourceFailure(task) {
  if (!task || task.type !== 'download' || task.status !== 'failed' || task.archived === true) return false;
  if (Number(task.retryAt) > 0 || Number(task.sourceAutoReviveGen) >= SOURCE_REVIVE_GEN) return false;
  const message = String(task.error || '');
  // Old builds rejected these hard; the relaxed media checks in 0.1.29 deserve one fresh attempt.
  if (/^(?:实际画面尺寸与片源不一致|Redirected request failed)/.test(message)) return true;
  const retries = Number(task.sourceRetries) || 0;
  const limit = Number(task.sourceRetryLimit) || 0;
  if (!(limit > 0 && retries >= limit)) return false;
  return EXHAUSTED_SOURCE_HINT.test(message) && !EXHAUSTED_SOURCE_PERMANENT.test(message);
}
function safeError(error) {
  if (error?.code === 'ENOSPC') return '存储空间不足';
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) return '存储目录不可写，请检查挂载权限';
  if (['ENOENT', 'ENOTDIR', 'ESTALE'].includes(error?.code)) return '存储路径不可用，请检查挂载';
  return String(error?.message || '操作失败').replace(/https?:\/\/[^\s"'）]+/gi, '[来源地址]').replace(/(?:Bearer\s+|decryption_key\s+)\S+/gi, '[已隐藏]').slice(0, 300);
}
function mountChanged(message) { return fail(message, 409, 'MOUNT_CHANGED'); }
function invalidArtifact() { return fail('已完成视频不可用，请重新下载', 409, 'ARTIFACT_INVALID'); }
// Fingerprints are stored as dev:ino:size:mtimeMs:ctimeMs. On NAS mounts (极空间 zfsv3) the media indexer
// updates ctime shortly after a file is written and inode numbers may be virtualized, so validation only
// compares the byte size: a different or missing file (or a re-encoded file of another length) is rejected.
function artifactSizeOf(fingerprint) {
  const parts = String(fingerprint || '').split(':');
  if (parts.length !== 5) return null;
  const size = Number(parts[2]);
  return Number.isFinite(size) && size >= 0 ? size : null;
}
function assertFields(value, allowed) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) throw fail('请求字段无效');
}
function numericId(value) { if (typeof value !== 'string' || !SERIES.test(value)) throw fail('只支持红果剧集标识'); return value; }
function safeTitle(value) { return String(value || '未命名短剧').normalize('NFKC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(0, 60) || '未命名短剧'; }

function validateTask(task, seen) {
  if (!ID.test(task.id) || seen.has(task.id) || !SERIES.test(task.seriesId) || !['download', 'merge'].includes(task.type) || !statuses.has(task.status)) throw fail('任务记录损坏');
  if (task.type === 'download' && (!SERIES.test(task.vid) || !Number.isInteger(task.episodeIndex) || task.episodeIndex < 1 || !DOWNLOAD_QUALITY_OPTIONS.includes(task.quality))) throw fail('下载记录损坏');
  if (task.type === 'merge' && (!Array.isArray(task.taskIds) || task.taskIds.some(id => !ID.test(id)))) throw fail('合并记录损坏');
  seen.add(task.id);
}

function cancelOwnership(task) { delete task.owner; delete task.leaseUntil; return task; }

class Storage {
  constructor(dataRoot, downloadRoot) {
    this.dataRoot = path.resolve(dataRoot); this.root = path.resolve(downloadRoot);
    for (const dir of [this.dataRoot, this.root]) {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) throw fail('挂载目录不可为符号链接');
    }
    this.dataRoot = fs.realpathSync(this.dataRoot); this.root = fs.realpathSync(this.root);
    this.rootStat = fs.statSync(this.root); this.dataStat = fs.statSync(this.dataRoot);
    this.stateFile = path.join(this.dataRoot, 'tasks.json');
    this.dbFile = path.join(this.dataRoot, 'tasks.db');
    this.db = this.open();
    try {
      this.migrateLegacyJson();
      this.expireStaleRunning();
      this.cleanupTemporary();
      this.migrateLegacyLayout();
      this.reconcileCompleted();
      this.autoMaintain();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // ── task database maintenance ───────────────────────────────────────────────
  taskCounts() {
    const total = this.db.prepare('SELECT count(*) AS n FROM tasks').get().n;
    let archived = 0;
    let pending = 0;
    try {
      archived = this.db.prepare("SELECT count(*) AS n FROM tasks WHERE json_extract(data, '$.archived') = 1").get().n;
      pending = this.db.prepare("SELECT count(*) AS n FROM tasks WHERE status != 'completed' AND COALESCE(json_extract(data, '$.archived'), 0) != 1").get().n;
    } catch {
      const rows = this.db.prepare('SELECT data FROM tasks').all().map(row => JSON.parse(row.data));
      archived = rows.filter(task => task.archived === true).length;
      pending = rows.filter(task => task.archived !== true && task.status !== 'completed').length;
    }
    return { total, archived, active: total - archived, pending };
  }

  backupDir() {
    const dir = path.join(this.dataRoot, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  pruneBackups(dir) {
    try {
      const files = fs.readdirSync(dir).filter(name => /^tasks-.*\.db$/.test(name)).sort();
      for (const name of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch {}
      }
    } catch {}
  }

  // Consistent snapshot via VACUUM INTO (safe while WAL is active), verified before reporting success.
  backupTasks() {
    const dir = this.backupDir();
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    let file = path.join(dir, `tasks-${stamp}.db`);
    for (let i = 1; fs.existsSync(file); i += 1) file = path.join(dir, `tasks-${stamp}-${i}.db`);
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const check = new DatabaseSync(file);
    let ok = false;
    let count = 0;
    try {
      ok = check.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok';
      count = check.prepare('SELECT count(*) AS n FROM tasks').get().n;
    } finally {
      try { check.close(); } catch {}
    }
    if (!ok) {
      try { fs.rmSync(file, { force: true }); } catch {}
      throw fail('任务库备份校验失败');
    }
    this.pruneBackups(dir);
    return { file: path.relative(this.dataRoot, file), bytes: fs.statSync(file).size, count };
  }

  // Flush the WAL and rebuild the file to reclaim space left by deleted/updated rows.
  compactTasks() {
    const sizeOf = () => { try { return fs.statSync(this.dbFile).size; } catch { return 0; } };
    const before = sizeOf();
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { before, after: sizeOf() };
  }

  lastBackupAt(dir) {
    let latest = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^tasks-.*\.db$/.test(name)) continue;
        try { latest = Math.max(latest, fs.statSync(path.join(dir, name)).mtimeMs); } catch {}
      }
    } catch {}
    return latest;
  }

  // When the task database grows large, keep one verified daily backup and compact it on startup.
  autoMaintain() {
    try {
      const counts = this.taskCounts();
      if (counts.total < 8000) return;
      const dir = this.backupDir();
      const backup = Date.now() - this.lastBackupAt(dir) > 24 * 60 * 60 * 1000 ? this.backupTasks() : null;
      const compacted = this.compactTasks();
      const mb = bytes => (bytes / 1048576).toFixed(1);
      console.log(`[storage] 任务库自动维护：共 ${counts.total} 条（已移除归档 ${counts.archived} 条，未完成任务 ${counts.pending} 条）`
        + (backup ? `，已备份到 ${backup.file}（${mb(backup.bytes)} MB，${backup.count} 条）` : '')
        + `，数据库 ${mb(compacted.before)} MB → ${mb(compacted.after)} MB`);
    } catch (error) {
      console.warn(`[storage] 任务库自动维护失败：${error?.message || error}`);
    }
  }

  open() {
    let db;
    try {
      db = new DatabaseSync(this.dbFile);
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = FULL');
      db.exec('CREATE TABLE IF NOT EXISTS tasks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)');
      db.exec('CREATE INDEX IF NOT EXISTS tasks_status_seq ON tasks(status, seq)');
      db.prepare('SELECT count(*) AS n FROM tasks').get();
    } catch (error) {
      try { db?.close(); } catch {}
      throw fail(CORRUPT);
    }
    return db;
  }

  close() { try { this.db.close(); } catch {} }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  rows() { return this.db.prepare('SELECT data FROM tasks ORDER BY seq').all().map(row => JSON.parse(row.data)); }
  row(id) { const row = this.db.prepare('SELECT data FROM tasks WHERE id = ?').get(id); return row ? JSON.parse(row.data) : null; }
  insert(task) { this.db.prepare('INSERT INTO tasks (id, status, type, data) VALUES (?, ?, ?, ?)').run(task.id, task.status, task.type, JSON.stringify(task)); }
  write(task) { const info = this.db.prepare('UPDATE tasks SET status = ?, type = ?, data = ? WHERE id = ?').run(task.status, task.type, JSON.stringify(task), task.id); if (!info.changes) throw fail('任务不存在', 404); }

  get tasks() { return this.rows(); }

  renameLegacy() {
    let target = `${this.stateFile}.migrated`;
    if (fs.existsSync(target)) target = `${this.stateFile}.migrated-${Date.now()}`;
    try { fs.renameSync(this.stateFile, target); } catch {}
  }

  migrateLegacyJson() {
    if (!fs.existsSync(this.stateFile)) return;
    const stat = fs.lstatSync(this.stateFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) throw fail('任务记录文件无效');
    let state; try { state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { throw fail(CORRUPT); }
    if (state.version !== 1 || !Array.isArray(state.tasks) || state.tasks.length > MAX_RECORDS) throw fail(CORRUPT);
    const seen = new Set();
    for (const task of state.tasks) {
      validateTask(task, seen);
      if (task.status === 'running') { task.status = 'interrupted'; task.error = '服务已重启，请手动重试'; }
    }
    const existing = this.db.prepare('SELECT count(*) AS n FROM tasks').get().n;
    if (existing > 0) return;
    if (state.tasks.length) this.tx(() => { for (const task of state.tasks) this.insert(task); this.save(); });
    this.renameLegacy();
  }

  // Running rows without a live lease belong to a process that is gone.
  expireStaleRunning() {
    const now = Date.now();
    this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE status = 'running'").all().map(row => JSON.parse(row.data));
      let changed = false;
      for (const task of rows) {
        if (task.leaseUntil > now) continue;
        Object.assign(task, { status: 'interrupted', progress: 0, error: '服务已重启，请手动重试', updatedAt: new Date().toISOString() });
        cancelOwnership(task);
        this.write(task); changed = true;
      }
      if (changed) this.save();
    });
  }

  checkDataRoot() {
    let stat;
    try {
      stat = fs.lstatSync(this.dataRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.dataStat.dev || stat.ino !== this.dataStat.ino || fs.realpathSync(this.dataRoot) !== this.dataRoot) throw mountChanged('任务目录挂载已变化，请恢复原挂载后重启服务');
    } catch (error) {
      if (error.code === 'MOUNT_CHANGED') throw error;
      throw mountChanged('任务目录挂载已变化，请恢复原挂载后重启服务');
    }
  }

  checkRoot() {
    try {
      const stat = fs.lstatSync(this.root);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.rootStat.dev || stat.ino !== this.rootStat.ino || fs.realpathSync(this.root) !== this.root) throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务');
    } catch (error) {
      if (error.code === 'MOUNT_CHANGED') throw error;
      throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务');
    }
  }
  cleanupTemporary() {
    this.checkRoot();
    let entries;
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); }
    catch { throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务'); }
    const cleanTree = (directory, depth) => {
      let children;
      try { children = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of children) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const target = path.join(directory, entry.name);
        if (/^\.download-[A-Za-z0-9]{6}$/.test(entry.name)) {
          try {
            const stat = fs.lstatSync(target);
            if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(target, { recursive: true, force: true, maxRetries: 2 });
          } catch {}
          continue;
        }
        if (depth > 0) cleanTree(target, depth - 1);
      }
    };
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === '分集版' || entry.name === '合集版') cleanTree(path.join(this.root, entry.name), 2);
      else if (/_\d{1,30}$/.test(entry.name)) cleanTree(path.join(this.root, entry.name), 1);
    }
  }

  // ── localized download naming (no ids in folder/file names) ────────────────
  // 分集版/<剧名>/<剧名> 第NN季/<剧名>SNNENN.mp4
  // 合集版/<剧名>/<剧名>S00ENN.mp4   (ENN = merged season number)
  metaOf(task) {
    const rawTitle = String(task?.seriesTitle || '未命名短剧');
    const explicitName = typeof task?.seriesName === 'string' && task.seriesName.trim() ? task.seriesName.trim() : '';
    const parsedRaw = parseSeriesTitle(rawTitle);
    const parsedName = explicitName ? parseSeriesTitle(explicitName) : parsedRaw;
    let season = Number(task?.season);
    if (!Number.isInteger(season) || season < 1) {
      season = parsedName.seasonFound ? parsedName.season : (parsedRaw.seasonFound ? parsedRaw.season : 1);
    }
    const offsetRaw = Number(task?.episodeOffset);
    const episodeOffset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? Math.min(9999, offsetRaw) : 0;
    const rawSeriesName = explicitName || parsedRaw.name || parsedName.name || rawTitle;
    return {
      seriesName: safeSeriesName(rawSeriesName),
      rawSeriesName,
      season: Math.min(999, season),
      episodeOffset,
    };
  }

  episodeNumberOf(task) {
    const meta = this.metaOf(task);
    return Math.max(1, (Number(task?.episodeIndex) || 0) + meta.episodeOffset);
  }

  episodeWidthOf(task) {
    const direct = Number(task?.episodeWidth);
    if (Number.isInteger(direct) && direct >= 1 && direct <= 6) return direct;
    const meta = this.metaOf(task);
    const total = Number(task?.episodeTotal) || 0;
    const maxEpisode = Math.max(1, total + meta.episodeOffset, this.episodeNumberOf(task));
    return Math.max(2, String(maxEpisode).length);
  }

  artifactDirs(seriesName, season) {
    const name = safeSeriesName(seriesName || '未命名短剧');
    const seasonText = String(Math.min(999, Math.max(1, Number(season) || 1))).padStart(2, '0');
    return {
      seriesName: name,
      seasonText,
      show: path.join('分集版', name),
      season: path.join('分集版', name, `${name} 第${seasonText}季`),
    };
  }

  relativeArtifactPath(task) {
    const meta = this.metaOf(task);
    const dirs = this.artifactDirs(meta.seriesName, meta.season);
    if (task.type === 'merge') {
      return path.join('合集版', dirs.seriesName, `${dirs.seriesName}S00E${dirs.seasonText}.mp4`);
    }
    const width = this.episodeWidthOf(task);
    const episode = String(this.episodeNumberOf(task)).padStart(width, '0');
    return path.join(dirs.season, `${dirs.seriesName}S${dirs.seasonText}E${episode}.mp4`);
  }

  filePath(task) {
    return path.join(this.root, this.relativeArtifactPath(task));
  }

  ensureDirectory(relativeDirectory) {
    this.checkRoot();
    let current = this.root;
    for (const segment of String(relativeDirectory || '').split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try { fs.mkdirSync(current, { mode: 0o750 }); }
        catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
        stat = fs.lstatSync(current);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(current) !== current) {
        throw fail('下载目录不可是符号链接', 409);
      }
    }
    return current;
  }

  directory(task) {
    return this.ensureDirectory(path.dirname(this.relativeArtifactPath(task)));
  }

  artifactPath(task) {
    if (!ID.test(task.id)) throw fail('任务标识无效');
    return path.join(this.directory(task), path.basename(this.relativeArtifactPath(task)));
  }

  output(task) {
    const file = this.artifactPath(task);
    if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) throw fail('目标文件不是普通文件', 409, 'ARTIFACT_INVALID');
    return file;
  }

  // Migrate 0.1.x layout (<title>_<seriesId>/第001集_<taskId>.mp4, 合并_<id>.mp4) to the localized naming.
  // Assigns metadata defaults (parsed title/season, offset 0) and moves existing files; idempotent.
  migrateLegacyLayout() {
    const tasks = this.rows();
    if (!tasks.length) return;
    const maxIndexBySeries = new Map();
    for (const task of tasks) {
      if (task.type !== 'download') continue;
      const index = Number(task.episodeIndex) || 0;
      maxIndexBySeries.set(task.seriesId, Math.max(maxIndexBySeries.get(task.seriesId) || 0, index));
    }
    const changed = new Set();
    const markMeta = (task) => {
      const meta = this.metaOf(task);
      if (task.seriesName !== meta.rawSeriesName) { task.seriesName = meta.rawSeriesName; changed.add(task); }
      if (Number(task.season) !== meta.season) { task.season = meta.season; changed.add(task); }
      if (Number(task.episodeOffset) !== meta.episodeOffset) { task.episodeOffset = meta.episodeOffset; changed.add(task); }
      return meta;
    };
    const refreshFingerprint = (task, file) => {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) return;
        const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        if (task.artifact !== fingerprint) { task.artifact = fingerprint; changed.add(task); }
      } catch {}
    };
    const moveIfNeeded = (task, oldFile, newFile) => {
      if (!oldFile || oldFile === newFile) return false;
      let oldExists = false;
      try { oldExists = fs.existsSync(oldFile); } catch {}
      if (!oldExists) return false;
      let newExists = false;
      try { newExists = fs.existsSync(newFile); } catch {}
      if (newExists) return false;
      try {
        this.ensureDirectory(path.dirname(path.relative(this.root, newFile)));
        fs.renameSync(oldFile, newFile);
      } catch (error) {
        console.warn(`[storage] 旧下载文件迁移失败：${oldFile} → ${newFile}（${error.code || error.message}）`);
        return false;
      }
      changed.add(task);
      // Clean the now-empty legacy series/season folders.
      try { fs.rmdirSync(path.dirname(oldFile)); } catch {}
      try { fs.rmdirSync(path.dirname(path.dirname(oldFile))); } catch {}
      try { fs.rmdirSync(path.join(this.root, `${safeTitle(task.seriesTitle)}_${String(task.seriesId)}`)); } catch {}
      return true;
    };
    const legacyRoot = task => path.join(this.root, `${safeTitle(task.seriesTitle)}_${String(task.seriesId)}`);
    for (const task of tasks) {
      const meta = markMeta(task);
      if (task.type === 'download') {
        if (!Number.isInteger(Number(task.episodeWidth)) || Number(task.episodeWidth) < 1) {
          const maxEpisode = Math.max(1, (maxIndexBySeries.get(task.seriesId) || 0) + meta.episodeOffset);
          const width = Math.max(2, String(maxEpisode).length);
          if (Number(task.episodeWidth) !== width) { task.episodeWidth = width; changed.add(task); }
        }
        const newFile = this.filePath(task);
        const oldFile = path.join(legacyRoot(task), `第${String(task.episodeIndex).padStart(3, '0')}集_${task.id}.mp4`);
        let moved = moveIfNeeded(task, oldFile, newFile);
        if (!moved) {
          // 0.1.5 normalized full-width punctuation (NFKC) in folder names; move such files to the preserved name.
          const nfkcName = safeTitle(meta.rawSeriesName);
          if (nfkcName !== this.metaOf(task).seriesName) {
            const seriesText = String(meta.season).padStart(2, '0');
            const nfkcFile = path.join(this.root, '分集版', nfkcName, `${nfkcName} 第${seriesText}季`, `${nfkcName}S${seriesText}E${String(this.episodeNumberOf(task)).padStart(this.episodeWidthOf(task), '0')}.mp4`);
            moved = moveIfNeeded(task, nfkcFile, newFile);
          }
        }
        if (task.status === 'completed' && (moved || !task.artifact)) refreshFingerprint(task, newFile);
      } else if (task.type === 'merge') {
        const relOutput = path.relative(this.root, this.filePath(task));
        const oldFile = task.output
          ? path.join(this.root, task.output)
          : path.join(legacyRoot(task), `合并_${task.id}.mp4`);
        const newFile = path.join(this.root, relOutput);
        moveIfNeeded(task, oldFile, newFile);
        if (task.output !== relOutput && (task.status === 'completed' || task.status === 'queued' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted')) {
          if (task.status === 'completed' ? fs.existsSync(newFile) || !fs.existsSync(oldFile) : true) {
            task.output = relOutput;
            task.outputName = path.basename(relOutput);
            changed.add(task);
          }
        }
      }
    }
    if (changed.size) {
      this.tx(() => {
        for (const task of changed) this.write(task);
        this.save();
      });
    }
  }
  artifact(task) {
    this.checkRoot();
    const file = this.output(task);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT') throw invalidArtifact();
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) throw invalidArtifact();
    const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (task.artifact) {
        const expectedSize = artifactSizeOf(task.artifact);
        if (expectedSize !== null && expectedSize !== stat.size) throw invalidArtifact();
    }
    return { file, stat, fingerprint };
  }
  complete(task) {
    const { fingerprint } = this.artifact(task);
    this.update(task, { status: 'completed', progress: 100, artifact: fingerprint });
  }
  quarantineArtifact(task) {
    const file = this.artifactPath(task);
    if (!fs.existsSync(file)) return null;
    const target = path.join(path.dirname(file), `.invalid-${task.id}-${Date.now()}-${crypto.randomUUID()}.mp4`);
    fs.renameSync(file, target);
    return target;
  }
  reconcileCompleted() {
    const failed = [], files = new Map(), writes = [];
    const completed = this.db.prepare("SELECT data FROM tasks WHERE status = 'completed' ORDER BY seq").all().map(row => JSON.parse(row.data));
    for (const task of completed) {
      try {
        const { file, fingerprint } = this.artifact(task);
        files.set(task.id, file);
        if (!task.artifact) { task.artifact = fingerprint; writes.push(task); }
      } catch (error) {
        if (error.code === 'MOUNT_CHANGED') throw error;
        if (error.code !== 'ARTIFACT_INVALID') throw error;
        failed.push(task);
        try { this.quarantineArtifact(task); } catch {}
        Object.assign(task, { status: 'interrupted', progress: 0, error: '已完成视频不可用，请重新下载', updatedAt: new Date().toISOString() });
        delete task.artifact;
        writes.push(task);
      }
    }
    if (!writes.length) return { failed, files };
    this.tx(() => { for (const task of writes) this.write(task); this.save(); });
    return { failed, files };
  }
  interruptQueued(message) {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE type = 'download' AND status = 'queued'").all().map(row => JSON.parse(row.data));
      if (!rows.length) return 0;
      const now = new Date().toISOString();
      for (const task of rows) { Object.assign(task, { status: 'interrupted', progress: 0, error: message, updatedAt: now }); this.write(task); }
      this.save();
      return rows.length;
    });
  }
  publicTask(task, verifiedFile = '') {
    const { id, type, seriesId, seriesTitle, episodeTitle, episodeIndex, status, progress, error, createdAt, updatedAt, quality } = task;
    return { id, type, seriesId, seriesTitle, episodeTitle, episodeIndex, status, progress, error, createdAt, updatedAt, quality,
      ...(status === 'completed' ? { file: path.relative(this.root, verifiedFile || this.artifact(task).file) } : {}) };
  }
  save() { this.checkDataRoot(); }
  add(tasks, options = {}) {
    const requested = Number(options?.pendingLimit);
    const pendingLimit = Number.isFinite(requested) && requested >= 100 ? Math.min(50000, Math.floor(requested)) : MAX_TASKS;
    this.tx(() => {
      const counts = this.taskCounts();
      const pendingNew = tasks.reduce((count, task) => count + (task.archived === true || task.status === 'completed' ? 0 : 1), 0);
      if (counts.pending + pendingNew > pendingLimit) throw fail(`未完成的下载任务已达上限（${pendingLimit} 条），请先清理失败或已停止的任务，或在设置里调高「队列任务上限」`, 409);
      if (counts.total + tasks.length > MAX_RECORDS) throw fail('任务库记录已达上限，请备份后维护任务库', 409);
      for (const task of tasks) this.insert(task);
      this.save();
    });
  }
  update(task, changes) {
    const current = this.row(task.id);
    if (!current) throw fail('任务不存在', 404);
    const next = { ...current, ...changes, updatedAt: new Date().toISOString() };
    this.tx(() => { this.write(next); this.save(); });
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, next);
    return task;
  }
  get(id) { const task = this.row(id); if (!task) throw fail('任务不存在', 404); return task; }

  // ── multi-process queue primitives ──────────────────────────────────────────
  nextQueued() {
    const row = this.db.prepare("SELECT data FROM tasks WHERE status = 'queued' ORDER BY seq LIMIT 1").get();
    return row ? JSON.parse(row.data) : null;
  }
  claimNext(owner, leaseMs = LEASE_MS) {
    if (typeof owner !== 'string' || !owner || owner.length > 128) throw fail('任务执行者标识无效');
    return this.tx(() => {
      const now = Date.now();
      let changed = false;
      const stale = this.db.prepare("SELECT data FROM tasks WHERE status = 'running'").all().map(row => JSON.parse(row.data)).filter(task => !(task.leaseUntil > now));
      for (const old of stale) {
        Object.assign(old, { status: 'interrupted', progress: 0, error: '任务执行进程已中止，请手动重试', updatedAt: new Date().toISOString() });
        cancelOwnership(old); this.write(old); changed = true;
      }
      const row = this.db.prepare("SELECT data FROM tasks WHERE status = 'queued' ORDER BY seq LIMIT 1").get();
      if (!row) { if (changed) this.save(); return null; }
      const task = { ...JSON.parse(row.data), status: 'running', progress: 0, error: '', owner, leaseUntil: now + leaseMs, updatedAt: new Date().toISOString() };
      this.write(task);
      this.save();
      return task;
    });
  }
  heartbeat(task, owner, changes = {}, leaseMs = LEASE_MS) {
    const current = this.row(task.id);
    if (!current || current.status !== 'running' || current.owner !== owner) return false;
    const next = { ...current, ...changes, leaseUntil: Date.now() + leaseMs, updatedAt: new Date().toISOString() };
    this.tx(() => { this.write(next); this.save(); });
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, next);
    return true;
  }
  finish(task, owner, changes) {
    const current = this.row(task.id);
    if (!current || current.status !== 'running' || current.owner !== owner) return false;
    const next = cancelOwnership({ ...current, ...changes, updatedAt: new Date().toISOString() });
    if (next.status === 'completed') { delete next.retryAt; delete next.sourceRetries; delete next.sourceRetryLimit; }
    this.tx(() => { this.write(next); this.save(); });
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, next);
    return true;
  }
  completeOwned(task, owner) {
    const current = this.row(task.id);
    if (!current || current.status !== 'running' || current.owner !== owner) return false;
    const { fingerprint } = this.artifact(current);
    return this.finish(task, owner, { status: 'completed', progress: 100, artifact: fingerprint });
  }
  // ── web-shell queue helpers ─────────────────────────────────────────────────
  remove(ids) {
    const valid = ids.filter(id => ID.test(id));
    if (!valid.length) return 0;
    return this.tx(() => {
      const del = this.db.prepare('DELETE FROM tasks WHERE id = ?');
      let removed = 0;
      for (const id of valid) removed += del.run(id).changes ? 1 : 0;
      this.save();
      return removed;
    });
  }
  cancelMany(ids, message) {
    return this.tx(() => {
      const out = [];
      for (const id of ids) {
        const task = this.row(id);
        if (!task || !['queued', 'running'].includes(task.status)) continue;
        Object.assign(task, { status: 'cancelled', error: message, updatedAt: new Date().toISOString() });
        delete task.retryAt; delete task.sourceRetries; delete task.sourceRetryLimit;
        cancelOwnership(task);
        this.write(task); out.push(task);
      }
      if (out.length) this.save();
      return out;
    });
  }
  cancelAllActive(message) {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE status IN ('queued', 'running') OR (type = 'download' AND status = 'failed')").all().map(row => JSON.parse(row.data))
        .filter(task => ['queued', 'running'].includes(task.status) || Number(task.retryAt) > 0);
      const now = new Date().toISOString();
      for (const task of rows) {
        Object.assign(task, { status: 'cancelled', error: message, updatedAt: now });
        delete task.retryAt; delete task.sourceRetries; delete task.sourceRetryLimit;
        cancelOwnership(task);
        this.write(task);
      }
      if (rows.length) this.save();
      return rows;
    });
  }
  // Automatic retry bookkeeping: failed download rows carrying retryAt wait until that timestamp.
  reviveExhaustedSourceRetries() {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE type = 'download' AND status = 'failed'").all()
        .map(row => JSON.parse(row.data)).filter(isExhaustedSourceFailure);
      if (!rows.length) return [];
      const stamp = new Date().toISOString();
      for (const task of rows) {
        Object.assign(task, { status: 'queued', progress: 0, receivedBytes: 0, totalBytes: 0, sourceRetries: 0, sourceAutoRevived: true, sourceAutoReviveGen: SOURCE_REVIVE_GEN, updatedAt: stamp });
        delete task.retryAt; delete task.error; delete task.sourceRetryLimit;
        this.write(task);
      }
      this.save();
      return rows;
    });
  }
  promoteDueRetries(now = Date.now()) {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE type = 'download' AND status = 'failed'").all().map(row => JSON.parse(row.data))
        .filter(task => task.archived !== true && Number(task.retryAt) > 0 && Number(task.retryAt) <= now);
      if (!rows.length) return [];
      const stamp = new Date().toISOString();
      for (const task of rows) {
        Object.assign(task, { status: 'queued', progress: 0, receivedBytes: 0, totalBytes: 0, updatedAt: stamp });
        delete task.retryAt;
        delete task.error;
        this.write(task);
      }
      this.save();
      return rows;
    });
  }
  nextRetryAt() {
    let earliest = 0;
    for (const row of this.db.prepare("SELECT data FROM tasks WHERE type = 'download' AND status = 'failed'").all()) {
      const task = JSON.parse(row.data);
      if (task.archived === true) continue;
      const at = Number(task.retryAt) || 0;
      if (at > 0 && (!earliest || at < earliest)) earliest = at;
    }
    return earliest;
  }
  requeueMany(ids) {
    return this.tx(() => {
      const out = [];
      for (const id of ids) {
        const task = this.row(id);
        if (!task || !['failed', 'cancelled', 'interrupted'].includes(task.status)) continue;
        Object.assign(task, { status: 'queued', progress: 0, error: '', updatedAt: new Date().toISOString() });
        delete task.artifact; delete task.archived; delete task.archivedAt;
        delete task.retryAt; delete task.sourceRetries; delete task.sourceRetryLimit;
        cancelOwnership(task);
        this.write(task); out.push(task);
      }
      if (out.length) this.save();
      return out;
    });
  }
  requeueAll() {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE status IN ('failed', 'cancelled', 'interrupted') ORDER BY seq").all().map(row => JSON.parse(row.data)).filter(task => task.archived !== true);
      const now = new Date().toISOString();
      for (const task of rows) {
        Object.assign(task, { status: 'queued', progress: 0, error: '', updatedAt: now });
        delete task.artifact; delete task.archived; delete task.archivedAt;
        delete task.retryAt; delete task.sourceRetries; delete task.sourceRetryLimit;
        cancelOwnership(task);
        this.write(task);
      }
      if (rows.length) this.save();
      return rows;
    });
  }
  counts() {
    const result = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0, mergeRunning: 0, mergeQueued: 0 };
    for (const row of this.db.prepare('SELECT status, type, count(*) AS n FROM tasks GROUP BY status, type').all()) {
      if (row.type === 'merge') {
        if (row.status === 'running') result.mergeRunning += row.n;
        if (row.status === 'queued') result.mergeQueued += row.n;
      }
      if (Object.prototype.hasOwnProperty.call(result, row.status)) result[row.status] += row.n;
    }
    return result;
  }
  interruptOwned(owner, message) {
    return this.tx(() => {
      const rows = this.db.prepare("SELECT data FROM tasks WHERE status = 'running'").all().map(row => JSON.parse(row.data)).filter(task => task.owner === owner);
      if (!rows.length) return 0;
      const now = new Date().toISOString();
      for (const task of rows) { Object.assign(task, { status: 'interrupted', progress: 0, error: message, updatedAt: now }); cancelOwnership(task); this.write(task); }
      this.save();
      return rows.length;
    });
  }
}
module.exports = { Storage, fail, safeError, assertFields, numericId, safeTitle, LEASE_MS };
