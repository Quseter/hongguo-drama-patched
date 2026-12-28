// Shared title / season recognition for download naming. Mirrored in web/src/titleMeta.mjs (browser ESM).
'use strict';

function chineseToNumber(text) {
  const value = String(text ?? '').trim();
  if (!value) return NaN;
  if (/^\d+$/.test(value)) return Number(value);
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0;
  let current = 0;
  for (const ch of value) {
    if (Object.prototype.hasOwnProperty.call(digits, ch)) current = digits[ch];
    else if (ch === '十') { total += (current || 1) * 10; current = 0; }
    else if (ch === '百') { total += (current || 1) * 100; current = 0; }
    else return NaN;
  }
  return total + current;
}

const SEASON_PATTERNS = [
  /[（(【\[]?\s*第\s*([零〇一二两三四五六七八九十百\d]{1,4})\s*季\s*[)）】\]]?/g,
  /[（(【\[]?\s*(?:season|series)\s*(\d{1,3})\s*[)）】\]]?/gi,
];

/** Parse "<name> 第N季" / "<name> Season N" → { name, season, seasonFound }. Default season is 1. */
function parseSeriesTitle(title) {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { name: '', season: 1, seasonFound: false };
  let season = 0;
  let seasonFound = false;
  let text = raw;
  for (const pattern of SEASON_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (_match, value) => {
      if (!seasonFound) {
        const parsed = chineseToNumber(value);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 999) {
          season = parsed;
          seasonFound = true;
        }
      }
      return ' ';
    });
  }
  let name = text
    .replace(/[（(【\[]\s*[)）】\]]/g, ' ')
    .replace(/^[\s\-_—·|:：、,，.]+|[\s\-_—·|:：、,，.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) name = raw;
  return { name, season: seasonFound ? season : 1, seasonFound };
}

function safeSeriesName(value) {
  // Keep full-width punctuation such as ： intact (only ASCII path-hostile characters are replaced).
  // Titles from the API often use an ASCII colon ("全球杀机:我在宿舍杀穿诡异"); map it to the full-width
  // colon instead of "_" so the same show keeps one folder name across seasons.
  return String(value ?? '未命名短剧')
    .replace(/:/g, '：')
    .replace(/[\x00-\x1f\x7f/\\*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|[. ]+$/g, '')
    .slice(0, 60) || '未命名短剧';
}

/** Normalize user-confirmed metadata: base name without season, season >= 1, episode offset >= 0. */
function normalizeDownloadMeta(input = {}) {
  const parsed = parseSeriesTitle(input.seriesTitle || '');
  let name = typeof input.seriesName === 'string' ? input.seriesName.trim() : '';
  let season = Number(input.season);
  if (name) {
    const inside = parseSeriesTitle(name);
    if (inside.seasonFound) {
      name = inside.name;
      if (!Number.isInteger(season) || season < 1) season = inside.season;
    }
  } else {
    name = parsed.name;
  }
  if (!name) name = String(input.seriesTitle || '').trim() || '未命名短剧';
  if (!Number.isInteger(season) || season < 1) season = parsed.seasonFound ? parsed.season : 1;
  season = Math.min(999, season);
  let offset = Number(input.episodeOffset);
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  offset = Math.min(9999, offset);
  return { seriesName: name.slice(0, 80), season, episodeOffset: offset };
}

module.exports = { chineseToNumber, parseSeriesTitle, safeSeriesName, normalizeDownloadMeta };
