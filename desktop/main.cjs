// Hongguo Full desktop shell (Electron main process).
// One core, two shells: the desktop app boots the exact same server/ + core/native/ + dist-react/
// used by the browser and Docker deployments, then points a hardened BrowserWindow at it.
// Nothing here touches the upstream IPC contract: the renderer talks to the local HTTP server
// through web-bridge.js exactly like it does in a browser.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const APP_TITLE = '红果短剧 · 统一版';
const TOKEN_RE = /^[a-f0-9]{64}$/;
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'clipboard-write']);

/** Persistent local API token (64 hex chars) stored next to the desktop data dir. */
function ensureToken(userDataDir) {
    const file = path.join(userDataDir, 'desktop-token');
    try {
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (TOKEN_RE.test(existing)) return existing;
    } catch { /* first launch or unreadable: mint a new one */ }
    const token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
    return token;
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

/**
 * Locate bundled ffmpeg/ffprobe/librempeg.
 * Packaged: electron-builder copies them to <resources>/bin (extraResources).
 * Dev: build/ffmpeg/<platform>-<arch> or build/ffmpeg (same layout as hongguo-drama).
 */
function resolveMediaBin({ isPackaged, resourcesPath, appRoot, platform, arch }) {
    const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const candidates = isPackaged
        ? [path.join(resourcesPath || '', 'bin')]
        : [
            path.join(appRoot, 'build', 'ffmpeg', `${platform}-${arch}`),
            path.join(appRoot, 'build', 'ffmpeg'),
        ];
    for (const dir of candidates) {
        if (dir && fs.existsSync(path.join(dir, exe))) return dir;
    }
    return null;
}

function mediaEnv(binDir, platform) {
    if (!binDir) return {};
    const suffix = platform === 'win32' ? '.exe' : '';
    return {
        FFMPEG_PATH: path.join(binDir, `ffmpeg${suffix}`),
        FFPROBE_PATH: path.join(binDir, `ffprobe${suffix}`),
        LIBREMPEG_PATH: path.join(binDir, `librempeg${suffix}`),
    };
}

function resolveDownloadRoot(app, env) {
    if (env.HONGGUO_DOWNLOAD_DIR) return env.HONGGUO_DOWNLOAD_DIR;
    try { return path.join(app.getPath('downloads'), 'HongguoFull'); } catch { return path.join(app.getPath('userData'), 'downloads'); }
}

function restoreWindowState(userDataDir) {
    try {
        const state = JSON.parse(fs.readFileSync(path.join(userDataDir, 'window-state.json'), 'utf8'));
        if ([state.width, state.height].every(v => Number.isInteger(v) && v >= 800 && v <= 10000)) return state;
    } catch { /* default size */ }
    return null;
}

function saveWindowState(userDataDir, bounds) {
    try {
        if (bounds && bounds.width > 0 && bounds.height > 0) {
            fs.writeFileSync(path.join(userDataDir, 'window-state.json'), JSON.stringify(bounds));
        }
    } catch { /* state is best-effort */ }
}

/**
 * Boot the embedded server and show the window.
 * `electron` is injected so tests can drive the whole lifecycle with fakes.
 */
async function launch({ electron, appRoot = path.join(__dirname, '..'), createApp = null, platform = process.platform, arch = process.arch }) {
    const { app, BrowserWindow, shell, Menu, session } = electron;
    if (typeof app.requestSingleInstanceLock === 'function' && !app.requestSingleInstanceLock()) {
        app.quit();
        return null;
    }

    await app.whenReady();

    const userData = app.getPath('userData');
    const binDir = resolveMediaBin({ isPackaged: Boolean(app.isPackaged), resourcesPath: process.resourcesPath, appRoot, platform, arch });
    // server/media.cjs snapshots these at require time, so export before loading the server.
    for (const [key, value] of Object.entries(mediaEnv(binDir, platform))) {
        if (!process.env[key]) process.env[key] = value;
    }

    const dataRoot = process.env.DATA_DIR || path.join(userData, 'data');
    const downloadRoot = resolveDownloadRoot(app, process.env);
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(downloadRoot, { recursive: true });

    const envToken = process.env.HONGGUO_TOKEN;
    const token = typeof envToken === 'string' && envToken.length >= 32 && envToken.length <= 256 && !/\s/.test(envToken)
        ? envToken
        : ensureToken(userData);

    const boot = createApp || require('../server/index.cjs').createApp;
    const serverApp = boot({
        token, dataRoot, downloadRoot, role: 'all', autoStart: true,
        webRoot: path.join(appRoot, 'dist-react'),
        nfoService: require('../server/artifacts.cjs').createArtifactsService(),
    });
    const port = await getFreePort();
    await new Promise((resolve, reject) => {
        const onError = error => reject(error);
        serverApp.server.once('error', onError);
        serverApp.server.listen(port, '127.0.0.1', () => {
            serverApp.server.removeListener('error', onError);
            resolve();
        });
    });

    const origin = `http://127.0.0.1:${port}`;
    const url = `${origin}/?token=${token}`;

    try { Menu?.setApplicationMenu?.(null); } catch { /* menu is optional */ }
    try {
        session?.defaultSession?.setPermissionRequestHandler?.((_contents, permission, callback) => {
            callback(ALLOWED_PERMISSIONS.has(permission));
        });
    } catch { /* permission handler is optional */ }

    const saved = restoreWindowState(userData);
    const win = new BrowserWindow({
        width: saved?.width || 1360,
        height: saved?.height || 860,
        ...(Number.isInteger(saved?.x) && Number.isInteger(saved?.y) ? { x: saved.x, y: saved.y } : {}),
        minWidth: 1024,
        minHeight: 700,
        title: APP_TITLE,
        backgroundColor: '#0f1115',
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            spellcheck: false,
        },
    });

    // Popups (official login pages, share links) open in the system browser; in-page navigation stays local.
    win.webContents.setWindowOpenHandler(({ url: target }) => {
        try {
            const parsed = new URL(target);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') shell?.openExternal?.(target)?.catch?.(() => {});
        } catch { /* ignore malformed targets */ }
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, target) => {
        let sameOrigin = false;
        try { sameOrigin = new URL(target).origin === origin; } catch { /* malformed */ }
        if (!sameOrigin) event.preventDefault();
    });

    let activeWindow = win;
    win.once('ready-to-show', () => { try { win.show(); } catch { /* already closed */ } });
    win.on('close', () => { try { saveWindowState(userData, win.getBounds?.()); } catch { /* best-effort */ } });
    win.on('closed', () => { activeWindow = null; });

    if (typeof app.on === 'function') {
        app.on('second-instance', () => {
            if (!activeWindow) return;
            try {
                if (activeWindow.isMinimized?.()) activeWindow.restore?.();
                activeWindow.show?.();
                activeWindow.focus?.();
            } catch { /* window gone */ }
        });
        app.on('window-all-closed', () => { app.quit(); });
    }

    await win.loadURL(url);

    let closed = false;
    async function closeServer() {
        if (closed) return;
        closed = true;
        try { await serverApp.close(); } catch { /* best-effort shutdown */ }
    }
    if (typeof app.on === 'function') {
        app.on('before-quit', event => {
            if (closed) return;
            event?.preventDefault?.();
            closeServer().finally(() => { try { app.quit(); } catch { /* already quitting */ } });
        });
    }

    return {
        app: serverApp,
        window: win,
        origin,
        url,
        token,
        port,
        dataRoot,
        downloadRoot,
        mediaBin: binDir,
        close: async () => { await closeServer(); },
    };
}

