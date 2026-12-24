// Kodi / Emby / Jellyfin style .nfo builders for downloaded Hongguo series.
'use strict';

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

const pad2 = value => String(Math.max(1, Number(value) || 1)).padStart(2, '0');

/** Format epoch ms as YYYY-MM-DD in Asia/Shanghai (container TZ), independent of host timezone. */
function formatChineseDate(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '';
    const date = new Date(number);
    if (Number.isNaN(date.getTime())) return '';
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
    } catch {
        return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
    }
}

function statusLabel(completionStatus, episodeLabel = '') {
    if (completionStatus === 'ongoing') return '连载中';
    if (completionStatus === 'completed') return '完结';
    if (/更新至|连载/.test(String(episodeLabel))) return '连载中';
    return '完结';
}

function normalizeGenres(genres) {
    const list = Array.isArray(genres) ? genres : [];
    const result = [];
    for (const item of list) {
        const label = String(typeof item === 'string' ? item : item?.name || item?.label || '').trim();
        if (label && !result.includes(label)) result.push(label);
    }
    return result;
}

function buildTvshowNfo({ title, plot = '', status = '完结', premiered = '', year = '', genres = [], thumb = '', seriesId = '', season = -1, episode = -1 } = {}) {
    const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<tvshow>'];
    lines.push(`<title>${escapeXml(title || '')}</title>`);
    lines.push(`<plot>${escapeXml(plot || '')}</plot>`);
    lines.push(`<status>${escapeXml(status || '完结')}</status>`);
    lines.push(`<premiered>${escapeXml(premiered || '')}</premiered>`);
    lines.push(`<year>${escapeXml(year || '')}</year>`);
    for (const genre of normalizeGenres(genres)) lines.push(`<genre>${escapeXml(genre)}</genre>`);
    lines.push(`<thumb>${escapeXml(thumb || '')}</thumb>`);
    lines.push(`<uniqueid type="hongguo">${escapeXml(seriesId || '')}</uniqueid>`);
    lines.push(`<season>${Number.isInteger(Number(season)) ? Number(season) : -1}</season>`);
    lines.push(`<episode>${Number.isInteger(Number(episode)) ? Number(episode) : -1}</episode>`);
    lines.push('</tvshow>');
    return `${lines.join('\n')}\n`;
}

function buildSeasonNfo({ title, season = 1, plot = '', premiered = '', year = '', thumb = '' } = {}) {
    const seasonNumber = Math.max(1, Number(season) || 1);
    const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<season>'];
    lines.push(`<plot>${escapeXml(plot || '')}</plot>`);
    lines.push(`<title>${escapeXml(title || `第${pad2(seasonNumber)}季`)}</title>`);
    lines.push(`<premiered>${escapeXml(premiered || '')}</premiered>`);
    lines.push(`<releasedate>${escapeXml(premiered || '')}</releasedate>`);
    lines.push(`<year>${escapeXml(year || '')}</year>`);
    lines.push(`<seasonnumber>${seasonNumber}</seasonnumber>`);
    lines.push(`<thumb>${escapeXml(thumb || '')}</thumb>`);
    lines.push('</season>');
    return `${lines.join('\n')}\n`;
}

/** Season-style NFO used inside 合集版/<剧名>/: title is the series name, with status/genres/uniqueid. */
function buildMergedSeasonNfo({ title, plot = '', status = '完结', premiered = '', year = '', genres = [], thumb = '', seriesId = '' } = {}) {
    const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<season>'];
    lines.push(`<title>${escapeXml(title || '')}</title>`);
    lines.push(`<plot>${escapeXml(plot || '')}</plot>`);
    lines.push(`<status>${escapeXml(status || '完结')}</status>`);
    lines.push(`<premiered>${escapeXml(premiered || '')}</premiered>`);
    lines.push(`<year>${escapeXml(year || '')}</year>`);
    for (const genre of normalizeGenres(genres)) lines.push(`<genre>${escapeXml(genre)}</genre>`);
    lines.push(`<thumb>${escapeXml(thumb || '')}</thumb>`);
    lines.push(`<uniqueid type="hongguo">${escapeXml(seriesId || '')}</uniqueid>`);
    lines.push('</season>');
    return `${lines.join('\n')}\n`;
}

/** Detect image type from magic bytes (covers come back as JPEG/PNG/WebP). */
function detectImage(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (bytes.length < 12) return null;
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    return null;
}

module.exports = { escapeXml, formatChineseDate, statusLabel, normalizeGenres, buildTvshowNfo, buildSeasonNfo, buildMergedSeasonNfo, detectImage, pad2 };
