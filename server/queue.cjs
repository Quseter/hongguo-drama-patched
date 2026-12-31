// Web-shell download queue: wraps the shared SQLite task store and the media pipeline,
// adds the desktop-compatible task/merge views and pushes SSE events through `broadcast`.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fail, safeError, numericId, safeTitle } = require('./storage.cjs');
const { normalizeDownloadQuality } = require('../core/native/download-quality');
const { normalizeDownloadMeta, safeSeriesName } = require('../core/native/title-meta');
const { downloadTaskView } = require('../core/native/download-task-view');

const MAX_EPISODES = 1000;
// MAX_TASKS caps the unfinished queue; completed downloads are the library and only count toward MAX_RECORDS.
const MAX_TASKS = 10000;
const MAX_RECORDS = 60000;
const LEASE_MS = 60 * 1000;
// Episode "titles" from 红果 are whole plot summaries (hundreds of characters). They are truncated in
// the task view so a 10k-episode library does not ship tens of MB of prose with every refresh.
const shortText = (value, max = 60) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

const STATUS_MAP = {
  queued: 'pending',
  running: 'downloading',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'stopped',
  interrupted: 'stopped',
};

// Bounded automatic retry windows for temporary source/transport failures (matches the desktop queue).
const SOURCE_RETRY_DELAYS = [3, 8, 15].map(minutes => minutes * 60000);
const TRANSFER_RETRY_DELAYS = [10, 30, 60].map(seconds => seconds * 1000);
const REJECTION_RETRY_DELAYS = [15, 30, 60, 120, 300, 600].map(seconds => seconds * 1000);

function isTransientRegistrationFailure(error) {
  const app = error?.code === 'DEVICE_REGISTRATION_FAILED' ? error
    : error?.code === 'SOURCE_UNAVAILABLE' && Array.isArray(error.sources)
      ? error.sources.find(item => item.source === 'app' || item.source === 'app_race') : null;
  return /^(?:TIMEOUT|NETWORK_ERROR|HTTP_(?:408|5\d\d))$/.test(app?.registrationFailure || '');
}

function isDownloadSourceRejection(error) {
  if (error?.code === 'DEVICE_REGISTRATION_FAILED') return !isTransientRegistrationFailure(error);
  return error?.code === 'SOURCE_UNAVAILABLE' && Array.isArray(error.sources)
    && error.sources.some(item => (item.source === 'app' || item.source === 'app_race')
      && /^(?:DEVICE_REGISTRATION_FAILED|HTTP_(?:403|429))$/.test(item.code));
}

function sourceFailureHasEmpty(error) {
  return Array.isArray(error?.sources) && error.sources.some(item => item.code === 'EMPTY_RESPONSE');
}

function sourceFailureIsTransient(error) {
  const sources = Array.isArray(error?.sources) ? error.sources : [];
  // A timeout on another route cannot repair an explicit App/device rejection.
  if (sources.some(item => item.source === 'app' && /^(?:DEVICE_REGISTRATION_FAILED|HTTP_(?:403|429)|BUSINESS_REJECTED|SECURITY_BLOCKED)$/.test(item.code))) return false;
  return sources.some(item => (item.source === 'web' && /^HTTP_(?:404|410)$/.test(item.code))
    || /^(?:TIMEOUT|NETWORK_ERROR|HTTP_(?:408|5\d\d))$/.test(item.code));
}

