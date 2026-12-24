// Desktop shell tests: drive desktop/main.cjs with a fake Electron so the real embedded server,
// token handling and security wiring are exercised without launching Chromium.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, ensureToken, resolveMediaBin } = require('./main.cjs');

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-desktop-'));
}

function removeDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold sqlite handles briefly */ }
}

function fakeElectron({ userData, downloads, packaged = false, lock = true }) {
    const events = {};
    const opened = [];
    const instances = [];
    let permissionHandler = null;
    let loadedUrl = null;
    let shown = false;
    let quitCount = 0;

    class FakeWindow {
        constructor(options) {
            this.options = options;
            this.handlers = {};
            this.webContents = {
                handlers: {},
                setWindowOpenHandler: fn => { this.webContents.windowOpenHandler = fn; },
                on: (name, fn) => { this.webContents.handlers[name] = fn; },
            };
            instances.push(this);
        }
        once(name, fn) { this.handlers[`once:${name}`] = fn; }
        on(name, fn) { this.handlers[name] = fn; }
        async loadURL(url) {
            loadedUrl = url;
            this.handlers['once:ready-to-show']?.();
        }
        show() { shown = true; }
        focus() { this.focused = true; }
        isMinimized() { return false; }
        getBounds() { return { x: 10, y: 20, width: 1280, height: 800 }; }
        close() { this.handlers.close?.(); this.handlers.closed?.(); }
    }

    const app = {
        isPackaged: packaged,
        requestSingleInstanceLock: () => lock,
        whenReady: () => Promise.resolve(),
        getPath: name => (name === 'userData' ? userData : name === 'downloads' ? downloads : userData),
        setAppUserModelId() {},
        on: (name, fn) => { events[name] = fn; },
        quit: () => { quitCount += 1; },
    };

    const electron = {
        app,
        BrowserWindow: FakeWindow,
        shell: { openExternal: target => { opened.push(target); return Promise.resolve(); } },
        Menu: { setApplicationMenu() {} },
        session: { defaultSession: { setPermissionRequestHandler: fn => { permissionHandler = fn; } } },
    };

    return {
        electron, events, opened, instances,
        get loadedUrl() { return loadedUrl; },
        get shown() { return shown; },
        get quitCount() { return quitCount; },
        requestPermission: permission => new Promise(resolve => permissionHandler(null, permission, resolve)),
    };
}

test('ensureToken: persists a 64-hex token and replaces corrupt contents', t => {
    const dir = tempDir();
    t.after(() => removeDir(dir));

    const first = ensureToken(dir);
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(ensureToken(dir), first, 'second call reuses the stored token');

    fs.writeFileSync(path.join(dir, 'desktop-token'), 'not-a-token');
    const second = ensureToken(dir);
    assert.match(second, /^[a-f0-9]{64}$/);
    assert.notEqual(second, first);
});

test('resolveMediaBin: packaged resources/bin, dev build/ffmpeg/<platform>-<arch>, or null', t => {
    const root = tempDir();
    t.after(() => removeDir(root));

    assert.equal(resolveMediaBin({ isPackaged: true, resourcesPath: root, appRoot: root, platform: 'win32', arch: 'x64' }), null);
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'ffmpeg.exe'), 'stub');
    assert.equal(resolveMediaBin({ isPackaged: true, resourcesPath: root, appRoot: root, platform: 'win32', arch: 'x64' }), path.join(root, 'bin'));
    assert.equal(resolveMediaBin({ isPackaged: true, resourcesPath: root, appRoot: root, platform: 'linux', arch: 'x64' }), null, 'linux expects an extensionless ffmpeg');

    const appRoot = path.join(root, 'app');
    const devBin = path.join(appRoot, 'build', 'ffmpeg', 'linux-x64');
    fs.mkdirSync(devBin, { recursive: true });
    fs.writeFileSync(path.join(devBin, 'ffmpeg'), 'stub');
    assert.equal(resolveMediaBin({ isPackaged: false, resourcesPath: root, appRoot, platform: 'linux', arch: 'x64' }), devBin);
});

