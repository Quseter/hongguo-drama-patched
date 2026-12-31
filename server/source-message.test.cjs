'use strict';
// The public web page refuses most App-only episodes; the error text must still surface why the
// App route failed (empty response, registration rejected, …) instead of a fixed generic sentence.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadNative } = require('../core/native/hongguo-cancellation-fixture.cjs');

function errorFor(sources) {
  const error = loadNative().unavailableSources(sources, 'auto');
  assert.equal(error.code, 'SOURCE_UNAVAILABLE');
  return error;
}

test('source failure message keeps the real App failure when the public page refuses the episode', () => {
  const error = errorFor([
    { source: 'app_race', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
    { source: 'app', code: 'EMPTY_RESPONSE', message: '播放接口返回空响应，原因尚未确认' },
    { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
  ]);
  assert.match(error.message, /App 多节点竞速：播放接口返回空响应/);
  assert.match(error.message, /App：播放接口返回空响应/);
  assert.match(error.message, /网页：官网公开片源不提供本集/);
  assert.doesNotMatch(error.message, /未返回完整地址/);
});

test('source failure message surfaces device registration rejection instead of hiding it', () => {
  const error = errorFor([
    { source: 'app_race', code: 'HTTP_400', registrationFailure: 'HTTP_400', message: '匿名播放设备注册失败（HTTP 400）' },
    { source: 'app', code: 'HTTP_400', registrationFailure: 'HTTP_400', message: '匿名播放设备注册失败（HTTP 400）' },
    { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
  ]);
  assert.match(error.message, /匿名播放设备注册失败（HTTP 400）/);
  assert.match(error.message, /官网公开片源不提供本集/);
});

test('source failure message keeps the plain public-page hint when the App route was never tried', () => {
  const error = errorFor([
    { source: 'web', code: 'PUBLIC_ACCESS_LIMITED', message: '官网公开片源不提供本集，需在官方 App 观看' },
  ]);
  assert.equal(error.message, '官网公开片源不提供本集，当前 App 取源也未返回完整地址。请稍后重试；若该集只对官方 App 开放，请在官方 App 观看。');
});
