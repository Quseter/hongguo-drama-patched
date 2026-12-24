import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t, useLanguage } from '../i18n';
import { createPortal } from 'react-dom';
import { Download, X } from './icons';
import { registerDownloadConfirm, finishDownloadConfirm } from '../downloadConfirm';
import { buildEpisodePaths, buildMergePath, episodePaddingFor } from '../titleMeta.mjs';
import './DownloadConfirmDialog.css';

export default function DownloadConfirmDialog() {
  useLanguage();
  const [request, setRequest] = useState(null);
  const [form, setForm] = useState({ seriesName: '', season: 1, episodeOffset: 0 });
  const [error, setError] = useState('');
  const [loadingMeta, setLoadingMeta] = useState(false);
  const touched = useRef(false);
  const active = !!request;

  useEffect(() => registerDownloadConfirm(next => {
    touched.current = false;
    setError('');
    if (!next) { setRequest(null); return; }
    setRequest(next);
    setForm({ ...next.defaults });
  }), []);

  // Prefill with saved metadata when this series was downloaded before; recognized defaults otherwise.
  useEffect(() => {
    if (!request?.seriesId) return undefined;
    const api = window.electronAPI;
    if (typeof api?.getDownloadMeta !== 'function') return undefined;
    let cancelled = false;
    setLoadingMeta(true);
    Promise.resolve(api.getDownloadMeta(request.seriesId, request.seriesTitle)).then(res => {
      if (cancelled || !res?.success || res.source !== 'saved' || touched.current) return;
      setForm(prev => ({
        ...prev,
        seriesName: res.seriesName || prev.seriesName,
        season: Number.isInteger(Number(res.season)) && Number(res.season) >= 1 ? Number(res.season) : prev.season,
        episodeOffset: Number.isInteger(Number(res.episodeOffset)) && Number(res.episodeOffset) >= 0 ? Number(res.episodeOffset) : prev.episodeOffset,
      }));
    }).catch(() => {}).finally(() => { if (!cancelled) setLoadingMeta(false); });
    return () => { cancelled = true; };
  }, [request?.seriesId, request?.seriesTitle]);

  const cancel = () => {
    if (!request) return;
    setRequest(null);
    setError('');
    finishDownloadConfirm(null);
  };

  useEffect(() => {
    if (!active) return undefined;
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active]);

  const name = form.seriesName.trim();
  const seasonNumber = Number(form.season);
  const offsetNumber = Number(form.episodeOffset);
  const preview = useMemo(() => {
    const safeName = name || '剧集名称';
    const width = episodePaddingFor(request?.totalEpisodes || 0, Number.isInteger(offsetNumber) && offsetNumber >= 0 ? offsetNumber : 0);
    return {
      width,
      episode: buildEpisodePaths({ seriesName: safeName, season: seasonNumber, episodeOffset: Number.isInteger(offsetNumber) && offsetNumber >= 0 ? offsetNumber : 0, index: 1, totalEpisodes: request?.totalEpisodes || 0 }),
      merge: buildMergePath({ seriesName: safeName, season: seasonNumber }),
      exampleEpisode: buildEpisodePaths({ seriesName: safeName, season: seasonNumber, episodeOffset: Number.isInteger(offsetNumber) && offsetNumber >= 0 ? offsetNumber : 0, index: Math.min(99, Math.max(1, request?.totalEpisodes || 1)), totalEpisodes: request?.totalEpisodes || 0 }),
    };
  }, [name, seasonNumber, offsetNumber, request?.totalEpisodes]);

  if (!request) return null;

  const submit = event => {
    event.preventDefault();
    if (!name) { setError('请填写剧集名称（不带季号）'); return; }
    if (!Number.isInteger(seasonNumber) || seasonNumber < 1 || seasonNumber > 999) { setError('剧集季号需为 1–999 的整数'); return; }
    if (!Number.isInteger(offsetNumber) || offsetNumber < 0 || offsetNumber > 9999) { setError('剧集偏移量需为 0–9999 的整数'); return; }
    setRequest(null);
    setError('');
    finishDownloadConfirm({ seriesName: name, season: seasonNumber, episodeOffset: offsetNumber });
  };

  const content = (
    <div className="dc-mask" onClick={cancel}>
      <form className="dc-dialog" role="dialog" aria-modal="true" aria-label={t('确认下载信息')} onClick={event => event.stopPropagation()} onSubmit={submit}>
        <div className="dc-head">
          <Download size={18} />
          <h2>{t('确认下载信息')}</h2>
          <button type="button" className="dc-close" aria-label={t('取消')} onClick={cancel}><X size={16} /></button>
        </div>
        <div className="dc-body">
          <p className="dc-source" title={request.seriesTitle}>
            {t('识别内容：{0}', [request.seriesTitle || '—'])}
            {request.totalEpisodes > 0 ? t(' · 共 {0} 集', [request.totalEpisodes]) : ''}
            {loadingMeta ? t(' · 正在读取已保存的设置…') : ''}
          </p>
          <label className="dc-field">
            <span className="dc-label">{t('剧集名称（不带季号）')}</span>
            <input
              type="text"
              className="input-field dc-input"
              value={form.seriesName}
              maxLength={80}
              placeholder={t('例如：闪婚老伴是豪门')}
              autoFocus
              onChange={event => { touched.current = true; setForm(prev => ({ ...prev, seriesName: event.target.value })); }}
            />
          </label>
          <div className="dc-row">
            <label className="dc-field">
              <span className="dc-label">{t('剧集季号')}</span>
              <input
                type="number" min="1" max="999" step="1" inputMode="numeric"
                className="input-field dc-input"
                value={form.season}
                onChange={event => { touched.current = true; setForm(prev => ({ ...prev, season: event.target.value })); }}
                onBlur={() => {
                  const value = Number(form.season);
                  if (!Number.isInteger(value) || value < 1) setForm(prev => ({ ...prev, season: 1 }));
                  else if (value > 999) setForm(prev => ({ ...prev, season: 999 }));
                }}
              />
            </label>
            <label className="dc-field">
              <span className="dc-label">{t('剧集偏移量')}</span>
              <input
                type="number" min="0" max="9999" step="1" inputMode="numeric"
                className="input-field dc-input"
                value={form.episodeOffset}
                onChange={event => { touched.current = true; setForm(prev => ({ ...prev, episodeOffset: event.target.value })); }}
                onBlur={() => {
                  const value = Number(form.episodeOffset);
                  if (!Number.isInteger(value) || value < 0) setForm(prev => ({ ...prev, episodeOffset: 0 }));
                  else if (value > 9999) setForm(prev => ({ ...prev, episodeOffset: 9999 }));
                }}
              />
            </label>
          </div>
          <div className="dc-preview" aria-label={t('保存路径预览')}>
            <div className="dc-preview-title">{t('保存路径预览（不含任何任务 ID）')}</div>
            <div className="dc-preview-row"><span>{t('分集第 1 集')}</span><code>{preview.episode.relative}</code></div>
            <div className="dc-preview-row"><span>{t('分集末集')}</span><code>{preview.exampleEpisode.relative}</code></div>
            <div className="dc-preview-row"><span>{t('整剧合并')}</span><code>{preview.merge.relative}</code></div>
            <p className="dc-hint">
              {t('没有识别到季号时默认第 1 季，偏移量默认 0；E 序号按最大集号补齐 {0} 位（最大集号 = 总集数 + 偏移量）。', [preview.width])}
            </p>
          </div>
          {error && <p className="dc-error" role="alert">{error}</p>}
        </div>
        <div className="dc-foot">
          <button type="button" className="btn btn-outline" onClick={cancel}>{t('取消')}</button>
          <button type="submit" className="btn btn-primary"><Download size={15} />{t('确认下载')}</button>
        </div>
      </form>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
