'use strict';
// Account tests (P3): AES-256-GCM session store, QR login through stubbed web endpoints,
// cloud history / favorites / progress sync / local-history upload, player navigation and
// watch-history projection. No real network calls: webRequest / passportRequest / accountRequest
// / identityRequest / seriesDetail are injected through createApp({ accountOptions }).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./index.cjs');
const { createServerSafeStorage, NAVIGATE_UNSUPPORTED } = require('./account.cjs');

const TOKEN = 'a'.repeat(40);
const ACCOUNT_ID = '123456789';
const SERIES_ID = '7690411695105133592';
const EPISODE_VID = '7690411695105133601';
const CLOUD_AT = 1700000000000;
const DEVICE = {
    device_id: '7000000000000000001',
    iid: '8000000000000000001',
    cdid: '11111111-2222-3333-4444-555555555555',
};

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-full-account-'));
}

function removeDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold sqlite handles briefly */ }
}

function start(dataRoot, accountOptions) {
    const app = createApp({ token: TOKEN, dataRoot, downloadRoot: path.join(dataRoot, 'downloads'), autoStart: false, accountOptions });
    return new Promise(resolve => app.server.listen(0, '127.0.0.1', () => {
        const { port } = app.server.address();
        resolve({ app, base: `http://127.0.0.1:${port}` });
    }));
}