test('launch: boots the real server, loads the tokenised URL, locks down navigation and shuts down cleanly', async t => {
    const userData = tempDir();
    const downloads = tempDir();
    const saved = { DATA_DIR: process.env.DATA_DIR, HONGGUO_DOWNLOAD_DIR: process.env.HONGGUO_DOWNLOAD_DIR, HONGGUO_TOKEN: process.env.HONGGUO_TOKEN, FFMPEG_PATH: process.env.FFMPEG_PATH };
    process.env.DATA_DIR = path.join(userData, 'data');
    process.env.HONGGUO_DOWNLOAD_DIR = downloads;
    delete process.env.HONGGUO_TOKEN;
    delete process.env.FFMPEG_PATH;

    const fake = fakeElectron({ userData, downloads });
    let result;
    t.after(async () => {
        if (result) await result.close();
        removeDir(userData);
        removeDir(downloads);
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    result = await launch({ electron: fake.electron, appRoot: path.join(__dirname, '..'), platform: 'win32', arch: 'x64' });
    assert.ok(result, 'launch returns the running shell');

    // URL + token contract: BrowserWindow loads the local origin with the persisted desktop token.
    assert.equal(fake.instances.length, 1);
    assert.equal(result.origin, `http://127.0.0.1:${result.port}`);
    assert.equal(fake.loadedUrl, `${result.origin}/?token=${result.token}`);
    assert.equal(result.token, ensureToken(userData));
    assert.equal(fake.shown, true);
    assert.equal(result.dataRoot, path.join(userData, 'data'));
    assert.ok(fs.existsSync(result.dataRoot), 'data dir was created');
    assert.equal(fake.instances[0].options.webPreferences.nodeIntegration, false);
    assert.equal(fake.instances[0].options.webPreferences.contextIsolation, true);
    assert.equal(fake.instances[0].options.webPreferences.sandbox, true);

    // Embedded server answers on the same origin.
    const health = await (await fetch(`${result.origin}/health`)).json();
    assert.deepEqual({ status: health.status, role: health.role }, { status: 'ok', role: 'all' });
    const page = await (await fetch(`${result.origin}/`)).text();
    assert.match(page, /<div id="root">|<script/);

    const rpc = await (await fetch(`${result.origin}/api/rpc/get-app-info`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${result.token}` },
        body: JSON.stringify({ args: [] }),
    })).json();
    assert.equal(rpc.success, true);
    assert.equal(rpc.handled, true);
    assert.equal(rpc.result.platform, 'web', 'desktop shell reuses the web bridge contract');
    assert.equal(rpc.result.dataDir, result.dataRoot);

    // Popups go to the system browser and are denied inside Electron.
    const target = fake.instances[0].webContents;
    assert.deepEqual(target.windowOpenHandler({ url: 'https://www.hongguo.com/login' }), { action: 'deny' });
    assert.deepEqual(fake.opened, ['https://www.hongguo.com/login']);
    assert.deepEqual(target.windowOpenHandler({ url: 'javascript:alert(1)' }), { action: 'deny' });
    assert.equal(fake.opened.length, 1, 'non-http(s) popups are dropped');

    // In-page navigation: same origin allowed, anything else prevented.
    const navigate = target.handlers['will-navigate'];
    let prevented = false;
    navigate({ preventDefault: () => { prevented = true; } }, `${result.origin}/?page=player`);
    assert.equal(prevented, false);
    navigate({ preventDefault: () => { prevented = true; } }, 'https://example.com/phish');
    assert.equal(prevented, true);

    // Permission policy: only media-friendly permissions are granted.
    assert.equal(await fake.requestPermission('fullscreen'), true);
    assert.equal(await fake.requestPermission('clipboard-sanitized-write'), true);
    assert.equal(await fake.requestPermission('camera'), false);
    assert.equal(await fake.requestPermission('geolocation'), false);

    // Window bounds are saved when the window closes.
    fake.instances[0].close();
    const savedBounds = JSON.parse(fs.readFileSync(path.join(userData, 'window-state.json'), 'utf8'));
    assert.deepEqual(savedBounds, { x: 10, y: 20, width: 1280, height: 800 });

    // Shutdown closes the HTTP server; a second close is a no-op.
    await result.close();
    await result.close();
    await assert.rejects(fetch(`${result.origin}/health`));
});

test('launch: a second instance exits immediately without starting the server', async t => {
    const userData = tempDir();
    t.after(() => removeDir(userData));
    const fake = fakeElectron({ userData, downloads: userData, lock: false });
    const result = await launch({ electron: fake.electron, platform: 'win32', arch: 'x64' });
    assert.equal(result, null);
    assert.equal(fake.quitCount, 1);
    assert.equal(fake.instances.length, 0);
});
