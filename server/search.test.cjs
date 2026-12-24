'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probeSeasons } = require('./search.cjs');
const { parseSearchPayload } = require('../core/native/hongguo-app-search');

test('App search payload parses 系列剧 and 其他版本 cards into extra season/version entries', () => {
  const embedded = (entries) => JSON.stringify({ cell_data: entries.map(([id, title]) => ({ video_data: [{ series_id: id, title, content_type: 1004, score: '8.5', rec_text: '120万热度', episode_cnt: 80 }] })) });
  const payload = {
    code: 0,
    search_tabs: [{
      tab_type: 11, has_more: true, next_offset: 6, search_id: 'sid', passback: 'pb',
      data: [
        { search_high_light: { title: { text: '从欺骗神明开始' } }, video_data: [{ series_id: '100', title: 'ignored', content_type: 1004 }] },
        { show_type: 612, cell_name: '系列剧', video_data: [], lynx_data: embedded([['101', '从欺骗神明开始第二季'], ['102', '从欺骗神明开始第三季']]) },
        { show_type: 612, cell_name: '其他版本', video_data: [], lynx_data: embedded([['201', '欺骗神明！']]) },
        { show_type: 572, cell_name: '推荐', lynx_data: JSON.stringify({ cell_data: [{ video_data: [{ series_id: '999', title: '广告', content_type: 1004 }] }] }) },
      ],
    }],
  };
  const result = parseSearchPayload(payload);
  assert.deepEqual(result.results.map(item => item.series_title), ['从欺骗神明开始', '从欺骗神明开始第二季', '从欺骗神明开始第三季', '欺骗神明！']);
  const season = result.results.find(item => item.series_id === '101');
  assert.equal(season.rating, 8.5);
  assert.equal(season.heat, '120万热度');
});

test('probeSeasons fills missing season entries for multi-season dramas only', async () => {
  const existing = [
    { series_id: '100', series_title: '从欺骗神明开始' },
    { series_id: '101', series_title: '从欺骗神明开始第二季' },
  ];
  const calls = [];
  const search = async (query) => {
    calls.push(query);
    const label = query.slice('从欺骗神明开始第'.length).replace(/季$/, '');
    const number = { 四: 4, 五: 5, 六: 6 }[label];
    if (!number) return { results: [{ series_id: '777', series_title: '无关剧' }] };
    return { results: [{ series_id: String(100 + number), series_title: `从欺骗神明开始第${label}季` }, { series_id: '999', series_title: '无关剧' }] };
  };
  const added = await probeSeasons('从欺骗神明开始', existing, { search, concurrency: 4, maxSeason: 40, deadline: Date.now() + 5000 });
  assert.deepEqual(added.map(item => item.series_title), ['从欺骗神明开始第四季', '从欺骗神明开始第五季', '从欺骗神明开始第六季']);
  assert.ok(calls.length < 12, 'stops after consecutive misses instead of probing up to maxSeason');
  assert.ok(!added.some(item => item.series_id === '100' || item.series_id === '101'), 'existing entries are not duplicated');

  const standaloneCalls = [];
  const standalone = await probeSeasons('单季短剧', [{ series_id: '1', series_title: '单季短剧' }], { search: async query => { standaloneCalls.push(query); return { results: [] }; } });
  assert.deepEqual(standalone, []);
  assert.equal(standaloneCalls.length, 0);
});