function bootstrap() {
    let electron;
    try { electron = require('electron'); } catch { electron = null; }
    if (!electron || typeof electron === 'string' || !electron.app || !electron.BrowserWindow) {
        console.error('desktop/main.cjs 需要在 Electron 中运行：请使用 `npm run desktop`（或 electron .）。');
        process.exitCode = 1;
        return;
    }
    // Chromium treats the host as a desktop app: keep the taskbar identity stable on Windows.
    try { electron.app.setAppUserModelId?.('io.github.hongguo.full'); } catch { /* optional */ }
    launch({ electron }).then(result => {
        if (result) console.log(`Hongguo Full desktop shell: ${result.origin} (data: ${result.dataRoot})`);
    }).catch(error => {
        console.error(`Hongguo Full desktop shell failed: ${error?.stack || error}`);
        try { electron.dialog?.showErrorBox?.(APP_TITLE, String(error?.message || error)); } catch { /* no dialog */ }
        electron.app.quit();
        process.exitCode = 1;
    });
}

// Electron boots the entry script without setting require.main on every version; in tests the
// module is required (module.parent set) and must not auto-start.
if (require.main === module || !module.parent) bootstrap();

module.exports = { launch, ensureToken, getFreePort, resolveMediaBin, mediaEnv, resolveDownloadRoot };
