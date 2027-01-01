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
// Upstream App playback outages (empty responses / device registration rejected) can last tens of
// minutes; keep retrying for up to ~1h45m instead of giving up after ~18 minutes.
const REJECTION_RETRY_DELAYS = [15, 30, 60, 120, 300, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600].map(seconds => seconds * 1000);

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
      && /^(?:DEVICE_REGISTRATION_FAILED|HTTP_(?:400|403|429))$/.test(item.code));
}

function sourceFailureHasEmpty(error) {
  return Array.isArray(error?.sources) && error.sources.some(item => item.code === 'EMPTY_RESPONSE');
}

// Every App attempt came back as a blank HTTP 200 (or its immediate cousins) while the public web
// refuses the episode: that is the signature of upstream throttling the whole egress, not of one
// broken episode. Hammering retries in that state keeps the throttle alive, so the queue pauses as a whole.
function isSourceEmptyOutage(error) {
  if (error?.code !== 'SOURCE_UNAVAILABLE' || !Array.isArray(error.sources)) return false;
  const app = error.sources.filter(item => item.source === 'app' || item.source === 'app_race');
  const codes = app.map(item => item.code);
  return codes.includes('EMPTY_RESPONSE')
    && codes.every(code => ['EMPTY_RESPONSE', 'TIMEOUT', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'NETWORK_ERROR'].includes(code));
}

