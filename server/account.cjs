// Red-fruit account service for the web shell.
// Mirrors desktop account-controller.js without Electron: the session store is encrypted with
// AES-256-GCM using a key kept beside the data (DATA_DIR/account.key), QR/SMS login run through
// the pure-Node protocol layer in core/native/account-session.js, and progress is pushed to the
// renderer as `account-progress` / `account-updated` SSE events.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createAccountService, safeMessage } = require('../core/native/account-session');

const KEY_FILE = 'account.key';
const SESSION_FILE = 'account-session.bin';
const NAVIGATE_UNSUPPORTED = 'Web 版不支持内嵌官网登录窗口，请点击「获取登录二维码」扫码登录，或使用手机号验证码登录';

/**
 * Electron's safeStorage stand-in: a 32-byte key generated once per data dir (0600) and
 * AES-256-GCM payloads (`HG1` || 12-byte iv || 16-byte tag || ciphertext).
 */
function createServerSafeStorage({ dataRoot }) {
    let cached = null;
    function loadKey() {
        if (cached) return cached;
        const dir = path.resolve(dataRoot);
        const file = path.join(dir, KEY_FILE);
        fs.mkdirSync(dir, { recursive: true });
        try {
            const fd = fs.openSync(file, 'wx', 0o600);
            try {
                const key = crypto.randomBytes(32);
                fs.writeFileSync(fd, key);
                cached = key;
            } finally {
                fs.closeSync(fd);
            }
            try { fs.chmodSync(file, 0o600); } catch { /* best effort on platforms without POSIX modes */ }
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const key = fs.readFileSync(file);
            if (key.length !== 32) throw new Error('账号会话密钥文件无效，请删除 account.key 后重新登录');
            cached = key;
        }
        return cached;
    }
    return {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'server-aes-256-gcm',
        encryptString(value) {
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
            const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
            return Buffer.concat([Buffer.from('HG1'), iv, cipher.getAuthTag(), body]);
        },
        decryptString(buffer) {
            const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
            if (data.length < 31 || data.subarray(0, 3).toString() !== 'HG1') throw new Error('账号会话文件格式无效，请重新登录');
            const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), data.subarray(3, 15));
            decipher.setAuthTag(data.subarray(15, 31));
            return Buffer.concat([decipher.update(data.subarray(31)), decipher.final()]).toString('utf8');
        },
    };
}

