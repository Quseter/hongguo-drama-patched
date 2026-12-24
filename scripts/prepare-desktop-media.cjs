// Stage ffmpeg / ffprobe / librempeg for the desktop build into build/ffmpeg/<platform>-<arch>/,
// which electron-builder copies to <resources>/bin (extraResources) and desktop/main.cjs picks up
// from build/ffmpeg/<platform>-<arch> in development.
//
// Sources, in order:
//   1. build/ffmpeg/<platform>-<arch>/ (already staged, e.g. linux-x64 from prepare-linux-media.py)
//   2. HONGGUO_MEDIA_DIR
//   3. build/ffmpeg/ root (upstream hongguo-drama layout: ffmpeg.exe / ffprobe.exe / librempeg.exe)
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const FFMPEG_ROOT = path.join(ROOT, 'build', 'ffmpeg');
const platform = process.platform;
const arch = process.arch;
const suffix = platform === 'win32' ? '.exe' : '';
const REQUIRED = [`ffmpeg${suffix}`, `ffprobe${suffix}`];
const OPTIONAL = [`librempeg${suffix}`];
const LICENSE_RE = /^(COPYING\..*|LICENSE\.md|LIBREMPEG-.*|FFMPEG-NOTICE\.txt|LINUX-.*\.txt|NV-.*\.txt|MACOS-.*\.txt|WINDOWS-.*\.txt)$/;

const target = path.join(FFMPEG_ROOT, `${platform}-${arch}`);
const allowMissing = process.argv.includes('--allow-missing');

function has(dir, name) {
    try { return fs.statSync(path.join(dir, name)).size > 1024 * 1024; } catch { return false; }
}

function candidateDirs() {
    return [target, process.env.HONGGUO_MEDIA_DIR, FFMPEG_ROOT].filter(Boolean);
}

function main() {
    const source = candidateDirs().find(dir => REQUIRED.every(name => has(dir, name)));
    fs.mkdirSync(target, { recursive: true });

    if (!source) {
        const message = [
            `未找到 ${platform}-${arch} 的媒体工具（${REQUIRED.join('、')}）。`,
            `请把 ffmpeg${suffix}、ffprobe${suffix}、librempeg${suffix} 放到：`,
            `  ${target}`,
            '（或设置 HONGGUO_MEDIA_DIR 指向所在目录；Windows 可复用上游 hongguo-drama 的 build/ffmpeg/ 布局。）',
            '缺少媒体工具时下载校验、合并与在线播放本地准备都会失败；加 --allow-missing 可先跳过。',
        ].join('\n');
        if (!allowMissing) {
            console.error(message);
            process.exit(1);
        }
        console.warn(message);
        return;
    }

    if (path.resolve(source) !== path.resolve(target)) {
        for (const name of [...REQUIRED, ...OPTIONAL]) {
            const from = path.join(source, name);
            if (!fs.existsSync(from)) continue;
            fs.copyFileSync(from, path.join(target, name));
            if (platform !== 'win32') fs.chmodSync(path.join(target, name), 0o755);
            console.log(`staged ${name} from ${path.relative(ROOT, source) || '.'}`);
        }
    }
    // Carry the license texts alongside the binaries for extraResources filters.
    for (const dir of [FFMPEG_ROOT]) {
        let entries = [];
        try { entries = fs.readdirSync(dir); } catch { /* none */ }
        for (const name of entries) {
            const from = path.join(dir, name);
            if (LICENSE_RE.test(name) && fs.statSync(from).isFile() && !fs.existsSync(path.join(target, name))) {
                fs.copyFileSync(from, path.join(target, name));
            }
        }
    }
    const missingOptional = OPTIONAL.filter(name => !has(target, name));
    console.log(`desktop media ready: ${path.relative(ROOT, target)}${missingOptional.length ? `（缺少可选 ${missingOptional.join('、')}：仅影响 ByteVC2 转码）` : ''}`);
}

main();
