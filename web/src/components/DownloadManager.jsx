import { t, useLanguage, getLanguage } from '../i18n';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import useDialogKeyboard from './useDialogKeyboard';
import './DownloadManager.css';
import { Download, Trash2, RefreshCw, X, Film, Square, Folder, Zap, CheckSquare, Play, Pause, Layers, ChevronDown, ChevronRight, Database, Search } from './icons';

const STATUS_TEXT = {
  pending: '等待中',
  downloading: '下载中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
};

const STATUS_ORDER = {
  downloading: 0,
  pending: 1,
  failed: 2,
  stopped: 3,
  completed: 4,
};

const VALID_DOWNLOAD_ENCODERS = ['auto', 'nvenc', 'amf', 'qsv', 'mf', 'videotoolbox', 'vaapi', 'cpu'];
const DM_GPU_CHOICES = [
  { value: 'auto', label: '自动显卡' },
  { value: 'nvenc', label: 'NVIDIA NVENC', platforms: ['win32', 'linux'] },
  { value: 'amf', label: 'AMD AMF', platforms: ['win32'] },
  { value: 'qsv', label: 'Intel QSV', platforms: ['win32', 'linux'] },
  { value: 'mf', label: 'MediaFoundation', platforms: ['win32'] },
  { value: 'videotoolbox', label: 'VideoToolbox', platforms: ['darwin'] },
  { value: 'vaapi', label: 'VAAPI', platforms: ['linux'] },
];

const isWaitingRetry = task => task.status === 'failed' && !!task.retryAt;
const needsManualRetry = task => task.status === 'stopped' || task.status === 'failed' && !isWaitingRetry(task);
const seriesKey = task => task.hongguoInfo?.series_id != null ? `series:${task.hongguoInfo.series_id}` : `task:${task.id}`;
const seriesLabel = task => {
  const info = task.hongguoInfo || {};
  const name = info.series_name || info.series_title || task.title || task.filename || '';
  const season = Number(info.season) || 0;
  return season > 1 ? `${name} 第${season}季` : name;
};
const episodeLabel = task => {
  const info = task.hongguoInfo || {};
  if (info.episode_code) return info.episode_code;
  const index = Number(info.vid_index) || 0;
  return index ? `第${String(index).padStart(3, '0')}集` : '';
};

// The tasks tab lists one row per series (a "合集") instead of one row per episode.
// Thousands of episode rows made the tab slow to render and noisy to read.
function buildTaskGroups(list) {
  const groups = new Map();
  for (const task of list) {
    const key = seriesKey(task);
    let group = groups.get(key);
    if (!group) {
      const info = task.hongguoInfo || {};
      group = {
        key,
        title: seriesLabel(task),
        cover: info.cover || task.videoInfo?.cover || '',
        tasks: [],
        rank: 99,
        time: 0,
        completed: 0, active: 0, pending: 0, waiting: 0, failed: 0, stopped: 0,
        progressSum: 0,
      };
      groups.set(key, group);
    }
    group.tasks.push(task);
    group.time = Math.max(group.time, task.startTime || 0);
    if (isWaitingRetry(task)) {
      group.rank = Math.min(group.rank, STATUS_ORDER.pending);
      group.waiting += 1;
      continue;
    }
    group.rank = Math.min(group.rank, STATUS_ORDER[task.status] ?? 99);
    if (task.status === 'downloading') {
      group.active += 1;
      group.progressSum += Math.max(0, Math.min(100, Number(task.progress) || 0));
    } else if (task.status === 'pending') group.pending += 1;
    else if (task.status === 'completed') group.completed += 1;
    else if (task.status === 'failed') group.failed += 1;
    else if (task.status === 'stopped') group.stopped += 1;
  }
  const episodeOrder = task => Number(task.hongguoInfo?.vid_index) || 0;
  return [...groups.values()]
    .map((group) => {
      group.tasks.sort((a, b) => episodeOrder(a) - episodeOrder(b) || (a.startTime || 0) - (b.startTime || 0));
      const total = group.tasks.length;
      const progress = total ? Math.min(100, Math.floor(((group.completed + group.progressSum / 100) / total) * 100)) : 0;
      return { ...group, total, progress };
    })
    .sort((a, b) => a.rank - b.rank || b.time - a.time || a.key.localeCompare(b.key, 'zh-CN', { numeric: true }));
}

function groupStatus(group) {
  if (group.active > 0) return 'downloading';
  if (group.pending > 0 || group.waiting > 0) return 'pending';
  if (group.failed > 0) return 'failed';
  if (group.stopped > 0) return 'stopped';
  return 'completed';
}

function fmtElapsed(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return value < 60 ? `${value} 秒` : value < 3600 ? `${Math.floor(value / 60)} 分 ${value % 60} 秒` : `${Math.floor(value / 3600)} 小时 ${Math.floor(value % 3600 / 60)} 分`;
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + units[i];
}

const PAGE_SIZE = 100;
const GROUP_PAGE_SIZE = 50;