const DEFAULT_BREAKER = Object.freeze({ threshold: 3, initialMs: 2 * 60 * 1000, maxMs: 60 * 60 * 1000 });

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
      && (isDownloadSourceRejection(error) || sourceFailureIsTransient(error) || sourceFailureHasEmpty(error));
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
  constructor({ store, media, settings, broadcast = () => {}, fileUrl = null, owner = crypto.randomUUID(), leaseMs = LEASE_MS, autoStart = true, pollMs = 0, artifacts = null, retryDelays = null, library = null, sourceBreaker = null }) {
    this.store = store;
    this.media = media;
    this.settings = settings;
    this.artifacts = artifacts;
    this.library = library;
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
    this.breaker = {
      threshold: Number.isFinite(Number(sourceBreaker?.threshold)) && Number(sourceBreaker.threshold) > 0 ? Number(sourceBreaker.threshold) : DEFAULT_BREAKER.threshold,
      initialMs: Number.isFinite(Number(sourceBreaker?.initialMs)) && Number(sourceBreaker.initialMs) > 0 ? Number(sourceBreaker.initialMs) : DEFAULT_BREAKER.initialMs,
      maxMs: Number.isFinite(Number(sourceBreaker?.maxMs)) && Number(sourceBreaker.maxMs) > 0 ? Number(sourceBreaker.maxMs) : DEFAULT_BREAKER.maxMs,
    };
    this.sourceStreak = 0;
    this.sourceOutageTasks = new Set();
    this.sourceCooldownUntil = 0;
    this.sourceCooldownMs = 0;
    this.sourceProbe = false;
    this.sourceTimer = null;
  }

  // Global source circuit breaker: when every App route answers blank, pause all download claims,
  // then let exactly one probe task through after the cooldown. Consecutive failures double the wait
  // (2 → 4 → 8 → 16 → 32 → 60 minutes max); any successful download resets it.
  noteSourceEmptyOutage(taskId) {
    if (this.sourceCooldownUntil > Date.now()) return;
    if (this.sourceProbe) {
      this.sourceProbe = false;
      this.sourceOutageTasks.clear();
      this.sourceStreak = 0;
      this.sourceCooldownMs = Math.min(this.breaker.maxMs, Math.max(this.sourceCooldownMs * 2, this.breaker.initialMs));
      this.sourceCooldownUntil = Date.now() + this.sourceCooldownMs;
      console.log(`[queue] 上游取源探测仍为空响应，暂停取源 ${Math.round(this.sourceCooldownMs / 60000)} 分钟`);
      this.emit('download-queue-changed', {});
      this.armSourceTimer();
      return;
    }
    if (taskId) this.sourceOutageTasks.add(taskId);
    if (this.sourceOutageTasks.size < this.breaker.threshold) return;
    this.sourceOutageTasks.clear();
    this.sourceStreak = 0;
    this.sourceCooldownMs = Math.min(this.breaker.maxMs, this.sourceCooldownMs ? this.sourceCooldownMs * 2 : this.breaker.initialMs);
    this.sourceCooldownUntil = Date.now() + this.sourceCooldownMs;
    console.log(`[queue] 连续 ${this.breaker.threshold} 个分集取源全部返回空响应，疑似上游限流：暂停取源 ${Math.round(this.sourceCooldownMs / 60000)} 分钟，之后只放行 1 个探测任务`);
    this.emit('download-queue-changed', {});
    this.armSourceTimer();
  }

  noteSourceSuccess() {
    if (!this.sourceCooldownMs && !this.sourceProbe && !this.sourceStreak && !this.sourceCooldownUntil && !this.sourceOutageTasks?.size) return;
    if (this.sourceCooldownMs || this.sourceProbe) console.log('[queue] 取源已恢复，解除上游空响应冷却');
    this.sourceStreak = 0;
    this.sourceOutageTasks?.clear();
    this.sourceCooldownMs = 0;
    this.sourceCooldownUntil = 0;
    this.sourceProbe = false;
    clearTimeout(this.sourceTimer);
    this.sourceTimer = null;
  }

  armSourceTimer() {
    clearTimeout(this.sourceTimer);
    this.sourceTimer = null;
    if (this.stopped || !this.sourceCooldownUntil) return;
    const wait = Math.max(100, this.sourceCooldownUntil - Date.now());
    this.sourceTimer = setTimeout(() => {
      this.sourceTimer = null;
      if (!this.stopped && this.autoStart) this.drain();
    }, wait);
    if (this.sourceTimer.unref) this.sourceTimer.unref();
  }

  emit(event, data) {
    try { this.broadcast({ event, data }); } catch {}
  }

  start() {
    if (this.started) return;
    this.started = true;
    try {
      const revived = this.store.reviveExhaustedSourceRetries();
      if (revived.length) {
        console.log(`[queue] 已自动恢复 ${revived.length} 条因上游取源抖动而耗尽重试的下载任务`);
        this.emit('download-queue-changed', {});
      }
    } catch {}
    if (this.autoStart) setImmediate(() => this.drain());
    // Reconcile the 已下载 library with the folder tree in the background (never blocks startup).
    if (this.library) setImmediate(() => { this.rescanLibrary({ silent: true }).catch(() => {}); });
    if (this.pollMs > 0) {
      // Not unref'd: in worker-only mode this timer is what keeps the process alive.
      this.pollTimer = setInterval(() => { if (!this.stopped) this.drain(); }, this.pollMs);
    }
  }

  // 未完成任务（排队/下载中/失败/已停止）的上限，可在设置页调整（max_queue_tasks，默认 10000）。
  queueLimit() {
    let value = MAX_TASKS;
    try { value = Number(this.settings?.get?.()?.max_queue_tasks); } catch {}
    if (!Number.isFinite(value) || value < 100) value = MAX_TASKS;
    return Math.max(100, Math.min(50000, Math.floor(value)));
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
      if (this.sourceCooldownUntil) {
        if (Date.now() < this.sourceCooldownUntil) { this.armSourceTimer(); return; }
        // Cooldown elapsed: allow exactly one download probe; a success lifts the breaker, an empty
        // response doubles the next cooldown.
        this.sourceCooldownUntil = 0;
        this.sourceProbe = true;
      }
      const limit = this.sourceProbe ? Math.min(1, this.concurrency()) : this.concurrency();
      while (!this.stopped && this.active.size < limit) {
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
        if (task.type === 'download') this.noteSourceSuccess();
        if (!lost && !storageFailed && task.status === 'running') {
          if (task.type === 'merge') await this.finalizeMerge(task);
          if (!this.store.completeOwned(task, this.owner)) lost = true;
          else if (task.type === 'download') this.moveCompletedToLibrary(task);
        }
      } catch (error) {
        if (!lost && !storageFailed) {
          try {
            let retry = null;
            if (!controller.signal.aborted && error?.code !== 'ERR_CANCELED' && error?.code !== 'ABORT_ERR') {
              try { retry = this.planRetry(task, error); } catch { retry = null; }
            }
            if (task.type === 'download') {
              try {
                const detail = Array.isArray(error?.sources)
                  ? error.sources.map(item => `${item.source}=${item.code}`).join(' ') : '';
                const label = task.seriesTitle ? `《${safeTitle(task.seriesTitle)}》` : '';
                console.warn(`[queue] 下载失败 ${label}第 ${task.episodeIndex || '?'} 集 (vid=${task.vid || ''})：${detail || safeError(error).slice(0, 120)}${retry ? `；${retry.sourceRetries}/${retry.sourceRetryLimit} 稍后自动重试` : ''}`);
              } catch {}
              if (isSourceEmptyOutage(error)) this.noteSourceEmptyOutage(task.id);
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

  // Stage 2: a finished download leaves the queue table and becomes a library entry (same id), so
  // 下载任务 only keeps unfinished work and 已下载 (folder-backed index) owns the library.
  moveCompletedToLibrary(task) {
    if (!this.library) return;
    try {
      const view = this.taskView(task);
      const rel = this.store.relativeArtifactPath(task);
      const entry = this.library.entryFromTask(this.store, task, rel);
      this.library.put(entry);
      this.library.writeSidecar(this.store.root, entry);
      this.store.remove([task.id]);
      this.emit('download-completed', { id: task.id, path: rel, actualQuality: null, qualityNotice: '', hongguoInfo: view.hongguoInfo });
      this.emit('library-changed', {});
    } catch (error) {
      console.warn(`[queue] 写入已下载书库失败：${error?.message || error}`);
    }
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
    // Stage 1 only: unfinished queue rows. Finished downloads move to the 已下载 library on completion.
    const views = this.store.tasks.filter(task => task.type === 'download' && task.status !== 'completed').map(task => this.taskView(task));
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
    const desiredSeriesName = safeSeriesName(meta.seriesName);
    const totalEpisodes = Math.max(Number(detail?.total) || 0, ...chosen.map(episode => Number(episode.vid_index) || 0));
    const libraryEntries = this.library ? this.library.all().filter(entry => entry.seriesId === canonicalSeriesId) : [];
    let existingWidth = 0;
    let maxExistingEpisode = 0;
    for (const entry of libraryEntries) {
      if (entry.seriesName !== desiredSeriesName || Number(entry.season) !== meta.season) continue;
      existingWidth = Math.max(existingWidth, Number(entry.episodeWidth) || 0);
      maxExistingEpisode = Math.max(maxExistingEpisode, (Number(entry.episodeIndex) || 0) + meta.episodeOffset);
    }
    for (const task of this.store.tasks) {
      if (task.type !== 'download' || String(task.seriesId) !== canonicalSeriesId) continue;
      const taskMeta = this.store.metaOf(task);
      if (taskMeta.seriesName !== desiredSeriesName || taskMeta.season !== meta.season) continue;
      existingWidth = Math.max(existingWidth, Number(task.episodeWidth) || 0);
      maxExistingEpisode = Math.max(maxExistingEpisode, (Number(task.episodeIndex) || 0) + meta.episodeOffset);
    }
    const episodeTotal = Math.max(totalEpisodes, maxExistingEpisode);
    const episodeWidth = Math.max(2, existingWidth, String(Math.max(1, totalEpisodes + meta.episodeOffset, maxExistingEpisode)).length);
    const now = new Date().toISOString();
    const limit = this.queueLimit();

    let added, tasks, requeued = 0, renamed = 0, reused = 0;
    try {
      ({ added, tasks, requeued, renamed, reused } = this.store.tx(() => {
        const all = this.store.tasks;
        // Stage-1 queue cap: only unfinished download records count; finished downloads live in the library.
        const pendingCount = all.reduce((count, task) => count + (task.type === 'download' && task.status !== 'completed' ? 1 : 0), 0);
        if (pendingCount + chosen.length > limit) throw fail(`未完成的下载任务已达上限（${limit} 条），请先清理失败或已停止的任务，或在设置里调高「队列任务上限」`, 409);
        if (all.length + chosen.length > MAX_RECORDS) throw fail('任务库记录已达上限，请备份后维护任务库', 409);
        const added = [], tasks = [];
        let requeued = 0, renamed = 0, reused = 0;
        for (const ep of chosen) {
          const activeDifferent = all.find(task => task.type === 'download' && String(task.seriesId) === canonicalSeriesId
            && task.vid === ep.vid && task.quality !== requestedQuality && ['queued', 'running'].includes(task.status));
          if (activeDifferent) throw fail('同一集已有其他清晰度的下载任务，请先停止该任务再重新选择', 409);
          const existing = all.find(task => task.type === 'download' && String(task.seriesId) === canonicalSeriesId
            && task.vid === ep.vid && task.quality === requestedQuality && ['queued', 'running'].includes(task.status));
          if (existing) {
            const current = this.store.metaOf(existing);
            const metaChanged = current.seriesName !== desiredSeriesName || current.season !== meta.season || current.episodeOffset !== meta.episodeOffset;
            if (existing.status === 'queued') {
              const updates = { seriesTitle: canonicalTitle, seriesName: meta.seriesName, season: meta.season, episodeOffset: meta.episodeOffset, episodeTotal, episodeWidth };
              let dirty = false;
              for (const [key, value] of Object.entries(updates)) if (existing[key] !== value) { existing[key] = value; dirty = true; }
              if (dirty) this.store.write(existing);
            } else if (existing.status === 'running' && metaChanged) {
              throw fail('该集正在下载，如需修改剧名、季号或偏移量请先停止后再重新提交', 409);
            }
            tasks.push(existing); continue;
          }
          // Already downloaded? (stage-2 library, matched by vid first, then by episode number)
          const hit = libraryEntries.find(entry => entry.vid && String(entry.vid) === ep.vid)
            || libraryEntries.find(entry => Number(entry.episodeIndex) === Number(ep.vid_index));
          if (hit) {
            const changed = hit.seriesName !== desiredSeriesName || Number(hit.season) !== meta.season || Number(hit.episodeOffset) !== meta.episodeOffset;
            const fileOk = this.libraryFileOk(hit);
            if (fileOk && !changed) { reused += 1; continue; }
            if (fileOk && changed && this.relocateLibraryEntry(hit, {
              seriesTitle: canonicalTitle, seriesName: meta.seriesName, season: meta.season,
              episodeOffset: meta.episodeOffset, episodeTotal, episodeWidth,
            })) {
              renamed += 1; continue;
            }
            // Missing file (or the rename failed): drop the stale index row and download again.
            if (!fileOk) this.library.remove([hit.id]);
            requeued += 1;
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
    if (renamed) this.emit('library-changed', {});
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

  libraryFileOk(entry) {
    try {
      const stat = fs.lstatSync(path.join(this.store.root, entry.path));
      return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
    } catch { return false; }
  }

  // Move a downloaded episode to the path for a corrected 剧名 / 季号 / 偏移量 and refresh its library row.
  relocateLibraryEntry(entry, updated) {
    try {
      const source = path.join(this.store.root, entry.path);
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) return false;
      const pseudo = {
        type: 'download', seriesTitle: updated.seriesTitle, seriesName: updated.seriesName, season: updated.season,
        episodeOffset: updated.episodeOffset, episodeIndex: entry.episodeIndex, episodeTotal: updated.episodeTotal,
        episodeWidth: updated.episodeWidth,
      };
      const relTarget = this.store.relativeArtifactPath(pseudo);
      const target = path.join(this.store.root, relTarget);
      let backup = null;
      if (source !== target) {
        this.store.ensureDirectory(path.relative(this.store.root, path.dirname(target)));
        if (fs.existsSync(target)) {
          const targetStat = fs.lstatSync(target);
          if (!targetStat.isFile() || targetStat.isSymbolicLink()) return false;
          backup = `${target}.old-${crypto.randomUUID().slice(0, 8)}`;
          fs.renameSync(target, backup);
        }
        try { fs.renameSync(source, target); }
        catch (error) {
          if (backup) { try { fs.renameSync(backup, target); } catch {} }
          throw error;
        }
        if (backup) { try { fs.rmSync(backup, { force: true }); } catch {} }
      }
      const moved = fs.lstatSync(target);
      const meta = this.store.metaOf(pseudo);
      Object.assign(entry, {
        path: relTarget, seriesTitle: String(updated.seriesTitle || meta.rawSeriesName || entry.seriesTitle || ''),
        seriesName: meta.seriesName, season: meta.season, episodeOffset: meta.episodeOffset,
        episodeNumber: this.store.episodeNumberOf(pseudo), episodeWidth: this.store.episodeWidthOf(pseudo),
        episodeTotal: Number(updated.episodeTotal) || entry.episodeTotal || 0,
        size: moved.size, mtimeMs: moved.mtimeMs, updatedAt: new Date().toISOString(),
      });
      this.library.put(entry);
      this.library.writeSidecar(this.store.root, entry);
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
    try {
      const seasonDir = path.dirname(source);
      // The metadata sidecar may go with the last episode that leaves this folder.
      try {
        const entries = fs.readdirSync(seasonDir, { withFileTypes: true });
        if (entries.every(entry => entry.name === '.hongguo-series.json')) {
          try { fs.rmSync(path.join(seasonDir, '.hongguo-series.json'), { force: true }); } catch {}
        }
      } catch {}
      try { fs.rmdirSync(seasonDir); } catch {}
      const showDir = path.dirname(seasonDir);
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
    const consider = (seriesId, cover, seriesName, season, stamp) => {
      const key = `${seriesId}|${seriesName}|${season}`;
      const previous = byKey.get(key);
      if (!previous || stamp >= previous.stamp) byKey.set(key, { stamp, seriesId: String(seriesId || ''), cover: cover || '', seriesName, season });
    };
    for (const entry of this.library ? this.library.all() : []) {
      consider(entry.seriesId, entry.cover, entry.seriesName, entry.season, Date.parse(entry.updatedAt) || 0);
    }
    for (const task of this.store.tasks) {
      if (task.type !== 'download') continue;
      const meta = this.store.metaOf(task);
      consider(task.seriesId, task.cover, meta.seriesName, meta.season, Date.parse(task.updatedAt) || Date.parse(task.createdAt) || 0);
    }
    for (const item of byKey.values()) {
      try {
        this.artifacts.schedule({ store: this.store, seriesId: item.seriesId, seriesName: item.seriesName, season: item.season, cover: item.cover });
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
    let count = 0, fileCount = 0, freed = 0, failed = 0, libraryChanged = false;
    const activeTouched = [];
    for (const id of taskIds) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) continue;
      let task = null;
      try { task = this.store.row(id); } catch {}
      if (task) {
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
        continue;
      }
      const entry = this.library ? this.library.get(id) : null;
      if (!entry) continue;
      if (deleteFiles) {
        try {
          const file = path.join(this.store.root, entry.path);
          const stat = fs.lstatSync(file);
          if (stat.isFile() && !stat.isSymbolicLink()) { fs.unlinkSync(file); fileCount++; freed += stat.size; }
        } catch (error) { if (error.code !== 'ENOENT') failed++; }
      } else {
        // Hide the file from 已下载 without deleting it; scan() must not bring it back.
        this.library.ignorePaths([entry.path]);
      }
      this.library.remove([id]);
      count += 1; libraryChanged = true;
    }
    if (activeTouched.length) this.emit('download-queue-changed', {});
    if (libraryChanged) this.emit('library-changed', {});
    return { success: failed === 0, count, fileCount, freed, failed };
  }

  // "移除" on 下载任务 (unfinished queue items): drop the queue record. Library rows stay usable for 合并.
  archiveTasks(taskIds) {
    if (!Array.isArray(taskIds) || !taskIds.length) return { success: false, count: 0, error: '没有要移除的任务' };
    const ids = taskIds.filter(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id));
    let count = 0, libraryChanged = false, queueTouched = false;
    for (const id of ids) {
      let task = null;
      try { task = this.store.row(id); } catch {}
      if (task) {
        if (task.type !== 'download') continue;
        if (['queued', 'running'].includes(task.status)) return { success: false, count: 0, error: '该剧还有正在下载或等待的任务，请先暂停后再移除' };
        count += this.store.remove([id]); queueTouched = true;
        continue;
      }
      const entry = this.library ? this.library.get(id) : null;
      if (!entry) continue;
      this.library.ignorePaths([entry.path]);
      this.library.remove([id]);
      count += 1; libraryChanged = true;
    }
    if (queueTouched) this.emit('download-queue-changed', {});
    if (libraryChanged) this.emit('library-changed', {});
    return { success: true, count };
  }

  // Backup (verified snapshot in data/backups) then compact the SQLite task database.
  // Never deletes records or files.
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
    const exists = (() => { try { return !!this.store.row(id); } catch { return false; } })() || !!(this.library && this.library.get(id));
    if (!exists) return { success: false, count: 0, fileCount: 0, freed: 0, failed: 0, error: '任务不存在' };
    return this.removeTasks([id], options);
  }

  deleteSeriesFiles(seriesId, options = {}) {
    const sid = String(seriesId);
    const entries = this.library ? this.library.all().filter(entry => entry.seriesId === sid) : [];
    const queueRows = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid);
    if (queueRows.some(task => ['queued', 'running'].includes(task.status))) {
      return { success: false, count: 0, fileCount: 0, freed: 0, failed: 0, error: '该剧有任务正在下载、合并或等待，请先暂停后再清理' };
    }
    let count = 0, fileCount = 0, freed = 0, failed = 0;
    for (const entry of entries) {
      try {
        const file = path.join(this.store.root, entry.path);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink()) { fs.unlinkSync(file); fileCount++; freed += stat.size; }
      } catch (error) { if (error.code !== 'ENOENT') failed++; }
      this.library.remove([entry.id]); count += 1;
    }
    for (const task of queueRows) count += this.store.remove([task.id]);
    if (options?.includeMerged !== false) {
      for (const task of this.store.tasks.filter(task => task.type === 'merge' && String(task.seriesId) === sid && !['queued', 'running'].includes(task.status))) {
        try {
          const file = this.store.output(task);
          const stat = fs.lstatSync(file);
          if (stat.isFile() && !stat.isSymbolicLink()) { fs.unlinkSync(file); fileCount++; freed += stat.size; }
        } catch {}
        count += this.store.remove([task.id]);
      }
    }
    if (count) { this.emit('library-changed', {}); this.emit('download-queue-changed', {}); }
    return { success: failed === 0, count, fileCount, freed, failed };
  }

  deleteEpisodeFile(seriesId, vidIndex) {
    const sid = String(seriesId);
    const index = Number(vidIndex);
    if (!sid || !Number.isSafeInteger(index) || index < 1) return { success: false, error: '剧集信息无效', count: 0, freed: 0 };
    const queueRows = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid && Number(task.episodeIndex) === index);
    if (queueRows.some(task => ['queued', 'running'].includes(task.status))) return { success: false, error: '该集正在下载或等待，暂不删除', count: 0, freed: 0 };
    if (this.store.tasks.some(task => task.type === 'merge' && String(task.seriesId) === sid && ['queued', 'running'].includes(task.status))) return { success: false, error: '该剧正在合并，暂不删除', count: 0, freed: 0 };
    const entries = this.library ? this.library.all().filter(entry => entry.seriesId === sid && Number(entry.episodeIndex) === index) : [];
    let count = 0, freed = 0, fileCount = 0, failed = 0;
    for (const entry of entries) {
      try {
        const file = path.join(this.store.root, entry.path);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink()) { fs.unlinkSync(file); fileCount++; freed += stat.size; }
      } catch (error) { if (error.code !== 'ENOENT') failed++; }
      this.library.remove([entry.id]); count += 1;
    }
    for (const task of queueRows) count += this.store.remove([task.id]);
    if (count) this.emit('library-changed', {});
    return { success: failed === 0, count, freed, fileCount };
  }

  deleteAllDownloaded() {
    let count = 0, freed = 0, failed = 0, skipped = 0, fileCount = 0;
    const seriesIds = new Set();
    for (const entry of this.library ? this.library.all() : []) if (entry.seriesId) seriesIds.add(String(entry.seriesId));
    for (const task of this.store.tasks) if (task.seriesId) seriesIds.add(String(task.seriesId));
    for (const sid of seriesIds) {
      const queueRows = this.store.tasks.filter(task => task.type === 'download' && String(task.seriesId) === sid);
      if (queueRows.some(task => ['queued', 'running'].includes(task.status))) { skipped++; continue; }
      const result = this.deleteSeriesFiles(sid, { includeMerged: true });
      count += result.count; freed += result.freed; failed += result.failed; fileCount += result.fileCount;
    }
    return { success: failed === 0, count, freed, failed, skipped, fileCount, ...(skipped ? { warning: `${skipped} 部剧有任务进行中，已跳过` } : {}) };
  }

  async storageUsage() {
    const bySeries = new Map();
    let totalBytes = 0, totalFiles = 0;
    for (const entry of this.library ? this.library.all() : []) {
      const sid = String(entry.seriesId || '');
      let group = bySeries.get(sid);
      if (!group) { group = { series_id: sid, series_title: entry.seriesTitle || '', total: 0, files: 0, bytes: 0, merged: 0, episodes: new Set() }; bySeries.set(sid, group); }
      const size = Number(entry.size) || 0;
      group.episodes.add(entry.episodeIndex);
      group.bytes += size; group.files += 1; totalBytes += size; totalFiles += 1;
    }
    for (const task of this.store.tasks) {
      if (task.type !== 'merge') continue;
      const sid = String(task.seriesId || '');
      let group = bySeries.get(sid);
      if (!group) { group = { series_id: sid, series_title: task.seriesTitle || '', total: 0, files: 0, bytes: 0, merged: 0, episodes: new Set() }; bySeries.set(sid, group); }
      if (task.status !== 'completed') continue;
      let size = Number(task.outputBytes) || 0;
      if (!size) { try { size = fs.lstatSync(this.store.output(task)).size; } catch {} }
      group.merged += 1; group.bytes += size; group.files += 1; totalBytes += size; totalFiles += 1;
    }
    const series = [...bySeries.values()]
      .map(entry => ({ series_id: entry.series_id, series_title: entry.series_title, total: entry.episodes.size, files: entry.files, bytes: entry.bytes, merged: entry.merged }))
      .sort((a, b) => b.bytes - a.bytes);
    return { success: true, totalBytes, totalFiles, series };
  }

  // Stage-2 已下载 list: groups by series + season from the folder-backed library (one row per season).
  async libraryList() {
    const groups = new Map();
    for (const entry of this.library ? this.library.all() : []) {
      const key = `${entry.seriesId || `name:${entry.seriesName}`}|${entry.season}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key, series_id: entry.seriesId || '', series_title: entry.seriesTitle || entry.seriesName || '',
          series_name: entry.seriesName || entry.seriesTitle || '', season: Number(entry.season) || 1,
          episode_offset: Number(entry.episodeOffset) || 0, cover: entry.cover || '',
          episodes: [], merged: 0, bytes: 0, updatedAt: 0, mergeable: /^\d{1,30}$/.test(String(entry.seriesId || '')),
        };
        groups.set(key, group);
      }
      const seasonText = String(Number(entry.season) || 1).padStart(2, '0');
      const width = Math.max(2, Number(entry.episodeWidth) || 2);
      const number = Number(entry.episodeNumber) || Number(entry.episodeIndex) || 0;
      group.episodes.push({
        id: entry.id, vid: entry.vid || '', vid_index: Number(entry.episodeIndex) || 0, episode_number: number,
        episode_code: number ? `S${seasonText}E${String(number).padStart(width, '0')}` : '',
        title: shortText(entry.episodeTitle, 120), filename: path.basename(entry.path || ''), size: Number(entry.size) || 0,
        quality: entry.quality || 'auto', merged: entry.merged === 1, merged_at: entry.mergedAt || '',
      });
      if (entry.merged === 1) group.merged += 1;
      group.bytes += Number(entry.size) || 0;
      if (!group.cover && entry.cover) group.cover = entry.cover;
      group.updatedAt = Math.max(group.updatedAt, Date.parse(entry.updatedAt) || 0);
    }
    return [...groups.values()].map(group => {
      group.episodes.sort((a, b) => a.vid_index - b.vid_index);
      group.total = group.episodes.length;
      group.mergedAll = group.total > 0 && group.merged >= group.total;
      return group;
    }).sort((a, b) => String(a.series_name).localeCompare(String(b.series_name), 'zh-CN', { numeric: true }) || a.season - b.season);
  }

  // Reconcile the library index with 分集版/ on disk (adds new files, drops missing ones, never deletes media).
  async rescanLibrary(options = {}) {
    if (!this.library) return { success: true, count: 0, added: 0, removed: 0, total: 0 };
    try {
      const result = await this.library.scan();
      if (result.added || result.removed) this.emit('library-changed', {});
      if (!options.silent) console.log(`[library] 扫描分集目录：新增 ${result.added} 条，移除 ${result.removed} 条，共 ${result.total} 条`);
      return { success: true, ...result, count: result.added };
    } catch (error) {
      console.warn(`[library] 扫描分集目录失败：${error?.message || error}`);
      return { success: false, error: errorText(error), count: 0, added: 0, removed: 0, total: 0 };
    }
  }

  // Series list for the merge picker / watch-history covers: library (已下载) + unfinished queue rows.
  async seriesList(options = {}) {
    const groups = new Map();
    const ensure = (key, base) => {
      let group = groups.get(key);
      if (!group) {
        group = {
          key, series_id: base.seriesId || '', series_title: base.seriesTitle || base.seriesName || '',
          series_name: base.seriesName || base.seriesTitle || '', season: Number(base.season) || 1,
          episode_offset: Number(base.episodeOffset) || 0, cover: base.cover || '',
          episodes: new Map(), merged: 0, updatedAt: 0,
        };
        groups.set(key, group);
      }
      if (!group.cover && base.cover) group.cover = base.cover;
      return group;
    };
    for (const entry of this.library ? this.library.all() : []) {
      const seriesName = entry.seriesName || entry.seriesTitle || '';
      const group = ensure(`${entry.seriesId || `name:${seriesName}`}|${entry.season}`, {
        seriesId: entry.seriesId || '', seriesTitle: entry.seriesTitle || seriesName, seriesName,
        season: entry.season, episodeOffset: entry.episodeOffset, cover: entry.cover,
      });
      group.updatedAt = Math.max(group.updatedAt, Date.parse(entry.updatedAt) || 0);
      if (entry.merged === 1) group.merged += 1;
      const previous = group.episodes.get(entry.episodeIndex);
      if (!previous || previous.status !== 'completed') {
        group.episodes.set(entry.episodeIndex, {
          id: entry.id, vid: entry.vid, vid_index: entry.episodeIndex, title: shortText(entry.episodeTitle, 120),
          status: 'completed', taskId: entry.id, progress: 100, error: '', quality: entry.quality || 'auto',
          merged: entry.merged === 1, size: Number(entry.size) || 0, filename: path.basename(entry.path || ''),
        });
      }
    }
    for (const task of this.store.tasks) {
      if (task.type !== 'download' || task.status === 'completed') continue;
      const meta = this.store.metaOf(task);
      const view = this.taskView(task);
      const group = ensure(`${String(task.seriesId)}|${meta.season}`, {
        seriesId: String(task.seriesId), seriesTitle: meta.rawSeriesName || task.seriesTitle, seriesName: meta.rawSeriesName,
        season: meta.season, episodeOffset: meta.episodeOffset, cover: task.cover || '',
      });
      group.updatedAt = Math.max(group.updatedAt, Date.parse(task.updatedAt) || Date.parse(task.createdAt) || 0);
      if (!group.episodes.has(task.episodeIndex)) {
        group.episodes.set(task.episodeIndex, {
          id: task.id, vid: task.vid, vid_index: task.episodeIndex, title: shortText(task.episodeTitle, 120),
          status: view.status, taskId: task.id, progress: view.progress, error: task.error || '',
          quality: task.quality || 'auto', merged: false, size: 0, filename: '',
        });
      }
    }
    let list = [...groups.values()].map(group => {
      const episodes = [...group.episodes.values()].sort((a, b) => a.vid_index - b.vid_index);
      const completed = episodes.filter(ep => ep.status === 'completed').length;
      return {
        series_id: group.series_id, key: group.key, series_title: group.series_title, series_name: group.series_name,
        season: group.season, episode_offset: group.episode_offset, cover: group.cover,
        total: episodes.length, completed, merged: group.merged, mergedAll: completed > 0 && group.merged >= completed,
        episodes, updatedAt: group.updatedAt,
      };
    });
    if (options?.downloadedOnly === true) list = list.filter(series => series.completed > 0);
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async seriesEpisodes(seriesId) {
    const sid = numericId(String(seriesId));
    let detail;
    try { detail = await this.media.series(sid); } catch (error) { throw queueError(error); }
    const byIndexEntry = new Map();
    for (const entry of this.library ? this.library.all() : []) {
      if (entry.seriesId !== sid) continue;
      const previous = byIndexEntry.get(entry.episodeIndex);
      if (!previous || (Date.parse(entry.updatedAt) || 0) >= (Date.parse(previous.updatedAt) || 0)) byIndexEntry.set(entry.episodeIndex, entry);
    }
    const byIndexTask = new Map();
    for (const task of this.store.tasks) {
      if (task.type !== 'download' || String(task.seriesId) !== sid || task.status === 'completed') continue;
      const previous = byIndexTask.get(task.episodeIndex);
      if (!previous || (Date.parse(task.createdAt) || 0) >= (Date.parse(previous.createdAt) || 0)) byIndexTask.set(task.episodeIndex, task);
    }
    const episodes = detail.episodes.map(episode => {
      const entry = byIndexEntry.get(episode.vid_index);
      const task = byIndexTask.get(episode.vid_index);
      let status = 'missing', fileUrl = null, progress = 0, fileSize = 0, savePath = null, error = '';
      if (entry) {
        status = 'completed'; savePath = path.join(this.store.root, entry.path); fileSize = Number(entry.size) || 0;
        if (this.fileUrl) { try { fileUrl = this.fileUrl(entry.id); } catch { fileUrl = null; } }
      } else if (task) {
        error = task.error || '';
        if (task.status === 'running') { status = 'downloading'; progress = task.progress || 0; }
        else if (task.status === 'queued') status = 'pending';
        else if (task.status === 'failed') status = 'failed';
        else status = 'stopped';
      }
      const quality = entry ? entry.quality : task ? task.quality : '';
      return {
        ...episode, locked: false, taskId: entry ? entry.id : task ? task.id : null, error,
        retryAt: null, actualQuality: quality && quality !== 'auto' ? quality : null,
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

  mergeSources(entries) {
    return entries.map(entry => ({ id: entry.id, path: entry.path, episodeIndex: entry.episodeIndex, episodeNumber: entry.episodeNumber, quality: entry.quality || 'auto' }));
  }

  assertMergeSources(entries, label) {
    for (const entry of entries) {
      let ok = false;
      try {
        const stat = fs.lstatSync(path.join(this.store.root, entry.path));
        ok = stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
      } catch {}
      if (!ok) throw fail(`${label}第 ${entry.episodeIndex} 集文件不可用，请重新下载`, 409, 'ARTIFACT_INVALID');
    }
  }

  async check1080(entries, label, { collect = false } = {}) {
    const below = [];
    for (const entry of entries) {
      const file = path.join(this.store.root, entry.path);
      let info;
      try { info = await this.media.verify(file, 'auto', new AbortController().signal); } catch (error) {
        throw fail(`${label}第 ${entry.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
      }
      const quality = Math.min(Number(info?.w) || 0, Number(info?.h) || 0);
      if (!quality) throw fail(`${label}第 ${entry.episodeIndex} 集视频信息读取失败，无法确认是否达到 1080P；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
      if (quality < 1080) {
        if (!collect) throw fail(`${label}第 ${entry.episodeIndex} 集实际为 ${quality}P（${info.w}×${info.h}），请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
        below.push({ index: entry.episodeIndex, quality, w: info.w, h: info.h });
      }
    }
    if (below.length) {
      const shown = below.slice(0, 3).map(item => `第 ${item.index} 集实际为 ${item.quality}P（${item.w}×${item.h}）`).join('、');
      const more = below.length > 3 ? `…共 ${below.length} 集未达到 1080P` : `；共 ${below.length} 集未达到 1080P`;
      throw fail(`${label}${shown}${more}；请选择快速合并或兼容合并`, 409, 'MERGE_1080_UNAVAILABLE');
    }
  }

  async startMerge(seriesId, outputName = '', options = {}) {
    let sid;
    try { sid = numericId(String(seriesId)); } catch { throw fail('只支持红果剧集标识'); }
    let counts;
    try { counts = this.store.counts(); } catch { counts = {}; }
    if ((counts.mergeRunning || 0) > 0 || (counts.mergeQueued || 0) > 0) throw fail('已有合并任务正在运行，请等待完成或先取消', 409);

    const entries = this.library ? this.library.all().filter(entry => entry.seriesId === sid) : [];
    if (!entries.length) throw fail('该剧还没有已下载完成的分集');
    const byIndex = new Map();
    for (const entry of entries.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))) byIndex.set(entry.episodeIndex, entry);
    const ordered = [...byIndex.values()].sort((a, b) => a.episodeIndex - b.episodeIndex);
    this.assertMergeSources(ordered, '');
    if (options?.require1080 === true) await this.check1080(ordered, '', { collect: true });

    const totalBytes = ordered.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
    const first = ordered[0];
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const task = {
      id, type: 'merge', seriesId: sid, seriesTitle: first.seriesTitle || '未命名短剧',
      seriesName: first.seriesName, season: first.season, episodeOffset: first.episodeOffset,
      taskIds: ordered.map(item => item.id), sources: this.mergeSources(ordered), total: ordered.length, totalBytes,
      deleteSourcesAfterMerge: options?.deleteSources === true, compatible: options?.compatible === true,
      status: 'queued', progress: 0, error: '', stage: 'checking', stageText: '等待合并',
      startTime: Date.now(), createdAt: now, updatedAt: now,
    };
    task.output = this.store.relativeArtifactPath(task);
    task.outputName = path.basename(task.output);
    this.store.add([task], { pendingLimit: this.queueLimit() });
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
    const allEntries = this.library ? this.library.all() : [];
    for (const raw of items) {
      const requestedIds = Array.isArray(raw?.taskIds) ? raw.taskIds.map(String) : null;
      let sid;
      try { sid = numericId(String(typeof raw === 'string' ? raw : raw?.seriesId)); } catch { throw fail('只支持红果剧集标识'); }
      if (seen.has(sid)) throw fail('同一部剧不能重复加入合并队列');
      seen.add(sid);
      const seriesEntries = allEntries.filter(entry => entry.seriesId === sid);
      const entries = requestedIds ? seriesEntries.filter(entry => requestedIds.includes(entry.id)) : seriesEntries;
      if (!entries.length) throw fail(`《${seriesEntries[0]?.seriesTitle || seriesEntries[0]?.seriesName || raw?.seriesTitle || sid}》没有已下载完成的分集可合并`);
      const label = `《${entries[0].seriesTitle || entries[0].seriesName || sid}》`;
      const byIndex = new Map();
      for (const entry of entries.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))) {
        if (!byIndex.has(entry.episodeIndex) || requestedIds) byIndex.set(entry.episodeIndex, entry);
      }
      const ordered = [...byIndex.values()].sort((a, b) => a.episodeIndex - b.episodeIndex);
      this.assertMergeSources(ordered, label);
      if (options?.require1080 === true) await this.check1080(ordered, label);
      prepared.push({ sid, ordered, seriesTitle: ordered[0].seriesTitle || seriesEntries[0]?.seriesTitle || '未命名短剧' });
    }

    const now = new Date().toISOString();
    const tasks = prepared.map(({ sid, ordered, seriesTitle }) => {
      const id = crypto.randomUUID();
      const first = ordered[0];
      const totalBytes = ordered.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
      const mergeTask = {
        id, type: 'merge', seriesId: sid, seriesTitle, seriesName: first.seriesName, season: first.season, episodeOffset: first.episodeOffset,
        taskIds: ordered.map(item => item.id), sources: this.mergeSources(ordered), total: ordered.length, totalBytes,
        deleteSourcesAfterMerge: options?.deleteSources === true, compatible: options?.compatible === true,
        status: 'queued', progress: 0, error: '', stage: 'checking', stageText: '等待合并',
        startTime: Date.now(), createdAt: now, updatedAt: now,
      };
      mergeTask.output = this.store.relativeArtifactPath(mergeTask);
      mergeTask.outputName = path.basename(mergeTask.output);
      return mergeTask;
    });
    this.store.add(tasks, { pendingLimit: this.queueLimit() });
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
    const sources = this.library ? this.library.sourcesForMerge(task, this.store) : (task.sources || []);
    const entries = this.library ? this.library.all() : [];
    // Checked before optional source cleanup so deleted downloads cannot hide the first season.
    const hasSeason1 = entries.some(entry => entry.seriesName === meta.seriesName && Number(entry.season) === 1);
    let outputBytes = 0;
    try { outputBytes = fs.statSync(this.store.output(task)).size; } catch {}
    const changes = {
      progress: 100, outputBytes, totalDuration: Number(live.totalDuration) || 0,
      output: this.relativeFile(task), outputName: task.outputName || path.basename(this.fileOf(task)),
      stage: 'completed', stageText: '合并完成', method: live.method || '', done: task.total || sources.length,
      checked: task.total || sources.length, elapsedSeconds: Number(live.elapsedSeconds) || 0,
      endTime: Date.now(), verified: '合并输出时长与轨道校验通过',
    };
    if (task.deleteSourcesAfterMerge === true) {
      let cleanedCount = 0, cleanedBytes = 0;
      const warnings = [];
      for (const source of sources) {
        try {
          const file = path.join(this.store.root, source.path);
          let size = 0;
          try { const stat = fs.lstatSync(file); if (stat.isFile() && !stat.isSymbolicLink()) { size = stat.size; fs.unlinkSync(file); } } catch {}
          if (this.library) this.library.remove([source.id]);
          cleanedCount++; cleanedBytes += size;
        } catch (error) { warnings.push(errorText(error)); }
      }
      changes.cleanedCount = cleanedCount; changes.cleanedBytes = cleanedBytes;
      changes.cleanupWarning = warnings.length ? [...new Set(warnings)].join('；') : '';
    }
    if (!this.store.heartbeat(task, this.owner, changes, this.leaseMs)) throw new Error('任务执行权已失效');
    // Stage 3: archive the merged episodes in the library (hidden by default in 已下载, toggle to view).
    if (this.library) {
      this.library.markMerged(sources.map(source => source.id), task.id, new Date().toISOString());
      this.emit('library-changed', {});
    }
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
    clearTimeout(this.sourceTimer);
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
