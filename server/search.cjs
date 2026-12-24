const { searchApp } = require('../core/native/hongguo-app-search');
const openhongguo = require('../core/native/openhongguo-source');
const { seasonTitle } = require('../core/native/watch-history');
const cursors = new Map();

// App search returns a multi-season drama as one base title plus a "系列剧" card that only
// previews a few seasons. Probe the following season numbers (allowing short gaps) so the
// Web/Docker UI shows the same season entries as the desktop website search.
const SEASON_PROBE_CONCURRENCY = 4;
const SEASON_PROBE_MAX = 40;
const SEASON_PROBE_MISS_STOP = 3;
const SEASON_PROBE_RESERVE_MS = 1200;

function chineseSeason(value) {
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (value < 10) return digits[value];
  if (value < 20) return `十${value % 10 ? digits[value % 10] : ''}`;
  if (value < 100) return `${digits[Math.floor(value / 10)]}十${value % 10 ? digits[value % 10] : ''}`;
  return String(value);
}

async function probeSeasons(baseTitle, existing, { search = searchApp, deadline = 0, concurrency = SEASON_PROBE_CONCURRENCY, maxSeason = SEASON_PROBE_MAX, missStop = SEASON_PROBE_MISS_STOP } = {}) {
  const parsedBase = seasonTitle(baseTitle);
  const baseNorm = parsedBase.base;
  if (!baseNorm || parsedBase.invalid) return [];
  const families = (existing || []).map(item => ({ item, parsed: seasonTitle(item?.series_title) }))
    .filter(({ parsed }) => !parsed.invalid && parsed.base === baseNorm);
  // Only dramas explicitly linked to other seasons need probing; a standalone title costs no extra requests.
  if (!families.some(({ parsed }) => parsed.season > 1)) return [];
  const seen = new Set((existing || []).map(item => String(item?.series_id)));
  const known = families.map(({ parsed }) => parsed.season);
  const added = [];
  let next = Math.max(...known) + 1;
  let misses = 0;
  const budget = Number(deadline) || 0;
  while (next <= maxSeason && misses < missStop) {
    if (budget && budget - Date.now() < SEASON_PROBE_RESERVE_MS) break;
    const batch = [];
    for (let offset = 0; offset < concurrency && next + offset <= maxSeason; offset++) batch.push(next + offset);
    const responses = await Promise.all(batch.map(async season => {
      const query = `${baseTitle}第${chineseSeason(season)}季`;
      try {
        const result = await search(query, { page: 1, deadline: budget ? Math.min(budget - SEASON_PROBE_RESERVE_MS, Date.now() + 8000) : Date.now() + 8000 });
        const match = (result?.results || []).find(item => {
          const parsed = seasonTitle(item?.series_title);
          return !parsed.invalid && parsed.base === baseNorm && parsed.season === season;
        });
        return { match };
      } catch {
        return { match: null };
      }
    }));
    for (const { match } of responses) {
      if (match) {
        misses = 0;
        const id = String(match.series_id);
        if (!seen.has(id)) { seen.add(id); added.push(match); }
      } else if (++misses >= missStop) break;
    }
    next += batch.length;
  }
  return added;
}

async function search(keyword, options) {
  const key = `${keyword}:${options.page}`, cached = cursors.get(key);
  const remember = (result, channel) => {
    if (result.hasMore) cursors.set(`${keyword}:${options.page + 1}`, {
      channel, cursor: result.cursor, expires: Date.now() + 300000,
    });
    while (cursors.size > 100) cursors.delete(cursors.keys().next().value);
    return result;
  };
  const usable = cached && cached.expires > Date.now();
  if (options.page > 1 && !usable) {
    throw Object.assign(new Error('搜索分页会话已失效，请从第一页重新搜索'), { status: 409 });
  }
  if (!usable || cached.channel === 'app') {
    try {
      let result = await searchApp(keyword, { ...options, cursor: usable ? cached.cursor : null });
      if (result.results?.length || options.page > 1) {
        if (options.page === 1 && result.results?.length) {
          const parsed = seasonTitle(keyword);
          const baseItem = result.results.find(item => {
            const info = seasonTitle(item.series_title);
            return !info.invalid && info.base === parsed.base && info.season === 1 && !info.explicit;
          }) || result.results.find(item => {
            const info = seasonTitle(item.series_title);
            return !info.invalid && info.base === parsed.base && info.season === 1;
          });
          if (baseItem) {
            const extra = await probeSeasons(baseItem.series_title, result.results, { search: searchApp, deadline: options.deadline || Date.now() + 15000 });
            if (extra.length) result = { ...result, results: [...result.results, ...extra] };
          }
        }
        return remember(result, 'app');
      }
    } catch {
      // Page one may switch to the signed SDK; a later page must keep its established channel.
    }
    if (options.page > 1) {
      throw Object.assign(new Error('搜索分页通道已失效，请从第一页重新搜索'), { status: 409 });
    }
  } else if (cached.channel !== 'openhongguo') {
    throw Object.assign(new Error('搜索分页通道无效，请从第一页重新搜索'), { status: 409 });
  }
  const result = await openhongguo.search(keyword, {
    page: options.page,
    cursor: usable && cached.channel === 'openhongguo' ? cached.cursor : null,
    deadline: options.deadline,
    signal: options.signal,
  });
  return remember(result, 'openhongguo');
}
module.exports = { search, probeSeasons };
