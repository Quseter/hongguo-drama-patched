// Promise-based bridge for the global download confirmation dialog.
// Any component calls confirmDownload(...) before enqueueing downloads; App renders DownloadConfirmDialog.
import { parseSeriesTitle } from './titleMeta.mjs';

let listener = null;
let pending = null;

export function registerDownloadConfirm(fn) {
  listener = typeof fn === 'function' ? fn : null;
  return () => { if (listener === fn) listener = null; };
}

export function finishDownloadConfirm(value) {
  const resolve = pending;
  pending = null;
  if (resolve) resolve(value || null);
}

/** @returns {Promise<{seriesName:string, season:number, episodeOffset:number}|null>} */
export function confirmDownload(options = {}) {
  const title = String(options.seriesTitle || '').trim();
  const parsed = parseSeriesTitle(title);
  const defaults = {
    seriesName: parsed.name || title,
    season: parsed.seasonFound ? parsed.season : 1,
    episodeOffset: 0,
  };
  const request = {
    seriesId: options.seriesId ? String(options.seriesId) : '',
    seriesTitle: title,
    totalEpisodes: Number(options.totalEpisodes) || 0,
    defaults,
  };
  if (typeof listener !== 'function') return Promise.resolve(defaults);
  if (pending) { const previous = pending; pending = null; previous(null); }
  return new Promise(resolve => {
    pending = resolve;
    listener(request);
  });
}