function isDeferrableSourceError(task, error) {
  if (!/^\d{1,30}$/.test(String(task.vid || ''))) return false;
  const code = String(error?.code || '');
  if (['ERR_CANCELED', 'ABORT_ERR', 'MOUNT_CHANGED', 'ARTIFACT_INVALID', 'ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'ESTALE'].includes(code)) return false;
  if (isTransientRegistrationFailure(error)) return true;
  if (code === 'EMPTY_RESPONSE') return true;
  if (code === 'SOURCE_UNAVAILABLE') {
    const sources = Array.isArray(error.sources) ? error.sources : [];
    return !sources.some(item => item.code === 'SECURITY_BLOCKED')
      && (sourceFailureIsTransient(error) || sourceFailureHasEmpty(error));
  }
  if (error?.mediaStatus === 408 || error?.mediaStatus >= 500 && error?.mediaStatus <= 599) return true;
  if (['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ERR_BAD_RESPONSE', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN',
    'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ERR_NETWORK', 'MEDIA_TRANSFER_ERROR'].includes(code)) return true;
  const message = String(error?.message || '');
  // Local disk/permission problems must be handled manually; transient network or transfer failures are retried.
  if (/存储空间不足|不可写|挂载|上限|目录已改变|分集目录|画面尺寸与片源不一致|解密信息无效|任务已取消|已取消/.test(message)) return false;
  return /超时|timeout|网络|连接|传输不完整|不是完整视频|EPIPE|socket hang up|ECONNRESET/i.test(message);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

const FILE_STAT_TTL_MS = 15000;
const FILE_STAT_CONCURRENCY = 8;

function mapStatus(status) {
  return STATUS_MAP[status] || 'failed';
}

function errorText(error) {
  return safeError(error);
}

function queueError(error) {
  const failedError = fail(safeError(error), error?.status || 400, error?.code);
  return failedError;
}

function metaFromOptions(options) {
  const source = options && typeof options === 'object' ? options : {};
  const nested = source.meta && typeof source.meta === 'object' ? source.meta : source;
  const result = {};
  if (typeof nested.seriesName === 'string') result.seriesName = nested.seriesName;
  if (nested.season !== undefined) result.season = nested.season;
  if (nested.episodeOffset !== undefined) result.episodeOffset = nested.episodeOffset;
  return result;
}

class Queue {
  constructor({ store, media, settings, broadcast = () => {}, fileUrl = null, owner = crypto.randomUUID(), leaseMs = LEASE_MS, autoStart = true, pollMs = 0, artifacts = null, retryDelays = null }) {
    this.store = store;
    this.media = media;
    this.settings = settings;
    this.artifacts = artifacts;
    this.broadcast = payload => { try { broadcast(payload.event, payload.data); } catch {} };
    this.fileUrl = fileUrl;
    this.owner = owner;
    this.leaseMs = leaseMs;
    this.autoStart = autoStart;
    this.pollMs = pollMs;
    this.controllers = new Map();
    this.jobs = new Set();
    this.active = new Set();
    this.liveMerge = new Map();
    this.liveBytes = new Map();
    this.lastEmit = new Map();
    this.fileStatCache = new Map();
    this.stopped = false;
    this.pollTimer = null;
    this.downloadTimer = null;
    this.retryTimer = null;
    this.nextDownloadAt = 0;
    this.started = false;
    this.retryDelays = {
      source: Array.isArray(retryDelays?.source) ? retryDelays.source : SOURCE_RETRY_DELAYS,
      transfer: Array.isArray(retryDelays?.transfer) ? retryDelays.transfer : TRANSFER_RETRY_DELAYS,
      rejection: Array.isArray(retryDelays?.rejection) ? retryDelays.rejection : REJECTION_RETRY_DELAYS,
    };
  }

  emit(event, data) {
    try { this.broadcast({ event, data }); } catch {}
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (this.autoStart) setImmediate(() => this.drain());
    if (this.pollMs > 0) {
      // Not unref'd: in worker-only mode this timer is what keeps the process alive.
      this.pollTimer = setInterval(() => { if (!this.stopped) this.drain(); }, this.pollMs);
    }
  }

  concurrency() {
    let raw = 1;
    try { raw = Number(this.settings?.get?.().max_concurrent); } catch {}
    if (!Number.isFinite(raw)) raw = 1;
    return Math.max(1, Math.min(8, Math.floor(raw)));
  }

  // ── queue pumping ───────────────────────────────────────────────────────────
  promoteDueRetries() {
    let rows = [];
    try { rows = this.store.promoteDueRetries(Date.now()); } catch { return 0; }
    if (rows.length) this.emit('download-queue-changed', {});
    return rows.length;
  }

  armRetryTimer() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.stopped) return;
    let due = 0;
    try { due = this.store.nextRetryAt(); } catch { return; }
    if (!due) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && this.autoStart) this.drain();
    }, Math.max(100, due - Date.now()));
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  drain() {
    if (this.stopped) return;
    try {
      this.promoteDueRetries();
      this.armRetryTimer();
      while (!this.stopped && this.active.size < this.concurrency()) {
        let peek;
        try { peek = this.store.nextQueued(); } catch { this.stopped = true; return; }
        if (!peek) return;
        if (peek.type === 'merge' && this.store.counts().mergeRunning > 0) return;
        if (peek.type === 'download' && this.nextDownloadAt > Date.now()) {
          clearTimeout(this.downloadTimer);
          this.downloadTimer = setTimeout(() => this.drain(), Math.max(50, this.nextDownloadAt - Date.now()));
          if (this.downloadTimer.unref) this.downloadTimer.unref();
          return;
        }
        let task;
        try { task = this.store.claimNext(this.owner, this.leaseMs); } catch { this.stopped = true; return; }
        if (!task) return;
        this.run(task);
      }
    } catch { this.stopped = true; }
  }

  planRetry(task, error) {
    if (task.type !== 'download' || !isDeferrableSourceError(task, error)) return null;
    const retries = Number(task.sourceRetries) || 0;
    const rejectionRetry = isDownloadSourceRejection(error) || isTransientRegistrationFailure(error)
      || error?.code === 'EMPTY_RESPONSE'
      || (error?.code === 'SOURCE_UNAVAILABLE' && sourceFailureHasEmpty(error));
    const delays = rejectionRetry ? this.retryDelays.rejection
      : error?.code === 'SOURCE_UNAVAILABLE' || [404, 410].includes(error?.mediaStatus) ? this.retryDelays.source
      : this.retryDelays.transfer;
    if (!Array.isArray(delays) || retries >= delays.length) return null;
    const delay = Math.max(0, Number(delays[retries]) || 0);
    const wait = delay >= 120000 ? `${delay / 60000} 分钟` : `${Math.max(1, Math.round(delay / 1000))} 秒`;
    const message = errorText(error);
    return {
      retryAt: Date.now() + delay, sourceRetries: retries + 1, sourceRetryLimit: delays.length,
      error: `${message} 将在 ${wait}后自动重试（${retries + 1}/${delays.length}）。`,
    };
  }

  run(task) {
    const controller = new AbortController();
    const id = task.id;
    this.controllers.set(id, controller);
    this.active.add(id);
    let lastPersist = 0, storageFailed = false, lost = false;

    const beat = (changes = {}) => {
      if (storageFailed || lost) return false;
      try {
        if (!this.store.heartbeat(task, this.owner, changes, this.leaseMs)) { lost = true; controller.abort(); return false; }
        return true;
      } catch {
        storageFailed = true;
        this.stopped = true;
        controller.abort();
        return false;
      }
    };

    const update = (progress, meta) => {
      if (task.status !== 'running' || lost || storageFailed) return;
      const now = Date.now();
      if (meta && task.type === 'merge') {
        const live = { ...(this.liveMerge.get(id) || {}), ...meta };
        this.liveMerge.set(id, live);
        const lastMeta = this.lastEmit.get(id) || 0;
        if (now - lastMeta >= 400) {
          this.lastEmit.set(id, now);
          this.emit('merge-progress', this.mergeView(task));
        }
      }
      if (typeof progress !== 'number') return;
      const rounded = Math.max(0, Math.min(100, Math.floor(progress)));
      const hasBytes = meta && (Number.isFinite(Number(meta.receivedBytes)) || Number.isFinite(Number(meta.totalBytes)));
      const metaBytes = hasBytes
        ? { receivedBytes: Math.max(0, Math.floor(Number(meta.receivedBytes) || 0)), totalBytes: Math.max(0, Math.floor(Number(meta.totalBytes) || 0)) }
        : null;
      if (metaBytes) this.liveBytes.set(id, metaBytes);
      const liveBytes = metaBytes || this.liveBytes.get(id) || { receivedBytes: Number(task.receivedBytes) || 0, totalBytes: Number(task.totalBytes) || 0 };
      const changed = rounded !== task.progress;
      // Percentage-only callers (decrypt/remux phases) must not emit unless the percentage moved.
      if (!changed && !metaBytes) return;
      task.progress = rounded;
      if (task.type === 'download') {
        const last = this.lastEmit.get(id) || 0;
        if (now - last >= 500) {
          this.lastEmit.set(id, now);
          this.emit('download-progress', { id, progress: rounded, receivedBytes: liveBytes.receivedBytes, totalBytes: liveBytes.totalBytes, qualityNotice: '', actualQuality: null });
        }
      }
      if (now - lastPersist >= 1000 || (metaBytes && now - lastPersist >= 500)) {
        lastPersist = now;
        beat({ progress: rounded, ...liveBytes });
      }
    };

    if (task.type === 'download') {
      this.emit('download-progress', { id, progress: 0, receivedBytes: 0, totalBytes: 0, qualityNotice: '', actualQuality: null });
    } else if (task.type === 'merge') {
      const live = { stage: 'checking', stageText: '检查分集', done: 0, checked: 0, method: '' };
      this.liveMerge.set(id, live);
      task.startTime = task.startTime || Date.now();
      this.emit('merge-progress', this.mergeView(task));
    }
    this.emit('download-queue-changed', {});

    const heartbeatTimer = setInterval(() => beat({}), 5000);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    const job = (async () => {
      try {
        await this.media[task.type](task, this.store, controller.signal, update);
        if (!lost && !storageFailed && task.status === 'running') {
          if (task.type === 'merge') await this.finalizeMerge(task);
          if (!this.store.completeOwned(task, this.owner)) lost = true;
        }
      } catch (error) {
        if (!lost && !storageFailed) {
          try {
            let retry = null;
            if (!controller.signal.aborted && error?.code !== 'ERR_CANCELED' && error?.code !== 'ABORT_ERR') {
              try { retry = this.planRetry(task, error); } catch { retry = null; }
            }
            const changes = retry
              ? { status: 'failed', error: retry.error, retryAt: retry.retryAt, sourceRetries: retry.sourceRetries, sourceRetryLimit: retry.sourceRetryLimit }
              : { status: 'failed', error: errorText(error) };
            const settled = this.store.finish(task, this.owner, changes);
            if (!settled) lost = true;
            else if (retry) this.armRetryTimer();
          } catch {
            storageFailed = true;
            this.stopped = true;
          }
        }
        if (!lost && !storageFailed && error?.code === 'MOUNT_CHANGED') {
          try { this.store.cancelAllActive('下载挂载已变化，已暂停剩余任务；请恢复原挂载后手动重试'); } catch { this.stopped = true; }
        }
      } finally {
        clearInterval(heartbeatTimer);
        this.controllers.delete(id);
        this.active.delete(id);
        this.liveMerge.delete(id);
        this.liveBytes.delete(id);
        this.lastEmit.delete(id);
        if (task.type === 'download') this.nextDownloadAt = Date.now() + 1000;
        this.announce(id);
        this.emit('download-queue-changed', {});
        if (!this.stopped) setImmediate(() => this.drain());
      }
    })().catch(() => { this.stopped = true; });
    this.jobs.add(job);
    job.finally(() => this.jobs.delete(job)).catch(() => {});
  }

  announce(id) {
    let row;
    try { row = this.store.row(id); } catch { return; }
    if (!row) return;
    if (row.type === 'merge') {
      const view = this.mergeView(row);
      if (row.status === 'completed') {
        this.emit('merge-completed', {
          id, path: view.output, error: '', verified: row.verified || '合并输出校验通过', storageWarning: '',
          cleanedCount: row.cleanedCount || 0, cleanedBytes: row.cleanedBytes || 0, cleanupWarning: row.cleanupWarning || '',
        });
      } else {
        this.emit('merge-failed', { id, path: view.output, error: row.status === 'cancelled' ? (row.error || '已取消') : (row.error || '合并失败') });
      }
      return;
    }
    const meta = this.store.metaOf(row);
    const info = { series_id: row.seriesId, series_title: meta.rawSeriesName, season: meta.season, vid: row.vid, vid_index: row.episodeIndex, episode_number: this.store.episodeNumberOf(row) };
    if (row.status === 'completed') {
      this.emit('download-completed', { id, path: this.relativeFile(row), actualQuality: null, qualityNotice: '', hongguoInfo: info });
      } else if (row.status === 'failed') {
      this.emit('download-failed', {
        id, error: row.error || '下载失败', retryAt: Number(row.retryAt) || null,
        sourceRetries: Number(row.sourceRetries) || 0, sourceRetryLimit: Number(row.sourceRetryLimit) || 3,
        qualityNotice: '', hongguoInfo: info,
      });
    } else if (row.status === 'cancelled' || row.status === 'interrupted') {
      this.emit('download-stopped', { id, qualityNotice: '', error: row.error || '', hongguoInfo: info });
    }
  }

  // ── file helpers (never create directories) ────────────────────────────────
  fileOf(task) {
    return this.store.filePath(task);
  }

  relativeFile(task) {
    try { return path.relative(this.store.root, this.fileOf(task)); } catch { return ''; }
  }

  fileExists(task) {
    try {
      const stat = fs.lstatSync(this.fileOf(task));
      return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
    } catch {
      return false;
    }
  }

  async statFileCached(task) {
    const file = this.fileOf(task);
    const key = `${task.id}:${task.updatedAt || ''}:${file}`;
    const cached = this.fileStatCache.get(key);
    const now = Date.now();
    if (cached && cached.expires > now) return cached;
    let exists = false, size = 0;
    try {
      const stat = await fs.promises.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink()) { exists = true; size = stat.size; }
    } catch {}
    const entry = { exists, size, expires: now + FILE_STAT_TTL_MS };
    if (this.fileStatCache.size > 20000) this.fileStatCache.clear();
    this.fileStatCache.set(key, entry);
    return entry;
  }

  async fileExistsAsync(task) {
    const stat = await this.statFileCached(task);
    return stat.exists && stat.size > 0;
  }

  // ── download views ─────────────────────────────────────────────────────────
  taskView(task) {
    const meta = this.store.metaOf(task);
    const episodeNumber = this.store.episodeNumberOf(task);
    const width = this.store.episodeWidthOf(task);
    const seasonText = String(meta.season).padStart(2, '0');
    const episodeCode = `S${seasonText}E${String(episodeNumber).padStart(width, '0')}`;
    const status = mapStatus(task.status);
    const episodeTitle = shortText(task.episodeTitle);
    const info = {
      vid: task.vid, series_id: String(task.seriesId), series_title: meta.rawSeriesName || task.seriesTitle || '',
      series_name: meta.rawSeriesName || task.seriesTitle || '', season: meta.season, episode_offset: meta.episodeOffset,
      episode_number: episodeNumber, episode_code: episodeCode, vid_index: task.episodeIndex,
      ep_title: episodeTitle, content_type: '', cover: task.cover || '',
    };
    const totalBytes = Math.max(0, Number(task.totalBytes) || 0);
    return {
      id: task.id, type: 'hongguo',
      ...(task.archived === true ? { archived: true } : {}),
      ...(task.status === 'failed' && Number(task.retryAt) > 0 ? {
        retryAt: Number(task.retryAt), sourceRetries: Number(task.sourceRetries) || 0, sourceRetryLimit: Number(task.sourceRetryLimit) || 3,
      } : {}),
      title: `《${info.series_title || '未命名短剧'}》第${meta.season}季 ${episodeCode}${episodeTitle ? ' ' + episodeTitle : ''}`,
      filename: path.basename(this.store.relativeArtifactPath(task)),
      status,
      progress: status === 'completed' ? 100 : Math.max(0, Math.min(100, Math.floor(task.progress || 0))),
      receivedBytes: status === 'completed' ? totalBytes : Math.max(0, Number(task.receivedBytes) || 0), totalBytes,
      error: task.error || '',
      downloadQuality: task.quality || 'auto', downloadCodec: 'h264',
      startTime: Date.parse(task.createdAt) || 0,
      endTime: ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status) ? (Date.parse(task.updatedAt) || 0) : 0,
      videoInfo: { author: info.series_title, cover: task.cover || '' },
      hongguoInfo: info,
    };
  }

  listTasks() {
    const views = this.store.tasks.filter(task => task.type === 'download').map(task => this.taskView(task));
    return downloadTaskView(views, { hasCompleteFile: () => true });
  }

  queueStatus() {
    let counts = { queued: 0, running: 0, mergeRunning: 0, mergeQueued: 0 };
    try { counts = this.store.counts(); } catch {}
    let maxConcurrent = 1, maxConcurrentTranscode = 1;
    try {
      const current = this.settings?.get?.() || {};
      maxConcurrent = this.concurrency();
      const transcode = Number(current.max_concurrent_transcode);
      if (Number.isFinite(transcode) && transcode > 0) maxConcurrentTranscode = Math.floor(transcode);
    } catch {}
    return {
      active: counts.running,
      queued: counts.queued,
      maxConcurrent,
      postProcessing: 0,
      maxConcurrentTranscode,
      cooldownUntil: this.nextDownloadAt > Date.now() ? this.nextDownloadAt : 0,
    };
  }

  // ── enqueue ────────────────────────────────────────────────────────────────
  async enqueue({ seriesId, seriesTitle = '', episodes, quality, seriesName, season, episodeOffset } = {}) {
    let sid;
    try { sid = numericId(String(seriesId ?? '')); } catch { throw fail('只支持红果剧集标识'); }
    if (!Array.isArray(episodes) || episodes.length === 0) throw fail('未选择集数');
    if (episodes.length > MAX_EPISODES) throw fail('单次提交分集过多');
    let requestedQuality;
    try { requestedQuality = normalizeDownloadQuality(quality || this.settings?.get?.().download_quality || 'auto'); }
    catch (error) { throw fail(errorText(error)); }

    // Descriptors carry vid/vid_index from search/browse; only ask the catalogue when they do not.
    const needsCatalogue = episodes.some(ep => !ep || typeof ep !== 'object' || ep.locked === true
      || !/^\d{1,30}$/.test(String(ep.vid ?? '')) || !Number.isSafeInteger(Number(ep.vid_index)) || Number(ep.vid_index) < 1);
    let detail = null;
    try { detail = await this.media.series(sid); }
    catch (error) {
      if (needsCatalogue) throw queueError(error);
    }

    const chosen = [];
    const seenVids = new Set();
    for (const raw of episodes) {
      const wantedVid = /^\d{1,30}$/.test(String(raw?.vid ?? '')) ? String(raw.vid) : '';
      const wantedIndex = Number.isSafeInteger(Number(raw?.vid_index)) && Number(raw.vid_index) >= 1 ? Number(raw.vid_index) : null;
      if (raw?.locked === true) throw fail('所选分集已锁定，无法下载');
      let episode;
      if (detail) {
        episode = detail.episodes.find(item => (wantedVid && item.vid === wantedVid) || (!wantedVid && wantedIndex && item.vid_index === wantedIndex));
        if (!episode) throw fail('选择包含不属于本剧的分集');
      } else {
        episode = { vid: wantedVid, vid_index: wantedIndex, title: String(raw?.title || '') };
      }
      if (!episode || !/^\d{1,30}$/.test(String(episode.vid)) || !Number.isSafeInteger(episode.vid_index) || episode.vid_index < 1) throw fail('分集信息无效');
      if (seenVids.has(episode.vid)) continue;
      seenVids.add(episode.vid);
      chosen.push({
        vid: String(episode.vid), vid_index: episode.vid_index,
        title: String(raw?.title || episode.title || ''),
        cover: String(raw?.cover || detail?.cover || ''),
      });
    }
    if (!chosen.length) throw fail('未选择集数');

    const canonicalTitle = String(seriesTitle || '').trim() || String(detail?.series_title || '').trim() || '未命名短剧';
    const canonicalSeriesId = String(detail?.series_id || sid);
    const meta = normalizeDownloadMeta({ seriesTitle: canonicalTitle, seriesName, season, episodeOffset });
    const totalEpisodes = Math.max(Number(detail?.total) || 0, ...chosen.map(episode => Number(episode.vid_index) || 0));
    const maxEpisodeNumber = Math.max(1, totalEpisodes + meta.episodeOffset);
    let existingWidth = 0;
    let maxExistingEpisode = 0;
    for (const task of this.store.tasks) {
      if (task.type !== 'download' || String(task.seriesId) !== canonicalSeriesId) continue;
      const taskMeta = this.store.metaOf(task);
      if (taskMeta.seriesName !== safeSeriesName(meta.seriesName) || taskMeta.season !== meta.season) continue;
      existingWidth = Math.max(existingWidth, Number(task.episodeWidth) || 0);
      maxExistingEpisode = Math.max(maxExistingEpisode, (Number(task.episodeIndex) || 0) + meta.episodeOffset);
    }
    const episodeTotal = Math.max(totalEpisodes, maxExistingEpisode);
    const episodeWidth = Math.max(2, existingWidth, String(Math.max(1, totalEpisodes + meta.episodeOffset, maxExistingEpisode)).length);
    const now = new Date().toISOString();

    let added, tasks, requeued = 0, renamed = 0, reused = 0;
    try {
      ({ added, tasks, requeued, renamed, reused } = this.store.tx(() => {
        const all = this.store.tasks;
        // Only unfinished records form the queue that MAX_TASKS guards; finished downloads are the library.
        const pendingCount = all.reduce((count, task) => count + (task.archived === true || task.status === 'completed' ? 0 : 1), 0);
        if (pendingCount + chosen.length > MAX_TASKS) throw fail('未完成的下载任务已达上限，请先清理失败或已停止的任务', 409);
        if (all.length + chosen.length > MAX_RECORDS) throw fail('任务库记录已达上限，请备份后维护任务库', 409);
        const added = [], tasks = [];
        let requeued = 0, renamed = 0, reused = 0;
        const desiredSeriesName = safeSeriesName(meta.seriesName);
        const metaOfTask = task => {
          const current = this.store.metaOf(task);
          return { changed: current.seriesName !== desiredSeriesName || current.season !== meta.season || current.episodeOffset !== meta.episodeOffset, current };
        };
        for (const ep of chosen) {
          const activeDifferent = all.find(task => task.type === 'download' && String(task.seriesId) === canonicalSeriesId
            && task.vid === ep.vid && task.quality !== requestedQuality && ['queued', 'running'].includes(task.status));
          if (activeDifferent) throw fail('同一集已有其他清晰度的下载任务，请先停止该任务再重新选择', 409);
          let existing = all.find(task => task.type === 'download' && String(task.seriesId) === canonicalSeriesId
            && task.vid === ep.vid && task.quality === requestedQuality && ['queued', 'running', 'completed'].includes(task.status));
          if (existing?.status === 'completed') {
            const { changed: metaChanged } = metaOfTask(existing);
            let valid = true;
            try { this.store.artifact(existing); } catch (error) {
              if (error.code !== 'ARTIFACT_INVALID') throw error;
              valid = false;
            }
            if (valid && metaChanged) {
              // The confirmed 剧名/季号/偏移 changed: move the finished file to the corrected path instead of re-downloading.
              if (this.relocateCompleted(existing, {
                seriesTitle: canonicalTitle, seriesName: meta.seriesName, season: meta.season,
                episodeOffset: meta.episodeOffset, episodeTotal, episodeWidth,
              })) {
                delete existing.archived; delete existing.archivedAt;
                existing.updatedAt = now;
                this.store.write(existing);
                renamed += 1;
                tasks.push(existing);
                continue;
              }
            } else if (valid) {
              // Re-requesting an episode that was removed from the task list brings it back into view.
              if (existing.archived === true) { delete existing.archived; delete existing.archivedAt; existing.updatedAt = now; this.store.write(existing); }
              reused += 1;
              tasks.push(existing);
              continue;
            }
            // Missing/corrupt file, or the rename failed: re-download at the confirmed name/season/offset,
            // and bring the record back into the visible task list (never leave it archived).
            this.store.quarantineArtifact(existing);
            Object.assign(existing, {
              status: 'queued', progress: 0, error: '', artifact: null, updatedAt: now,
              seriesTitle: canonicalTitle, seriesName: meta.seriesName, season: meta.season,
              episodeOffset: meta.episodeOffset, episodeTotal, episodeWidth,
            });
            delete existing.archived; delete existing.archivedAt;
            delete existing.retryAt; delete existing.sourceRetries; delete existing.sourceRetryLimit;
            this.store.write(existing);
            requeued += 1;
            added.push(existing);
            tasks.push(existing);
            continue;
          }
          if (existing) {
            if (existing.status === 'queued') {
              const updates = { seriesTitle: canonicalTitle, seriesName: meta.seriesName, season: meta.season, episodeOffset: meta.episodeOffset, episodeTotal, episodeWidth };
              let dirty = false;
              for (const [key, value] of Object.entries(updates)) if (existing[key] !== value) { existing[key] = value; dirty = true; }
              if (existing.archived === true) { delete existing.archived; delete existing.archivedAt; dirty = true; }
              if (dirty) this.store.write(existing);
            } else if (existing.status === 'running' && metaOfTask(existing).changed) {
              throw fail('该集正在下载，如需修改剧名、季号或偏移量请先停止后再重新提交', 409);
            }
            tasks.push(existing); continue;
          }
          const task = {
            id: crypto.randomUUID(), type: 'download', seriesId: canonicalSeriesId, seriesTitle: canonicalTitle,
            seriesName: meta.seriesName, season: meta.season, episodeOffset: meta.episodeOffset,
            episodeTotal, episodeWidth,
            cover: ep.cover || '', vid: ep.vid, episodeIndex: ep.vid_index, episodeTitle: ep.title,
            quality: requestedQuality, status: 'queued', progress: 0, error: '', createdAt: now, updatedAt: now,
          };
          this.store.insert(task);
          added.push(task); tasks.push(task);
        }
        if (added.length || renamed) this.store.save();
        return { added, tasks, requeued, renamed, reused };
      }));
    } catch (error) {
      if (error?.status) throw error;
      throw queueError(error);
    }
    for (const task of added) this.emit('download-task-added', this.taskView(task));
    if (added.length || renamed) this.emit('download-queue-changed', {});
    if (this.autoStart && added.length) setImmediate(() => this.drain());
    if (this.artifacts) {
      try {
        this.artifacts.schedule({
          store: this.store, seriesId: canonicalSeriesId, seriesName: meta.seriesName, season: meta.season,
          cover: String(detail?.cover || chosen[0]?.cover || ''), description: String(detail?.description || ''),
          totalEpisodes,
        });
      } catch (error) { console.warn(`[nfo] 调度失败：${error?.message || error}`); }
    }
    return { tasks: tasks.map(task => this.taskView(task)), added: added.length, requested: chosen.length, requeued, renamed, reused };
  }

  // Move a completed download to the path for a corrected 剧名 / 季号 / 偏移量 and refresh its fingerprint.
  relocateCompleted(task, updated) {
    try {
      const source = this.store.output(task);
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) return false;
      const target = this.store.filePath({ ...task, ...updated });
      let backup = null;
      if (source !== target) {
        this.store.ensureDirectory(path.relative(this.store.root, path.dirname(target)));
        if (fs.existsSync(target)) {
          const targetStat = fs.lstatSync(target);
          if (!targetStat.isFile() || targetStat.isSymbolicLink()) return false;
          backup = `${target}.old-${crypto.randomUUID().slice(0, 8)}`;
          fs.renameSync(target, backup);
        }
        try {
          fs.renameSync(source, target);
        } catch (error) {
          if (backup) { try { fs.renameSync(backup, target); } catch {} }
          throw error;
        }
        if (backup) { try { fs.rmSync(backup, { force: true }); } catch {} }
      }
      const moved = fs.lstatSync(target);
      Object.assign(task, updated, { artifact: `${moved.dev}:${moved.ino}:${moved.size}:${moved.mtimeMs}:${moved.ctimeMs}` });
      this.cleanupMovedSource(source, target);
      return true;
    } catch (error) {
      console.warn(`[queue] 重命名已下载文件失败：${error?.code || error?.message || error}`);
      return false;
    }
  }

  // Remove the now-empty old season folder and old show folder if only poster/NFO remain.
  cleanupMovedSource(source, target) {
    if (!source || !target || source === target) return;
    try { fs.rmdirSync(path.dirname(source)); } catch {}
    try {
      const showDir = path.dirname(path.dirname(source));
      if (path.resolve(showDir) === path.resolve(this.store.root)) return;
      const entries = fs.readdirSync(showDir, { withFileTypes: true });
      if (entries.some(entry => entry.isDirectory() || entry.isSymbolicLink())) return;
      if (entries.some(entry => !/^poster\.[A-Za-z0-9]+$/.test(entry.name) && entry.name !== 'tvshow.nfo' && entry.name !== 'season.nfo')) return;
      for (const entry of entries) fs.rmSync(path.join(showDir, entry.name), { force: true });
      fs.rmdirSync(showDir);
    } catch {}
  }

  // Startup backfill: existing downloads from older versions also get poster / nfo files.
  scheduleExistingArtifacts() {
    if (!this.artifacts) return;
    const byKey = new Map();
    for (const task of this.store.tasks) {
      if (task.type !== 'download') continue;
      const meta = this.store.metaOf(task);
      const key = `${task.seriesId}|${meta.seriesName}|${meta.season}`;
      const stamp = Date.parse(task.updatedAt) || Date.parse(task.createdAt) || 0;
      const previous = byKey.get(key);
      if (!previous || stamp >= previous.stamp) byKey.set(key, { task, meta, stamp });
    }
    for (const { task, meta } of byKey.values()) {
      try {
        this.artifacts.schedule({
          store: this.store, seriesId: String(task.seriesId), seriesName: meta.seriesName, season: meta.season,
          cover: task.cover || '',
        });
      } catch (error) { console.warn(`[nfo] 补生成调度失败：${error?.message || error}`); }
    }
    if (this.artifacts.scheduleMerged) {
      // Existing merged outputs (合集版) from 0.1.6 and earlier also get poster + season.nfo.
      const merged = new Map();
      for (const task of this.store.tasks) {
        if (task.type !== 'merge' || task.status !== 'completed') continue;
        const meta = this.store.metaOf(task);
        merged.set(`${task.seriesId}|${meta.seriesName}`, { seriesId: String(task.seriesId), seriesName: meta.seriesName });
      }
      for (const item of merged.values()) {
        try { this.artifacts.scheduleMerged({ store: this.store, ...item }); }
        catch (error) { console.warn(`[nfo] 合集补生成调度失败：${error?.message || error}`); }
      }
    }
  }

  async enqueueOne(seriesId, vidIndex, quality, options = {}) {
    const sid = numericId(String(seriesId));
    const index = Number(vidIndex);
    if (!Number.isSafeInteger(index) || index < 1) throw fail('分集编号无效');
    let detail;
    try { detail = await this.media.series(sid); } catch (error) { throw queueError(error); }
    const episode = detail.episodes.find(item => item.vid_index === index);
    if (!episode) throw fail('未找到该集');
    const meta = metaFromOptions(options);
    const result = await this.enqueue({
      seriesId: detail.series_id, seriesTitle: detail.series_title, quality,
      ...meta,
      episodes: [{ vid: episode.vid, vid_index: episode.vid_index, title: episode.title, cover: detail.cover || '' }],
    });
    return result;
  }

  async enqueueFollowing(seriesId, vidIndex, quality, options = {}) {
    const sid = numericId(String(seriesId));
    const from = Number(vidIndex);
    if (!Number.isSafeInteger(from) || from < 1) throw fail('分集编号无效');
    let detail;
    try { detail = await this.media.series(sid); } catch (error) { throw queueError(error); }
    const episodes = detail.episodes.filter(item => item.vid_index >= from).map(item => ({
      vid: item.vid, vid_index: item.vid_index, title: item.title, cover: detail.cover || '',
    }));
    if (!episodes.length) throw fail('该集及后续没有可下载的分集');
    const meta = metaFromOptions(options);
    return this.enqueue({ seriesId: detail.series_id, seriesTitle: detail.series_title, quality, ...meta, episodes });
  }

  // Saved naming metadata for an existing series (used to prefill the confirmation page).
  downloadMeta(seriesId, seriesTitle = '') {
    const sid = String(seriesId || '');
    const rows = this.store.tasks
      .filter(task => task.type === 'download' && String(task.seriesId) === sid)
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const latest = rows.find(task => typeof task.seriesName === 'string' && task.seriesName.trim());
    if (latest) {
      const meta = this.store.metaOf(latest);
      return { success: true, seriesName: meta.rawSeriesName, season: meta.season, episodeOffset: meta.episodeOffset, source: 'saved' };
    }
    const meta = normalizeDownloadMeta({ seriesTitle: String(seriesTitle || '') });
    return { success: true, seriesName: meta.seriesName, season: meta.season, episodeOffset: meta.episodeOffset, source: 'parsed' };
  }

  // ── task actions ───────────────────────────────────────────────────────────
  stop(taskId) {
    let task;
    try { task = this.store.get(taskId); } catch (error) { return { success: false, error: errorText(error) }; }
    if (task.type === 'merge') return this.cancelMerge(taskId);
    if (task.type === 'download' && task.status === 'failed' && Number(task.retryAt) > 0) {
      // 停止等待中的自动重试
      const next = { ...task, status: 'cancelled', error: '已停止自动重试', updatedAt: new Date().toISOString() };
      delete next.retryAt; delete next.sourceRetries; delete next.sourceRetryLimit;
      this.store.write(next);
      this.armRetryTimer();
      this.emit('download-stopped', { id: taskId, qualityNotice: '', error: '已停止自动重试' });
      this.emit('download-queue-changed', {});
      return { success: true, task: this.taskView(this.store.get(taskId)) };
    }
    if (!['queued', 'running'].includes(task.status)) return { success: false, error: '当前任务不能停止' };
    const wasLocal = this.controllers.has(taskId);
    this.store.cancelMany([taskId], '已手动停止');
    this.controllers.get(taskId)?.abort();
    if (!wasLocal) {
      this.emit('download-stopped', { id: taskId, qualityNotice: '', error: '已手动停止' });
      this.emit('download-queue-changed', {});
    }
    return { success: true, task: this.taskView(this.store.get(taskId)) };
  }

  retry(taskId) {
    let task;
    try { task = this.store.get(taskId); } catch (error) { return { success: false, error: errorText(error), count: 0 }; }
    if (this.controllers.has(taskId)) return { success: false, error: '当前任务不能重试，请等待停止完成', count: 0 };
    if (!['failed', 'cancelled', 'interrupted'].includes(task.status)) return { success: false, error: '当前任务不能重试', count: 0 };
    const rows = this.store.requeueMany([taskId]);
    if (!rows.length) return { success: false, error: '当前任务不能重试', count: 0 };
    this.emit('download-queue-changed', {});
    if (this.autoStart) setImmediate(() => this.drain());
    return { success: true, count: rows.length, task: this.taskView(rows[0]) };
  }

  retryMany(taskIds) {
    if (!Array.isArray(taskIds) || !taskIds.length) return { success: false, count: 0, error: '没有要重试的任务' };
    const eligible = taskIds.filter(id => typeof id === 'string' && !this.controllers.has(id));
    const rows = this.store.requeueMany(eligible);
    if (rows.length) {
      this.emit('download-queue-changed', {});
      if (this.autoStart) setImmediate(() => this.drain());
    }
    return { success: true, count: rows.length };
  }

  pauseAll() {
    const rows = this.store.cancelAllActive('已手动暂停');
    for (const task of rows) this.controllers.get(task.id)?.abort();
    for (const task of rows) if (!this.controllers.has(task.id) && task.type === 'download') this.emit('download-stopped', { id: task.id, error: '已手动暂停', qualityNotice: '' });
    this.armRetryTimer();
    this.emit('download-queue-changed', {});
    return { success: true, count: rows.length };
  }

  resumeAll() {
    const rows = this.store.requeueAll();
    if (rows.length) {
      this.emit('download-queue-changed', {});
      if (this.autoStart) setImmediate(() => this.drain());
    }
    return { success: true, count: rows.length };
  }

  removeTasks(taskIds, options = {}) {
    if (!Array.isArray(taskIds) || !taskIds.length) return { success: false, count: 0, fileCount: 0, freed: 0, failed: 0, error: '没有要删除的任务' };
    const deleteFiles = options?.deleteFiles === true || options?.deleteFiles === 'true';
    let count = 0, fileCount = 0, freed = 0, failed = 0;
    const activeTouched = [];
    for (const id of taskIds) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) continue;
      let task;
      try { task = this.store.row(id); } catch { continue; }
      if (!task) continue;
      const active = ['queued', 'running'].includes(task.status);
      if (active) {
        this.store.cancelMany([id], '任务已删除');
        this.controllers.get(id)?.abort();
        activeTouched.push(id);
      }
      if (deleteFiles && !active) {
        try {
          const file = this.fileOf(task);
          if (fs.existsSync(file)) {
            const stat = fs.lstatSync(file);
            if (stat.isFile() && !stat.isSymbolicLink()) { fs.unlinkSync(file); fileCount++; freed += stat.size; }
          }
        } catch { failed++; }
      }
      count += this.store.remove([id]);
    }
    if (activeTouched.length) this.emit('download-queue-changed', {});
    return { success: failed === 0, count, fileCount, freed, failed };
  }

  // Hide download records from the 下载任务 tab without touching files or the records that 已下载分集 / 合并 read.
  // Archived tasks stay in the store (seriesList, seriesEpisodes, storageUsage still see them).
  archiveTasks(taskIds) {
    if (!Array.isArray(taskIds) || !taskIds.length) return { success: false, count: 0, error: '没有要移除的任务' };
    const ids = taskIds.filter(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id));
    const rows = [];
    for (const id of ids) {
      let task;
      try { task = this.store.row(id); } catch { continue; }
      if (!task || task.type !== 'download') continue;
      if (['queued', 'running'].includes(task.status)) return { success: false, count: 0, error: '该剧还有正在下载或等待的任务，请先暂停后再移除' };
      rows.push(task);
    }
    const now = new Date().toISOString();
    let count = 0;
    for (const task of rows) {
      if (task.archived === true) continue;
      Object.assign(task, { archived: true, archivedAt: now });
      this.store.write(task);
      count += 1;
    }
    return { success: true, count };
  }

  // Backup (verified snapshot in data/backups) then compact the SQLite task database.
  // Never deletes records or files; archived/completed entries keep feeding 已下载分集 and 合并.
  maintainTasks() {
    if (this.active.size > 0 || this.liveMerge.size > 0) {
      return { success: false, error: '有任务正在下载或合并，请先暂停后再维护任务库' };
    }
    const counts = this.store.counts();
    if (counts.running > 0 || counts.mergeRunning > 0) {
      return { success: false, error: '有任务正在运行，请先暂停后再维护任务库' };
    }
    try {
      const before = this.store.taskCounts();
      const backup = this.store.backupTasks();
      const compacted = this.store.compactTasks();
      const after = this.store.taskCounts();
      return { success: true, backup, before, after, bytesBefore: compacted.before, bytesAfter: compacted.after };
    } catch (error) {
      return { success: false, error: `维护任务库失败：${errorText(error)}` };
    }
  }

  deleteTask(id, options = {}) {
    if (!this.store.row(id)) return { success: false, count: 0, fileCount: 0, freed: 0, failed: 0, error: '任务不存在' };
    return this.removeTasks([id], options);
  }

  deleteSeriesFiles(seriesId, options = {}) {
    const sid = String(seriesId);
    const rows = this.store.tasks.filter(task => String(task.seriesId) === sid);
    if (!rows.length) return { success: true, count: 0, fileCount: 0, freed: 0, failed: 0 };
    if (rows.some(task => ['queued', 'running'].includes(task.status))) return { success: false, count: 0, fileCount: 0, freed: 0, failed: 0, error: '该剧有任务正在下载、合并或等待，请先暂停后再清理' };
    const result = this.removeTasks(rows.map(task => task.id), { deleteFiles: true, includeMerged: options?.includeMerged !== false });
    return { success: result.success, count: result.count, fileCount: result.fileCount, freed: result.freed, failed: result.failed, ...(result.error ? { error: result.error } : {}) };
  }

  deleteEpisodeFile(seriesId, vidIndex) {
    const sid = String(seriesId);
    const index = Number(vidIndex);
    if (!sid || !Number.isSafeInteger(index) || index < 1) return { success: false, error: '剧集信息无效', count: 0, freed: 0 };
    const rows = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid && Number(task.episodeIndex) === index);
    if (!rows.length) return { success: true, count: 0, freed: 0 };
    if (rows.some(task => ['queued', 'running'].includes(task.status))) return { success: false, error: '该集正在下载或等待，暂不删除', count: 0, freed: 0 };
    if (this.store.tasks.some(task => task.type === 'merge' && String(task.seriesId) === sid && ['queued', 'running'].includes(task.status))) return { success: false, error: '该剧正在合并，暂不删除', count: 0, freed: 0 };
    const result = this.removeTasks(rows.map(task => task.id), { deleteFiles: true });
    return { success: result.success, count: result.count, freed: result.freed, fileCount: result.fileCount };
  }

  deleteAllDownloaded() {
    let count = 0, freed = 0, failed = 0, skipped = 0, fileCount = 0;
    const seriesIds = [...new Set(this.store.tasks.map(task => String(task.seriesId)))];
    for (const sid of seriesIds) {
      const rows = this.store.tasks.filter(task => String(task.seriesId) === sid);
      if (rows.some(task => ['queued', 'running'].includes(task.status))) { skipped++; continue; }
      const result = this.removeTasks(rows.map(task => task.id), { deleteFiles: true });
      count += result.count; freed += result.freed; failed += result.failed; fileCount += result.fileCount;
    }
    return { success: failed === 0, count, freed, failed, skipped, fileCount, ...(skipped ? { warning: `${skipped} 部剧有任务进行中，已跳过` } : {}) };
  }

  async storageUsage() {
    const bySeries = new Map();
    let totalBytes = 0, totalFiles = 0;
    const tasks = this.store.tasks;
    const stats = await mapLimit(tasks, FILE_STAT_CONCURRENCY, task => this.statFileCached(task));
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i], stat = stats[i];
      const sid = String(task.seriesId);
      let entry = bySeries.get(sid);
      if (!entry) { entry = { series_id: sid, series_title: task.seriesTitle || '', total: 0, files: 0, bytes: 0, merged: 0, episodes: new Set() }; bySeries.set(sid, entry); }
      if (task.type === 'download') entry.episodes.add(task.episodeIndex);
      if (stat.exists) {
        entry.bytes += stat.size; entry.files++; totalBytes += stat.size; totalFiles++;
        if (task.type === 'merge') entry.merged++;
      }
    }
    const series = [...bySeries.values()]
      .map(entry => ({ series_id: entry.series_id, series_title: entry.series_title, total: entry.episodes.size, files: entry.files, bytes: entry.bytes, merged: entry.merged }))
      .sort((a, b) => b.bytes - a.bytes);
    return { success: true, totalBytes, totalFiles, series };
  }

  async seriesList(options = {}) {
    const groups = new Map();
    for (const task of this.store.tasks) {
      if (task.type !== 'download') continue;
      const sid = String(task.seriesId);
      let group = groups.get(sid);
      if (!group) { group = { series_id: sid, series_title: task.seriesTitle || '', cover: task.cover || '', episodes: new Map(), updatedAt: 0, metaTask: task }; groups.set(sid, group); }
      const stamp = Date.parse(task.updatedAt) || Date.parse(task.createdAt) || 0;
      if (stamp >= group.updatedAt) { group.updatedAt = stamp; group.metaTask = task; }
      const previous = group.episodes.get(task.episodeIndex);
      if (!previous || stamp >= previous._stamp) {
        const view = this.taskView(task);
        group.episodes.set(task.episodeIndex, {
          vid: task.vid, vid_index: task.episodeIndex, title: task.episodeTitle || '', status: view.status, taskId: task.id,
          progress: view.progress, error: task.error || '', quality: task.quality || 'auto', _stamp: stamp, _task: task,
        });
      }
    }
    // Stat completed episodes asynchronously with a small bounded pool so slow NAS mounts never
    // block the event loop (the download task list must stay responsive while this runs).
    const completedEntries = [];
    for (const group of groups.values()) for (const ep of group.episodes.values()) if (ep.status === 'completed') completedEntries.push(ep);
    await mapLimit(completedEntries, FILE_STAT_CONCURRENCY, async ep => { ep._fileExists = await this.fileExistsAsync(ep._task); });
    let list = [...groups.values()].map(group => {
      const episodes = [...group.episodes.values()].sort((a, b) => a.vid_index - b.vid_index).map(({ _stamp, _task, _fileExists, ...rest }) => rest);
      const completed = [...group.episodes.values()].filter(ep => ep.status === 'completed' && ep._fileExists === true).length;
      const meta = this.store.metaOf(group.metaTask);
      return {
        series_id: group.series_id, series_title: group.series_title, series_name: meta.rawSeriesName,
        season: meta.season, episode_offset: meta.episodeOffset, cover: group.cover,
        total: episodes.length, completed, episodes, updatedAt: group.updatedAt,
      };
    });
    if (options?.downloadedOnly === true) list = list.filter(series => series.completed > 0);
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async seriesEpisodes(seriesId) {
    const sid = numericId(String(seriesId));
    let detail;
    try { detail = await this.media.series(sid); } catch (error) { throw queueError(error); }
    const tasks = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid);
    const byIndex = new Map();
    for (const task of tasks) {
      const previous = byIndex.get(task.episodeIndex);
      if (!previous || (Date.parse(task.createdAt) || 0) >= (Date.parse(previous.createdAt) || 0)) byIndex.set(task.episodeIndex, task);
    }
    const episodes = detail.episodes.map(episode => {
      const task = byIndex.get(episode.vid_index);
      let status = 'missing', fileUrl = null, progress = 0, fileSize = 0, savePath = null, error = '';
      if (task) {
        error = task.error || '';
        if (task.status === 'completed') {
          const file = this.fileOf(task);
          let ok = false;
          try { const stat = fs.lstatSync(file); ok = stat.isFile() && !stat.isSymbolicLink() && stat.size > 0; fileSize = ok ? stat.size : 0; } catch {}
          if (ok) {
            status = 'completed'; savePath = file;
            if (this.fileUrl) { try { fileUrl = this.fileUrl(task.id); } catch { fileUrl = null; } }
          } else { status = 'failed'; error = '本地文件已丢失或路径冲突，请重新下载'; }
        } else if (task.status === 'running') { status = 'downloading'; progress = task.progress || 0; }
        else if (task.status === 'queued') status = 'pending';
        else if (task.status === 'failed') status = 'failed';
        else status = 'stopped';
      }
      if (status === 'completed' && error) error = '';
      return {
        ...episode, locked: false, taskId: task ? task.id : null, error,
        retryAt: null, actualQuality: task?.quality && task.quality !== 'auto' ? task.quality : null,
        status, progress, fileSize, fileUrl, savePath,
      };
    });
    return { series_id: detail.series_id, series_title: detail.series_title, cover: detail.cover || '', total: detail.total || episodes.length, episodes };
  }

  // ── merge ──────────────────────────────────────────────────────────────────
  mergeView(task) {
    const live = this.liveMerge.get(task.id) || {};
    const merged = { ...task, ...live };
    const meta = this.store.metaOf(task);
    const outputRel = task.output || (task.status === 'completed' ? this.relativeFile(task) : '');
    return {
      id: task.id,
      seriesId: String(task.seriesId),
      seriesTitle: meta.rawSeriesName || task.seriesTitle || '',
      seriesName: meta.rawSeriesName || '',
      season: meta.season,
      status: task.status === 'cancelled' || task.status === 'interrupted' ? 'stopped'
        : task.status === 'failed' ? 'failed' : task.status === 'completed' ? 'completed'
        : task.status === 'queued' ? 'queued' : 'running',
      total: Number(task.total) || (Array.isArray(task.taskIds) ? task.taskIds.length : 0),
      done: Number(merged.done) || 0,
      checked: Number(merged.checked) || 0,
      progress: Math.max(0, Math.min(100, Math.floor(Number(merged.progress) || 0))),
      stage: merged.stage || 'checking',
      stageText: merged.stageText || (task.status === 'queued' ? '等待合并' : task.status === 'completed' ? '合并完成' : '检查分集'),
      method: merged.method || '',
      output: outputRel,
      outputName: task.outputName || (outputRel ? path.basename(outputRel) : ''),
      outputBytes: Number(merged.outputBytes) || 0,
      totalBytes: Number(task.totalBytes) || 0,
      totalDuration: Number(merged.totalDuration) || 0,
      speed: Number(merged.speed) || 0,
      etaSeconds: merged.etaSeconds ?? null,
      startTime: Number(task.startTime) || Date.parse(task.createdAt) || Date.now(),
      endTime: Number(merged.endTime) || (['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status) ? (Date.parse(task.updatedAt) || 0) : 0),
      elapsedSeconds: Number(merged.elapsedSeconds) || 0,
      error: task.error || '',
      codecWarning: merged.codecWarning || '',
      storageWarning: '',
      cleanupWarning: task.cleanupWarning || '',
      cleanedCount: Number(task.cleanedCount) || 0,
      cleanedBytes: Number(task.cleanedBytes) || 0,
    };
  }

  mergeTasks() {
    return this.store.tasks.filter(task => task.type === 'merge')
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
      .map(task => this.mergeView(task));
  }

  async startMerge(seriesId, outputName = '', options = {}) {
    let sid;
    try { sid = numericId(String(seriesId)); } catch { throw fail('只支持红果剧集标识'); }
    let counts;
    try { counts = this.store.counts(); } catch { counts = {}; }
    if ((counts.mergeRunning || 0) > 0 || (counts.mergeQueued || 0) > 0) throw fail('已有合并任务正在运行，请等待完成或先取消', 409);

    const downloads = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid && task.status === 'completed');
    if (!downloads.length) throw fail('该剧还没有已下载完成的分集');
    const byIndex = new Map();
    for (const task of downloads.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))) byIndex.set(task.episodeIndex, task);
    const ordered = [...byIndex.values()].sort((a, b) => a.episodeIndex - b.episodeIndex);
    for (const task of ordered) {
      try { this.store.artifact(task); } catch (error) {
        if (error.code === 'MOUNT_CHANGED') throw error;
        if (error.code === 'ARTIFACT_INVALID') throw fail(`第 ${task.episodeIndex} 集文件不可用，请重新下载`, 409, 'ARTIFACT_INVALID');
        throw error;
      }
    }

    if (options?.require1080 === true) {
      const below = [];
      for (const task of ordered) {
        let info;
        try { info = await this.media.verify(this.fileOf(task), 'auto', new AbortController().signal); } catch (error) {
          throw fail(`第 ${task.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
        }
        const quality = Math.min(Number(info?.w) || 0, Number(info?.h) || 0);
        if (!quality) throw fail(`第 ${task.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
        if (quality < 1080) below.push({ index: task.episodeIndex, quality, w: info.w, h: info.h });
      }
      if (below.length) {
        const shown = below.slice(0, 3).map(item => `第 ${item.index} 集实际为 ${item.quality}P（${item.w}×${item.h}）`).join('、');
        const more = below.length > 3 ? `…共 ${below.length} 集未达到 1080P` : `；共 ${below.length} 集未达到 1080P`;
        throw fail(`${shown}${more}；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
      }
    }

    let totalBytes = 0;
    for (const task of ordered) { try { totalBytes += fs.lstatSync(this.fileOf(task)).size; } catch {} }
    const seriesTitle = ordered[0].seriesTitle || '未命名短剧';
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const meta = this.store.metaOf(ordered[0]);
    const task = {
      id, type: 'merge', seriesId: sid, seriesTitle,
      seriesName: meta.rawSeriesName, season: meta.season, episodeOffset: meta.episodeOffset,
      taskIds: ordered.map(item => item.id), total: ordered.length, totalBytes,
      deleteSourcesAfterMerge: options?.deleteSources === true, compatible: options?.compatible === true,
      status: 'queued', progress: 0, error: '', stage: 'checking', stageText: '等待合并',
      startTime: Date.now(), createdAt: now, updatedAt: now,
    };
    task.output = this.store.relativeArtifactPath(task);
    task.outputName = path.basename(task.output);
    this.store.add([task]);
    this.emit('merge-task-added', this.mergeView(task));
    this.emit('download-queue-changed', {});
    if (this.autoStart) setImmediate(() => this.drain());
    return { success: true, id, output: task.output, outputName: task.outputName, count: ordered.length, totalBytes, totalDuration: 0, codecWarning: '' };
  }

  // Queue one merge task per series (or per explicit episode selection), executed strictly in the given order:
  // drain() only starts a merge when no other merge is running, so tasks complete one after another.
  async startMergeMany(items, options = {}) {
    if (!Array.isArray(items) || !items.length) throw fail('请选择要合并的短剧');
    if (items.length > 50) throw fail('一次最多提交 50 部剧合并');
    const seen = new Set();
    const prepared = [];
    for (const raw of items) {
      const requestedIds = Array.isArray(raw?.taskIds) ? raw.taskIds.map(String) : null;
      let sid;
      try { sid = numericId(String(typeof raw === 'string' ? raw : raw?.seriesId)); } catch { throw fail('只支持红果剧集标识'); }
      if (seen.has(sid)) throw fail('同一部剧不能重复加入合并队列');
      seen.add(sid);
      const all = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid);
      const downloads = all.filter(task => task.status === 'completed' && (!requestedIds || requestedIds.includes(task.id)));
      if (!downloads.length) throw fail(`《${all[0]?.seriesTitle || sid}》没有已下载完成的分集可合并`);
      const byIndex = new Map();
      for (const task of downloads.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))) {
        if (!byIndex.has(task.episodeIndex) || requestedIds) byIndex.set(task.episodeIndex, task);
      }
      const ordered = [...byIndex.values()].sort((a, b) => a.episodeIndex - b.episodeIndex);
      for (const task of ordered) {
        try { this.store.artifact(task); } catch (error) {
          if (error.code === 'MOUNT_CHANGED') throw error;
          if (error.code === 'ARTIFACT_INVALID') throw fail(`《${task.seriesTitle || sid}》第 ${task.episodeIndex} 集文件不可用，请重新下载`, 409, 'ARTIFACT_INVALID');
          throw error;
        }
      }
      if (options?.require1080 === true) {
        for (const task of ordered) {
          let info;
          try { info = await this.media.verify(this.fileOf(task), 'auto', new AbortController().signal); } catch (error) {
            throw fail(`《${task.seriesTitle || sid}》第 ${task.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
          }
          const quality = Math.min(Number(info?.w) || 0, Number(info?.h) || 0);
          if (!quality) throw fail(`《${task.seriesTitle || sid}》第 ${task.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
          if (quality < 1080) throw fail(`《${task.seriesTitle || sid}》第 ${task.episodeIndex} 集实际为 ${quality}P（${info.w}×${info.h}），请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
        }
      }
      prepared.push({ sid, ordered, seriesTitle: ordered[0].seriesTitle || all[0]?.seriesTitle || '未命名短剧' });
    }

    const now = new Date().toISOString();
    const tasks = prepared.map(({ sid, ordered, seriesTitle }) => {
      const id = crypto.randomUUID();
      const totalBytes = ordered.reduce((sum, task) => { try { return sum + fs.lstatSync(this.fileOf(task)).size; } catch { return sum; } }, 0);
      const meta = this.store.metaOf(ordered[0]);
      const mergeTask = {
        id, type: 'merge', seriesId: sid, seriesTitle,
        seriesName: meta.rawSeriesName, season: meta.season, episodeOffset: meta.episodeOffset,
        taskIds: ordered.map(item => item.id), total: ordered.length, totalBytes,
        deleteSourcesAfterMerge: options?.deleteSources === true, compatible: options?.compatible === true,
        status: 'queued', progress: 0, error: '', stage: 'checking', stageText: '等待合并',
        startTime: Date.now(), createdAt: now, updatedAt: now,
      };
      mergeTask.output = this.store.relativeArtifactPath(mergeTask);
      mergeTask.outputName = path.basename(mergeTask.output);
      return mergeTask;
    });
    this.store.add(tasks);
    for (const task of tasks) this.emit('merge-task-added', this.mergeView(task));
    this.emit('download-queue-changed', {});
    if (this.autoStart) setImmediate(() => this.drain());
    return {
      success: true,
      count: tasks.length,
      episodeCount: tasks.reduce((sum, task) => sum + task.total, 0),
      totalBytes: tasks.reduce((sum, task) => sum + task.totalBytes, 0),
      totalDuration: 0,
      codecWarning: '',
      items: tasks.map(task => ({ id: task.id, seriesId: String(task.seriesId), seriesTitle: task.seriesTitle || task.seriesName, seriesName: task.seriesName, season: task.season, output: task.output, outputName: task.outputName, total: task.total, totalBytes: task.totalBytes })),
    };
  }

  async finalizeMerge(task) {
    const live = this.liveMerge.get(task.id) || {};
    const meta = this.store.metaOf(task);
    // Checked before optional source cleanup so deleted downloads cannot hide the first season.
    const hasSeason1 = this.store.tasks.some(item => item.type === 'download'
      && String(item.seriesId) === String(task.seriesId) && this.store.metaOf(item).seriesName === meta.seriesName && this.store.metaOf(item).season === 1);
    let outputBytes = 0;
    try { outputBytes = fs.statSync(this.store.output(task)).size; } catch {}
    const changes = {
      progress: 100, outputBytes, totalDuration: Number(live.totalDuration) || 0,
      output: this.relativeFile(task), outputName: task.outputName || path.basename(this.fileOf(task)),
      stage: 'completed', stageText: '合并完成', method: live.method || '', done: task.total || (task.taskIds || []).length,
      checked: task.total || (task.taskIds || []).length, elapsedSeconds: Number(live.elapsedSeconds) || 0,
      endTime: Date.now(), verified: '合并输出时长与轨道校验通过',
    };
    if (task.deleteSourcesAfterMerge === true) {
      let cleanedCount = 0, cleanedBytes = 0;
      const warnings = [];
      for (const id of task.taskIds || []) {
        try {
          const source = this.store.row(id);
          if (!source || source.type !== 'download' || source.status !== 'completed') continue;
          const file = this.fileOf(source);
          let size = 0;
          try { const stat = fs.lstatSync(file); if (stat.isFile() && !stat.isSymbolicLink()) { size = stat.size; fs.unlinkSync(file); } } catch {}
          this.store.remove([id]);
          cleanedCount++; cleanedBytes += size;
        } catch (error) { warnings.push(errorText(error)); }
      }
      changes.cleanedCount = cleanedCount; changes.cleanedBytes = cleanedBytes;
      changes.cleanupWarning = warnings.length ? [...new Set(warnings)].join('；') : '';
    }
    if (!this.store.heartbeat(task, this.owner, changes, this.leaseMs)) throw new Error('任务执行权已失效');
    if (this.artifacts?.scheduleMerged) {
      const scheduleMergedNow = () => {
        try {
          this.artifacts.scheduleMerged({ store: this.store, seriesId: String(task.seriesId), seriesName: meta.seriesName });
        } catch (error) { console.warn(`[nfo] 合集调度失败：${error?.message || error}`); }
      };
      try {
        // Season 1 first: 合集版 poster/season.nfo prefer the first-season poster, so make sure it exists before generating.
        const pending = hasSeason1 && this.artifacts.schedule
          ? this.artifacts.schedule({ store: this.store, seriesId: String(task.seriesId), seriesName: meta.seriesName, season: 1 })
          : null;
        if (pending && typeof pending.then === 'function') pending.then(scheduleMergedNow, scheduleMergedNow);
        else scheduleMergedNow();
      } catch (error) { console.warn(`[nfo] 合集调度失败：${error?.message || error}`); }
    }
  }

  cancelMerge(id) {
    let task;
    try { task = this.store.get(id); } catch (error) { return { success: false, error: errorText(error) }; }
    if (task.type !== 'merge') return { success: false, error: '合并任务不存在' };
    if (!['queued', 'running'].includes(task.status)) return { success: false, error: '任务已结束' };
    const local = this.controllers.has(id);
    this.store.cancelMany([id], '已取消');
    this.controllers.get(id)?.abort();
    if (!local) {
      this.emit('merge-failed', { id, path: this.relativeFile(task), error: '已取消' });
      this.emit('download-queue-changed', {});
    }
    return { success: true };
  }

  deleteMergeTask(id) {
    let task;
    try { task = this.store.get(id); } catch (error) { return { success: false, error: errorText(error) }; }
    if (task.type !== 'merge') return { success: false, error: '合并任务不存在' };
    if (['queued', 'running'].includes(task.status)) return { success: false, error: '请先取消合并，再移除记录' };
    this.store.remove([id]);
    return { success: true };
  }

  // ── shutdown ───────────────────────────────────────────────────────────────
  async close() {
    this.stopped = true;
    clearInterval(this.pollTimer);
    clearTimeout(this.downloadTimer);
    clearTimeout(this.retryTimer);
    try { this.store.interruptOwned(this.owner, '服务已停止，请手动重试'); } catch {}
    for (const controller of this.controllers.values()) { try { controller.abort(); } catch {} }
    if (this.jobs.size) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5000);
        if (timer.unref) timer.unref();
        Promise.allSettled([...this.jobs]).then(() => { clearTimeout(timer); resolve(); });
      });
    }
  }
}

module.exports = { Queue, mapStatus };