function createAccount({
    dataRoot, broadcast = () => {}, history = null, seriesDetail = null,
    safeStorage = null, webRequest, passportRequest, accountRequest, identityRequest, now,
}) {
    const storage = safeStorage || createServerSafeStorage({ dataRoot });
    let service = null;

    function getService() {
        if (!service) {
            service = createAccountService({
                filePath: path.join(dataRoot, SESSION_FILE),
                safeStorage: storage,
                ...(webRequest ? { webRequest } : {}),
                ...(passportRequest ? { passportRequest } : {}),
                ...(accountRequest ? { accountRequest } : {}),
                ...(identityRequest ? { identityRequest } : {}),
                ...(now ? { now } : {}),
                onProgress: progress => broadcast('account-progress', progress),
                onAccountExpired: () => broadcast('account-updated', { signedIn: false }),
            });
        }
        return service;
    }

    async function action(run) {
        try {
            return await run(getService());
        } catch (error) {
            const message = safeMessage(error);
            console.warn('[Account]', message);
            return { success: false, error: message };
        }
    }

    function navigateToPlayer(payload) {
        broadcast('navigate', {
            page: 'player',
            payload: {
                seriesId: payload?.seriesId ? String(payload.seriesId) : '',
                vidIndex: Number(payload?.vidIndex) || 0,
                resume: payload?.resume === true,
            },
        });
        return { success: true };
    }

    function requireSeriesDetail() {
        if (typeof seriesDetail !== 'function') throw new Error('剧集解析服务未启用');
        return seriesDetail;
    }

    return {
        openWebLogin() {
            return { success: false, error: NAVIGATE_UNSUPPORTED };
        },
        status() {
            return action(current => current.status());
        },
        startLogin() {
            getService().cancelLogin();
            return action(current => current.startLogin());
        },
        async pollLogin(loginId) {
            const result = await action(current => current.pollLogin(String(loginId || '')));
            if (result?.status === 'signed-in') broadcast('account-updated', { signedIn: true });
            return result;
        },
        cancelLogin(loginId) {
            return action(async current => {
                const result = await current.cancelLogin(String(loginId || ''));
                return result;
            });
        },
        getLoginRegions() {
            return action(current => current.getLoginRegions());
        },
        sendSmsCode(payload = {}) {
            const regionCode = String(payload?.regionCode || '86');
            const phone = String(payload?.phone || '');
            return action(current => current.sendSmsCode({ regionCode, phone }));
        },
        async loginWithSms(payload = {}) {
            const regionCode = String(payload?.regionCode || '86');
            const phone = String(payload?.phone || '');
            const code = String(payload?.code || '');
            const result = await action(current => current.loginWithSms({ regionCode, phone, code }));
            if (result?.status === 'signed-in') broadcast('account-updated', { signedIn: true });
            return result;
        },
        async verifySmsMfa() {
            const result = await action(current => current.verifySmsMfa());
            if (result?.status === 'signed-in') broadcast('account-updated', { signedIn: true });
            return result;
        },
        cancelSmsLogin() {
            return action(current => current.cancelSmsLogin());
        },
        async logout() {
            const result = await action(current => current.logout());
            if (result?.success) broadcast('account-updated', { signedIn: false });
            return result;
        },
        setProgressSync(accountId, enabled) {
            return action(async current => {
                await current.ensureRestored?.();
                return current.setProgressSync(accountId, enabled);
            });
        },
        uploadLocalHistory(accountId) {
            return action(async current => {
                await current.ensureRestored?.();
                const status = await current.status();
                if (!status?.signedIn) return current.uploadLocalHistory(String(accountId || ''), []);
                const rows = history ? history.list() : [];
                const items = [];
                for (const row of rows) {
                    const sid = String(row.series_id || '');
                    if (!/^\d{6,30}$/.test(sid) || typeof seriesDetail !== 'function') continue;
                    let detail;
                    try { detail = await seriesDetail(sid); } catch { continue; }
                    const episode = (detail?.episodes || []).find(ep => Number(ep.vid_index) === Number(row.vid_index));
                    const vid = String(episode?.vid || '');
                    if (!/^\d{1,30}$/.test(vid)) continue;
                    items.push({
                        series_id: sid,
                        series_title: row.series_title || detail?.series_title || `剧集 ${sid}`,
                        item_id: vid,
                        vid_index: Number(row.vid_index),
                        currentTime: Number(row.currentTime) || 0,
                        duration: Number(episode?.duration) || 0,
                        total: Number(row.total) || Number(detail?.total) || (detail?.episodes?.length ?? 0) || Number(row.vid_index),
                        updatedAt: Number(row.updatedAt) || 0,
                    });
                }
                return current.uploadLocalHistory(String(accountId || ''), items);
            });
        },
        async reportProgress(session, seriesId, index, seconds, duration) {
            if (!session || typeof seriesDetail !== 'function') return;
            const current = getService();
            // Skip the episode lookup unless this session id is the account's active sync session.
            const status = await current.status();
            if (!status?.success || !status.signedIn || status.progress?.syncId !== session) return;
            const detail = await seriesDetail(String(seriesId));
            return current.reportProgress(session, detail, Number(index), Number(seconds), Number(duration));
        },
        getHistory(options) {
            return action(current => current.history({ refresh: options?.refresh === true }));
        },
        deleteHistory(seriesIds) {
            return action(current => current.deleteHistory(seriesIds));
        },
        favorites() {
            return action(current => current.favorites());
        },
        favoriteFolder(folderId, folderName) {
            return action(current => current.favoriteFolder(String(folderId || ''), String(folderName || '')));
        },
        setFavorite(seriesId, favorite) {
            return action(current => current.setFavorite(String(seriesId || ''), favorite !== false));
        },
        moveFavorite(options) {
            return action(current => current.moveFavorite(options && typeof options === 'object' ? options : {}));
        },
        createFolder(name) {
            return action(current => current.createFolder(name));
        },
        renameFolder(folderId, name) {
            return action(current => current.renameFolder(folderId, name));
        },
        deleteFolders(folderIds) {
            return action(current => current.deleteFolders(folderIds));
        },
        getLikes(options) {
            return action(current => current.getLikes(options && typeof options === 'object' ? options : {}));
        },
        setSeriesLike(options) {
            return action(current => current.setSeriesLike(options && typeof options === 'object' ? options : {}));
        },
        getReservations(options) {
            return action(current => current.getReservations(options && typeof options === 'object' ? options : {}));
        },
        setReservation(options) {
            return action(current => current.setReservation(options && typeof options === 'object' ? options : {}));
        },
        deleteReservations(itemIds) {
            return action(current => current.deleteReservations(itemIds));
        },
        publishInteraction(options) {
            return action(current => current.publishInteraction(options && typeof options === 'object' ? options : {}));
        },
        likeInteraction(options) {
            return action(current => current.likeInteraction(options && typeof options === 'object' ? options : {}));
        },
        deleteInteraction(options) {
            return action(current => current.deleteInteraction(options && typeof options === 'object' ? options : {}));
        },
        getMessageUnread() {
            return action(current => current.getMessageUnread());
        },
        getMessages(options) {
            return action(current => current.getMessages(options && typeof options === 'object' ? options : {}));
        },
        getUserProfile(userId) {
            return action(current => current.getUserProfile(userId));
        },
        getUserWorks(userId, cursor) {
            return action(current => current.getUserWorks(userId, cursor));
        },
        setFollowUser(options) {
            return action(current => current.setFollowUser(options && typeof options === 'object' ? options : {}));
        },
        async playFavorite(seriesId) {
            try {
                const sid = String(seriesId || '');
                if (!/^\d{1,30}$/.test(sid)) return { success: false, error: '官方收藏剧号无效' };
                const detail = await requireSeriesDetail()(sid);
                if (!detail || !(detail.episodes || []).length) return { success: false, error: '暂时无法读取这部剧的分集' };
                return navigateToPlayer({ seriesId: sid, vidIndex: 1 });
            } catch (error) {
                return { success: false, error: safeMessage(error, '打开官方收藏失败') };
            }
        },
        async playHistory(seriesId) {
            try {
                const sid = String(seriesId || '');
                if (!/^\d{1,30}$/.test(sid)) return { success: false, error: 'APP 观看记录编号无效' };
                const current = getService();
                let row = current.row(sid);
                if (!row) {
                    const refreshed = await current.refreshHistory();
                    if (!refreshed?.success) return refreshed;
                    row = current.row(sid);
                }
                if (!row) return { success: false, error: 'APP 观看记录已变化，请刷新后重试' };
                const detail = await requireSeriesDetail()(sid);
                const episodes = detail?.episodes || [];
                if (!episodes.length) return { success: false, error: '暂时无法读取这部剧的分集' };
                const episode = episodes.find(item => String(item.vid) === String(row.episode_id))
                    || (row.vid_index > 0 ? episodes.find(item => Number(item.vid_index) === row.vid_index) : null);
                if (!episode) return { success: false, error: 'APP 进度对应的分集已变化，请先在 APP 中重新打开这部剧' };
                if (episode.locked) return { success: false, error: 'APP 进度对应的分集暂不可播放' };
                if (history) {
                    history.save(sid, Number(episode.vid_index), Math.max(0, Number(row.currentTime) || 0), {
                        seriesTitle: row.series_title || detail?.series_title || '',
                    });
                }
                return navigateToPlayer({ seriesId: sid, vidIndex: episode.vid_index, resume: true });
            } catch (error) {
                return { success: false, error: safeMessage(error, '打开 APP 观看记录失败') };
            }
        },
        row(seriesId) {
            return service ? service.row(String(seriesId)) : null;
        },
    };
}

module.exports = { createAccount, createServerSafeStorage, NAVIGATE_UNSUPPORTED };
