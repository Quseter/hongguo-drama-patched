// Headless settings store for the unified project: same keys as the desktop shell, JSON file under DATA_DIR.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_USER_SOURCE_ORDER, DEFAULT_USER_DISABLED_SOURCES } = require('../core/native/source-order');

const EDITABLE_KEYS = [
    'name_format', 'max_concurrent', 'max_concurrent_transcode', 'max_queue_tasks', 'ui_zoom', 'download_quality', 'download_codec',
    'download_encoder', 'download_allow_lower_quality', 'download_metadata', 'custom_sources', 'playback_source_order',
    'playback_disabled_sources', 'auto_delete_watched', 'compat_mode', 'background_compat_transcode', 'lights_off_mode',
    'tray_enabled', 'mouse_passthrough_key', 'auto_next_season', 'taste_prefer_tags', 'taste_block_tags',
    'disliked_series_ids', 'fast_conversion', 'cache_next_episode', 'picture_in_picture_mode', 'app_updates_enabled',
    'watch_updates_enabled', 'watch_sequels_enabled', 'watch_notifications_enabled', 'search_app_enabled',
    'search_app_enabled', 'builtin_sources', 'pure_watch_mode', 'export_text', 'stealth_wake_region', 'proxy_enabled',
    'proxy_mode', 'proxy_host', 'proxy_port', 'proxy_username', 'proxy_password',
];

function createSettings({ dataRoot, downloadRoot }) {
    const file = path.join(dataRoot, 'settings.json');
    const defaults = {
        root: downloadRoot,
        name_format: '剧名 集数',
        max_concurrent: 3,
        max_concurrent_transcode: 1,
        max_queue_tasks: 10000,
        ui_zoom: 1,
        download_quality: 'auto',
        download_codec: 'h264',
        download_encoder: 'auto',
        download_allow_lower_quality: true,
        download_metadata: false,
        custom_sources: [],
        playback_source_order: [...DEFAULT_USER_SOURCE_ORDER],
        playback_disabled_sources: [...DEFAULT_USER_DISABLED_SOURCES],
        auto_delete_watched: false,
        compat_mode: true,
        background_compat_transcode: false,
        lights_off_mode: false,
        tray_enabled: false,
        mouse_passthrough_key: 'CommandOrControl+Shift+T',
        auto_next_season: true,
        taste_prefer_tags: [],
        taste_block_tags: [],
        disliked_series_ids: [],
        fast_conversion: false,
        cache_next_episode: true,
        picture_in_picture_mode: 'custom',
        app_updates_enabled: false,
        watch_updates_enabled: true,
        watch_sequels_enabled: true,
        watch_notifications_enabled: false,
        search_app_enabled: false,
        proxy_enabled: false,
        proxy_mode: 'system',
        proxy_host: '127.0.0.1',
        proxy_port: 7890,
        proxy_username: '',
        proxy_password: '',
    };
    let cache = null;

    function load() {
        if (cache) return cache;
        let saved = {};
        try {
            if (fs.existsSync(file)) {
                const stat = fs.statSync(file);
                if (stat.isFile() && stat.size <= 1024 * 1024) saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
            }
        } catch {
            saved = {};
        }
        cache = { ...defaults, ...(typeof saved === 'object' && saved ? saved : {}) };
        return cache;
    }

    function save(filePath, value) {
        const temporary = `${filePath}.tmp-${process.pid}`;
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, filePath);
    }

    function get() {
        return { ...load() };
    }

    function update(incoming) {
        const current = load();
        const merged = { ...current };
        if (incoming && typeof incoming === 'object') {
            for (const key of EDITABLE_KEYS) {
                if (key === 'proxy_password') continue;
                if (Object.prototype.hasOwnProperty.call(incoming, key)) merged[key] = incoming[key];
            }
            if (typeof incoming.proxy_password === 'string' && incoming.proxy_password) merged.proxy_password = incoming.proxy_password;
        }
        fs.mkdirSync(dataRoot, { recursive: true });
        save(file, merged);
        cache = merged;
        return { ...merged };
    }

    // Same shape the desktop renderer expects: never leak the proxy password, expose a boolean flag.
    function forRenderer(settings = load()) {
        const copy = { ...settings };
        copy.proxy_password_set = copy.proxy_password_set === true || !!copy.proxy_password;
        delete copy.proxy_password;
        return copy;
    }

    return { get, update, forRenderer, file };
}

module.exports = { createSettings };
