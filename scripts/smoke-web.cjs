// Headless smoke test for the web shell: loads a URL in an installed Chromium-based browser via CDP,
// collects console errors / page exceptions, prints visible text and saves a screenshot.
// Usage: node scripts/smoke-web.cjs <url> [screenshot.png] [waitMs]
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const url = process.argv[2];
const shot = process.argv[3] || path.join(os.tmpdir(), 'hongguo-smoke.png');
const waitMs = Number(process.argv[4] || 6000);
const port = 9333 + Math.floor(Math.random() * 200);

function findBrowser() {
    const candidates = process.platform === 'win32'
        ? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
        : process.platform === 'darwin'
            ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
            : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
    return candidates.find(file => fs.existsSync(file));
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
    const browser = findBrowser();
    if (!browser) throw new Error('no Chromium-based browser found');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-smoke-'));
    const child = spawn(browser, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--mute-audio',
        `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--window-size=1440,900', 'about:blank',
    ], { stdio: 'ignore' });
    try {
        let version = null;
        for (let i = 0; i < 60; i++) {
            try {
                version = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json());
                break;
            } catch { await sleep(500); }
        }
        if (!version) throw new Error('browser did not expose CDP');
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
        const page = targets.find(t => t.type === 'page');
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0;
        const pending = new Map();
        const consoleLines = [];
        const exceptions = [];
        ws.onmessage = event => {
            const message = JSON.parse(event.data);
            if (message.id && pending.has(message.id)) {
                const { resolve, reject } = pending.get(message.id);
                pending.delete(message.id);
                if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
                return;
            }
            if (message.method === 'Runtime.consoleAPICalled') {
                const text = message.params.args.map(a => a.value ?? a.description ?? a.type).join(' ');
                consoleLines.push(`${message.params.type}: ${text}`);
            }
            if (message.method === 'Runtime.exceptionThrown') {
                const d = message.params.exceptionDetails;
                exceptions.push(`${d.exception?.description || d.text}`);
            }
        };
        const send = (method, params = {}) => new Promise((resolve, reject) => {
            const next = ++id;
            pending.set(next, { resolve, reject });
            ws.send(JSON.stringify({ id: next, method, params }));
        });
        await send('Runtime.enable');
        await send('Page.enable');
        await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await send('Page.navigate', { url });
        await sleep(waitMs);
        const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
        if (process.env.SMOKE_SEARCH) {
            await evaluate(`(() => { const item = [...document.querySelectorAll('button, a, [role="button"]')].find(el => el.textContent.trim() === '搜索短剧'); item?.click(); return !!item; })()`);
            await sleep(1200);
            await evaluate(`(() => { const input = document.querySelector('input[aria-label="搜索短剧名称"]'); input?.focus(); return !!input; })()`);
            await send('Input.insertText', { text: process.env.SMOKE_SEARCH });
            await sleep(300);
            for (const type of ['keyDown', 'char', 'keyUp']) {
                await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
            }
            await sleep(Number(process.env.SMOKE_SEARCH_WAIT || 12000));
        }
        if (process.env.SMOKE_NAV) {
            const clicked = await evaluate(`(() => { const label = ${JSON.stringify(process.env.SMOKE_NAV)}; const item = [...document.querySelectorAll('.sidebar-item, button, [role="button"]')].find(el => el.textContent.trim() === label); item?.click(); return !!item; })()`);
            console.log('nav', process.env.SMOKE_NAV, clicked);
            await sleep(Number(process.env.SMOKE_NAV_WAIT || 2500));
        }
        const summary = await evaluate(`JSON.stringify({
            title: document.title,
            gate: !!document.querySelector('[data-hongguo-gate]'),
            rootChildren: document.getElementById('root')?.children.length ?? -1,
            apiMethods: window.electronAPI ? Object.keys(window.electronAPI).length : -1,
            text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 700)
        })`);
        const png = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(shot, Buffer.from(png.data, 'base64'));
        console.log('summary', summary);
        console.log('exceptions', JSON.stringify(exceptions.slice(0, 10)));
        console.log('console', JSON.stringify(consoleLines.slice(0, 40)));
        console.log('screenshot', shot);
        ws.close();
    } finally {
        child.kill();
        await sleep(300);
        try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
    }
}

main().catch(error => { console.error('smoke failed:', error.message); process.exitCode = 1; });
