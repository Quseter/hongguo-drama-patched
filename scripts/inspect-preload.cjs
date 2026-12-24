// Parse bridge/preload.js and report how each exposed method maps to IPC channels.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'bridge', 'preload.js'), 'utf8');
const lines = src.split(/\r?\n/);
const entries = [];
let cur = null;
for (const line of lines) {
    const m = /^  ([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (m) {
        if (cur) entries.push(cur);
        cur = { name: m[1], body: line };
        continue;
    }
    if (cur) cur.body += '\n' + line;
}
if (cur) entries.push(cur);
const uniq = a => [...new Set(a)];
const report = entries.map(e => ({
    name: e.name,
    invoke: uniq([...e.body.matchAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)].map(x => x[1])),
    events: uniq([...e.body.matchAll(/ipcRenderer\.on\(\s*['"]([^'"]+)['"]/g)].map(x => x[1])),
    send: uniq([...e.body.matchAll(/ipcRenderer\.send\(\s*['"]([^'"]+)['"]/g)].map(x => x[1])),
    lines: e.body.split('\n').length,
}));
console.log('total', report.length);
console.log('no-invoke-no-event:', JSON.stringify(report.filter(r => !r.invoke.length && !r.events.length && !r.send.length), null, 1));
console.log('events:', report.filter(r => r.events.length).map(r => `${r.name}->${r.events.join('|')}`).join('\n'));
console.log('multi-invoke:', report.filter(r => r.invoke.length > 1).map(r => `${r.name}:${r.invoke.join('|')}`).join('\n'));
console.log('with-send:', JSON.stringify(report.filter(r => r.send.length)));
