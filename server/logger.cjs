// Persistent console log for the web shell: DATA_DIR/logs/app.log with simple size rotation.
// Written synchronously (low volume) so crash messages are not lost on exit.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

function createLogger(dataRoot) {
    const dir = path.join(dataRoot, 'logs');
    const file = path.join(dir, 'app.log');
    let broken = false;

    function rotate() {
        try {
            for (let index = KEEP - 1; index >= 1; index -= 1) {
                const from = `${file}.${index}`;
                const to = `${file}.${index + 1}`;
                if (fs.existsSync(from)) fs.renameSync(from, to);
            }
            if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`);
        } catch { /* rotation is best-effort */ }
    }

    function write(level, args) {
        if (broken) return;
        let line;
        try {
            line = `[${new Date().toISOString()}] [${level}] ${util.format(...args)}\n`;
        } catch {
            return;
        }
        try {
            fs.mkdirSync(dir, { recursive: true });
            let size = 0;
            try { size = fs.statSync(file).size; } catch { size = 0; }
            if (size > 0 && size + Buffer.byteLength(line) > MAX_BYTES) rotate();
            fs.appendFileSync(file, line, { mode: 0o600 });
        } catch {
            broken = true;
        }
    }

    return {
        file,
        dir,
        log: (...args) => write('INFO', args),
        warn: (...args) => write('WARN', args),
        error: (...args) => write('ERROR', args),
    };
}

function installConsoleTee(logger) {
    for (const [method, sink] of [['log', logger.log], ['info', logger.log], ['warn', logger.warn], ['error', logger.error]]) {
        const original = console[method] ? console[method].bind(console) : () => {};
        console[method] = (...args) => {
            sink(...args);
            original(...args);
        };
    }
    return logger;
}

module.exports = { createLogger, installConsoleTee, MAX_BYTES, KEEP };
