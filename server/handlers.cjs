// Headless channel handlers: each entry mirrors one desktop IPC channel, backed by core/native modules.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const hongguo = require('../core/native/hongguo');
const mediaSources = require('../core/native/media-sources');
const catalog = require('../core/native/catalog');
const appCatalog = require('../core/native/hongguo-app-catalog');

const BROWSE_CATEGORIES = [
    { slug: 'real-drama', label: '真人剧' },
    { slug: 'comic-drama', label: '漫剧' },
    { slug: 'ai-drama', label: 'AI剧' },
    { slug: 'comic', label: '漫画' },
    { slug: 'hot-drama', label: '综合热播榜', group: 'rank' },
    { slug: 'hot-real-drama', label: '真人热播榜', group: 'rank' },
    { slug: 'hot-comic-drama', label: '漫剧热播榜', group: 'rank' },
    { slug: 'hot-ai-drama', label: 'AI 热播榜', group: 'rank' },
];

function errorText(error) {
    return String(error?.message || error || '未知错误');
}

function createHandlers({ settings, search, media, dataRoot, downloadRoot, version, queue = null, fileUrl = null, streams = null, history = null, account = null, broadcast = () => {} }) {
    const handlers = {};

    // ---- system / shell ----
    handlers['get-app-info'] = async () => ({
        version,
        brand: '红果短剧',
        appName: '红果短剧',
        platform: 'web',
        preview: false,
        dataDir: dataRoot,
        systemLocale: 'zh-CN',
        configMode: 'server',
        configNote: '',
        sdkPlaybackAvailable: false,
    });
    handlers['get-settings'] = async () => settings.forRenderer(settings.get());
    // Renderers expect { success: true, ...settings } so instant-save switches can verify the write.
    handlers['save-settings'] = async incoming => ({ ...settings.forRenderer(settings.update(incoming)), success: true });
    const shellState = { alwaysOnTop: false, opacity: 1, mousePassthrough: false, stealth: false };
    handlers['get-window-layout'] = async () => 'landscape';
    handlers['set-window-layout'] = async mode => {
        const next = mode === 'portrait' ? 'portrait' : 'landscape';
        broadcast('window-layout-changed', next);
        return { success: true, mode: next };
    };
    handlers['get-always-on-top'] = async () => shellState.alwaysOnTop;
    handlers['set-always-on-top'] = async value => { shellState.alwaysOnTop = value === true; return shellState.alwaysOnTop; };
    handlers['get-window-opacity'] = async () => ({ success: true, opacity: shellState.opacity });
    handlers['set-window-opacity'] = async value => {
        const raw = Number(value);
        if (Number.isFinite(raw)) shellState.opacity = Math.max(0.3, Math.min(1, Math.round(raw * 100) / 100));
        return { success: true, opacity: shellState.opacity };
    };
    handlers['get-mouse-passthrough'] = async () => ({ success: true, enabled: shellState.mousePassthrough, key: String(settings.get().mouse_passthrough_key || '') });
    handlers['set-mouse-passthrough'] = async value => ({ success: true, enabled: value === true ? shellState.mousePassthrough : false, key: String(settings.get().mouse_passthrough_key || '') });
    handlers['toggle-mouse-passthrough'] = async () => ({ success: true, enabled: shellState.mousePassthrough, key: String(settings.get().mouse_passthrough_key || '') });
    handlers['set-mouse-passthrough-key'] = async nextKey => {
        try {
            const key = String(nextKey ?? '').trim();
            if (key.length > 80) return { success: false, error: '快捷键过长' };
            settings.update({ mouse_passthrough_key: key });
            return { success: true, key };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['set-keep-awake'] = async enabled => ({ success: true, enabled: enabled === true });
    handlers['get-portrait-fit'] = async () => ({ success: true, fitted: false });
    handlers['fit-portrait-window'] = async () => ({ success: true, fitted: false });
    handlers['set-window-buttons-visible'] = async () => ({ success: true });
    handlers['hide-to-tray'] = async () => ({ success: true });
    handlers['set-episode-panel-open'] = async () => ({ success: true });
    handlers['set-stealth-mode'] = async enabled => {
        shellState.stealth = enabled === true;
        broadcast('stealth-state', { enabled: shellState.stealth, concealed: false });
        return { success: true, enabled: shellState.stealth };
    };
    handlers['change-window-zoom'] = async direction => {
        const steps = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
        const current = Number(settings.get().ui_zoom) || 1;
        let zoom = current;
        if (direction === 'in') zoom = steps.find(value => value > current + 0.001) ?? 2;
        else if (direction === 'out') zoom = [...steps].reverse().find(value => value < current - 0.001) ?? 0.5;
        else if (direction === 'reset') zoom = 1;
        zoom = Math.max(0.5, Math.min(2, zoom));
        try { settings.update({ ui_zoom: zoom }); } catch { /* read-only data dir: still report the value */ }
        broadcast('interface-zoom-changed', zoom);
        return { success: true, zoom };
    };
    handlers['set-interface-language'] = async language => ({ success: true, language: String(language || '') });
    handlers['select-folder'] = async () => null;
    handlers['get-boss-key-state'] = async () => ({ enabled: false, accelerator: '' });
    handlers['set-boss-key'] = async value => {
        const state = { enabled: value?.enabled === true, accelerator: String(value?.accelerator || '') };
        broadcast('boss-key-state', state);
        return { success: true, ...state };
    };
    handlers['get-playback-gpu-state'] = async () => ({ success: true, anime4kRequiresOptIn: false, gpuExit: null, gpuInterrupted: false, videoDecode: 'unknown' });
    handlers['get-source-pack-status'] = async () => ({ success: true, available: false, enabled: true, packs: [], revision: 'builtin', issuedAt: 0, lastCheckAt: 0, source: 'builtin', canRollback: false, error: '' });
    handlers['set-source-pack-enabled'] = async enabled => ({ success: true, available: false, enabled: enabled === true, packs: [], revision: 'builtin', issuedAt: 0, lastCheckAt: 0, source: 'builtin', canRollback: false, error: '' });
    handlers['check-source-pack'] = async () => ({ success: true, available: false, enabled: true, updated: false, upToDate: true, lastCheckAt: Date.now(), revision: 'builtin', source: 'builtin', packs: [], error: '' });
    handlers['rollback-source-pack'] = async () => ({ success: true, available: false, enabled: true, revision: 'builtin', source: 'builtin', packs: [], error: '' });
    handlers['test-playback-source'] = async id => ({ success: true, ok: true, elapsedMs: 0, quality: String(id || '内置来源'), error: '' });
    handlers['get-app-update-state'] = async () => ({ supported: false, reason: 'Web 版（Docker 镜像）请在 NAS 上更新镜像', status: 'idle', hasUpdate: false, version, percent: 0, enabled: false });

    // ---- media sources ----
    handlers['get-media-sources'] = async () => ({ success: true, sources: mediaSources.getMediaSources(settings.get()) });
    handlers['get-custom-sources'] = async () => ({ success: true, sources: settings.get().custom_sources || [] });
    handlers['set-builtin-source-enabled'] = async (id, enabled) => {
        try {
            const next = mediaSources.setBuiltinSourceEnabled(settings.get(), id, enabled);
            settings.update({ builtin_sources: next.builtin_sources });
            return { success: true };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };

    // ---- search ----
    // Mirrors desktop searchAtSource/searchAtSourcePage: 红果 uses the server search pipeline, other builtin sources call their native module.
    async function searchAtSource(keyword, options, page) {
        const source = options?.source || 'hongguo';
        const deadline = Date.now() + (page === 1 ? 20000 : 15000);
        if (source === 'hongguo') {
            const result = await search(String(keyword || '').trim(), { page, retries: 1, deadline });
            const results = (result.results || []).filter(item => /^\d{1,30}$/.test(String(item.series_id)));
            return { success: true, results, via: 'api', channel: 'web', cursor: result.cursor || null, hasMore: result.hasMore === true || result.has_more === true };
        }
        if (source === 'xifan' || source === 'hema') {
            const native = require(`../core/native/${source}`);
            const result = await native.search(String(keyword || '').trim(), page, { deadline });
            if (!result || result.success === false) throw new Error(result?.error || '搜索失败');
            return { ...result, via: source, channel: result.channel || source };
        }
        throw new Error('此来源尚未接入 Web 聚合版，请先在设置中关闭或改用红果来源');
    }
    function shapeSearchResult(result, page, source) {
        const results = result.results || [];
        const hasMore = result.hasMore === true && results.length > 0 && page < 50;
        return {
            success: true, results, via: result.via || 'api', channel: result.channel || source, cursor: result.cursor || null,
            page, hasMore, nextPage: hasMore ? page + 1 : null, pageTitle: result.pageTitle || '',
            meta: { total: results.length, page, hasMore, relaxed: false },
        };
    }
    handlers['search-series'] = async (keyword, options = {}) => {
        try {
            return shapeSearchResult(await searchAtSource(keyword, options, 1), 1, options?.source || 'hongguo');
        } catch (error) {
            return { success: false, results: [], error: errorText(error) };
        }
    };
    handlers['search-series-more'] = async (keyword, options = {}) => {
        try {
            const page = Number(options?.page);
            if (!Number.isSafeInteger(page) || page < 2 || page > 50) throw new Error('加载更多页码必须是 2 至 50 的整数');
            return shapeSearchResult(await searchAtSource(keyword, options, page), page, options?.source || 'hongguo');
        } catch (error) {
            return { success: false, results: [], error: errorText(error), channel: options?.channel || '', cursor: options?.cursor || null };
        }
    };
    handlers['search-resolve'] = async (seriesId, options = {}) => {
        try {
            if (!seriesId) return { success: false, error: '缺少 series_id' };
            const data = await hongguo.fetchEpisodeList(String(seriesId), options?.contentType ? { contentType: options.contentType } : {});
            return { success: true, data };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['search-suggest'] = async keyword => {
        try {
            const { fetchSearchSuggest } = require('../core/native/discovery-extras');
            const result = await fetchSearchSuggest(String(keyword || ''));
            return { success: true, items: Array.isArray(result?.items) ? result.items : [], suggestions: Array.isArray(result?.items) ? result.items : [] };
        } catch {
            return { success: true, items: [], suggestions: [] };
        }
    };
    handlers['get-series-episodes'] = async seriesId => {
        try {
            const data = queue ? await queue.seriesEpisodes(seriesId) : await media.series(String(seriesId));
            return { success: true, data };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };

    // ---- resolve / download queue ----
    handlers['hongguo-resolve'] = async input => {
        try {
            const value = String(input ?? '').trim();
            if (!value) return { success: false, error: '请输入红果短剧链接或剧集标识' };
            const seriesId = await hongguo.resolveSeriesId(value);
            const data = await hongguo.fetchEpisodeList(seriesId);
            return { success: true, data };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['hongguo-download-batch'] = async payload => {
        try {
            const { seriesId, seriesTitle, episodes, quality, seriesName, season, episodeOffset } = payload || {};
            if (!Array.isArray(episodes) || episodes.length === 0) return { success: false, error: '未选择集数' };
            if (!queue) return { success: false, error: '下载队列未启用' };
            // Older web bundles submit complete episode descriptors (cover, status, fileUrl, ...).
            // Keep only what the queue reads so long series do not pin the full objects in memory.
            const trimmed = episodes.map(ep => (ep && typeof ep === 'object'
                ? { vid: ep.vid, vid_index: ep.vid_index, title: ep.title, cover: ep.cover, locked: ep.locked }
                : ep));
            const result = await queue.enqueue({ seriesId, seriesTitle, episodes: trimmed, quality, seriesName, season, episodeOffset });
            return { success: true, count: result.added, requested: episodes.length, reused: result.reused || 0, renamed: result.renamed || 0 };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['get-download-meta'] = async (seriesId, seriesTitle = '') => {
        try {
            if (!queue) return { success: true, ...require('../core/native/title-meta').normalizeDownloadMeta({ seriesTitle: String(seriesTitle || '') }), source: 'parsed' };
            return queue.downloadMeta(seriesId, seriesTitle);
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['download-single-episode'] = async (seriesId, vidIndex, quality, options = {}) => {
        try {
            if (!queue) return { success: false, error: '下载队列未启用' };
            const result = await queue.enqueueOne(seriesId, vidIndex, quality, options);
            return { success: true, count: result.added };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['download-following-episodes'] = async (seriesId, vidIndex, quality, options = {}) => {
        try {
            if (!queue) return { success: false, error: '下载队列未启用' };
            const result = await queue.enqueueFollowing(seriesId, vidIndex, quality, options);
            return { success: true, count: result.added };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['get-download-tasks'] = async () => (queue ? queue.listTasks() : []);
    // Stage 2: 已下载 library (folder-backed index, grouped by series + season).
    handlers['get-library'] = async () => (queue ? queue.libraryList() : []);
    handlers['get-queue-status'] = async () => (queue ? queue.queueStatus() : { active: 0, queued: 0, maxConcurrent: 1, postProcessing: 0, maxConcurrentTranscode: 1, cooldownUntil: 0 });
    handlers['stop-download'] = async taskId => (queue ? queue.stop(taskId) : { success: false, error: '下载队列未启用' });
    handlers['retry-task'] = async taskId => (queue ? queue.retry(taskId) : { success: false, error: '下载队列未启用', count: 0 });
    handlers['retry-tasks'] = async taskIds => (queue ? queue.retryMany(taskIds) : { success: false, count: 0, error: '下载队列未启用' });
    handlers['pause-all'] = async () => (queue ? queue.pauseAll() : { success: true, count: 0 });
    handlers['resume-all'] = async () => (queue ? queue.resumeAll() : { success: true, count: 0 });
    handlers['delete-task'] = async (taskId, options = {}) => (queue ? queue.deleteTask(taskId, options) : { success: false, error: '下载队列未启用' });
    handlers['archive-tasks'] = async taskIds => (queue ? queue.archiveTasks(taskIds) : { success: false, error: '下载队列未启用', count: 0 });
    handlers['maintain-tasks'] = async () => (queue ? queue.maintainTasks() : { success: false, error: '下载队列未启用' });
    handlers['delete-tasks'] = async (taskIds, options = {}) => (queue ? queue.removeTasks(taskIds, options) : { success: false, error: '下载队列未启用' });
    handlers['delete-series-files'] = async (seriesId, options = {}) => (queue ? queue.deleteSeriesFiles(seriesId, options) : { success: false, error: '下载队列未启用' });
    handlers['delete-episode-file'] = async (seriesId, vidIndex) => (queue ? queue.deleteEpisodeFile(seriesId, vidIndex) : { success: false, error: '下载队列未启用' });
    handlers['delete-all-downloaded'] = async () => (queue ? queue.deleteAllDownloaded() : { success: false, error: '下载队列未启用' });
    handlers['get-storage-usage'] = async () => (queue ? queue.storageUsage() : { success: true, totalBytes: 0, totalFiles: 0, series: [] });

    // ---- online playback ----
    handlers['prepare-online-play'] = async payload => {
        if (!streams) return { success: false, error: '在线播放未启用' };
        return streams.prepare(payload || {});
    };
    handlers['promote-online-play'] = async payload => (streams ? streams.promote(payload || {}) : { success: true });
    handlers['release-online-play'] = async payload => (streams ? streams.release(payload || {}) : { success: true });
    handlers['online-cache-status'] = async () => (streams ? streams.cacheStatus() : { success: true, count: 0, bytes: 0, items: [] });
    handlers['clear-online-cache'] = async () => (streams ? streams.clear() : { success: true });
    handlers['get-playback-source-order'] = async () => {
        try {
            const sourceOrder = require('../core/native/source-order');
            const current = settings.get();
            const order = sourceOrder.normalizeUserSourceOrder(current.playback_source_order);
            return {
                success: true,
                order,
                disabled: sourceOrder.normalizeDisabledSources(current.playback_disabled_sources, order),
                locked: [...sourceOrder.LOCKED_SOURCE_IDS],
                availability: { sdk: false },
            };
        } catch {
            return { success: true, order: [], disabled: [], locked: [], availability: { sdk: false } };
        }
    };
    handlers['set-playback-source-order'] = async value => {
        try {
            const sourceOrder = require('../core/native/source-order');
            const current = settings.get();
            const isPayload = value && typeof value === 'object' && !Array.isArray(value);
            const order = sourceOrder.normalizeUserSourceOrder(isPayload ? (value.order ?? current.playback_source_order) : value);
            const disabledInput = isPayload ? (value.disabled ?? current.playback_disabled_sources) : current.playback_disabled_sources;
            const disabled = sourceOrder.normalizeDisabledSources(disabledInput, order);
            settings.update({ playback_source_order: order, playback_disabled_sources: disabled });
            return { success: true, order, disabled, locked: [...sourceOrder.LOCKED_SOURCE_IDS] };
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['get-playback-position'] = async seriesId => (history ? history.getPosition(seriesId) : null);
    handlers['save-playback-position'] = async (seriesId, vidIndex, currentTime, metadata = {}) => {
        const saved = history ? history.save(seriesId, vidIndex, currentTime, metadata) : { success: true };
        if (saved?.success === false) return saved;
        // Cloud progress sync (opt-in): the renderer passes metadata.syncId only while progress sync is on.
        if (account && metadata?.syncId && settings.get().pure_watch_mode !== true) {
            Promise.resolve()
                .then(() => account.reportProgress(metadata.syncId, seriesId, vidIndex, currentTime, metadata.duration))
                .catch(error => console.warn('[Account] 待同步进度保存失败:', errorText(error)));
        }
        return { success: true };
    };
    handlers['get-series-progress'] = async () => (history ? { success: true, progress: history.progressMap(), pending: [] } : { success: true, progress: {}, pending: [] });
    handlers['warm-series-progress'] = async seriesId => ({ success: true, progress: history ? history.getPosition(seriesId) : null });
    handlers['set-progress-sync'] = async () => ({ success: true });
    handlers['clear-compat-cache'] = async () => ({ success: true });
    handlers['cancel-transcode-for-playback'] = async () => ({ success: true });

    // ---- comments / danmaku / navigation (web shell) ----
    handlers['get-episode-comments'] = async options => {
        try {
            const { fetchEpisodeComments } = require('../core/native/episode-comments');
            return await fetchEpisodeComments(options);
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    handlers['get-episode-danmaku'] = async options => {
        try {
            const { fetchDanmaku } = require('../core/native/danmaku');
            if (!options || typeof options !== 'object' || Array.isArray(options)) return await fetchDanmaku(null);
            const { seriesId, vid, fresh, limit } = options;
            return await fetchDanmaku({
                seriesId, vid,
                ...(fresh !== undefined ? { fresh } : {}),
                ...(limit !== undefined ? { limit } : {}),
            });
        } catch (error) {
            return { success: false, error: errorText(error) };
        }
    };
    // Renderer-driven navigation: the client App listens for `navigate` SSE events and resolves episodes itself.
    handlers['play-series'] = async payload => {
        const seriesId = String(payload?.seriesId || '');
        if (!seriesId) return { success: false, code: 'SERIES_NOT_FOUND', error: '缺少剧集编号' };
        broadcast('navigate', {
            page: 'player',
            payload: { seriesId, vidIndex: Number(payload?.vidIndex) || 0, resume: payload?.resume === true },
        });
        return { success: true };
    };

    // ---- merge ----
    handlers['get-ffmpeg-status'] = async () => {
        const exists = file => { try { return !!file && require('node:fs').existsSync(file); } catch { return false; } };
        const ffmpeg = exists(media.tools?.ffmpeg) ? media.tools.ffmpeg : '';
        const ffprobe = exists(media.tools?.ffprobe) ? media.tools.ffprobe : '';
        return { success: true, ffmpeg, ffprobe, available: !!ffmpeg && !!ffprobe };
    };
    handlers['merge-series'] = async (seriesId, outputName = '', options = {}) => {
        try {
            if (!queue) return { success: false, error: '下载队列未启用' };
            return await queue.startMerge(seriesId, outputName, options);
        } catch (error) {
            return { success: false, error: errorText(error), ...(error?.code ? { code: error.code } : {}) };
        }
    };
    handlers['merge-series-batch'] = async (items, options = {}) => {
        try {
            if (!queue) return { success: false, error: '下载队列未启用' };
            return await queue.startMergeMany(items, options);
        } catch (error) {
            return { success: false, error: errorText(error), ...(error?.code ? { code: error.code } : {}) };
        }
    };
    handlers['cancel-merge'] = async id => (queue ? queue.cancelMerge(id) : { success: false, error: '下载队列未启用' });
    handlers['get-merge-tasks'] = async () => (queue ? queue.mergeTasks() : []);
    handlers['delete-merge-task'] = async id => (queue ? queue.deleteMergeTask(id) : { success: false, error: '下载队列未启用' });

    // ---- library (derived from the task store: web shell has no separate series registry yet) ----
    handlers['get-series-list'] = async options => (queue ? queue.seriesList(options || {}) : []);
    handlers['remove-series'] = async () => ({ success: true });
    handlers['forget-series'] = async () => ({ success: true });
    handlers['forget-all-series'] = async () => ({ success: true, count: 0 });
    handlers['purge-empty-series'] = async () => ({ success: true, count: 0 });
    handlers['rescan-downloads'] = async () => (queue ? queue.rescanLibrary() : { success: true, count: 0, added: 0, removed: 0, total: 0 });

    // ---- desktop-only shell actions ----
    handlers['open-folder'] = async () => ({ success: false, error: 'Web 版无法打开本机文件夹，请到下载目录查看' });
    handlers['show-in-folder'] = async () => ({ success: false, error: 'Web 版无法打开本机文件夹，请到下载目录查看' });
    handlers['open-external-url'] = async url => {
        try {
            const target = new URL(String(url || ''));
            if (!['http:', 'https:'].includes(target.protocol)) return { success: false, error: '只允许打开 HTTP(S) 链接' };
            return { success: false, error: 'Web 版请在浏览器中直接打开该链接', url: target.href };
        } catch {
            return { success: false, error: '链接无效' };
        }
    };

    // ---- browse (catalog) ----
    handlers['browse-categories'] = async () => BROWSE_CATEGORIES;
    handlers['browse-list'] = async (options = {}) => {
        const source = options?.source || 'hongguo';
        if (source !== 'hongguo') return { success: false, results: [], error: '此来源在 Web 聚合版尚未接入，请先使用红果官方来源' };
        try {
            const module = options?.catalogChannel === 'web' ? catalog : appCatalog;
            return await module.browseList({ ...options }, () => {});
        } catch (error) {
            return { success: false, results: [], error: errorText(error) };
        }
    };

    // ---- red-fruit account: QR / SMS login, cloud history, favorites, likes, reservations, interactions ----
    if (account) {
        // Web shell has no OS keychain: sessions are AES-256-GCM encrypted with DATA_DIR/account.key.
        const accountRoutes = {
            'get-account-status': () => account.status(),
            'open-account-web-login': () => account.openWebLogin(),
            'start-account-login': () => account.startLogin(),
            'poll-account-login': loginId => account.pollLogin(loginId),
            'cancel-account-login': loginId => account.cancelLogin(loginId),
            'get-account-login-regions': () => account.getLoginRegions(),
            'send-account-sms-code': payload => account.sendSmsCode(payload),
            'login-account-sms': payload => account.loginWithSms(payload),
            'verify-account-sms-mfa': () => account.verifySmsMfa(),
            'cancel-account-sms-login': () => account.cancelSmsLogin(),
            'logout-account': () => account.logout(),
            'set-progress-sync': (accountId, enabled) => account.setProgressSync(accountId, enabled),
            'upload-local-history': accountId => account.uploadLocalHistory(accountId),
            'get-account-history': options => account.getHistory(options),
            'delete-account-history': seriesIds => account.deleteHistory(seriesIds),
            'get-account-favorites': () => account.favorites(),
            'get-account-folder-favorites': (folderId, folderName) => account.favoriteFolder(folderId, folderName),
            'set-account-favorite': (seriesId, favorite) => account.setFavorite(seriesId, favorite),
            'move-account-favorite': options => account.moveFavorite(options),
            'create-account-folder': name => account.createFolder(name),
            'rename-account-folder': (folderId, name) => account.renameFolder(folderId, name),
            'delete-account-folders': folderIds => account.deleteFolders(folderIds),
            'get-account-likes': options => account.getLikes(options),
            'set-series-like': options => account.setSeriesLike(options),
            'get-account-reservations': options => account.getReservations(options),
            'set-series-reservation': options => account.setReservation(options),
            'delete-account-reservations': itemIds => account.deleteReservations(itemIds),
            'publish-account-interaction': options => account.publishInteraction(options),
            'like-account-interaction': options => account.likeInteraction(options),
            'delete-account-interaction': options => account.deleteInteraction(options),
            'get-account-message-unread': () => account.getMessageUnread(),
            'get-account-messages': options => account.getMessages(options),
            'get-creator-profile': userId => account.getUserProfile(userId),
            'get-creator-works': (userId, cursor) => account.getUserWorks(userId, cursor),
            'set-follow-creator': options => account.setFollowUser(options),
            'play-account-favorite': seriesId => account.playFavorite(seriesId),
            'play-account-history': seriesId => account.playHistory(seriesId),
        };
        for (const [channel, run] of Object.entries(accountRoutes)) handlers[channel] = async (...args) => run(...args);
    }

    // ---- watch history (local playback store) ----
    const historyTitles = () => {
        const titles = new Map();
        if (queue?.store?.tasks) {
            for (const task of queue.store.tasks) {
                if (task?.seriesId && task?.seriesTitle) titles.set(String(task.seriesId), task.seriesTitle);
            }
        }
        if (queue?.library) {
            for (const entry of queue.library.all()) {
                if (entry.seriesId && (entry.seriesTitle || entry.seriesName)) titles.set(String(entry.seriesId), entry.seriesTitle || entry.seriesName);
            }
        }
        return titles;
    };
    handlers['get-watch-history'] = async () => {
        const titles = historyTitles();
        const results = (history ? history.list() : []).map(record => {
            const sid = String(record.series_id || '');
            const total = Math.max(0, Number(record.knownTotal) || 0);
            const completedEpisode = Number.isInteger(record.completedEpisode) ? record.completedEpisode : 0;
            const sequels = Array.isArray(record.sequels) ? record.sequels : [];
            const seenSequelIds = new Set((record.seenSequelIds || []).map(String));
            const unreadSequelIds = sequels.filter(item => item?.series_id && !seenSequelIds.has(String(item.series_id))).map(item => String(item.series_id));
            return {
                series_id: sid,
                series_title: record.series_title || titles.get(sid) || '',
                cover: record.cover || '',
                total,
                completed: total > 0 && completedEpisode >= total,
                vid_index: record.vid_index,
                currentTime: record.currentTime,
                updatedAt: record.updatedAt,
                unreadEpisodes: Number(record.unreadEpisodes) || 0,
                sequels, unreadSequelIds, similarSeries: [],
                hasUpdates: (Number(record.unreadEpisodes) || 0) > 0 || unreadSequelIds.length > 0,
                family: '', season: 1, isLatestSeason: false, hasHigherSeason: false,
                lastCheckedAt: Number(record.lastCheckedAt) || 0, lastCheckError: record.lastCheckError || '',
                lastEpisodeCheckError: record.lastEpisodeCheckError || '', lastSequelCheckError: record.lastSequelCheckError || '',
            };
        });
        return { success: true, results };
    };
    handlers['remove-watch-history'] = async seriesId => (history ? history.remove(seriesId) : { success: true });
    async function refreshWatchRecord(seriesId) {
        const sid = String(seriesId || '');
        if (!/^\d{1,30}$/.test(sid) || !history) throw new Error('剧集编号无效');
        const detail = await media.series(sid);
        const previous = history.getPosition(sid) || {};
        const total = Math.max(0, Number(detail.total) || detail.episodes?.length || 0);
        const patch = {
            series_title: String(detail.series_title || previous.series_title || ''),
            cover: String(detail.cover || previous.cover || ''),
            knownTotal: total,
            lastCheckedAt: Date.now(),
            lastCheckError: '', lastEpisodeCheckError: '', lastSequelCheckError: '',
        };
        if (previous.knownTotal && total > Number(previous.knownTotal)) {
            patch.unreadEpisodes = (Number(previous.unreadEpisodes) || 0) + (total - Number(previous.knownTotal));
        }
        history.merge(sid, patch);
    }
    handlers['refresh-watch-history'] = async options => {
        const rows = history ? history.list().filter(row => /^\d{1,30}$/.test(String(row.series_id))) : [];
        const scope = String(options?.scope || 'all');
        let targets = rows;
        if (scope === 'latest') targets = rows.slice(0, 20);
        else if (scope === 'unfinished') targets = rows.filter(row => !(Number(row.knownTotal) > 0 && Number(row.completedEpisode || 0) >= Number(row.knownTotal)));
        else if (scope === 'skip-completed-low') targets = rows.filter(row => !(Number(row.knownTotal) > 0 && Number(row.completedEpisode || 0) >= Number(row.knownTotal)));
        const batch = targets.slice(0, 8);
        let checked = 0, failed = 0;
        for (const record of batch) {
            try {
                await refreshWatchRecord(record.series_id);
                checked += 1;
            } catch (error) {
                failed += 1;
                try { history.merge(record.series_id, { lastCheckedAt: Date.now(), lastCheckError: errorText(error) }); } catch {}
            }
            broadcast('watch-history-progress', { done: checked + failed, total: batch.length, seriesId: record.series_id });
        }
        broadcast('watch-history-updated', {});
        return { success: true, checked, failed, remaining: Math.max(0, targets.length - batch.length) };
    };
    handlers['check-watch-history-item'] = async seriesId => {
        try {
            await refreshWatchRecord(seriesId);
            broadcast('watch-history-updated', {});
            return { success: true, checked: true, error: '' };
        } catch (error) {
            const message = errorText(error);
            try { if (history && seriesId) history.merge(String(seriesId), { lastCheckedAt: Date.now(), lastCheckError: message }); } catch {}
            return { success: false, checked: false, error: message };
        }
    };
    handlers['acknowledge-watch-updates'] = async (seriesId, snapshot = {}) => {
        if (!history || !seriesId) return { success: false, error: '缺少观看记录' };
        const patch = { lastCheckedAt: Date.now(), lastCheckError: '' };
        if (snapshot && Number.isFinite(Number(snapshot.total))) {
            patch.unreadEpisodes = 0;
            if (Number(snapshot.total) > 0) patch.knownTotal = Number(snapshot.total);
        }
        const sequelIds = Array.isArray(snapshot?.sequelIds) ? snapshot.sequelIds.map(String) : [];
        if (sequelIds.length) {
            const seen = new Set((history.getPosition(seriesId)?.seenSequelIds || []).map(String));
            for (const id of sequelIds) seen.add(id);
            patch.seenSequelIds = [...seen];
        }
        history.merge(seriesId, patch);
        return { success: true };
    };
    handlers['cleanup-watched-episode'] = async () => ({ success: true, count: 0, freed: 0, skipped: 0 });

    // ---- announcements (stored in DATA_DIR/announcements.json) ----
    const announcementFile = path.join(dataRoot, 'announcements.json');
    let announcementState = { normalEnabled: true, emergencyEnabled: true, dismissed: [], acknowledged: [] };
    try {
        const saved = JSON.parse(fs.readFileSync(announcementFile, 'utf8'));
        if (saved && typeof saved === 'object') {
            announcementState = {
                normalEnabled: saved.normalEnabled !== false,
                emergencyEnabled: saved.emergencyEnabled !== false,
                dismissed: Array.isArray(saved.dismissed) ? saved.dismissed.map(String) : [],
                acknowledged: Array.isArray(saved.acknowledged) ? saved.acknowledged.map(String) : [],
            };
        }
    } catch { /* first run */ }
    const saveAnnouncements = () => {
        try {
            fs.mkdirSync(dataRoot, { recursive: true });
            fs.writeFileSync(announcementFile, JSON.stringify(announcementState), { mode: 0o600 });
        } catch { /* preferences remain in memory */ }
    };
    const announcementPreferences = () => ({
        success: true,
        normalEnabled: announcementState.normalEnabled,
        emergencyEnabled: announcementState.emergencyEnabled,
        dismissed: [...announcementState.dismissed],
        acknowledged: [...announcementState.acknowledged],
    });
    handlers['check-announcements'] = async () => ({ success: true, announcements: [], hasUnread: false });
    handlers['get-current-announcement'] = async () => ({ success: true, announcement: null });
    handlers['get-announcement-preferences'] = async () => announcementPreferences();
    handlers['set-announcement-preferences'] = async patch => {
        if (patch && typeof patch === 'object') {
            if (typeof patch.normalEnabled === 'boolean') announcementState.normalEnabled = patch.normalEnabled;
            if (typeof patch.emergencyEnabled === 'boolean') announcementState.emergencyEnabled = patch.emergencyEnabled;
        }
        saveAnnouncements();
        const preferences = announcementPreferences();
        broadcast('announcement-preferences-changed', preferences);
        return { ...preferences, preferences };
    };
    handlers['acknowledge-announcement'] = async payload => {
        const id = String(payload?.id || '');
        if (id && !announcementState.acknowledged.includes(id)) announcementState.acknowledged.push(id);
        saveAnnouncements();
        return { success: true };
    };
    handlers['dismiss-announcement'] = async payload => {
        const id = String(payload?.id || '');
        if (id && !announcementState.dismissed.includes(id)) announcementState.dismissed.push(id);
        saveAnnouncements();
        return { success: true };
    };

    // ---- app updates (the container image is updated on the NAS, not in-app) ----
    handlers['check-app-update'] = async () => ({ enabled: false, error: 'Web 版请在 NAS 上导入新镜像并重新部署以更新' });
    handlers['open-app-update'] = async () => ({ success: false, error: 'Web 版请在 NAS 上导入新镜像并重新部署以更新' });
    handlers['open-download-page'] = async () => ({ success: false, error: 'Web 版请在 NAS 上导入新镜像并重新部署以更新' });
    handlers['download-app-update'] = async () => ({ success: false, error: 'Web 版不支持应用内下载更新' });
    handlers['cancel-app-update'] = async () => ({ success: true });
    handlers['install-app-update'] = async () => ({ success: false, error: 'Web 版不支持应用内安装更新' });

    // ---- preferences: taste tags / disliked series / shared links / public details ----
    const splitTags = value => {
        const tokens = Array.isArray(value) ? value : String(value ?? '').split(/[,，、\n\r]+/);
        const result = [];
        for (const token of tokens) {
            const text = String(token ?? '').trim().slice(0, 40);
            if (text && !result.includes(text)) result.push(text);
        }
        return result.slice(0, 100);
    };
    handlers['save-taste-preferences'] = async payload => {
        try {
            const preferTags = splitTags(payload?.preferTags);
            const blockTags = splitTags(payload?.blockTags);
            settings.update({ taste_prefer_tags: preferTags, taste_block_tags: blockTags });
            broadcast('playback-settings-changed', { taste_prefer_tags: preferTags, taste_block_tags: blockTags });
            return { success: true, preferTags, blockTags };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['dislike-series'] = async (seriesId, disliked = true) => {
        try {
            const sid = String(seriesId || '');
            if (!sid) return { success: false, error: '缺少剧集编号' };
            const current = Array.isArray(settings.get().disliked_series_ids) ? settings.get().disliked_series_ids.map(String) : [];
            const next = disliked === false ? current.filter(id => id !== sid) : (current.includes(sid) ? current : [...current, sid].slice(-1000));
            settings.update({ disliked_series_ids: next });
            return { success: true, disliked_series_ids: next };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['dismissed-count'] = async () => ({ success: true, count: Array.isArray(settings.get().disliked_series_ids) ? settings.get().disliked_series_ids.length : 0 });
    handlers['restore-dismissed-series'] = async () => {
        try { settings.update({ disliked_series_ids: [] }); return { success: true }; } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['get-public-details'] = async (seriesId, episodeId = '') => {
        try {
            const { fetchPublicDetails } = require('../core/native/public-details');
            return await fetchPublicDetails(String(seriesId || ''), String(episodeId || ''));
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['resolve-share-link'] = async input => {
        try {
            const { resolveShareLink } = require('../core/native/discovery-extras');
            return await resolveShareLink(String(input || ''));
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['generate-share-link'] = async payload => {
        try {
            const { generateShareLink } = require('../core/native/discovery-extras');
            return await generateShareLink(payload || {});
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['find-series-sequels'] = async () => ({ success: true, results: [], atFirstSeason: true, partial: false, error: '' });
    handlers['search-window-show'] = async () => ({ success: false, error: 'Web 版请在浏览器新标签页直接打开来源网站' });

    // ---- media tools / casting / playback compat (browser plays directly) ----
    handlers['detect-hardware-encoders'] = async payload => {
        try {
            const { detectHardwareEncoders } = require('../core/native/hardware-encoder');
            const force = payload?.force === true;
            if (!force) {
                // Cheap path: report the ffmpeg capabilities without probing every GPU encoder.
                return { success: true, platform: process.platform, ffmpegAvailable: !!media.tools?.ffmpeg, compiled: { h264: [], hevc: [] }, available: { h264: [], hevc: [] }, hasLibx264: true, hasLibx265: false, recommendedH264: 'libx264', recommendedHevc: null, encoders: [] };
            }
            const result = await detectHardwareEncoders({ executable: media.tools?.ffmpeg, platform: process.platform, timeoutMs: 6000 });
            return { success: true, ...result };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['discover-cast-devices'] = async () => ({ success: true, devices: [] });
    handlers['start-casting'] = async () => ({ success: false, error: 'Web 版暂不支持投屏到电视，请在电视端直接安装红果/极影视播放' });
    handlers['control-casting'] = async () => ({ success: true, active: false, name: '' });
    handlers['transcode-for-playback'] = async () => ({ success: false, cancelled: true, error: 'Web 版由浏览器直接播放，无需兼容转码' });
    handlers['promote-transcode-for-playback'] = async () => ({ success: true });
    handlers['prepare-group-movie'] = async () => ({ success: false, waiting: false, error: 'Web 版不支持连续音画拼接，已使用分集播放' });
    handlers['release-group-movie'] = async () => ({ success: true });
    handlers['check-compat-cache'] = async () => ({ success: true, ready: false });
    handlers['compat-cache-status'] = async () => ({ success: true, files: 0, bytes: 0 });
    handlers['clear-series-playback-cache'] = async () => ({ success: true });
    handlers['decode-capability'] = async () => ({ success: true, h264: true, hevc: false, hardware: false });

    // ---- text / danmaku export (browser has no export folder; keep channels non-null) ----
    handlers['export-danmaku-only'] = async () => ({ success: false, error: 'Web 版暂不支持导出弹幕/评论文件，请使用桌面版导出' });
    handlers['pause-text-export'] = async () => ({ success: true });
    handlers['resume-text-export'] = async () => ({ success: true });
    handlers['cancel-text-export'] = async () => ({ success: true });
    handlers['open-export-folder'] = async () => ({ success: false, error: 'Web 版无法打开本机文件夹，请到 NAS 的下载目录查看' });
    handlers['open-episode-external'] = async () => ({ success: false, error: 'Web 版无法调用系统播放器，请直接使用网页播放' });

    // ---- screenshots (saved under DOWNLOAD_DIR/screenshots so they show up on the NAS) ----
    handlers['save-video-screenshot'] = async payload => {
        try {
            const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(payload?.dataUrl || ''));
            if (!match) return { success: false, error: '截图数据格式无效' };
            const buffer = Buffer.from(match[2], 'base64');
            if (!buffer.length || buffer.length > 20 * 1024 * 1024) return { success: false, error: '截图大小超出限制' };
            const safeTitle = String(payload?.seriesTitle || '未命名短剧').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 60) || '未命名短剧';
            const episode = String(Number(payload?.vidIndex) || 0).padStart(3, '0');
            const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
            const fileName = `截图_${safeTitle}_第${episode}集_${stamp}.${match[1] === 'jpeg' ? 'jpg' : 'png'}`;
            const directory = path.join(downloadRoot, 'screenshots');
            fs.mkdirSync(directory, { recursive: true });
            const filePath = path.join(directory, fileName);
            fs.writeFileSync(filePath, buffer);
            return { success: true, filePath, fileName };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };

    // ---- NAS / diagnostics / proxy / sqlite / misc desktop-only shims ----
    handlers['download-series-to-nas'] = async () => ({ success: false, error: 'Web 版本身运行在 NAS 上，下载完成后会自动保存到 NAS 的下载目录' });
    handlers['get-proxy-status'] = async () => {
        const current = settings.get();
        return { success: true, enabled: current.proxy_enabled === true, mode: current.proxy_mode || 'system', host: current.proxy_host || '', port: Number(current.proxy_port) || 0, hasPassword: !!current.proxy_password };
    };
    handlers['test-proxy'] = async draft => {
        const value = draft || {};
        const mode = value.proxy_mode || 'system';
        if (mode === 'direct') return { success: true, message: '当前为强制直连模式，无需测试代理', via: '(直连)' };
        if (mode !== 'custom') return { success: true, message: '跟随系统代理：容器默认直连，如需代理请选择手动指定并测试', via: '(直连)' };
        const host = String(value.proxy_host || '').trim();
        const port = Number(value.proxy_port);
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { success: false, error: '请填写有效的代理地址和端口' };
        return await new Promise(resolve => {
            const started = Date.now();
            const socket = net.connect({ host, port });
            let settled = false;
            const finish = (ok, message) => {
                if (settled) return;
                settled = true;
                try { socket.destroy(); } catch {}
                resolve(ok ? { success: true, message, via: `${host}:${port}` } : { success: false, error: message });
            };
            socket.setTimeout(4000, () => finish(false, `连接 ${host}:${port} 超时`));
            socket.once('connect', () => finish(true, `代理端口可连接（${Date.now() - started} ms）`));
            socket.once('error', error => finish(false, `无法连接 ${host}:${port}：${error.code || error.message}`));
        });
    };
    handlers['diagnose-local-play'] = async () => {
        const exists = file => { try { return !!file && fs.existsSync(file); } catch { return false; } };
        const writable = dir => { try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } };
        const toolsOk = exists(media.tools?.ffmpeg) && exists(media.tools?.ffprobe);
        const dataOk = writable(dataRoot);
        const downloadsOk = writable(downloadRoot);
        const checks = [
            { id: 'ffmpeg', name: '媒体工具', detail: toolsOk ? 'ffmpeg / ffprobe 可用' : '未找到 ffmpeg / ffprobe', status: toolsOk ? 'ok' : 'fail', suggestion: toolsOk ? '' : '请使用包含媒体工具的镜像重新部署', action: '' },
            { id: 'data', name: '数据目录', detail: dataOk ? `${dataRoot} 可写` : `${dataRoot} 不可写`, status: dataOk ? 'ok' : 'fail', suggestion: dataOk ? '' : '检查 ./data 挂载以及容器 user: "0:0"', action: '' },
            { id: 'downloads', name: '下载目录', detail: downloadsOk ? `${downloadRoot} 可写` : `${downloadRoot} 不可写`, status: downloadsOk ? 'ok' : 'fail', suggestion: downloadsOk ? '' : '检查 /downloads 挂载路径与权限', action: '' },
            { id: 'player', name: '播放方式', detail: 'Web 版由浏览器直接播放网页片源', status: 'ok', suggestion: '', action: '' },
        ];
        const failed = checks.some(item => item.status === 'fail');
        return { success: true, platform: process.platform, overall: failed ? 'fail' : 'ok', summary: failed ? '存在需要处理的项目，请查看下方说明' : '播放与下载环境检查通过', checks };
    };
    handlers['fix-loopback-proxy'] = async () => ({ success: true, actions: ['Web 版运行在容器内，不需要修复回环代理'] });
    handlers['open-firewall-settings'] = async () => ({ success: true, message: '请在极空间或路由器防火墙中放行 TCP 3003 端口' });
    handlers['relink-downloads'] = async () => ({ success: true, scannedFiles: 0, intact: 0, relinked: 0, missing: 0 });
    handlers['rotate-device-fingerprint'] = async () => {
        try {
            const playbackDevice = require('../core/native/playback-device');
            playbackDevice.resetPlaybackDevice({ rotateProfile: true });
            const profile = playbackDevice.getCurrentDeviceProfile?.() || {};
            return { success: true, profile: { label: String(profile.label || profile.name || '新设备') } };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['hevc-cache-get'] = async () => ({ success: true, cache: null });
    handlers['hevc-cache-set'] = async () => ({ success: true });
    handlers['media-stream-stats'] = async () => ({ success: true, active: 0, bytes: 0 });
    handlers['sqlite-status'] = async () => ({ success: true, driver: 'sqlite', file: path.join(dataRoot, 'tasks.db') });
    handlers['sqlite-pending-list'] = async () => ({ success: true, items: [] });
    handlers['sqlite-pending-enqueue'] = async () => ({ success: true });
    handlers['sqlite-pending-flush'] = async () => ({ success: true, flushed: 0 });

    // ---- custom sources (CRUD / import / export) ----
    const customSource = require('../core/native/custom-source');
    customSource.setStoreProvider(() => ({ getSettings: () => settings.get() }));
    const customSourceImport = require('../core/native/custom-source-import');
    const customList = () => (Array.isArray(settings.get().custom_sources) ? [...settings.get().custom_sources] : []);
    handlers['save-custom-source'] = async source => {
        try {
            const normalized = customSource.validateSource({ name: source?.name, url: source?.url, enabled: source?.enabled !== false });
            const list = customList();
            const index = source?.id ? list.findIndex(item => String(item?.id).toLowerCase() === String(source.id).toLowerCase()) : -1;
            if (index >= 0) {
                list[index] = { ...list[index], ...normalized, id: list[index].id };
            } else {
                if (list.length >= customSourceImport.MAX_CUSTOM_SOURCES) return { success: false, error: '自定义源数量已达上限' };
                list.push({ id: crypto.randomUUID(), ...normalized });
            }
            settings.update({ custom_sources: list });
            return { success: true, sources: list };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['delete-custom-source'] = async id => {
        try {
            const key = String(id || '').toLowerCase();
            const list = customList();
            const next = list.filter(item => String(item?.id).toLowerCase() !== key);
            settings.update({ custom_sources: next });
            return { success: true, removed: list.length - next.length, sources: next };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['test-custom-source'] = async draft => {
        try {
            const result = await customSource.testCustomSource(draft);
            return { success: result?.count !== undefined ? true : !!result?.success, ...result };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['pick-custom-sources-import-file'] = async () => ({ canceled: true });
    handlers['preview-custom-sources-import'] = async text => {
        try {
            const preview = customSourceImport.planCustomSourceImport(String(text || ''), customList());
            return { success: true, preview };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['fetch-custom-sources-import-url'] = async url => {
        try {
            const result = await customSourceImport.fetchCustomSourceListFromUrl(String(url || '').trim(), customList());
            return { success: true, preview: result.preview, fileName: result.sourceLabel || '' };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['import-custom-sources'] = async payload => {
        try {
            const result = customSourceImport.commitCustomSourceImport(customList(), payload?.items || [], { enableImported: payload?.enableImported !== false });
            settings.update({ custom_sources: result.nextSources });
            return { success: true, addedCount: result.addedCount, duplicateCount: result.duplicateCount, invalidCount: result.invalidCount, overflowCount: result.overflowCount };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };
    handlers['export-custom-sources'] = async () => {
        try {
            const list = customList();
            const content = customSourceImport.serializeCustomSourcesForExport(list);
            const directory = path.join(dataRoot, 'exports');
            fs.mkdirSync(directory, { recursive: true });
            const fileName = 'hongguo-custom-sources.json';
            fs.writeFileSync(path.join(directory, fileName), content, { mode: 0o600 });
            return { success: true, count: list.length, fileName };
        } catch (error) { return { success: false, error: errorText(error) }; }
    };

    return handlers;
}

module.exports = { createHandlers, BROWSE_CATEGORIES };
