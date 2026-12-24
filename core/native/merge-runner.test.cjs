const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { cleanupMergeTemps, createMergeTemporary, buildMergeVideoEncoderArgs, MERGE_OWNER_FILE } = require('./merge-runner');

test('merge temporary directories are created with an owner marker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-merge-create-'));
  try {
    const temporary = await createMergeTemporary(root, 'merge_fixture');
    assert.match(fs.readFileSync(path.join(temporary, MERGE_OWNER_FILE), 'utf8'), /^hongguo-merge-v1:merge_fixture\n$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('merge temp cleanup only removes directories with an owner marker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-merge-owner-'));
  try {
    const owned = path.join(root, '.merge-Ab1234');
    const unmarked = path.join(root, '.merge-Cd5678');
    const mixed = path.join(root, '.merge-Ef9012');
    fs.mkdirSync(owned);
    fs.mkdirSync(unmarked);
    fs.mkdirSync(mixed);
    fs.writeFileSync(path.join(owned, MERGE_OWNER_FILE), 'hongguo-merge-v1:fixture\n');
    fs.writeFileSync(path.join(owned, '0.mp4'), 'owned');
    fs.writeFileSync(path.join(unmarked, '0.mp4'), 'unmarked');
    fs.writeFileSync(path.join(mixed, MERGE_OWNER_FILE), 'hongguo-merge-v1:fixture\n');
    fs.writeFileSync(path.join(mixed, 'notes.txt'), 'foreign');

    await cleanupMergeTemps([root]);

    assert.equal(fs.existsSync(owned), false);
    assert.equal(fs.existsSync(path.join(unmarked, '0.mp4')), true);
    assert.equal(fs.existsSync(path.join(mixed, 'notes.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildMergeVideoEncoderArgs configures hardware encoders and software fallback cleanly', () => {
  const plan = { fps: 30, videoBitrate: 4000000 };
  const nvenc = buildMergeVideoEncoderArgs('h264_nvenc', plan, false);
  assert.ok(nvenc.includes('h264_nvenc'));
  assert.ok(nvenc.includes('-preset') && nvenc.includes('p4'));
  assert.ok(nvenc.includes('-pix_fmt') && nvenc.includes('yuv420p'));
  assert.ok(nvenc.includes('-bf') && nvenc.includes('0'));

  const vaapi = buildMergeVideoEncoderArgs('h264_vaapi', plan, false);
  assert.match(vaapi[vaapi.indexOf('-vf') + 1], /format=nv12,hwupload$/);
  assert.equal(vaapi.includes('-pix_fmt'), false);

  const qsv = buildMergeVideoEncoderArgs('h264_qsv', plan, false);
  assert.equal(qsv[qsv.indexOf('-pix_fmt') + 1], 'nv12');

  const mf = buildMergeVideoEncoderArgs('h264_mf', plan, false);
  assert.equal(mf.includes('-bf'), false);

  const sw = buildMergeVideoEncoderArgs('libx264', plan, false);
  assert.ok(sw.includes('-preset') && sw[sw.indexOf('-preset') + 1] === 'medium');
  assert.ok(sw.includes('-crf') && sw[sw.indexOf('-crf') + 1] === '18');
  assert.equal(sw.includes('-b:v'), false, 'software quality mode should not cap bitrate');
  assert.equal(sw.includes('-bf'), false, 'software encoder keeps B-frames for quality');
  assert.ok(sw.includes('-threads'));
});

test('buildMergePlan keeps HEVC copy for fast merges and only transcodes for compatible mode', () => {
  const { buildMergePlan } = require('./merge-plan');
  const hevc = (overrides = {}) => ({
    codec: 'hevc', w: 1080, h: 1920, audio: true, duration: 60, videoBitrate: 3000000,
    video: { codec_name: 'hevc', width: 1080, height: 1920, profile: 'Main', level: 120, pix_fmt: 'yuv420p',
      sample_aspect_ratio: '1:1', r_frame_rate: '30/1', extradata_hash: 'same', time_base: '1/90000' },
    audioStream: { codec_name: 'aac', profile: 'LC', sample_rate: '48000', channels: 2, channel_layout: 'stereo', extradata_hash: 'same', time_base: '1/90000' },
    videoSignature: 'v', audioSignature: 'a', ...overrides,
  });
  const fast = buildMergePlan([hevc(), hevc()], { compatible: false });
  assert.equal(fast.videoMode, 'copy');
  assert.equal(fast.audioMode, 'copy');
  assert.equal(fast.videoContainer, 'mp4');

  const compatible = buildMergePlan([hevc(), hevc()], { compatible: true });
  assert.equal(compatible.videoMode, 'encode', 'compatible mode transcodes HEVC to H.264');
  assert.equal(compatible.audioMode, 'copy', 'matching AAC audio is copied instead of re-encoded');
  assert.ok(compatible.videoBitrate >= 7000000, 'H.264 bitrate keeps headroom over HEVC source');
  assert.equal(compatible.audioBitrate, 128000);

  const mixedAudio = buildMergePlan([hevc(), hevc({ audioSignature: 'b', audioStream: { ...hevc().audioStream, extradata_hash: 'other' } })], { compatible: false });
  assert.equal(mixedAudio.videoMode, 'copy');
  assert.equal(mixedAudio.audioMode, 'encode', 'audio mismatch triggers audio only re-encode');
  assert.equal(mixedAudio.videoBitrate >= 7000000, true);
});
