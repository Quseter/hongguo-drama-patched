// Web-shell playback positions: a small JSON store keyed by series id (DATA_DIR/playback.json).
// Keeps the fields the player reads back (`vid_index`, `currentTime`) and the watch-history view.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function createHistory({ dataRoot }) {
    const file = path.join(dataRoot, 'playback.json');
    let cache = null;

    function load() {
        if (cache) return cache;
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            cache = parsed && parsed.version === 1 && parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items)
                ? { version: 1, items: { ...parsed.items } }
                : { version: 1, items: {} };
        } catch {
            cache = { version: 1, items: {} };
        }
        return cache;
    }

    function persist() {
        fs.mkdirSync(dataRoot, { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(load()), { mode: 0o600 });
        fs.renameSync(temporary, file);
    }

    function getPosition(seriesId) {
        const sid = String(seriesId || '');
        if (!sid) return null;
        const record = load().items[sid];
        return record ? { ...record } : null;
    }

    function save(seriesId, vidIndex, currentTime, metadata = {}) {
        // syncOnly writes come from the cloud-progress path; the desktop only forwards them to the account API.
        if (metadata?.syncOnly === true) return { success: true };
        const sid = String(seriesId || '');
        const index = Number(vidIndex);
        const time = Number(currentTime);
        if (!sid || !Number.isInteger(index) || index < 1 || !Number.isFinite(time) || time < 0) {
            return { success: false, error: '无效的播放进度' };
        }
        const items = load().items;
        const previous = items[sid] || {};
        const duration = Number(metadata?.duration);
        const ended = metadata?.ended === true && Number.isFinite(duration) && duration > 0
            && time >= duration - Math.min(1, duration * 0.01) && time <= duration + 1;
        const title = typeof metadata?.seriesTitle === 'string' ? metadata.seriesTitle.replace(/[\r\n\t]/g, ' ').trim().slice(0, 200) : '';
        items[sid] = {
            ...previous,
            series_id: sid,
            vid_index: index,
            currentTime: time,
            updatedAt: Date.now(),
            watched: true,
            ...(title ? { series_title: title } : {}),
            ...(ended ? { completedEpisode: Math.max(Number.isInteger(previous.completedEpisode) ? previous.completedEpisode : 0, index) } : {}),
        };
        persist();
        return { success: true };
    }

    function remove(seriesId) {
        const sid = String(seriesId || '');
        const items = load().items;
        if (!sid || !items[sid]) return { success: true };
        delete items[sid];
        persist();
        return { success: true };
    }

    function merge(seriesId, patch = {}) {
        const sid = String(seriesId || '');
        if (!sid || !patch || typeof patch !== 'object') return null;
        const items = load().items;
        const previous = items[sid] || { series_id: sid };
        items[sid] = { ...previous, ...patch, series_id: sid, updatedAt: patch.updatedAt || Date.now() };
        persist();
        return { ...items[sid] };
    }

    function progressMap() {
        const result = {};
        for (const [sid, record] of Object.entries(load().items)) result[sid] = { ...record };
        return result;
    }

    function list() {
        return Object.values(load().items).map(record => ({ ...record })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    function clear() {
        cache = { version: 1, items: {} };
        persist();
        return { success: true };
    }

    return { getPosition, save, remove, merge, progressMap, list, clear, file };
}

module.exports = { createHistory };