function DownloadManager({ onNavigate, active = true }) {
  useLanguage();
  const [tasks, setTasks] = useState([]);
  const [selected, setSelected] = useState(new Set());
  const [toast, setToast] = useState(null);
  const [queue, setQueue] = useState({ active: 0, queued: 0, maxConcurrent: 3, postProcessing: 0, cooldownUntil: 0 });
  const [seriesList, setSeriesList] = useState([]);
  const [tab, setTab] = useState('tasks');
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState('');
  const [mergeTasks, setMergeTasks] = useState([]);
  const [mergeDeleteSources, setMergeDeleteSources] = useState(false);
  const [mergeSelection, setMergeSelection] = useState([]); // ordered [{ seriesId, seriesTitle, taskIds? }]
  const [mergePicking, setMergePicking] = useState(false);
  const [filePage, setFilePage] = useState(1);
  const [fileQuery, setFileQuery] = useState('');
  const [expandedGroups, setExpandedGroups] = useState(new Set());
  const [fileSelected, setFileSelected] = useState(new Set());
  const [libraryGroups, setLibraryGroups] = useState([]);
  const [showMerged, setShowMerged] = useState(false);
  const [expandedLibrary, setExpandedLibrary] = useState(new Set());
  const [confirmAsk, setConfirmAsk] = useState(null); // 删除确认（可勾选删除本地文件）
  const [mergeAsk, setMergeAsk] = useState(false);    // 合并格式选择 / 多选排队
  const [page, setPage] = useState(1);
  const [seriesFilter, setSeriesFilter] = useState('');
  const [orderVersion, setOrderVersion] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [cooldownNow, setCooldownNow] = useState(() => Date.now());
  const [downloadCodec, setDownloadCodec] = useState('h264');
  const [lastUnifiedCodec, setLastUnifiedCodec] = useState('h264');
  const [codecSaving, setCodecSaving] = useState(false);
  const [downloadEncoder, setDownloadEncoder] = useState('auto');
  const [lastGpuEncoder, setLastGpuEncoder] = useState('auto');
  const [encoderSaving, setEncoderSaving] = useState(false);
  const toastTimerRef = useRef(null);
  const moreActionsRef = useRef(null);
  const mergeRequestRef = useRef(false);
  const mergeDialogGenerationRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const requests = useRef({ tasks: 0, queue: 0, series: 0, merges: 0, library: 0 });
  const taskIndex = useRef(new Map());
  const downloadedSeries = useRef(new Set());

  useEffect(() => {
    let cancelled = false;
    const syncCodec = (settings) => {
      if (cancelled || !settings || typeof settings !== 'object') return;
      if (Object.prototype.hasOwnProperty.call(settings, 'download_codec')) {
        const codec = ['h264', 'hevc', 'auto'].includes(settings.download_codec) ? settings.download_codec : 'h264';
        setDownloadCodec(codec);
        if (codec !== 'auto') setLastUnifiedCodec(codec);
      }
      if (Object.prototype.hasOwnProperty.call(settings, 'download_encoder')) {
        const enc = VALID_DOWNLOAD_ENCODERS.includes(settings.download_encoder) ? settings.download_encoder : 'auto';
        setDownloadEncoder(enc);
        if (enc !== 'cpu') setLastGpuEncoder(enc);
      }
    };
    window.electronAPI?.getSettings?.().then(syncCodec).catch(() => {});
    const onSettings = (event) => syncCodec(event?.detail);
    window.addEventListener('hongguo-playback-settings', onSettings);
    return () => {
      cancelled = true;
      window.removeEventListener('hongguo-playback-settings', onSettings);
    };
  }, [active]);

  const toggleDownloadCodec = async (checked) => {
    if (codecSaving || !window.electronAPI?.saveSettings) return;
    const previous = downloadCodec;
    const next = checked ? (lastUnifiedCodec === 'hevc' ? 'hevc' : 'h264') : 'auto';
    setDownloadCodec(next);
    setCodecSaving(true);
    try {
      const res = await window.electronAPI.saveSettings({ download_codec: next });
      if (!res?.success) throw new Error(res?.error || '编码统一设置保存失败');
      window.dispatchEvent(new CustomEvent('hongguo-playback-settings', { detail: { download_codec: next } }));
      showToast(next === 'auto'
        ? '已关闭编码统一：直接下载片源原编码，不再转码'
        : `已开启编码统一（${next === 'hevc' ? 'HEVC' : 'H.264'}）：便于全集无损合并`);
    } catch (error) {
      setDownloadCodec(previous);
      showToast(error?.message || '编码统一设置保存失败');
    } finally {
      setCodecSaving(false);
    }
  };

  const changeDownloadEncoder = async (next) => {
    if (encoderSaving || !VALID_DOWNLOAD_ENCODERS.includes(next) || next === downloadEncoder || !window.electronAPI?.saveSettings) return;
    const previous = downloadEncoder;
    setDownloadEncoder(next);
    if (next !== 'cpu') setLastGpuEncoder(next);
    setEncoderSaving(true);
    try {
      const res = await window.electronAPI.saveSettings({ download_encoder: next });
      if (!res?.success) throw new Error(res?.error || '编码器设置保存失败');
      window.dispatchEvent(new CustomEvent('hongguo-playback-settings', { detail: { download_encoder: next } }));
      const label = DM_GPU_CHOICES.find(item => item.value === next)?.label || next;
      showToast(next === 'cpu'
        ? '已关闭显卡加速：下载编码改用 CPU 软件编码'
        : `已开启显卡加速（${label}）：不支持时自动回退 CPU`);
    } catch (error) {
      setDownloadEncoder(previous);
      showToast(error?.message || '编码器设置保存失败');
    } finally {
      setEncoderSaving(false);
    }
  };

  const toggleGpuEncoding = (enabled) => {
    const next = enabled ? (lastGpuEncoder !== 'cpu' ? lastGpuEncoder : 'auto') : 'cpu';
    void changeDownloadEncoder(next);
  };

  useEffect(() => {
    const menu = moreActionsRef.current;
    const close = () => { if (menu) menu.open = false; };
    if (!active) { close(); return; }
    const outside = event => { if (!menu?.contains(event.target)) close(); };
    const escape = event => {
      if (event.key !== 'Escape' || !menu?.open) return;
      event.preventDefault(); event.stopPropagation();
      close(); menu.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('blur', close);
    };
  }, [active]);

  const refresh = useCallback(async (verifyFiles = false) => {
    const request = ++requests.current.tasks;
    try {
      const list = await window.electronAPI.getDownloadTasks({ verifyFiles });
      if (!activeRef.current || request !== requests.current.tasks) return;
      if (!Array.isArray(list)) throw new Error('下载任务读取失败，请重试');
      for (const task of list) if (task.status === 'completed' && task.hongguoInfo?.series_id) downloadedSeries.current.add(String(task.hongguoInfo.series_id));
      setTasks(list);
      setOrderVersion(value => value + 1);
      const ids = new Set(list.map(task => task.id));
      const visibleIds = new Set(list.filter(task => task.archived !== true).map(task => task.id));
      setSelected(previous => new Set([...previous].filter(id => visibleIds.has(id))));
      setFileSelected(previous => new Set([...previous].filter(id => ids.has(id))));
      setLoadError('');
    } catch (error) {
      if (activeRef.current && request === requests.current.tasks) setLoadError(error.message || '下载任务读取失败，请重试');
    }
  }, []);

  const loadQueue = useCallback(async () => {
    const request = ++requests.current.queue;
    try {
      const q = await window.electronAPI.getQueueStatus();
      if (q && activeRef.current && request === requests.current.queue) setQueue(q);
    } catch (_) {}
  }, []);

  useEffect(() => {
    if (!active || !queue.cooldownUntil || queue.cooldownUntil <= Date.now()) return undefined;
    setCooldownNow(Date.now());
    const timer = setInterval(() => {
      const now = Date.now();
      setCooldownNow(now);
      if (now >= queue.cooldownUntil) {
        clearInterval(timer);
        loadQueue();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [active, queue.cooldownUntil, loadQueue]);

  const cooldownSeconds = queue.cooldownUntil > cooldownNow
    ? Math.max(1, Math.ceil((queue.cooldownUntil - cooldownNow) / 1000))
    : 0;

  // Merge picker lists every series that exists in download tasks (finished, downloading or queued alike).
  const loadSeriesList = useCallback(async () => {
    const request = ++requests.current.series;
    try {
      const raw = await window.electronAPI.getSeriesList();
      const list = Array.isArray(raw) ? raw : [];
      if (!activeRef.current || request !== requests.current.series) return;
      setSeriesList(list);
    } catch (_) {}
  }, []);

  const loadMergeTasks = useCallback(async () => {
    const request = ++requests.current.merges;
    try {
      const list = (await window.electronAPI.getMergeTasks()) || [];
      if (activeRef.current && request === requests.current.merges) setMergeTasks(list);
    } catch (_) {}
  }, []);

  const loadLibrary = useCallback(async () => {
    const request = ++requests.current.library;
    try {
      const list = (await window.electronAPI.getLibrary()) || [];
      if (!activeRef.current || request !== requests.current.library) return;
      setLibraryGroups(Array.isArray(list) ? list : []);
    } catch (_) {}
  }, []);

  const showToast = useCallback((text, type = 'success') => {
    setToast({ text, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    if (!active) return;
    refresh();
    let verifying = false;
    const verifyTimer = setTimeout(async () => {
      verifying = true;
      try { await refresh(true); }
      finally { verifying = false; }
    }, 1000);
    loadQueue();
    loadMergeTasks();
    loadSeriesList();
    loadLibrary();
    const patches = new Map();
    let batchTimer = null, fullRefresh = false, reorder = false, seriesDirty = false, queueDirty = false, libraryDirty = false;
    const schedule = () => {
      if (batchTimer !== null) return;
      batchTimer = setTimeout(() => {
        batchTimer = null;
        if (fullRefresh) refresh();
        else if (patches.size) {
          const updates = new Map(patches);
          setTasks(previous => previous.map(task => updates.has(task.id) ? { ...task, ...updates.get(task.id) } : task));
          if (reorder) setOrderVersion(value => value + 1);
        }
        if (seriesDirty) loadSeriesList(false);
        if (queueDirty) loadQueue();
        if (libraryDirty) loadLibrary();
        patches.clear();
        fullRefresh = reorder = seriesDirty = queueDirty = libraryDirty = false;
      }, 200);
    };
    const patchTask = (data, status, affectsOrder = false) => {
      if (!data?.id) return;
      patches.set(data.id, { ...patches.get(data.id), ...data, status });
      reorder ||= affectsOrder || taskIndex.current.get(data.id)?.status !== status;
      schedule();
    };
    let mergePatches = new Map(), mergeTimer = null, lastMergeFlush = 0;
    const flushMergeProgress = () => {
      mergeTimer = null;
      if (!mergePatches.size) return;
      lastMergeFlush = Date.now();
      const updates = mergePatches;
      mergePatches = new Map();
      setMergeTasks((prev) =>
        prev.map((item) => (updates.has(item.id) ? { ...item, ...updates.get(item.id) } : item))
      );
    };
    const cleanups = [
      window.electronAPI.onDownloadProgress((data) => {
        patchTask(data, 'downloading');
      }),
      window.electronAPI.onDownloadTaskAdded(() => { fullRefresh = seriesDirty = true; schedule(); }),
      window.electronAPI.onDownloadCompleted((data) => {
        // The finished episode leaves 下载任务 and becomes a library row in 已下载.
        const sid = data?.hongguoInfo?.series_id ?? taskIndex.current.get(data?.id)?.hongguoInfo?.series_id;
        if (sid) downloadedSeries.current.add(String(sid));
        fullRefresh = seriesDirty = libraryDirty = queueDirty = true;
        schedule();
      }),
      window.electronAPI.onDownloadFailed((data) => {
        patchTask(data, 'failed', true);
      }),
      window.electronAPI.onDownloadStopped((data) => {
        patchTask(data, 'stopped', true);
      }),
      window.electronAPI.onDownloadQueueChanged(() => {
        fullRefresh = queueDirty = seriesDirty = libraryDirty = true;
        schedule();
      }),
      window.electronAPI.onMergeTaskAdded(() => loadMergeTasks()),
      window.electronAPI.onMergeProgress((data) => {
        mergePatches.set(data.id, { ...(mergePatches.get(data.id) || {}), ...data });
        const elapsed = Date.now() - lastMergeFlush;
        if (elapsed >= 200) {
          clearTimeout(mergeTimer);
          flushMergeProgress();
        } else if (!mergeTimer) {
          mergeTimer = setTimeout(flushMergeProgress, 200 - elapsed);
        }
      }),
      window.electronAPI.onMergeCompleted((data) => {
        loadMergeTasks();
        libraryDirty = true;
        schedule();
        if (data.cleanedCount || data.cleanupWarning) {
          refresh();
          loadSeriesList();
        }
        const name = data.path ? data.path.split(/[\\/]/).pop() : '';
        const warning = [data.cleanupWarning && `分集删除未完全成功：${data.cleanupWarning}`, data.storageWarning]
          .filter(Boolean).join('；');
        if (warning) showToast(`合并完成，但${warning}`, 'error');
        else if (data.cleanedCount) showToast(`合并完成，已删除 ${data.cleanedCount} 个分集文件`, 'success');
        else showToast('合并完成：' + name, 'success');
      }),
      window.electronAPI.onMergeFailed((data) => {
        loadMergeTasks();
        showToast('合并失败：' + (data.error || '未知错误'), 'error');
      }),
    ];
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || verifying) return;
      polling = true;
      try {
        await Promise.all([loadQueue(), refresh(), loadMergeTasks(), loadLibrary()]);
      } finally {
        polling = false;
      }
    }, 15000);
    return () => {
      cleanups.forEach(cleanup => cleanup());
      clearInterval(timer);
      clearTimeout(verifyTimer);
      clearTimeout(batchTimer);
      clearTimeout(mergeTimer);
      for (const key of Object.keys(requests.current)) requests.current[key]++;
    };
  }, [active, refresh, loadQueue, loadSeriesList, loadMergeTasks, loadLibrary, showToast]);

  const toggleSelect = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  const toggleGroupExpanded = (key) => setExpandedGroups((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const toggleGroupSelect = (group) => setSelected((prev) => {
    const next = new Set(prev);
    const allSelectedInGroup = group.tasks.every((task) => next.has(task.id));
    for (const task of group.tasks) {
      if (allSelectedInGroup) next.delete(task.id);
      else next.add(task.id);
    }
    return next;
  });

  const retryGroupFailed = async (group) => {
    const ids = group.tasks.filter(needsManualRetry).map((task) => task.id);
    if (!ids.length) return;
    const res = await window.electronAPI.retryTasks(ids);
    await refresh();
    if (res && res.success) showToast(`已重新加入队列：${res.count} 项`);
    else showToast((res && res.error) || '重试失败', 'error');
  };

  const clearSelection = () => setSelected(new Set());
  const fmtSize = fmtBytes;

  /** 弹删除确认：默认只删记录，可勾选同时删除本地文件 */
  const askDelete = (list, label) => {
    const items = (list || []).filter(Boolean);
    if (!items.length) return;
    // 用已下载字节数估算可释放空间（完成任务才有意义）
    const estBytes = items.reduce((s, t) => s + (t.totalBytes || t.receivedBytes || 0), 0);
    const withFile = items.filter((t) => t.status === 'completed').length;
    setConfirmAsk({
      title: label,
      count: items.length,
      withFile,
      estBytes,
      onOk: async (deleteFiles) => {
        try {
          const ids = items.map((t) => t.id);
          const res = await window.electronAPI.deleteTasksWithFiles(ids, deleteFiles);
          setFileSelected((prev) => { const next = new Set(prev); for (const id of ids) next.delete(id); return next; });
          await Promise.all([refresh(), loadLibrary(), loadSeriesList()]);
          if (!res?.success) {
            const progress = Number.isFinite(res?.count) && Number.isFinite(res?.freed)
              ? `已移除 ${res.count} 个任务记录，已释放 ${fmtSize(res.freed)}；` : '';
            throw new Error(progress + (res?.error || '删除失败，请重试'));
          }
          showToast(deleteFiles
            ? `已删除 ${res.count} 项，释放 ${fmtSize(res.freed)}`
            : `已删除 ${res.count} 项记录（本地文件已保留，扫描不会重新加入）`);
        } catch (error) { showToast(error.message || '删除失败，请重试', 'error'); }
      },
    });
  };

  /** 从下载任务移除未完成项：只删队列记录（尚未生成完成文件），不影响已下载分集 */
  const removeQueueTasks = async (list, label) => {
    const items = (list || []).filter(Boolean);
    if (!items.length) return;
    const ids = items.map((t) => t.id);
    try {
      const res = await window.electronAPI.deleteTasksWithFiles(ids, false);
      if (!res || (res.count === 0 && !res.success)) throw new Error(res?.error || '移除失败，请重试');
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      await refresh();
      showToast(`已从下载任务移除${label ? `（${label}）` : ''}${res.count ? ` ${res.count} 项` : ''}`);
    } catch (error) { showToast(error.message || '移除失败，请重试', 'error'); }
  };

  const deleteSelected = async () => {
    if (selected.size === 0) return;
    await removeQueueTasks(activeTasks.filter((t) => selected.has(t.id)), `已选 ${selected.size} 集`);
  };
  const retrySelected = async () => {
    if (selected.size === 0) return;
    const res = await window.electronAPI.retryTasks(Array.from(selected));
    setSelected(new Set());
    await refresh();
    if (res && res.success) {
      showToast(res.count > 0 ? `已重新加入队列：${res.count} 项` : '选中项中没有可重试的任务');
    } else {
      showToast((res && res.error) || '重试失败', 'error');
    }
  };

  // 合并整部剧（多选）：勾选多部剧并调整顺序，按队列依次合并
  const openMergeDialog = async (preset = null) => {
    mergeDialogGenerationRef.current += 1;
    setMergeError('');
    setMergeDeleteSources(false);
    setMergeSelection(Array.isArray(preset) ? preset : []);
    setMergeAsk(true);
    loadMergeTasks().catch(() => {});
    setMergePicking(true);
    try { await loadSeriesList(); } catch (_) {} finally { setMergePicking(false); }
  };

  const closeMergeDialog = (force = false) => {
    if (merging && !force) return;
    mergeDialogGenerationRef.current += 1;
    setMergeError('');
    setMergeDeleteSources(false);
    setMergeSelection([]);
    setMergeAsk(false);
  };

  const toggleMergePick = (series) => {
    const sid = String(series.series_id ?? series.seriesId);
    setMergeSelection((prev) => prev.some(item => String(item.seriesId) === sid)
      ? prev.filter(item => String(item.seriesId) !== sid)
      : [...prev, {
          seriesId: sid,
          seriesTitle: series.series_title || series.seriesName || '',
          seriesName: series.seriesName || series.series_name || series.series_title || '',
          season: Number(series.season) || 1,
        }]);
  };

  const moveMergePick = (index, delta) => {
    setMergeSelection((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const removeMergePick = (seriesId) => {
    setMergeSelection((prev) => prev.filter(item => String(item.seriesId) !== String(seriesId)));
  };

  // 已下载里勾选若干集后：按剧集分组，每部剧按集数顺序合并成一个 mp4
  const openMergeFromFiles = () => {
    const picked = libraryEpisodes.filter(ep => fileSelected.has(ep.id));
    if (!picked.length) return;
    const groups = new Map();
    for (const ep of picked) {
      const sid = String(ep.series_id || '');
      if (!/^\d{1,30}$/.test(sid)) continue;
      if (!groups.has(sid)) groups.set(sid, { seriesId: sid, seriesTitle: ep.series_title || ep.series_name || '', taskIds: [] });
      groups.get(sid).taskIds.push(ep.id);
    }
    const items = [...groups.values()];
    if (!items.length) { showToast('所选分集缺少剧集信息（可能是扫描补录的文件），无法合并', 'error'); return; }
    void openMergeDialog(items);
  };

  const doMerge = async (compatible, require1080 = false) => {
    if (mergeRequestRef.current) return;
    if (!mergeSelection.length) {
      showToast('请先勾选要合并的短剧', 'error');
      return;
    }
    mergeRequestRef.current = true;
    const dialogGeneration = mergeDialogGenerationRef.current;
    const targets = mergeSelection.map(item => ({
      seriesId: String(item.seriesId),
      ...(Array.isArray(item.taskIds) && item.taskIds.length ? { taskIds: item.taskIds } : {}),
    }));
    setMerging(true);
    setMergeError('');
    try {
      const options = { compatible, ...(require1080 ? { require1080: true } : {}), ...(mergeDeleteSources ? { deleteSources: true } : {}) };
      let res;
      if (typeof window.electronAPI.mergeSeriesBatch === 'function') {
        res = await window.electronAPI.mergeSeriesBatch(targets, options);
      } else if (targets.length === 1) {
        res = await window.electronAPI.mergeSeries(targets[0].seriesId, '', options);
      } else {
        res = { success: false, error: '当前环境不支持多选合并，请更新后再试' };
      }
      if (dialogGeneration !== mergeDialogGenerationRef.current) return;
      if (!res || !res.success) {
        setMergeError((res && res.error) || '合并失败');
        return;
      }
      closeMergeDialog(true);
      await loadMergeTasks();
      const count = Number(res.count) || targets.length;
      const episodeCount = Number(res.episodeCount) || count;
      const sizeGb = (Number(res.totalBytes) / 1073741824).toFixed(2);
      const duration = res.totalDuration > 0 ? ` / ${fmtElapsed(res.totalDuration)}` : ' / 时长待探测';
      showToast((count > 1
        ? `已加入合并队列：${count} 部剧（共 ${episodeCount} 集），按顺序依次合并（约 ${sizeGb} GB）`
        : compatible
        ? `开始兼容格式合并 ${episodeCount} 集（H.264，耗时较长）`
        : require1080
        ? `开始高质量分辨率合并 ${episodeCount} 集`
        : `开始合并 ${episodeCount} 集（约 ${sizeGb} GB${duration}）`)
        + (mergeDeleteSources ? '；成功后删除已合并分集' : ''));
      if (res.codecWarning) showToast(res.codecWarning, 'error');
    } catch (e) {
      if (dialogGeneration === mergeDialogGenerationRef.current) setMergeError('合并异常: ' + e.message);
    } finally {
      mergeRequestRef.current = false;
      setMerging(false);
    }
  };

  const cancelMerge = async (id) => {
    try {
      const result = await window.electronAPI.cancelMerge(id);
      if (!result?.success) throw new Error(result?.error || '取消请求失败，请重试');
      showToast('取消请求已发送，正在等待合并停止。');
      await loadMergeTasks();
    } catch (error) { showToast(error.message || '取消请求失败，请重试', 'error'); }
  };

  const openMergedFile = async (path) => {
    if (!path) return;
    try {
      const result = await window.electronAPI.showInFolder(path);
      if (!result?.success) throw new Error(result?.error || '无法打开文件夹');
    } catch (error) { showToast(error.message || '无法打开文件夹', 'error'); }
  };

  const openTaskFolder = async (id) => {
    try {
      const result = await window.electronAPI.openFolder(id);
      if (!result?.success) throw new Error(result?.error || '无法打开文件夹');
    } catch (error) { showToast(error.message || '无法打开文件夹', 'error'); }
  };

  // 一键暂停：取消进行中的 + 清空等待队列
  const pauseAll = async () => {
    try {
      const res = await window.electronAPI.pauseAll();
      await refresh();
      await loadQueue();
      showToast(res?.success ? `已暂停 ${res.count} 个任务` : (res?.error || '暂停失败'), res?.success ? 'success' : 'error');
    } catch (error) { showToast(error.message || '暂停失败', 'error'); }
  };

  // 一键启动：把所有已停止/失败/等待中的任务重新排队开跑
  const resumeAll = async () => {
    try {
      const res = await window.electronAPI.resumeAll();
      await refresh();
      await loadQueue();
      showToast(res?.success ? `已启动 ${res.count} 个任务` : (res?.error || '启动失败'), res?.success ? 'success' : 'error');
    } catch (error) { showToast(error.message || '启动失败', 'error'); }
  };

  // 重试失败/已停止的任务
  const retryAllFailed = async () => {
    const ids = scopedTasks.filter(needsManualRetry).map((t) => t.id);
    if (ids.length === 0) return;
    const res = await window.electronAPI.retryTasks(ids);
    await refresh();
    if (res && res.success) {
      showToast(`已重新加入队列：${res.count} 项`);
    } else {
      showToast((res && res.error) || '重试失败', 'error');
    }
  };

  // 一键选中全部失败/已停止的任务（选中后可再点「重试选中」）
  const selectAllFailed = () => {
    const ids = scopedTasks.filter(needsManualRetry).map((t) => t.id);
    if (ids.length === 0) {
      showToast('没有失败或已停止的任务');
      return;
    }
    setSelected(new Set(ids));
    showToast(`已选中 ${ids.length} 项，可点「重试选中」重新下载`);
  };

  // Progress updates change row values, not the established series/episode order.
  const taskById = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);
  taskIndex.current = taskById;
  // Tasks removed from the 下载任务 tab stay in `tasks` for 已下载分集 / merge; the tasks tab only shows active records.
  const activeTasks = useMemo(() => tasks.filter(task => task.archived !== true), [tasks]);
  const taskGroups = useMemo(() => buildTaskGroups(activeTasks), [activeTasks, orderVersion]);
  const seriesOptions = useMemo(() => {
    const groups = new Map();
    for (const task of activeTasks) {
      const key = seriesKey(task);
      const group = groups.get(key) || { key, label:seriesLabel(task), count:0, waiting:0, failed:0 };
      group.count++;
      if (isWaitingRetry(task)) group.waiting++;
      if (needsManualRetry(task)) group.failed++;
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) =>
      a.label.localeCompare(b.label, 'zh-CN', { numeric:true }));
  }, [activeTasks]);
  const activeFilter = seriesOptions.some(option => option.key === seriesFilter) ? seriesFilter : '';
  const scopedTasks = useMemo(() => activeFilter
    ? activeTasks.filter(task => seriesKey(task) === activeFilter) : activeTasks, [activeTasks, activeFilter]);
  const scopedGroups = useMemo(() => activeFilter
    ? taskGroups.filter(group => group.key === activeFilter) : taskGroups, [taskGroups, activeFilter]);
  const allSelected = scopedTasks.length > 0 && scopedTasks.every(task => selected.has(task.id));
  const selectAll = () => setSelected(new Set(scopedTasks.map(task => task.id)));
  const groupPageCount = Math.max(1, Math.ceil(scopedGroups.length / GROUP_PAGE_SIZE));
  const currentGroupPage = Math.min(page, groupPageCount);
  const visibleGroups = useMemo(
    () => scopedGroups.slice((currentGroupPage - 1) * GROUP_PAGE_SIZE, currentGroupPage * GROUP_PAGE_SIZE),
    [scopedGroups, currentGroupPage],
  );

  // 已下载分集 = stage-2 library (folder-backed index), grouped by series + season like 下载任务.
  const libraryEpisodes = useMemo(() => {
    const out = [];
    for (const group of libraryGroups) {
      for (const ep of group.episodes || []) {
        const seasonText = String(group.season || 1).padStart(2, '0');
        const width = Math.max(2, String(ep.episode_number || ep.vid_index || 0).length);
        out.push({
          ...ep,
          groupKey: group.key,
          series_id: group.series_id || '', series_title: group.series_title || group.series_name || '', series_name: group.series_name || '',
          season: group.season || 1, cover: group.cover || '',
          episode_code: ep.episode_code || (ep.episode_number ? `S${seasonText}E${String(ep.episode_number).padStart(width, '0')}` : ''),
          status: 'completed', totalBytes: Number(ep.size) || 0,
        });
      }
    }
    return out;
  }, [libraryGroups]);
  const libraryTotal = libraryEpisodes.length;
  const mergedCount = useMemo(() => libraryEpisodes.filter(ep => ep.merged).length, [libraryEpisodes]);
  // 已下载搜索：按剧名、季号、集号、SxxExx、标题、文件名匹配，多个关键词用空格分隔（需全部命中）。
  const fileQueryTerms = useMemo(() => fileQuery.trim().toLowerCase().split(/\s+/).filter(Boolean), [fileQuery]);
  const libraryGroupsView = useMemo(() => {
    const groups = [];
    for (const group of libraryGroups) {
      const seasonText = String(group.season || 1).padStart(2, '0');
      const groupName = [group.series_title || '', group.series_name || ''].filter(Boolean).join(' ').toLowerCase();
      const episodes = [];
      let hiddenMerged = 0;
      for (const ep of group.episodes || []) {
        if (ep.merged && !showMerged) { hiddenMerged += 1; continue; }
        const epIndex = Number(ep.vid_index) || 0;
        const epNumber = Number(ep.episode_number) || epIndex;
        const epCode = ep.episode_code || '';
        if (fileQueryTerms.length) {
          const text = [
            groupName,
            `第${group.season || 1}季 第${seasonText}季 S${seasonText}`,
            epNumber ? `第${epNumber}集 第${String(epNumber).padStart(3, '0')}集 ${String(epNumber).padStart(2, '0')}` : '',
            epCode, ep.title || '', ep.filename || '',
          ].join(' ').toLowerCase();
          if (!fileQueryTerms.every(term => text.includes(term))) continue;
        }
        episodes.push({ ...ep, groupKey: group.key });
      }
      if (!episodes.length) continue;
      groups.push({ ...group, seasonText, hiddenMerged, visibleEpisodes: episodes, visibleCount: episodes.length });
    }
    return groups;
  }, [libraryGroups, showMerged, fileQueryTerms]);
  const visibleLibraryCount = useMemo(() => libraryGroupsView.reduce((sum, group) => sum + group.visibleCount, 0), [libraryGroupsView]);
  const libraryBaseCount = showMerged ? libraryTotal : libraryTotal - mergedCount;
  const filePageCount = Math.max(1, Math.ceil(libraryGroupsView.length / GROUP_PAGE_SIZE));
  const currentFilePage = Math.min(filePage, filePageCount);
  const visibleFileGroups = useMemo(
    () => libraryGroupsView.slice((currentFilePage - 1) * GROUP_PAGE_SIZE, currentFilePage * GROUP_PAGE_SIZE),
    [libraryGroupsView, currentFilePage],
  );
  const visibleFileEpisodes = useMemo(() => visibleFileGroups.flatMap(group => group.visibleEpisodes), [visibleFileGroups]);
  const fileAllSelected = visibleFileEpisodes.length > 0 && visibleFileEpisodes.every(ep => fileSelected.has(ep.id));
  const toggleFileSelect = (id) => setFileSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleFilePage = () => setFileSelected((prev) => {
    const next = new Set(prev);
    if (fileAllSelected) for (const ep of visibleFileEpisodes) next.delete(ep.id);
    else for (const ep of visibleFileEpisodes) next.add(ep.id);
    return next;
  });
  const toggleLibraryGroup = (key) => setExpandedLibrary((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const toggleLibraryGroupSelect = (group) => setFileSelected((prev) => {
    const next = new Set(prev);
    const all = group.visibleEpisodes.every(ep => next.has(ep.id));
    for (const ep of group.visibleEpisodes) {
      if (all) next.delete(ep.id);
      else next.add(ep.id);
    }
    return next;
  });
  const deleteFileSelected = () => {
    if (!fileSelected.size) return;
    askDelete(libraryEpisodes.filter(ep => fileSelected.has(ep.id)), '删除已选分集');
  };
  const mergeRunningCount = useMemo(
    () => mergeTasks.filter(task => task.status === 'running' || task.status === 'queued').length,
    [mergeTasks],
  );
  const mergeChoiceList = useMemo(() => seriesList.map(series => ({
    seriesId: String(series.series_id),
    seriesTitle: series.series_title || '',
    seriesName: series.series_name || series.series_title || '',
    season: Number(series.season) || 1,
    completed: Number(series.completed) || 0,
    total: Number(series.total) || 0,
  })), [seriesList]);
  // 已成功合并过的剧集（按剧集 + 季号匹配最近一次成功合并），用于合并整部剧弹窗的「已合并」标记。
  const mergedBySeries = useMemo(() => {
    const map = new Map();
    for (const task of mergeTasks) {
      if (task.status !== 'completed') continue;
      const key = `${String(task.seriesId)}|${Number(task.season) || 1}`;
      const stamp = Number(task.endTime) || 0;
      const previous = map.get(key);
      if (!previous || stamp >= previous.endTime) {
        map.set(key, { endTime: stamp, outputName: task.outputName || task.output || '' });
      }
    }
    return map;
  }, [mergeTasks]);
  const mergedInfoFor = (seriesId, season) => mergedBySeries.get(`${String(seriesId)}|${Number(season) || 1}`);
  const mergedLabel = (info) => {
    if (!info) return '';
    const detail = [info.outputName, info.endTime ? new Date(info.endTime).toLocaleString(getLanguage(), { hour12: false }) : '']
      .filter(Boolean).join(' · ');
    return t("已合并：{0}", [detail || t("合集版")]);
  };
  // 合并整部剧 lists every series that has download records (finished, downloading or queued), shown the same way.
  const mergePoolList = useMemo(() => [...mergeChoiceList].sort((a, b) =>
    String(a.seriesName || a.seriesTitle).localeCompare(String(b.seriesName || b.seriesTitle), 'zh-CN', { numeric: true })
    || a.season - b.season), [mergeChoiceList]);
  const mergePoolAllSelected = mergePoolList.length > 0
    && mergePoolList.every(row => mergeSelection.some(item => String(item.seriesId) === row.seriesId));
  const selectAllMergePicks = () => setMergeSelection((prev) => {
    const picked = new Set(prev.map(item => String(item.seriesId)));
    const next = [...prev];
    for (const row of mergePoolList) {
      if (picked.has(row.seriesId)) continue;
      picked.add(row.seriesId);
      next.push({ seriesId: row.seriesId, seriesTitle: row.seriesTitle, seriesName: row.seriesName, season: row.season });
    }
    return next;
  });

  const { activeCount, completedCount, retryingCount, failedTasks } = useMemo(() => {
    let activeTotal = 0, completedTotal = 0, retryingTotal = 0;
    const failed = [];
    for (const item of scopedTasks) {
      if (item.status === 'downloading' || item.status === 'pending') activeTotal++;
      else if (item.status === 'completed') completedTotal++;
      if (isWaitingRetry(item)) retryingTotal++;
      if (needsManualRetry(item)) failed.push(item);
    }
    return { activeCount: activeTotal, completedCount: completedTotal, retryingCount: retryingTotal, failedTasks: failed };
  }, [scopedTasks]);
  const failedCount = failedTasks.length;

  // 与主进程 pauseAllTasks 一致；按钮始终控制所有剧，不受当前筛选影响。
  const pausableCount = useMemo(
    () => activeTasks.filter((t) => ['pending', 'downloading'].includes(t.status) || t.status === 'failed' && t.retryAt).length,
    [activeTasks]
  );

  // 已选中项里真正可重试的数量
  const retryableSelectedCount = useMemo(
    () =>
      Array.from(selected).filter((id) => {
        const t = taskById.get(id);
        return t && (t.status === 'failed' || t.status === 'stopped');
      }).length,
    [selected, taskById]
  );

  useDialogKeyboard(active && !!(confirmAsk || mergeAsk), () => { setConfirmAsk(null); closeMergeDialog(); }, '.dm-container .player-confirm');

  return (
    <div className="dm-container">
      <div className="dm-header">
        <div className="dm-title">
          <h2>{t("下载管理")}</h2>
          <p className="dm-subtitle">{t("下载任务、已下载成品与整剧合并。")}</p>
        </div>
        <div className="dm-stats">
          <span className="stat stat-active">{t("进行中 ")}{t(activeCount)}</span>
          {retryingCount > 0 && <span className="stat stat-active">{t("等待重试 ")}{t(retryingCount)}</span>}
          <span className="stat stat-done">{t("已下载 ")}{t(libraryTotal)}</span>
          <span className="stat stat-fail">{t("失败/停止 ")}{t(failedCount)}</span>
        </div>
      </div>

      <div className="dm-usage-notice" role="note" aria-label={t("下载风险与使用倡议")}>
        <p><strong>{t("临时故障会自动重试。")}</strong>{t("红果片源下载遇到断网、超时或传输不完整时，普通故障最多追加 3 次重试，分别等待 10、30、60 秒；注册拒绝或空响应最多追加 6 轮重试，分别等待 15、30、60、120、300、600 秒；来源暂不可用时等待 3、8、15 分钟。等待期间可停止或手动重试，但共享冷却可能让手动重试延后开始。权限限制、磁盘错误等需手动处理；重试后仍失败的任务会保留。")}</p>
        <p>{t("本软件用于学习研究，建议体验后 24 小时内自行删除；请勿冒充官方或以虚假授权名义收费。开源权利义务以 GPLv3 为准。上述倡议不代表获得平台或版权方授权，也不构成免责承诺。")}</p>
      </div>

      <div className="dm-toolbar">
        <button
          className="btn btn-primary"
          onClick={resumeAll}
          disabled={!activeTasks.some(task => ['stopped', 'failed', 'pending'].includes(task.status))}
          title={t("全部开始：把所有剧中等待中 / 已停止 / 失败的任务排队开跑")}
        >
          <Play size={15} />{t("全部开始")}</button>
        <button
          className="btn btn-outline"
          onClick={pauseAll}
          disabled={pausableCount === 0}
          title={t("全部暂停：暂停所有剧中正在下载、等待中及等待自动重试的任务")}
        >
          <Pause size={15} />{t("全部暂停")}</button>
        <button
          className="btn btn-outline"
          onClick={retryAllFailed}
          disabled={failedCount === 0}
          title={t("把所有失败/已停止的任务一次性重新加入下载队列")}
        >
          <Zap size={15} />
          {t(failedCount > 0 ? `重试失败 (${failedCount})` : '重试失败')}
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={downloadCodec !== 'auto'}
          aria-label={t("下载编码统一")}
          disabled={codecSaving}
          className={`btn btn-outline dm-codec-toggle ${downloadCodec !== 'auto' ? 'is-on' : ''}`}
          onClick={() => toggleDownloadCodec(downloadCodec === 'auto')}
          title={t(downloadCodec !== 'auto'
            ? '已开启下载编码统一：个别编码不一致的分集会自动补转，便于无损合并；关闭后直接下载原编码不转码'
            : '已关闭下载编码统一：直接下载片源原编码，不额外转码（下载更快）；如需全集无损合并可重新开启')}
        >
          <span className="dm-codec-dot" aria-hidden="true" />
          <span>{t("编码统一")}</span>
        </button>
        {window.electronAPI?.platform !== 'android' && (() => {
          const platform = window.electronAPI?.platform || (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? 'darwin' : typeof navigator !== 'undefined' && /Linux/i.test(navigator.platform) ? 'linux' : 'win32');
          const gpuOn = downloadEncoder !== 'cpu';
          const choices = DM_GPU_CHOICES.filter(item => !item.platforms || item.platforms.includes(platform) || item.value === downloadEncoder);
          return (
            <>
              <button
                type="button"
                role="switch"
                aria-checked={gpuOn}
                aria-label={t("显卡加速")}
                disabled={encoderSaving}
                className={`btn btn-outline dm-codec-toggle ${gpuOn ? 'is-on' : ''}`}
                onClick={() => toggleGpuEncoding(!gpuOn)}
                title={t(gpuOn
                  ? '已开启下载显卡加速：编码统一时优先使用 GPU 硬件编码，不可用时自动回退 CPU；点击可关闭并改用 CPU'
                  : '已关闭下载显卡加速：编码统一时仅使用 CPU 软件编码；点击可开启显卡硬件编码加速')}
              >
                <span className="dm-codec-dot" aria-hidden="true" />
                <span>{t("显卡加速")}</span>
              </button>
              {gpuOn && (
                <select
                  className="input-field dm-encoder-select is-gpu"
                  aria-label={t("下载显卡编码器")}
                  disabled={encoderSaving}
                  value={downloadEncoder}
                  title={t("选择下载转码优先使用的显卡编码器；不支持时自动回退 CPU")}
                  onChange={event => changeDownloadEncoder(event.target.value)}
                >
                  {choices.map(item => (
                    <option key={item.value} value={item.value}>{t(item.label)}</option>
                  ))}
                </select>
              )}
            </>
          );
        })()}
        <details className="dm-more-actions" ref={moreActionsRef}><summary>{t("更多操作")}</summary><div className="dm-more-menu" onClick={event => { const button = event.target.closest('button'); if (button && !button.disabled) moreActionsRef.current.open = false; }}>
        <button
          className="btn btn-outline"
          onClick={selectAllFailed}
          disabled={failedCount === 0}
          title={t("一键勾选所有失败/已停止的任务")}
        >
          <CheckSquare size={15} />
          {t(failedCount > 0 ? `选中失败项 (${failedCount})` : '选中失败项')}
        </button>
        <button className="btn btn-outline" onClick={retrySelected} disabled={retryableSelectedCount === 0}>
          <RefreshCw size={15} />{t("重试选中 (")}{t(retryableSelectedCount)})
        </button>
        <button className="btn btn-outline" onClick={clearSelection} disabled={selected.size === 0}>{t("取消选择")}</button>
        <button
          className="btn btn-outline"
          onClick={async () => {
            const r = await window.electronAPI.rescanDownloads();
            await Promise.all([refresh(), loadLibrary(), loadSeriesList()]);
            showToast(r && r.success
              ? (r.added > 0 ? `已从磁盘补录 ${r.added} 条分集记录` : r.removed > 0 ? `已移除 ${r.removed} 条磁盘上不存在的记录` : '已下载列表已是最新')
              : (r?.error || '扫描失败，请检查下载目录权限'));
          }}
          title={t("扫描分集目录：把磁盘上已有但未登记的文件补录到已下载，并移除磁盘上已不存在的记录")}
        >
          <RefreshCw size={15} />{t("扫描下载目录")}</button>
        <button
          className="btn btn-outline"
          onClick={async () => {
            try {
              showToast('正在备份并维护任务库…');
              const r = await window.electronAPI.maintainTasks();
              if (!r?.success) throw new Error(r?.error || '维护任务库失败');
              await Promise.all([refresh(), loadLibrary(), loadSeriesList()]);
              const details = [
                r.after ? `共 ${r.after.total} 条记录，未完成 ${r.after.pending} 条` : '',
                Number(r.backup?.bytes) ? `备份 ${(r.backup.bytes / 1048576).toFixed(1)} MB` : '',
              ].filter(Boolean).join(' · ');
              showToast(details ? `任务库已备份并维护完成（${details}）` : '任务库已备份并维护完成');
            } catch (error) { showToast(error.message || '维护任务库失败', 'error'); }
          }}
          title={t("备份任务库并整理数据库（保留全部下载记录、已下载分集与合并记录）")}
        >
          <Database size={15} />{t("维护任务库")}</button>
        </div></details>
        <button
          type="button"
          className="btn btn-outline dm-merge-trigger"
          onClick={() => openMergeDialog()}
          disabled={merging || seriesList.length === 0}
          title={t("勾选多部已下载的短剧并调整顺序，按队列依次合并，每部剧输出一个 mp4")}
        >
          <Layers size={15} />
          {t(merging ? '合并中...' : '合并整部剧（多选）')}
        </button>
        {onNavigate && (
          <button className="btn btn-primary dm-toolbar-end" onClick={() => onNavigate('download')}>
            <Film size={15} />{t("添加下载")}</button>
        )}
      </div>

      <p className="settings-hint dm-merge-hint">{t("点「合并整部剧（多选）」勾选多部剧并调整顺序，按队列依次合并，每部剧输出一个 mp4。")}</p>

      <div className="dm-tabs" role="tablist" aria-label={t("下载管理视图")}>
        <button type="button" role="tab" aria-selected={tab === 'tasks'} className={`dm-tab ${tab === 'tasks' ? 'active' : ''}`} onClick={() => setTab('tasks')}>
          {t("下载任务")}<span className="dm-tab-count">{taskGroups.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'files'} className={`dm-tab ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
          {t("已下载分集")}<span className="dm-tab-count">{libraryBaseCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'merges'} className={`dm-tab ${tab === 'merges' ? 'active' : ''}`} onClick={() => { setTab('merges'); loadMergeTasks(); }}>
          {t("合并任务")}{mergeTasks.length > 0 && <span className="dm-tab-count">{mergeTasks.length}</span>}{mergeRunningCount > 0 && <span className="dm-tab-live">{t("进行中")}</span>}
        </button>
      </div>

      {/* 合并任务 */}
      {tab === 'merges' && (
        <div className="dm-panel dm-panel-merges">
        {mergeTasks.length === 0 ? (
          <div className="dm-empty">
            <Layers size={40} />
            <p>{t("暂无合并任务")}</p>
            <p className="dm-empty-sub">{t("点「合并整部剧（多选）」勾选要合并的短剧，会在这里按顺序显示进度。")}</p>
          </div>
        ) : (
        <div className="merge-list">
          {mergeTasks.map((m) => (
            <div key={m.id} className={`merge-card merge-${m.status}`}>
              <Layers size={16} />
              <div className="merge-body">
                <div className="merge-title">{t("合并《")}{m.seriesTitle}》· {m.done || 0}/{t(m.total)}{t(" 集")}</div>
                <div className="merge-sub">
                  {m.status === 'queued' && <>{t(m.stageText || '等待合并')}{t(" · 按队列顺序等待前面的合并完成")}</>}
                  {m.status === 'running' && <>{t(m.stageText || '正在合并')}{t(m.method && m.method !== m.stageText ? ` · ${m.method}` : '')}</>}
                  {m.status === 'completed' && (
                    <>{t("已完成 · ")}{m.outputName}
                      {t(m.outputBytes ? ` · ${fmtBytes(m.outputBytes)}` : '')}
                    </>
                  )}
                  {m.status === 'failed' && <>{t("失败：")}{t(m.error)}</>}
                  {m.status === 'stopped' && <>{t(m.error || '已取消')}</>}
                </div>
                <div className="merge-metrics">
                  <span>{t(m.stage === 'checking' ? `已检查 ${m.checked || 0}` : `已处理 ${m.done || 0}`)} / {t(m.total)}{t(" 集")}</span>
                  <span>{t("用时 ")}{t(fmtElapsed(m.status === 'running' ? (Date.now() - m.startTime) / 1000 : m.elapsedSeconds || ((m.endTime || m.startTime) - m.startTime) / 1000))}</span>
                  {m.status === 'running' && m.speed > 0 && <span>{t(m.speed.toFixed(1))}{t(" 倍速")}</span>}
                  {m.status === 'running' && Number.isFinite(m.etaSeconds) && <span>{t("本阶段约剩 ")}{t(fmtElapsed(m.etaSeconds))}</span>}
                </div>
                {(m.codecWarning || m.storageWarning || m.cleanupWarning) && <div className="merge-note">{t(m.storageWarning || m.cleanupWarning || m.codecWarning)}</div>}
                {(m.status === 'running' || m.status === 'queued') && (
                  <div className="dm-progress">
                    <div className="dm-progress-bar" role="progressbar" aria-label={t("合并进度")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={m.progress || 0}>
                      <div className="dm-progress-fill" style={{ width: `${m.progress || 0}%` }} />
                    </div>
                    <span className="dm-pct">{m.progress || 0}%</span>
                  </div>
                )}
              </div>
              <div className="merge-actions">
                {(m.status === 'running' || m.status === 'queued') && (
                  <button className="icon-btn" title={t(m.status === 'queued' ? '移出合并队列' : '取消合并')} onClick={() => cancelMerge(m.id)}>
                    <X size={16} />
                  </button>
                )}
                {m.status === 'completed' && (
                  <button className="icon-btn" title={t("打开所在文件夹")} onClick={() => openMergedFile(m.output)}>
                    <Folder size={16} />
                  </button>
                )}
                {!['running', 'queued'].includes(m.status) && (
                  <button
                    className="icon-btn icon-btn-danger"
                    title={t("移除记录")}
                    onClick={async () => {
                      try {
                        const result = await window.electronAPI.deleteMergeTask(m.id);
                        if (!result?.success) throw new Error(result?.error || '移除记录失败');
                        await loadMergeTasks();
                      } catch (error) { showToast(error.message || '移除记录失败，请重试', 'error'); }
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        )}
        </div>
      )}

      {/* 已下载分集 = 已下载书库，按剧集+季号分组 */}
      {tab === 'files' && (
        <div className="dm-panel dm-panel-files">
          {libraryTotal === 0 ? (
            <div className="dm-empty">
              <Film size={40} />
              <p>{t("暂无已下载分集")}</p>
              <p className="dm-empty-sub">{t("下载完成后会立即从「下载任务」移到「已下载」，可在这里按剧集展开、搜索、删除或勾选后合并。")}</p>
            </div>
          ) : (
            <>
              <div className="dm-files-search">
                <div className="dm-files-search-box">
                  <Search size={15} />
                  <input
                    type="search"
                    className="input-field dm-files-search-input"
                    value={fileQuery}
                    placeholder={t("搜索剧名、季号或集数（如：从欺骗神明 第5集）")}
                    aria-label={t("搜索已下载分集")}
                    onChange={(event) => { setFileQuery(event.target.value); setFilePage(1); }}
                  />
                  {fileQuery && (
                    <button type="button" className="icon-btn dm-files-search-clear" title={t("清空搜索")} aria-label={t("清空搜索")} onClick={() => { setFileQuery(''); setFilePage(1); }}>
                      <X size={14} />
                    </button>
                  )}
                </div>
                {fileQueryTerms.length > 0 && <span className="dm-files-search-count">{t("匹配 {0} / {1} 集", [visibleLibraryCount, libraryBaseCount])}</span>}
              </div>
              <div className="dm-files-bar">
                <label className="dm-merged-toggle" title={t("默认隐藏已合并的分集；开启后显示并保留「已合并」标记")}>
                  <input type="checkbox" checked={showMerged} onChange={(event) => { setShowMerged(event.target.checked); setFilePage(1); }} />
                  <span>{t("显示已合并")}{mergedCount > 0 ? `（${mergedCount} 集）` : ''}</span>
                </label>
                <button type="button" className="btn btn-outline btn-sm" onClick={toggleFilePage} disabled={visibleFileEpisodes.length === 0}>
                  <CheckSquare size={15} />{t(fileAllSelected ? '取消全选' : '全选本页')}
                </button>
                <button type="button" className="btn btn-outline btn-sm" onClick={openMergeFromFiles} disabled={fileSelected.size === 0} title={t("把所选分集按剧集分组、按集数顺序依次合并")}>
                  <Layers size={15} />{t("合并所选（")}{fileSelected.size}{t(" 集）")}
                </button>
                <button type="button" className="btn btn-outline btn-sm" onClick={deleteFileSelected} disabled={fileSelected.size === 0}>
                  <Trash2 size={15} />{t("删除所选（")}{fileSelected.size}{t(" 项）")}
                </button>
                <span className="dm-files-summary">{t("共 ")}{libraryTotal}{t(" 集")}{mergedCount > 0 ? ` · 已合并 ${mergedCount} 集${showMerged ? '' : '（已隐藏）'}` : ''}{fileQueryTerms.length > 0 ? ` · 匹配 ${visibleLibraryCount} 集` : ''}{fileSelected.size > 0 ? ` · 已选 ${fileSelected.size} 集（跨页保留）` : ''}</span>
              </div>
              {libraryGroupsView.length === 0 ? (
                <div className="dm-empty dm-files-empty">
                  <Search size={34} />
                  <p>{fileQueryTerms.length > 0 ? t("没有找到匹配的已下载分集") : t("已合并的分集默认隐藏")}</p>
                  <p className="dm-empty-sub">{fileQueryTerms.length > 0 ? t("换个剧名或集数试试，多个关键词用空格分隔。") : t("勾选「显示已合并」即可查看已归档的分集。")}</p>
                  {fileQueryTerms.length > 0 && <button type="button" className="btn btn-outline btn-sm" onClick={() => { setFileQuery(''); setFilePage(1); }}>{t("清空搜索")}</button>}
                </div>
              ) : (
              <div className="dm-list dm-groups">
                {visibleFileGroups.map((group) => {
                  const expanded = expandedLibrary.has(group.key);
                  const selectedCount = group.visibleEpisodes.filter(ep => fileSelected.has(ep.id)).length;
                  const allInGroupSelected = selectedCount > 0 && selectedCount === group.visibleEpisodes.length;
                  return (
                    <div key={group.key} className={`dm-group ${expanded ? 'expanded' : ''}`}>
                      <div className={`dm-task dm-group-row ${selectedCount > 0 ? 'selected' : ''}`} onClick={() => toggleLibraryGroup(group.key)}>
                        <input
                          className="dm-task-select"
                          type="checkbox"
                          aria-label={t(`选择 ${group.series_name} 第${group.seasonText}季`)}
                          checked={allInGroupSelected}
                          ref={(el) => { if (el) el.indeterminate = selectedCount > 0 && !allInGroupSelected; }}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggleLibraryGroupSelect(group)}
                        />
                        <div className="dm-task-cover">
                          {group.cover ? <img src={group.cover} alt="" /> : <div className="cover-placeholder"><Film size={18} /></div>}
                        </div>
                        <div className="dm-task-body">
                          <div className="dm-task-title">{group.series_name || group.series_title} 第{group.seasonText}季</div>
                          <div className="dm-task-meta">
                            <span className="dm-size">{t("共 {0} 集", [group.total])}</span>
                            {group.mergedAll && <span className="dm-merge-tag">{t("已合并")}</span>}
                            {!group.mergedAll && group.merged > 0 && <span className="dm-size">{t("已合并 {0} 集", [group.merged])}</span>}
                            {group.bytes > 0 && <span className="dm-size">{fmtBytes(group.bytes)}</span>}
                          </div>
                        </div>
                        <div className="dm-task-actions" onClick={(event) => event.stopPropagation()}>
                          <button
                            type="button"
                            className="icon-btn dm-group-toggle"
                            aria-expanded={expanded}
                            aria-label={t(expanded ? '收起分集' : '展开分集')}
                            title={t(expanded ? '收起分集' : '展开分集')}
                            onClick={() => toggleLibraryGroup(group.key)}
                          >
                            {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                          </button>
                        </div>
                      </div>
                      {expanded && (
                        <div className="dm-group-episodes">
                          {group.visibleEpisodes.map((ep) => {
                            const checked = fileSelected.has(ep.id);
                            const epNumber = Number(ep.episode_number) || Number(ep.vid_index) || 0;
                            const epCode = ep.episode_code || '';
                            const row = libraryEpisodes.find(item => item.id === ep.id) || ep;
                            return (
                              <div key={ep.id} className={`dm-task dm-episode ${checked ? 'selected' : ''}`} onClick={() => toggleFileSelect(ep.id)}>
                                <input className="dm-task-select" type="checkbox" aria-label={t(`选择 ${group.series_name} ${epCode || ''}`)} checked={checked} onClick={(event) => event.stopPropagation()} onChange={() => toggleFileSelect(ep.id)} />
                                <div className="dm-task-body">
                                  <div className="dm-task-title">{[epCode, ep.title].filter(Boolean).join(' ') || ep.filename || `第 ${epNumber} 集`}</div>
                                  <div className="dm-task-meta">
                                    <span className="status-tag status-completed">{t("已完成")}</span>
                                    {ep.merged && <span className="dm-merge-tag">{t("已合并")}</span>}
                                    {ep.filename && <span className="dm-size">{ep.filename}</span>}
                                    {Number(ep.size) > 0 && <span className="dm-size">{fmtBytes(Number(ep.size))}</span>}
                                  </div>
                                </div>
                                <div className="dm-task-actions" onClick={(event) => event.stopPropagation()}>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-danger"
                                    title={t("删除分集（可选是否同时删除本地文件）")}
                                    onClick={() => askDelete([row], `删除《${group.series_name}》${epCode || `第 ${epNumber} 集`}`)}
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              )}
              {filePageCount > 1 && (
                <div className="dm-pagination">
                  <span>{t("第 {0} / {1} 页", [currentFilePage, filePageCount])}</span>
                  <nav aria-label={t("已下载分集分页")}>
                    <button type="button" className="btn btn-outline btn-sm" disabled={currentFilePage <= 1} onClick={() => setFilePage(currentFilePage - 1)}>{t("上一页")}</button>
                    <button type="button" className="btn btn-outline btn-sm" disabled={currentFilePage >= filePageCount} onClick={() => setFilePage(currentFilePage + 1)}>{t("下一页")}</button>
                  </nav>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'tasks' && (<>
      {(queue.active > 0 || queue.postProcessing > 0 || (queue.queued > 0 && cooldownSeconds > 0)) && (
        <div className="dm-queue-bar">
          <span className="dm-queue-running">
            <span className="dm-queue-pulse" />
            {queue.active > 0 ? (
              <>{t("正在并发下载 ")}<b>{t(queue.active)}</b> / {t(queue.maxConcurrent)}</>
            ) : cooldownSeconds > 0 ? (
              <>{t("取源冷却中，") }<b>{t(cooldownSeconds)}</b>{t(" 秒后自动继续")}</>
            ) : (
              <>{t("正在转码/后处理 ")}<b>{t(queue.postProcessing)}</b></>
            )}
            {queue.active > 0 && queue.postProcessing > 0 ? <>{t(" · 转码/后处理 ")}<b>{t(queue.postProcessing)}</b></> : null}
            {queue.queued > 0 ? <>{t(" · 队列等待 ")}<b>{t(queue.queued)}</b></> : null}
          </span>
          <span className="dm-queue-hint">{t(cooldownSeconds > 0 ? '点「继续全部」可立即恢复下载' : '并发数可在「设置 → 最大并发下载数」调整')}</span>
        </div>
      )}

      {retryableSelectedCount > 0 && (
        <div className="dm-hint">{t("已选中 ")}<b>{t(retryableSelectedCount)}</b>{t(" 个失败项，点")}<b>{t("「重试选中」")}</b>{t(" 即会重新下载（无需重新解析）。")}</div>
      )}

      {loadError && <div className="alert alert-error" role="alert">{t(loadError)}<button className="btn btn-outline btn-sm" onClick={() => refresh(true)}>{t("重新加载")}</button></div>}
      {seriesOptions.length > 1 && (
        <div className="dm-series-filter">
          <label htmlFor="dm-series-select">{t("按剧集查看")}</label>
          <select id="dm-series-select" className="input-field dm-series-select" value={activeFilter}
            onChange={(event) => {
              setSeriesFilter(event.target.value);
              setSelected(new Set());
              setPage(1);
            }}
            title={t("选择一部剧后，列表、统计和批量重试只作用于该剧；不选则作用于全部")}>
            <option value="">{t("全部剧集（{0} 部）", [taskGroups.length])}</option>
            {seriesOptions.map(option => (
              <option key={option.key} value={option.key}>
                {option.label} · {option.count}{option.waiting ? ` · ${t('等待重试')} ${option.waiting}` : ''}{option.failed ? ` · ${t('待重试')} ${option.failed}` : ''}
              </option>
            ))}
          </select>
        </div>
      )}
      {scopedGroups.length > 0 && <div className="dm-pagination">
        <div className="dm-selection-summary">
          <button className="btn btn-outline btn-sm" onClick={allSelected ? clearSelection : selectAll}
            title={activeFilter
              ? t(allSelected ? '取消当前剧的选择' : '选中当前剧 {0} 集，包含其他分页', [scopedTasks.length])
              : t(allSelected ? '取消所有分页中的选择' : '选中全部 {0} 集，包含其他分页', [scopedTasks.length])}>
            <CheckSquare size={15} />{t(allSelected ? '取消全选' : '全选')}
          </button>
          <button className="btn btn-outline btn-sm" onClick={deleteSelected} disabled={selected.size === 0}
            title={t("从下载任务列表移除已选任务（只删队列记录，不影响已下载分集）")}>
            <Trash2 size={15} />{t("移除已选（")}{t(selected.size)}{t("集）")}</button>
          <span>{t("共 {0} 部", [scopedGroups.length])}{t(" · 共 {1} 集", [scopedTasks.length])}{t(" · 当前 {0}-{1} 部", [scopedGroups.length ? (currentGroupPage - 1) * GROUP_PAGE_SIZE + 1 : 0, Math.min(currentGroupPage * GROUP_PAGE_SIZE, scopedGroups.length)])}{selected.size > 0 ? ` · 已选 ${selected.size} 集（跨页保留）` : ''}</span>
        </div>
        <nav aria-label={t("下载任务分页")}>
          <button className="btn btn-outline btn-sm" disabled={currentGroupPage <= 1} onClick={() => setPage(currentGroupPage - 1)}>{t("上一页")}</button>
          <span>{t("第 {0} / {1} 页", [currentGroupPage, groupPageCount])}</span>
          <button className="btn btn-outline btn-sm" disabled={currentGroupPage >= groupPageCount} onClick={() => setPage(currentGroupPage + 1)}>{t("下一页")}</button>
        </nav>
      </div>}

      {scopedGroups.length === 0 ? (
        <div className="dm-empty">
          <Download size={40} />
          <p>{t("暂无下载任务")}</p>
          <p className="dm-empty-sub">{t("搜索剧名或粘贴分享链接，选择想保存的集数。")}</p>
          {onNavigate && <button className="btn btn-primary" onClick={() => onNavigate('download')}>{t("添加第一部短剧")}</button>}
        </div>
      ) : (
        <div className="dm-list dm-groups">
          {visibleGroups.map((group) => {
            const status = groupStatus(group);
            const expanded = expandedGroups.has(group.key);
            const selectedCount = group.tasks.filter((task) => selected.has(task.id)).length;
            const allInGroupSelected = selectedCount > 0 && selectedCount === group.total;
            const retryableCount = group.tasks.filter(needsManualRetry).length;
            const waitingOnly = status === 'pending' && group.pending === 0 && group.waiting > 0;
            return (
              <div key={group.key} className={`dm-group ${expanded ? 'expanded' : ''}`}>
                <div className={`dm-task dm-group-row ${selectedCount > 0 ? 'selected' : ''}`} onClick={() => toggleGroupExpanded(group.key)}>
                  <input
                    className="dm-task-select"
                    type="checkbox"
                    aria-label={t(`选择 ${group.title}`)}
                    checked={allInGroupSelected}
                    ref={(el) => { if (el) el.indeterminate = selectedCount > 0 && !allInGroupSelected; }}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleGroupSelect(group)}
                  />
                  <div className="dm-task-cover">
                    {group.cover ? <img src={group.cover} alt="" /> : <div className="cover-placeholder"><Film size={18} /></div>}
                  </div>
                  <div className="dm-task-body">
                    <div className="dm-task-title">{group.title}</div>
                    <div className="dm-task-meta">
                      <span className="dm-size">{t("队列中 {0} 集", [group.total])}</span>
                      {group.failed > 0 && <span className="dm-error">{t("失败 {0}", [group.failed])}</span>}
                      {group.stopped > 0 && <span className="dm-size">{t("已停止 {0}", [group.stopped])}</span>}
                      {group.waiting > 0 && <span className="dm-size">{t("等待重试 {0}", [group.waiting])}</span>}
                      {status === 'downloading' && <span className="dm-size">{group.progress}%</span>}
                    </div>
                    {(status === 'downloading' || group.pending > 0) && (
                      <div className="dm-progress">
                        <div className="dm-progress-bar" role="progressbar" aria-label={t("下载进度")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={group.progress}>
                          <div className="dm-progress-fill" style={{ width: `${group.progress}%` }}></div>
                        </div>
                        <span className="dm-pct">{group.progress}%</span>
                      </div>
                    )}
                  </div>
                  <div className="dm-task-actions" onClick={(e) => e.stopPropagation()}>
                    <span className={`status-tag status-${status}`}>{t(waitingOnly ? '等待重试' : STATUS_TEXT[status] || status)}</span>
                    {retryableCount > 0 && (
                      <button type="button" className="btn btn-outline btn-sm dm-group-retry" title={t("重试该剧失败/已停止的分集")} onClick={() => retryGroupFailed(group)}>
                        <RefreshCw size={14} />{t("重试失败")}
                      </button>
                    )}
                    <button type="button" className="btn btn-outline btn-sm dm-group-remove" title={t("从下载任务移除该剧未完成的任务（只删队列记录）")} onClick={() => removeQueueTasks(group.tasks, `《${group.title}》${group.total} 集`)}>
                      {t("移除")}
                    </button>
                    <button
                      type="button"
                      className="icon-btn dm-group-toggle"
                      aria-expanded={expanded}
                      aria-label={t(expanded ? '收起分集' : '展开分集')}
                      title={t(expanded ? '收起分集' : '展开分集')}
                      onClick={(e) => { e.stopPropagation(); toggleGroupExpanded(group.key); }}
                    >
                      {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    </button>
                  </div>
                </div>
                {expanded && (
                  <div className="dm-group-episodes">
                    {group.tasks.map((task) => {
                      const isSel = selected.has(task.id);
                      const waitingRetry = isWaitingRetry(task);
                      const canStop = task.status === 'downloading' || task.status === 'pending' || waitingRetry;
                      const canRetry = task.status === 'failed' || task.status === 'stopped';
                      const pct = task.progress || 0;
                      const episodeTitle = [episodeLabel(task), task.hongguoInfo?.ep_title || ''].filter(Boolean).join(' ');
                      return (
                        <div key={task.id} className={`dm-task dm-episode ${isSel ? 'selected' : ''}`} onClick={() => toggleSelect(task.id)}>
                          <input className="dm-task-select" type="checkbox" aria-label={t(`选择 ${task.title || task.filename}`)} checked={isSel} onClick={(e) => e.stopPropagation()} onChange={() => toggleSelect(task.id)} />
                          <div className="dm-task-body">
                            <div className="dm-task-title">{episodeTitle || task.title || task.filename}</div>
                            <div className="dm-task-meta">
                              <span className={`status-tag status-${waitingRetry ? 'pending' : task.status}`}>{t(waitingRetry ? '等待重试' : STATUS_TEXT[task.status] || task.status)}</span>
                              {waitingRetry && <span className="dm-size">{t("自动重试 ")}{t(task.sourceRetries)}/{t(task.sourceRetryLimit || 3)} · {t(new Date(task.retryAt).toLocaleTimeString(getLanguage(), { hour12: false }))}{t(" 后排队")}</span>}
                              {task.status === 'downloading' && task.totalBytes > 0 && (
                                <span className="dm-size">{t(fmtBytes(task.receivedBytes))} / {t(fmtBytes(task.totalBytes))}</span>
                              )}
                              {['failed', 'stopped'].includes(task.status) && task.error && <span className="dm-error">{t(task.error)}</span>}
                            </div>
                            {['downloading', 'completed'].includes(task.status) && task.qualityNotice && <div className="dm-quality-notice">{t(task.qualityNotice)}</div>}
                            {task.nasWarning && <div className="dm-error">{t(task.nasWarning)}</div>}
                            {task.metadataWarning && <div className="dm-error">{t(task.metadataWarning)}</div>}
                            {(task.status === 'downloading' || task.status === 'pending') && (
                              <div className="dm-progress">
                                <div className="dm-progress-bar">
                                  <div className="dm-progress-fill" style={{ width: pct + '%' }}></div>
                                </div>
                                <span className="dm-pct">{t(pct)}%</span>
                              </div>
                            )}
                          </div>
                          <div className="dm-task-actions" onClick={(e) => e.stopPropagation()}>
                            {canStop && (
                              <button className="icon-btn" title={t(waitingRetry ? '停止自动重试' : '停止')} onClick={async () => {
                                try {
                                  const result = await window.electronAPI.stopDownload(task.id);
                                  if (!result?.success) throw new Error(result?.error || '停止失败');
                                  await refresh();
                                } catch (error) { showToast(error.message || '停止失败', 'error'); }
                              }}>
                                <Square size={16} />
                              </button>
                            )}
                            {canRetry && (
                              <button className="icon-btn" title={t(waitingRetry ? '手动重试（共享冷却可能延后开始）' : '重试')} onClick={async () => {
                                try {
                                  const result = await window.electronAPI.retryTask(task.id);
                                  if (!result?.success) throw new Error(result?.error || '重试失败');
                                } catch (error) { showToast(error.message || '重试失败', 'error'); }
                              }}>
                                <RefreshCw size={16} />
                              </button>
                            )}
                            <button className="icon-btn" title={t("打开文件夹")} onClick={() => openTaskFolder(task.id)}>
                              <Folder size={16} />
                            </button>
                            <button
                              className="icon-btn icon-btn-danger"
                              title={t("从下载任务移除（只删队列记录）")}
                              onClick={() => removeQueueTasks([task], `《${task.hongguoInfo && task.hongguoInfo.series_title ? task.hongguoInfo.series_title : ''}》第 ${task.hongguoInfo ? task.hongguoInfo.vid_index : ''} 集`)}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      </>)}

      {toast && (
        <div className={`dm-toast dm-toast-${toast.type}`} role={toast.type === 'error' ? 'alert' : 'status'} onClick={() => setToast(null)}>
          {t(toast.text)}
        </div>
      )}

      {/* 合并整部剧（多选 + 调整顺序） */}
      {mergeAsk && (
        <div className="player-confirm-mask" onClick={() => closeMergeDialog()}>
          <div className="player-confirm dm-merge-dialog" role="dialog" aria-modal="true" aria-label={t('合并导出')} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
            <div className="player-confirm-title dm-merge-title">
              <Layers size={18} />{t("合并整部剧（多选）")}</div>
            <div className="player-confirm-msg">
              <p className="dm-merge-desc">{t("勾选要合并的剧，按右侧队列顺序依次合并；同一时刻只合并一部，前一部完成后自动开始下一部。每部各自输出一个 mp4 到剧根目录，未下载的分集不会自动补全。")}</p>
              <div className="dm-merge-columns">
                <section className="dm-merge-panel dm-merge-pool">
                  <div className="dm-merge-panel-title">{t("选择剧集（{0}）", [mergePoolList.length])}</div>
                  {mergePicking ? <p className="dm-merge-empty">{t("正在读取已下载的短剧…")}</p> : mergePoolList.length === 0 ? (
                    <p className="dm-merge-empty">{t("还没有已下载完成的分集，请先下载。")}</p>
                  ) : (
                    <div className="dm-merge-pool-list">
                      {mergePoolList.map((row) => {
                        const checked = mergeSelection.some(item => String(item.seriesId) === row.seriesId);
                        const merged = mergedInfoFor(row.seriesId, row.season);
                        const rowTitle = merged
                          ? mergedLabel(merged)
                          : (row.completed < row.total ? t("已下载 {0} / {1} 集", [row.completed, row.total]) : undefined);
                        return (
                          <label key={row.seriesId} className={`dm-merge-pool-row ${checked ? 'checked' : ''} ${merged ? 'merged' : ''}`} title={rowTitle}>
                            <input type="checkbox" checked={checked} onChange={() => toggleMergePick({ series_id: row.seriesId, series_title: row.seriesTitle, series_name: row.seriesName, season: row.season })} />
                            <span className="dm-merge-pool-name">{row.seriesName || row.seriesTitle} 第{String(row.season).padStart(2, '0')}季</span>
                            {merged && <span className="dm-merge-tag">{t("已合并")}</span>}
                            <span className="dm-merge-pool-count">{t("{0} 集", [row.total])}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  <div className="dm-merge-pool-actions">
                    <button type="button" className="btn btn-outline btn-sm" disabled={!mergePoolList.length || mergePoolAllSelected} onClick={selectAllMergePicks}>{t("全选")}</button>
                    <button type="button" className="btn btn-outline btn-sm" disabled={mergeSelection.length === 0} onClick={() => setMergeSelection([])}>{t("清空")}</button>
                  </div>
                </section>
                <section className="dm-merge-panel dm-merge-picked">
                  <div className="dm-merge-panel-title">{t("合并队列（按此顺序）")}</div>
                  {mergeSelection.length === 0 ? (
                    <p className="dm-merge-empty">{t("尚未勾选剧集")}</p>
                  ) : (
                    <ol className="dm-merge-queue">
                      {mergeSelection.map((item, index) => {
                        const series = mergeChoiceList.find(row => row.seriesId === String(item.seriesId));
                        const merged = mergedInfoFor(item.seriesId, item.season ?? series?.season ?? 1);
                        const epCount = Array.isArray(item.taskIds) ? item.taskIds.length : (series?.completed || 0);
                        const epTotal = series?.total || 0;
                        const queueMeta = Array.isArray(item.taskIds)
                          ? t("已下载 {0} 集", [epCount])
                          : epTotal > epCount ? t("已下载 {0} / {1} 集", [epCount, epTotal]) : t("已下载 {0} 集", [epCount]);
                        return (
                          <li key={item.seriesId} className="dm-merge-queue-row">
                            <span className="dm-merge-order">{index + 1}</span>
                            <span className="dm-merge-name">{item.seriesName || series?.seriesName || item.seriesTitle || item.seriesId} 第{String(Number(item.season) || 1).padStart(2, '0')}季</span>
                            {merged && <span className="dm-merge-tag" title={mergedLabel(merged)}>{t("已合并")}</span>}
                            <span className="dm-merge-meta">{queueMeta}</span>
                            <span className="dm-merge-order-actions">
                              <button type="button" className="icon-btn" disabled={index === 0} title={t("上移")} onClick={() => moveMergePick(index, -1)}>↑</button>
                              <button type="button" className="icon-btn" disabled={index === mergeSelection.length - 1} title={t("下移")} onClick={() => moveMergePick(index, 1)}>↓</button>
                              <button type="button" className="icon-btn icon-btn-danger" title={t("移除")} onClick={() => removeMergePick(item.seriesId)}><X size={14} /></button>
                            </span>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </section>
              </div>
              <p className="dm-merge-note">{t("合并方式都保留原文件，只合并已下载分集，不自动补全，也不会把低清变成高清。")}</p>
              <label className="dm-confirm-check dm-merge-delete">
                <input type="checkbox" checked={mergeDeleteSources} onChange={event => setMergeDeleteSources(event.target.checked)} />
                <span>{t("合并成功后删除已合并分集")}</span>
              </label>
              <p className="dm-merge-hint">{t("开启后会永久删除本次已合并的分集视频和下载记录；合并失败、取消或输出未成功时不会删除。")}</p>
              {mergeError && <p className="alert-error" role="alert">{t(mergeError)}</p>}
            </div>
            <div className="player-confirm-foot dm-merge-foot">
              <button className="btn btn-outline" title={t("逐集检查实际文件，全部达到1080P才能开始；有低清分集请选快速或兼容合并。")} onClick={() => doMerge(false, true)} disabled={merging || mergeSelection.length === 0}>{t("高质量分辨率合并")}</button>
              <button className="btn btn-outline" onClick={() => closeMergeDialog()} disabled={merging}>{t("取消")}</button>
              <button className="btn btn-outline" title={t("必要时转为H.264/AAC，仍保留每段原分辨率，处理较慢；重编码会有轻微画质损失，仅在设备无法播放时使用。")} onClick={() => doMerge(true)} disabled={merging || mergeSelection.length === 0}>{t("兼容合并（H.264）")}</button>
              <button className="btn btn-primary" title={t("优先无损拼接，保留每段原分辨率，部分设备可能不兼容。")} onClick={() => doMerge(false)} disabled={merging || mergeSelection.length === 0}>
                {mergeSelection.length > 1 ? t("按顺序合并（{0} 部）", [mergeSelection.length]) : t("智能快速合并")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除确认（可选是否连本地文件一起删） */}
      {confirmAsk && (
        <div className="player-confirm-mask" onClick={() => setConfirmAsk(null)}>
          <div className="player-confirm" role="dialog" aria-modal="true" aria-label={t(confirmAsk ? confirmAsk.title : '合并导出')} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
            <div className="player-confirm-title">
              <Trash2 size={17} />
              {t(confirmAsk.title)}
            </div>
            <div className="player-confirm-msg">
              <p>{t("共 ")}{t(confirmAsk.count)}{t(" 个任务，其中 ")}{t(confirmAsk.withFile)}{t(" 个已下载完成")}{t(confirmAsk.estBytes > 0 ? `（约 ${fmtSize(confirmAsk.estBytes)}）` : '')}。</p>
              <label className="dm-confirm-check">
                <input
                  type="checkbox"
                  checked={!!confirmAsk._del}
                  onChange={(e) => setConfirmAsk({ ...confirmAsk, _del: e.target.checked })}
                />
                <span>{t("同时删除本地文件")}{t(confirmAsk.estBytes > 0 ? `（释放约 ${fmtSize(confirmAsk.estBytes)}）` : '')}
                </span>
              </label>
              <p className="dm-confirm-hint">{t("不勾选则只移除任务记录，磁盘上的视频文件会保留（可在文件管理器里自行管理）。")}</p>
            </div>
            <div className="player-confirm-foot">
              <button className="btn btn-outline" onClick={() => setConfirmAsk(null)}>{t("取消")}</button>
              <button
                className={`btn ${confirmAsk._del ? 'btn-danger-solid' : 'btn-primary'}`}
                onClick={async () => {
                  const fn = confirmAsk.onOk;
                  const del = !!confirmAsk._del;
                  setConfirmAsk(null);
                  await fn(del);
                }}
              >
                {t(confirmAsk._del ? '删除任务和文件' : '仅删除记录')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default DownloadManager;