async function rpc(base, channel, args = []) {
    const response = await fetch(`${base}/api/rpc/${channel}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ args }),
    });
    return response.json();
}

async function collectEvents(base) {
    const controller = new AbortController();
    const events = [];
    const response = await fetch(`${base}/api/events?token=${TOKEN}`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    (async () => {
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let index;
                while ((index = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, index);
                    buffer = buffer.slice(index + 2);
                    for (const line of block.split('\n')) {
                        if (!line.startsWith('data: ')) continue;
                        try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore keep-alive noise */ }
                    }
                }
            }
        } catch { /* aborted by the test */ }
    })();
    return { events, close: () => controller.abort() };
}

async function waitFor(events, predicate, label = 'event', timeout = 4000) {
    const started = Date.now();
    for (;;) {
        const hit = events.find(predicate);
        if (hit) return hit;
        if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}

// Stubbed hongguoduanju.com web endpoints used by the QR login flow.
function fakeWeb() {
    const state = { confirmed: false, calls: [] };
    const webRequest = async (url, options = {}) => {
        const parsed = new URL(url);
        const cookie = options.headers?.Cookie || '';
        state.calls.push({ path: parsed.pathname, cookie });
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'hongguoduanju.com') throw new Error(`unexpected web url ${url}`);
        if (parsed.pathname === '/passport/web/get_qrcode/') {
            return {
                status: 200, headers: { 'set-cookie': ['qr_token=qr-1; Path=/'] },
                data: JSON.stringify({ code: 0, data: { token: 'qr-token-1', qrcode: 'data:image/png;base64,AAAA', expire_time: 300 } }),
            };
        }
        if (parsed.pathname === '/passport/web/check_qrconnect/') {
            if (!state.confirmed) return { status: 200, headers: {}, data: JSON.stringify({ code: 0, data: { status: '1' } }) };
            return { status: 200, headers: {}, data: JSON.stringify({ code: 0, data: { status: '3', redirect_url: 'https://hongguoduanju.com/passport/web/redirect?ticket=1' } }) };
        }
        if (parsed.pathname === '/passport/web/redirect') {
            assert.match(cookie, /qr_token=qr-1/);
            return {
                status: 200,
                headers: { 'set-cookie': ['sessionid=session-xyz; Path=/', 'sessionid_ss=session-xyz; Path=/'] },
                data: '<html>ok</html>',
            };
        }
        if (parsed.pathname === '/passport/account/info/v2/') {
            if (!/sessionid=session-xyz/.test(cookie)) return { status: 200, headers: {}, data: JSON.stringify({ message: 'not login' }) };
            return { status: 200, headers: {}, data: JSON.stringify({ code: 0, data: { user_id_str: ACCOUNT_ID, screen_name: '测试用户' } }) };
        }
        throw new Error(`unexpected web path ${parsed.pathname}`);
    };
    return { state, webRequest };
}

// Stubbed fqnovel.com account endpoints (cloud history, progress upload, delete/update).
function fakeAccountApi() {
    const state = { requests: [], deleted: false };
    const accountRequest = async (url, options = {}) => {
        const parsed = new URL(url);
        const p = parsed.pathname;
        const body = Buffer.isBuffer(options.data) ? options.data.toString('utf8') : String(options.data ?? '');
        state.requests.push({ path: p, method: options.method || 'GET', hasBody: body.length > 0, body });
        if (p === '/reading/bookapi/read_history/list/v1/') {
            return {
                code: 0,
                data: {
                    has_more: false,
                    data_list: state.deleted ? [] : [{
                        book_id_str: SERIES_ID, vid: EPISODE_VID, vid_index: 3, series_title: '测试短剧',
                        read_timestamp_ms: CLOUD_AT, current_play_position: 65000, duration: 120000, episode_cnt: 10, is_delete: false,
                    }],
                },
            };
        }
        if (p === '/reading/bookapi/read_progress/list/v1/') return { code: 0, data: { video_data: [], has_more: false } };
        if (p === '/reading/bookapi/read_progress/upload/v1/') return { code: 0, data: { write_status: 1 } };
        if (p === '/reading/bookapi/read_history/update/v1/') {
            if (body.includes('"is_delete":true')) state.deleted = true;
            return { code: 0, data: {} };
        }
        throw new Error(`unexpected account api ${p}`);
    };
    return { state, accountRequest };
}

function fakeSeriesDetail() {
    const calls = [];
    const episodes = Array.from({ length: 10 }, (_, i) => ({
        vid: i === 2 ? EPISODE_VID : `76904116951051336${String(i + 10)}`,
        vid_index: i + 1, duration: 120, locked: false,
    }));
    const seriesDetail = async seriesId => {
        calls.push(String(seriesId));
        return { series_id: String(seriesId), series_title: '测试短剧', total: 10, episodes };
    };
    return { calls, seriesDetail };
}

function makeOptions() {
    const web = fakeWeb();
    const api = fakeAccountApi();
    const series = fakeSeriesDetail();
    const options = {
        webRequest: web.webRequest,
        passportRequest: async () => { throw new Error('passport offline'); },
        identityRequest: async () => ({ ...DEVICE }),
        accountRequest: api.accountRequest,
        seriesDetail: series.seriesDetail,
    };
    return { web, api, series, options };
}

async function signIn(base, web) {
    const started = await rpc(base, 'start-account-login');
    assert.equal(started.handled, true);
    assert.equal(started.result.success, true);
    assert.equal(started.result.image, 'data:image/png;base64,AAAA');
    assert.equal(started.result.expiresIn, 300);
    const pending = await rpc(base, 'poll-account-login', [started.result.loginId]);
    assert.equal(pending.result.status, 'pending');
    web.state.confirmed = true;
    const signed = await rpc(base, 'poll-account-login', [started.result.loginId]);
    assert.equal(signed.result.success, true);
    assert.equal(signed.result.status, 'signed-in');
    assert.equal(signed.result.account.id, ACCOUNT_ID);
    assert.equal(signed.result.account.nickname, '测试用户');
    return started.result.loginId;
}

test('session store: AES-256-GCM key per data dir, tamper detection, no plaintext on disk', t => {
    const dataRoot = tempDir();
    t.after(() => removeDir(dataRoot));
    const store = createServerSafeStorage({ dataRoot });
    assert.equal(store.isEncryptionAvailable(), true);
    const plain = JSON.stringify({ cookie: 'sessionid=secret-cookie-value', profile: { id: ACCOUNT_ID } });
    const sealed = store.encryptString(plain);
    assert.ok(Buffer.isBuffer(sealed));
    assert.equal(sealed.subarray(0, 3).toString(), 'HG1');
    assert.equal(sealed.includes(Buffer.from('secret-cookie-value')), false);
    assert.equal(store.decryptString(sealed), plain);

    const keyFile = path.join(dataRoot, 'account.key');
    assert.equal(fs.readFileSync(keyFile).length, 32);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

    // A fresh instance reuses the persisted key.
    assert.equal(createServerSafeStorage({ dataRoot }).decryptString(sealed), plain);
    // Flipping one ciphertext byte must fail authentication.
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] ^= 0x01;
    assert.throws(() => store.decryptString(tampered));
    // A different data dir cannot read the payload.
    const otherRoot = tempDir();
    t.after(() => removeDir(otherRoot));
    assert.throws(() => createServerSafeStorage({ dataRoot: otherRoot }).decryptString(sealed));
});

test('account RPC: signed-out status, fallback login regions, web-login guidance, watchers', async t => {
    const dataRoot = tempDir();
    const { options } = makeOptions();
    const { app, base } = await start(dataRoot, options);
    t.after(async () => { await app.close(); removeDir(dataRoot); });

    const status = await rpc(base, 'get-account-status');
    assert.equal(status.handled, true);
    assert.deepEqual(status.result, { success: true, signedIn: false, account: null });

    const webLogin = await rpc(base, 'open-account-web-login');
    assert.deepEqual(webLogin.result, { success: false, error: NAVIGATE_UNSUPPORTED });

    const regions = await rpc(base, 'get-account-login-regions');
    assert.equal(regions.result.success, true);
    assert.ok(regions.result.regions.length >= 10);
    assert.ok(regions.result.regions.some(region => region.code === '86'));

    const favorites = await rpc(base, 'get-account-favorites');
    assert.equal(favorites.result.success, true);
    assert.equal(favorites.result.signedIn, false);
    assert.deepEqual(favorites.result.results, []);

    const unread = await rpc(base, 'get-account-message-unread');
    assert.equal(unread.result.signedIn, false);
    assert.equal(unread.result.counts.total, 0);

    const history = await rpc(base, 'get-account-history', [{}]);
    assert.equal(history.result.signedIn, false);
    assert.deepEqual(history.result.results, []);

    const like = await rpc(base, 'set-series-like', [{ seriesId: SERIES_ID }]);
    assert.equal(like.result.success, false);
    assert.equal(like.result.signedIn, false);

    const badSms = await rpc(base, 'login-account-sms', [{ regionCode: '86', phone: '13800138000', code: 'abc' }]);
    assert.equal(badSms.result.success, false);
    assert.match(badSms.result.error, /短信验证码/);

    const badRegion = await rpc(base, 'login-account-sms', [{ regionCode: '86', phone: '12345', code: '123456' }]);
    assert.equal(badRegion.result.success, false);
    assert.match(badRegion.result.error, /手机号/);

    const logout = await rpc(base, 'logout-account');
    assert.equal(logout.result.success, true);
    assert.equal(logout.result.signedIn, false);
});

test('QR login, encrypted session, cloud progress sync, local-history upload and logout', async t => {
    const dataRoot = tempDir();
    const { web, api, options } = makeOptions();
    const { app, base } = await start(dataRoot, options);
    const sse = await collectEvents(base);
    t.after(async () => { sse.close(); await app.close(); removeDir(dataRoot); });

    // 1. QR login: get_qrcode -> pending -> confirmed -> profile verify via cookie.
    await signIn(base, web);
    const updated = await waitFor(sse.events, e => e.event === 'account-updated' && e.data?.signedIn === true, 'account-updated');
    assert.deepEqual(updated.data, { signedIn: true });
    const paths = web.state.calls.map(call => call.path);
    assert.deepEqual(paths.slice(0, 3), ['/passport/web/get_qrcode/', '/passport/web/check_qrconnect/', '/passport/web/check_qrconnect/']);
    assert.ok(paths.includes('/passport/web/redirect'));
    assert.ok(paths.includes('/passport/account/info/v2/'));

    // 2. Session file is encrypted on disk and decrypts to the cookie + profile.
    const sessionFile = path.join(dataRoot, 'account-session.bin');
    const raw = fs.readFileSync(sessionFile);
    assert.equal(raw.subarray(0, 3).toString(), 'HG1');
    assert.equal(raw.includes(Buffer.from('session-xyz')), false);
    const saved = JSON.parse(createServerSafeStorage({ dataRoot }).decryptString(raw));
    assert.match(saved.cookie, /sessionid=session-xyz/);
    assert.equal(saved.profile.id, ACCOUNT_ID);

    // 3. Status now reports the signed-in profile.
    const status = await rpc(base, 'get-account-status');
    assert.equal(status.result.signedIn, true);
    assert.equal(status.result.account.nickname, '测试用户');

    // 4. Cloud history fetch (read_history + read_progress through the signed app API).
    const cloud = await rpc(base, 'get-account-history', [{ refresh: true }]);
    assert.equal(cloud.result.success, true);
    assert.equal(cloud.result.signedIn, true);
    assert.equal(cloud.result.results.length, 1);
    assert.equal(cloud.result.results[0].series_id, SERIES_ID);
    assert.equal(cloud.result.results[0].vid_index, 3);
    assert.equal(cloud.result.results[0].currentTime, 65);
    assert.equal(cloud.result.results[0].series_title, '测试短剧');

    // 5. Opt-in progress sync issues a syncId; a wrong account id is rejected.
    const wrongSync = await rpc(base, 'set-progress-sync', ['999', true]);
    assert.equal(wrongSync.result.success, false);
    assert.match(wrongSync.result.error, /红果账号/);
    const sync = await rpc(base, 'set-progress-sync', [ACCOUNT_ID, true]);
    assert.equal(sync.result.success, true);
    const syncId = sync.result.progress.syncId;
    assert.ok(typeof syncId === 'string' && syncId.length >= 16);

    // 6. Cloud-only progress write: reportProgress uploads via queue-less seriesDetail and emits lastUpload.
    const syncOnly = await rpc(base, 'save-playback-position', [SERIES_ID, 3, 65, { duration: 120, syncId, syncOnly: true }]);
    assert.equal(syncOnly.result.success, true);
    const reports = await waitFor(sse.events, e => e.event === 'account-progress' && e.data?.lastUpload?.index === 3, 'lastUpload progress');
    assert.equal(reports.data.lastUpload.title, '测试短剧');
    assert.equal(reports.data.lastUpload.seconds, 65);
    assert.ok(api.state.requests.some(r => r.path === '/reading/bookapi/read_progress/upload/v1/' && r.method === 'POST' && r.hasBody));
    assert.ok(api.state.requests.some(r => r.path === '/reading/bookapi/read_history/update/v1/' && r.method === 'POST' && r.hasBody));
    assert.equal(await rpc(base, 'get-playback-position', [SERIES_ID]).then(b => b.result), null);

    // 7. Local position save + watch-history projection.
    const localSave = await rpc(base, 'save-playback-position', [SERIES_ID, 3, 70.5, { duration: 120, seriesTitle: '测试短剧' }]);
    assert.equal(localSave.result.success, true);
    const position = await rpc(base, 'get-playback-position', [SERIES_ID]);
    assert.equal(position.result.vid_index, 3);
    assert.equal(position.result.currentTime, 70.5);
    assert.equal(position.result.series_title, '测试短剧');
    const watchHistory = await rpc(base, 'get-watch-history');
    assert.equal(watchHistory.result.success, true);
    assert.equal(watchHistory.result.results.length, 1);
    assert.equal(watchHistory.result.results[0].series_id, SERIES_ID);
    assert.equal(watchHistory.result.results[0].series_title, '测试短剧');
    assert.equal(watchHistory.result.results[0].vid_index, 3);

    // 8. Upload the local record to the cloud: local (now) is newer than the seeded cloud row.
    const uploaded = await rpc(base, 'upload-local-history', [ACCOUNT_ID]);
    assert.equal(uploaded.result.success, true);
    assert.equal(uploaded.result.uploaded, 1);
    assert.equal(uploaded.result.failed, 0);
    assert.equal(api.state.requests.filter(r => r.path === '/reading/bookapi/read_progress/upload/v1/').length, 2);

    // 9. Delete cloud history rows (writes read_history/update with is_delete and confirms the refreshed list).
    const deleted = await rpc(base, 'delete-account-history', [[SERIES_ID]]);
    assert.equal(deleted.result.success, true);
    assert.equal(deleted.result.confirmed, true);
    assert.deepEqual(deleted.result.deletedIds, [SERIES_ID]);
    assert.equal(api.state.deleted, true);

    // 10. Logout clears the encrypted file and notifies listeners.
    const out = await rpc(base, 'logout-account');
    assert.equal(out.result.success, true);
    assert.equal(out.result.signedIn, false);
    assert.equal(fs.existsSync(sessionFile), false);
    await waitFor(sse.events, e => e.event === 'account-updated' && e.data?.signedIn === false, 'signed-out event');
    const after = await rpc(base, 'get-account-status');
    assert.equal(after.result.signedIn, false);
});

test('play-account-favorite / play-account-history / play-series drive SSE navigation and resume', async t => {
    const dataRoot = tempDir();
    const { web, options } = makeOptions();
    const { app, base } = await start(dataRoot, options);
    const sse = await collectEvents(base);
    t.after(async () => { sse.close(); await app.close(); removeDir(dataRoot); });
    await signIn(base, web);
    const cloud = await rpc(base, 'get-account-history', [{ refresh: true }]);
    assert.equal(cloud.result.results.length, 1);

    // Invalid ids are rejected before any navigation.
    assert.equal((await rpc(base, 'play-account-favorite', [''])).result.success, false);
    assert.equal((await rpc(base, 'play-account-history', ['not-a-number'])).result.success, false);
    assert.equal(sse.events.filter(e => e.event === 'navigate').length, 0);

    // Favorite -> navigate with the first episode (no resume).
    const favorite = await rpc(base, 'play-account-favorite', ['7000000000000000001']);
    assert.equal(favorite.result.success, true);
    const navFavorite = await waitFor(sse.events, e => e.event === 'navigate' && e.data?.payload?.seriesId === '7000000000000000001', 'favorite navigate');
    assert.deepEqual(navFavorite.data, { page: 'player', payload: { seriesId: '7000000000000000001', vidIndex: 1, resume: false } });

    // Cloud history -> restores the cloud episode/time into the local store and navigates with resume.
    const history = await rpc(base, 'play-account-history', [SERIES_ID]);
    assert.equal(history.result.success, true);
    const navHistory = await waitFor(sse.events, e => e.event === 'navigate' && e.data?.payload?.seriesId === SERIES_ID, 'history navigate');
    assert.deepEqual(navHistory.data, { page: 'player', payload: { seriesId: SERIES_ID, vidIndex: 3, resume: true } });
    const position = await rpc(base, 'get-playback-position', [SERIES_ID]);
    assert.equal(position.result.vid_index, 3);
    assert.equal(position.result.currentTime, 65);
    assert.equal(position.result.series_title, '测试短剧');

    // play-series (used by browse/download/search panels) emits the same navigate event.
    const played = await rpc(base, 'play-series', [{ seriesId: '42', vidIndex: 2 }]);
    assert.equal(played.result.success, true);
    const navSeries = await waitFor(sse.events, e => e.event === 'navigate' && e.data?.payload?.seriesId === '42', 'play-series navigate');
    assert.deepEqual(navSeries.data, { page: 'player', payload: { seriesId: '42', vidIndex: 2, resume: false } });
    assert.equal((await rpc(base, 'play-series', [{}])).result.success, false);

    // Removing local watch history also clears the saved position.
    const removed = await rpc(base, 'remove-watch-history', [SERIES_ID]);
    assert.equal(removed.result.success, true);
    assert.equal(await rpc(base, 'get-playback-position', [SERIES_ID]).then(b => b.result), null);
    const list = await rpc(base, 'get-watch-history');
    assert.deepEqual(list.result.results, []);
});

test('account session survives a server restart and decrypts with the persisted key', async t => {
    const dataRoot = tempDir();
    const first = makeOptions();
    const one = await start(dataRoot, first.options);
    await signIn(one.base, first.web);
    const status1 = await rpc(one.base, 'get-account-status');
    assert.equal(status1.result.signedIn, true);
    await one.app.close();

    const second = makeOptions();
    second.web.state.confirmed = true;
    const two = await start(dataRoot, second.options);
    t.after(async () => { await two.app.close(); removeDir(dataRoot); });
    const status2 = await rpc(two.base, 'get-account-status');
    assert.equal(status2.result.success, true);
    assert.equal(status2.result.signedIn, true);
    assert.equal(status2.result.account.id, ACCOUNT_ID);
    assert.equal(status2.result.account.nickname, '测试用户');

    // Background verification re-uses the stored cookie against the profile endpoint.
    const started = Date.now();
    while (!second.web.state.calls.some(call => call.path === '/passport/account/info/v2/') && Date.now() - started < 3000) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(second.web.state.calls.some(call => call.path === '/passport/account/info/v2/' && /sessionid=session-xyz/.test(call.cookie)));

    const cloud = await rpc(two.base, 'get-account-history', [{ refresh: true }]);
    assert.equal(cloud.result.signedIn, true);
    assert.equal(cloud.result.results[0].series_id, SERIES_ID);
});
