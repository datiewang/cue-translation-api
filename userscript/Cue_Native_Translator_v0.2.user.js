// ==UserScript==
// @name         Cue Native Translator
// @namespace    https://www.netflix.com/
// @version      0.2.0
// @description  Cue phase 2/3: Native Netflix subtitle capture, AI full-episode async batch translation, Shadow DOM #caption rendering aligned with Cue v0.3.3, timing offset, font scaling, font family & weight customization, native style sampling, multi-format export.
// @match        https://www.netflix.com/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  if (window.__cueNativeTranslatorV02) return;
  window.__cueNativeTranslatorV02 = true;

  const VERSION = '0.2.0';
  const ID = 'nf-subtitles-v3';
  const PREFIX = 'nf-subtitles-v3:';
  const STYLE_KEY = PREFIX + 'native-style';
  const AUTO_HIDE_MS = 2800;
  const MAX_BYTES = 2 * 1024 * 1024;
  const MAX_TOTAL = 8 * 1024 * 1024;
  const MAX_ENTRIES = 64;

  // Clean Subtitle Text Helper (Front-end guarantee: zero \n or \\n)
  function cleanSubtitleText(text) {
    return String(text || '')
      .replace(/\\[rn]/g, ' ')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // State
  const entries = [];
  const hashes = new Set();
  let totalBytes = 0;
  let watchId = '';
  let opened = false;
  let activeTab = 'style'; // 'style' | 'ai' | 'raw' | 'settings'
  let host = null;
  let shadow = null;
  let activeTrackId = '';
  let selectedEntryId = '';
  let statusMessage = '已就绪。请播放影片并打开原生字幕。';
  let requestMatches = 0;
  let captureErrors = 0;

  // Subtitle & Style State
  let offset = 0;
  let fontScale = 1;
  let nativeStyle = null;
  let lastText = null;
  let lastActivity = performance.now();
  let hoveringUI = false;
  let bilingualMode = false;

  // AI Job State
  let activeJobId = null;
  let pollIntervalTimer = null;
  let currentJobStatus = null; // job progress object
  let translatedResult = null; // completed translation payload
  let parsedCuesCache = null; // currently parsed cues from selected entry

  // Settings
  const DEFAULT_ENDPOINTS = [
    { label: 'Caddy 网关 (推荐)', url: 'https://remote.drycola.com/cue-api/v1' },
    { label: 'Tailscale 直连', url: 'https://faye.tailfb6ec.ts.net/cue-api/v1' },
    { label: '本机回环 (18092)', url: 'http://127.0.0.1:18092/cue-api/v1' }
  ];

  const FONT_FAMILY_MAP = {
    'default': '',
    'pingfang': '"PingFang SC", "Hiragino Sans GB", -apple-system, sans-serif',
    'noto-sans': '"Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", sans-serif',
    'songti': '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", serif',
    'yuanti': '"Yuanti SC", "STYuanti", "Hiragino Maru Gothic ProN", "PingFang SC", sans-serif',
    'kaiti': '"Kaiti SC", "STKaiti", "KaiTi", serif',
    'heiti': '"Heiti SC", "STHeiti", "Microsoft YaHei", sans-serif',
    'custom': ''
  };

  function getApiEndpoint() {
    return localStorage.getItem('cue_api_endpoint') || DEFAULT_ENDPOINTS[0].url;
  }
  function setApiEndpoint(val) {
    localStorage.setItem('cue_api_endpoint', val.trim().replace(/\/+$/, ''));
  }
  function getApiToken() {
    return localStorage.getItem('cue_api_token') || '';
  }
  function setApiToken(val) {
    localStorage.setItem('cue_api_token', val.trim());
  }
  function getSelectedModel() {
    return localStorage.getItem('cue_selected_model') || 'gemini-3.8-flash-low';
  }
  function setSelectedModel(val) {
    localStorage.setItem('cue_selected_model', val);
  }
  function getTargetLanguage() {
    return localStorage.getItem('cue_target_lang') || 'zh-Hans';
  }
  function setTargetLanguage(val) {
    localStorage.setItem('cue_target_lang', val);
  }
  function getFontFamilyChoice() {
    return localStorage.getItem('cue_font_family_choice') || 'default';
  }
  function setFontFamilyChoice(val) {
    localStorage.setItem('cue_font_family_choice', val);
  }
  function getCustomFontName() {
    return localStorage.getItem('cue_custom_font_name') || '';
  }
  function setCustomFontName(val) {
    localStorage.setItem('cue_custom_font_name', val.trim());
  }
  function getFontWeightChoice() {
    return localStorage.getItem('cue_font_weight_choice') || '600';
  }
  function setFontWeightChoice(val) {
    localStorage.setItem('cue_font_weight_choice', val);
  }
  function getBottomOffsetPercent() {
    const v = parseFloat(localStorage.getItem('cue_bottom_offset_percent'));
    return Number.isFinite(v) ? v : 0;
  }
  function setBottomOffsetPercent(val) {
    localStorage.setItem('cue_bottom_offset_percent', String(val));
  }

  let availableModels = [
    { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low · 极速省流)' },
    { id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium · 均衡推荐)' },
    { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High · 深度推理)' },
    { id: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low · 旗舰精翻)' },
    { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High · 旗舰至臻)' },
    { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
    { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra (OpenAI Codex)' }
  ];

  async function fetchRemoteModels() {
    try {
      const endpoint = getApiEndpoint();
      const token = getApiToken();
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      const resp = await fetch(`${endpoint}/models`, { headers, mode: 'cors' });
      if (resp.ok) {
        const data = await resp.json();
        if (data && Array.isArray(data.models)) {
          availableModels = data.models;
          renderModelOptions();
        }
      }
    } catch (e) {
      console.warn('[Cue] Could not fetch remote models:', e);
    }
  }

  // ===== SVG Icons =====
  const paths = {
    captions: `
      <rect x="2" y="5" width="20" height="14" rx="2"/>
      <path d="M10 10H8a2 2 0 0 0 0 4h2"/>
      <path d="M17 10h-2a2 2 0 0 0 0 4h2"/>
    `,
    sparkles: `
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>
    `,
    radar: `
      <circle cx="12" cy="12" r="9"/>
      <path d="M12 12 18.5 5.5"/>
      <circle cx="12" cy="12" r="3"/>
    `,
    settings: `
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
    `,
    clock: `
      <circle cx="12" cy="12" r="9"/>
      <path d="M12 7v5l3 2"/>
    `,
    type: `
      <path d="m4 19 6-14 6 14"/>
      <path d="M6 15h8"/>
      <path d="M17 12h5"/>
      <path d="M19.5 9.5v5"/>
    `,
    font: `
      <path d="M4 7V4h16v3"/>
      <path d="M9 20h6"/>
      <path d="M12 4v16"/>
    `,
    pipette: `
      <path d="m2 22 1-5 11-11"/>
      <path d="m9 6 9 9"/>
      <path d="M16 5 19 2a2 2 0 0 1 3 3l-3 3"/>
    `,
    reset: `
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>
      <path d="M3 3v5h5"/>
    `,
    close: `
      <path d="M18 6 6 18M6 6l12 12"/>
    `,
    minus: `
      <path d="M5 12h14"/>
    `,
    plus: `
      <path d="M5 12h14M12 5v14"/>
    `,
    layers: `
      <polygon points="12 2 2 7 12 12 22 7 12 2"/>
      <polyline points="2 17 12 22 22 17"/>
      <polyline points="2 12 12 17 22 12"/>
    `
  };

  function icon(name, size = 16) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);

  // ===== Storage Persistence =====
  function getWatchKey() {
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    return m ? m[1] : '';
  }

  function saveWatchState() {
    const wk = getWatchKey();
    if (!wk) return;
    try {
      localStorage.setItem(PREFIX + wk, JSON.stringify({
        offset,
        fontScale,
        bilingualMode
      }));
    } catch (e) {
      console.warn('[Cue] Save state failed:', e);
    }
  }

  function restoreWatchState() {
    const wk = getWatchKey();
    if (!wk) return;
    try {
      const saved = JSON.parse(localStorage.getItem(PREFIX + wk) || 'null');
      if (saved) {
        offset = Number(saved.offset) || 0;
        fontScale = Number(saved.fontScale) || 1;
        bilingualMode = Boolean(saved.bilingualMode);
      }
    } catch (e) {
      console.warn('[Cue] Restore state failed:', e);
    }
  }

  function loadNativeStyle() {
    try {
      nativeStyle = JSON.parse(localStorage.getItem(STYLE_KEY) || 'null');
    } catch (e) {
      nativeStyle = null;
    }
  }

  // ===== Network Interception for Netflix Subtitles =====
  const originalFetch = window.fetch;
  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;

  function safeHost(raw) {
    try { return new URL(String(raw), location.href).hostname; } catch { return ''; }
  }

  function isNetflixResource(raw) {
    const host = safeHost(raw);
    return /(^|\.)(netflix\.com|nflxvideo\.net|nflximg\.com|nflximg\.net|nflxext\.com)$/.test(host);
  }

  function shouldInspect(raw, contentType = '', sizeText = '') {
    if (!isNetflixResource(raw)) return false;
    const url = String(raw).split('?')[0];
    const hinted = /(?:subtitle|timedtext|webvtt|ttml|dfxp|\.vtt$|\.xml$|\.srt$)/i.test(url);
    const typed = /(?:text\/vtt|text\/plain|text\/xml|application\/(?:ttml|xml|vtt))/i.test(contentType);
    const nflxMedia = /(^|\.)nflxvideo\.net$/.test(safeHost(raw));
    const size = Number(sizeText);
    return hinted || typed || (nflxMedia && size > 0 && size <= MAX_BYTES);
  }

  function decodeBytes(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { return ''; }
  }

  function classifySubtitles(bytes) {
    const text = decodeBytes(bytes);
    const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 8192);
    if (/^WEBVTT(?:\s|$)/i.test(head)) return { ext: 'vtt', type: 'WebVTT', text };
    if (/<(?:[\w.-]+:)?tt(?:\s|>)/i.test(head) || /xmlns(?::\w+)?=["'][^"']*ttml/i.test(head)) {
      return { ext: 'ttml', type: 'TTML / DFXP', text };
    }
    if (/^\d+\s*\r?\n\d\d:\d\d:\d\d[,\.]\d+\s*-->/.test(head)) {
      return { ext: 'srt', type: 'SRT', text };
    }
    return null;
  }

  function hashBytes(bytes) {
    let hash = 2166136261;
    for (const b of bytes) hash = Math.imul(hash ^ b, 16777619);
    return `${bytes.length}-${(hash >>> 0).toString(16)}`;
  }

  async function sha256Text(text) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function countCueMarkers(type, text) {
    if (type === 'WebVTT' || type === 'SRT') return (text.match(/-->/g) || []).length;
    if (type === 'TTML / DFXP') return (text.match(/<(?:[\w.-]+:)?p(?:\s|>)/g) || []).length;
    return 0;
  }

  function storeCapturedEntry(raw, bytes, source, approximate = false) {
    if (!bytes || !bytes.length || bytes.length > MAX_BYTES) return null;
    const kind = classifySubtitles(bytes);
    if (!kind) return null;
    const signature = hashBytes(bytes);
    const already = entries.find((e) => e.signature === signature);
    if (already) return already;
    if (hashes.has(signature)) return null;
    hashes.add(signature);

    while (entries.length && (totalBytes + bytes.length > MAX_TOTAL || entries.length >= MAX_ENTRIES)) {
      const removed = entries.shift();
      totalBytes -= removed.bytes.length;
    }
    const entry = {
      id: `${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      signature, bytes, type: kind.type, ext: kind.ext, text: kind.text,
      count: countCueMarkers(kind.type, kind.text),
      source: source || 'network', host: safeHost(raw),
      approximate, watched: watchId, capturedAt: new Date().toISOString()
    };
    entries.push(entry);
    totalBytes += bytes.length;
    if (!selectedEntryId) {
      selectedEntryId = entry.id;
      parsedCuesCache = parseCuesFromEntry(entry);
    }
    statusMessage = `已捕获 ${entries.length} 个文本字幕响应（最新：${entry.count} 条）。`;
    render();
    return entry;
  }

  async function readLimitedResponse(response) {
    const clone = response.clone();
    const stream = clone.body;
    if (!stream || !stream.getReader) {
      const b = new Uint8Array(await clone.arrayBuffer());
      return b.length <= MAX_BYTES ? b : null;
    }
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        size += value.byteLength;
        if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
      const result = new Uint8Array(size);
      let off = 0;
      for (const chunk of chunks) { result.set(chunk, off); off += chunk.length; }
      return result;
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  function observeFetch(response, requestUrl, source = 'fetch') {
    try {
      const raw = response.url || requestUrl;
      const ct = response.headers?.get('content-type') || '';
      const length = response.headers?.get('content-length') || '';
      if (!response.ok || !shouldInspect(raw, ct, length)) return;
      requestMatches++;
      void readLimitedResponse(response).then((bytes) => {
        if (bytes && getWatchKey() === watchId) storeCapturedEntry(raw, bytes, source);
      }).catch(() => { captureErrors++; });
    } catch { captureErrors++; }
  }

  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const requestUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const outcome = Reflect.apply(originalFetch, this, args);
      return outcome.then((response) => {
        observeFetch(response, requestUrl);
        return response;
      });
    };
  }

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__cueProbeUrl = String(url || '');
    return Reflect.apply(xhrOpen, this, [method, url, ...rest]);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const requestUrl = this.__cueProbeUrl;
    if (isNetflixResource(requestUrl)) {
      this.addEventListener('loadend', () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          const ct = this.getResponseHeader('content-type') || '';
          const length = this.getResponseHeader('content-length') || '';
          if (!shouldInspect(this.responseURL || requestUrl, ct, length)) return;
          requestMatches++;
          const type = this.responseType;
          if (type === '' || type === 'text') {
            const text = this.responseText;
            if (text.length > MAX_BYTES) return;
            storeCapturedEntry(this.responseURL || requestUrl, new TextEncoder().encode(text), 'XHR', true);
          } else if (type === 'arraybuffer' && this.response?.byteLength <= MAX_BYTES) {
            storeCapturedEntry(this.responseURL || requestUrl, new Uint8Array(this.response), 'XHR');
          } else if (type === 'blob' && this.response?.size <= MAX_BYTES) {
            void this.response.arrayBuffer().then((buffer) => {
              storeCapturedEntry(this.responseURL || requestUrl, new Uint8Array(buffer), 'XHR');
            }).catch(() => { captureErrors++; });
          }
        } catch { captureErrors++; }
      }, { once: true });
    }
    return Reflect.apply(xhrSend, this, args);
  };

  function getPlayer() {
    try {
      const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
      const ids = api?.getAllPlayerSessionIds?.() || [];
      const preferred = ids.filter((id) => String(id).includes('watch'));
      const id = preferred.at(-1) || ids.at(-1);
      return id ? api.getVideoPlayerBySessionId(id) : null;
    } catch { return null; }
  }

  function getTracks() {
    const player = getPlayer();
    if (!player) return [];
    try {
      return (player.getTimedTextTrackList?.() || [])
        .filter((t) => t && !t.isNoneTrack && (t.trackId || t.new_track_id))
        .map((raw) => ({
          raw,
          id: String(raw.trackId || raw.new_track_id),
          lang: String(raw.bcp47 || raw.language || 'unknown'),
          label: String(raw.displayName || raw.bcp47 || raw.language || 'unknown')
        }));
    } catch { return []; }
  }

  function findResolvedSubtitleUrl(trackId) {
    const root = window.netflix?.player?.MediaSession;
    if (!root || !trackId) return null;
    const seen = new WeakSet();
    const stack = [{ node: root, depth: 0 }];
    let scanned = 0;
    while (stack.length && ++scanned <= 30000) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node) || depth > 12) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const t of node) {
          try {
            if (t?.trackId === trackId && Array.isArray(t?.urls)) {
              for (const v of t.urls) {
                const raw = typeof v === 'string' ? v : v?.url;
                if (raw && isNetflixResource(raw) && /^https:\/\//.test(raw)) return raw;
              }
            }
          } catch {}
        }
      }
      let keys;
      try { keys = Object.getOwnPropertyNames(node); } catch { continue; }
      for (const key of keys) {
        if (key === '__proto__') continue;
        let descriptor;
        try { descriptor = Object.getOwnPropertyDescriptor(node, key); } catch { continue; }
        if (descriptor && 'value' in descriptor && descriptor.value && typeof descriptor.value === 'object') {
          stack.push({ node: descriptor.value, depth: depth + 1 });
        }
      }
    }
    return null;
  }

  async function captureSelected() {
    const track = getTracks().find((t) => t.id === activeTrackId);
    if (!track) {
      statusMessage = '播放器尚未提供所选字幕轨道。请开始播放后刷新。';
      render();
      return;
    }
    statusMessage = `正在查找 ${track.label} 已加载的字幕地址…`;
    render();
    const url = findResolvedSubtitleUrl(track.id);
    if (!url) {
      statusMessage = '未找到该轨道已解析的字幕地址。请先在原生菜单切到此语言播放几秒。';
      render();
      return;
    }
    try {
      const resp = await originalFetch.call(window, url, { credentials: 'same-origin' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = await readLimitedResponse(resp);
      if (!bytes) throw new Error('文件过大或不支持流读取');
      const item = storeCapturedEntry(url, bytes, `播放器轨道 ${track.lang}`);
      if (!item) {
        statusMessage = '地址已找到，但返回内容不是可识别的明文 VTT/TTML/SRT。';
      } else {
        selectedEntryId = item.id;
        parsedCuesCache = parseCuesFromEntry(item);
        statusMessage = `成功获取 ${track.label}：${item.type}，共 ${item.count} 条字幕！`;
      }
    } catch (e) {
      statusMessage = `字幕获取失败：${e?.message || String(e)}`;
      captureErrors++;
    }
    render();
  }

  // ---------------- Subtitle Parsers (With Complete Newline Cleaning) ----------------
  function parseTimeSeconds(timeStr) {
    if (!timeStr) return 0;
    if (timeStr.endsWith('t')) {
      const ticks = parseInt(timeStr.slice(0, -1), 10);
      return ticks / 10000000;
    }
    const parts = timeStr.trim().split(':');
    if (parts.length === 3) {
      const h = parseFloat(parts[0]);
      const m = parseFloat(parts[1]);
      const s = parseFloat(parts[2].replace(',', '.'));
      return h * 3600 + m * 60 + s;
    }
    if (parts.length === 2) {
      const m = parseFloat(parts[0]);
      const s = parseFloat(parts[1].replace(',', '.'));
      return m * 60 + s;
    }
    return parseFloat(timeStr) || 0;
  }

  function formatTimeVtt(sec) {
    const totalMs = Math.max(0, Math.round(Number(sec || 0) * 1000));
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const mins = Math.floor(totalSec / 60) % 60;
    const hrs = Math.floor(totalSec / 3600);
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  function parseCuesFromEntry(entry) {
    if (!entry || !entry.text) return null;
    const text = entry.text;
    const cues = [];

    if (entry.type === 'TTML / DFXP') {
      try {
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(text, 'text/xml');
        let pElements = xmlDoc.getElementsByTagNameNS ? xmlDoc.getElementsByTagNameNS('*', 'p') : [];
        if (!pElements || pElements.length === 0) {
          pElements = xmlDoc.getElementsByTagName('p');
        }
        for (let i = 0; i < pElements.length; i++) {
          const p = pElements[i];
          const id = p.getAttribute('xml:id') || p.getAttribute('id') || `subtitle${i + 1}`;
          const begin = p.getAttribute('begin') || '00:00:00.000';
          const end = p.getAttribute('end') || '00:00:00.000';
          const region = p.getAttribute('region') || '';
          const style = p.getAttribute('style') || '';

          const cloneP = p.cloneNode(true);
          const rubyTextNodes = cloneP.querySelectorAll('[*|ruby="text"], [ruby="text"], span[tts\\:ruby="text"]');
          rubyTextNodes.forEach((node) => node.remove());

          // Replace br tags with space to prevent line break artifacts
          const brs = cloneP.querySelectorAll('br');
          brs.forEach((br) => br.replaceWith(' '));

          const rawText = cloneP.textContent;
          const cueText = cleanSubtitleText(rawText);

          cues.push({
            id,
            start: begin,
            end: end,
            startSec: parseTimeSeconds(begin),
            endSec: parseTimeSeconds(end),
            region,
            style,
            text: cueText
          });
        }
        cues.sort((a, b) => a.startSec - b.startSec);
        return { type: 'TTML', cues, xmlDoc };
      } catch (e) {
        console.error('Failed to parse TTML:', e);
      }
    }

    if (entry.type === 'WebVTT' || entry.type === 'SRT') {
      const lines = text.split(/\r?\n/);
      let idx = 0;
      let cueIdCounter = 1;
      while (idx < lines.length) {
        const line = lines[idx].trim();
        if (line.includes('-->')) {
          let cid = `subtitle${cueIdCounter++}`;
          if (idx > 0 && lines[idx - 1].trim() && !lines[idx - 1].includes('-->')) {
            cid = lines[idx - 1].trim();
          }
          const [startStr, endStr] = line.split('-->').map((s) => s.trim().split(' ')[0]);
          idx++;
          const textLines = [];
          while (idx < lines.length && lines[idx].trim()) {
            textLines.push(lines[idx]);
            idx++;
          }
          const rawText = textLines.join(' ');
          const cueText = cleanSubtitleText(rawText);
          cues.push({
            id: cid,
            start: startStr,
            end: endStr,
            startSec: parseTimeSeconds(startStr),
            endSec: parseTimeSeconds(endStr),
            text: cueText
          });
        } else {
          idx++;
        }
      }
      cues.sort((a, b) => a.startSec - b.startSec);
      return { type: entry.type, cues, xmlDoc: null };
    }
    return null;
  }

  // ---------------- Subtitle Synchronization (Cue v0.3.3 Binary Search) ----------------
  function getVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;
    videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    return videos[0];
  }

  function findSubtitle(time) {
    if (!parsedCuesCache || !parsedCuesCache.cues || !parsedCuesCache.cues.length) {
      return null;
    }
    const cues = parsedCuesCache.cues;
    let low = 0;
    let high = cues.length - 1;
    let found = -1;

    while (low <= high) {
      const mid = (low + high) >> 1;
      if (cues[mid].startSec <= time) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const cue = cues[found];
    return cue && time < cue.endSec ? cue : null;
  }

  // ---------------- Subtitle Appearance & Style (Aligned with Cue v0.3.3 + Font Controls) ----------------
  function getResolvedFontFamily(sampledFont) {
    const choice = getFontFamilyChoice();
    if (choice === 'custom') {
      const custom = getCustomFontName();
      if (custom) return `"${custom}", sans-serif`;
    } else if (choice !== 'default' && FONT_FAMILY_MAP[choice]) {
      return FONT_FAMILY_MAP[choice];
    }
    return sampledFont || '"Netflix Sans", "Helvetica Neue", "PingFang SC", "Hiragino Sans", sans-serif';
  }

  function applyCaptionStyle() {
    if (!shadow) return;
    const caption = shadow.getElementById('caption');
    if (!caption) return;

    const video = getVideo();
    const vr = video?.getBoundingClientRect();
    const validVideo = vr && vr.width > 0 && vr.height > 0;

    const ratio = nativeStyle?.referenceHeight && validVideo
      ? vr.height / nativeStyle.referenceHeight
      : 1;

    const style = nativeStyle;

    // 1. Font Family & Weight
    caption.style.fontFamily = getResolvedFontFamily(style?.fontFamily);
    caption.style.fontWeight = getFontWeightChoice() || style?.fontWeight || '600';
    caption.style.fontStyle = style?.fontStyle || 'normal';
    caption.style.color = style?.color || '#fff';
    caption.style.textShadow = style?.textShadow && style.textShadow !== 'none'
      ? style.textShadow
      : '0 0 7px #000, 0 2px 4px #000';
    caption.style.backgroundColor = style?.backgroundColor || 'transparent';
    caption.style.webkitTextStrokeWidth = style?.strokeWidth || '0px';
    caption.style.webkitTextStrokeColor = style?.strokeColor || 'transparent';
    caption.style.letterSpacing = style?.letterSpacing || 'normal';

    // 2. Font Size Formula
    caption.style.fontSize = Math.max(14, Math.min(100,
      (style?.fontPx || 30) * ratio * fontScale
    )) + 'px';

    caption.style.lineHeight = String(style?.lineRatio || 1.3);

    // 3. Vertical & Horizontal Position with bottomOffset adjustment
    const bottomOffsetRatio = getBottomOffsetPercent() / 100;
    const baseBottom = style?.bottomRatio ?? 0.14;
    const finalBottom = Math.max(0.02, Math.min(0.8, baseBottom + bottomOffsetRatio));

    if (validVideo) {
      const x = style?.centerRatio ?? 0.5;
      caption.style.left = (vr.left + vr.width * x) + 'px';
      caption.style.bottom = (window.innerHeight - vr.bottom + vr.height * finalBottom) + 'px';
      caption.style.width = Math.min(vr.width * 0.88, window.innerWidth * 0.94) + 'px';
    } else {
      caption.style.left = '50%';
      caption.style.bottom = (finalBottom * 100) + '%';
      caption.style.width = '88vw';
    }
  }

  function sampleNativeStyle() {
    const video = getVideo();
    const containers = Array.from(document.querySelectorAll('.player-timedtext-text-container'));
    const container = containers.find((el) => {
      const rect = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 &&
        st.display !== 'none' && st.visibility !== 'hidden' &&
        el.textContent.trim().length > 0;
    });

    if (!container || !video) {
      statusMessage = '请先开启 Netflix 自带字幕，并在字幕出现时点击采样。';
      render();
      return;
    }

    const spans = Array.from(container.querySelectorAll('span'));
    const sample = spans.reverse().find((el) =>
      el.textContent.trim() && el.getBoundingClientRect().height > 0
    ) || container;

    const style = getComputedStyle(sample);
    const box = container.getBoundingClientRect();
    const vr = video.getBoundingClientRect();
    const fontPx = parseFloat(style.fontSize);

    if (!fontPx || vr.height <= 0) {
      statusMessage = '无法读取原生字幕字号';
      render();
      return;
    }

    const lineHeight = parseFloat(style.lineHeight);

    nativeStyle = {
      fontFamily: style.fontFamily,
      fontWeight: style.fontWeight,
      fontStyle: style.fontStyle,
      fontPx,
      color: style.color,
      textShadow: style.textShadow,
      backgroundColor: style.backgroundColor,
      strokeWidth: style.webkitTextStrokeWidth,
      strokeColor: style.webkitTextStrokeColor,
      letterSpacing: style.letterSpacing,
      lineRatio: Number.isFinite(lineHeight) ? lineHeight / fontPx : 1.25,
      referenceHeight: vr.height,
      bottomRatio: Math.max(0, Math.min(0.8, (vr.bottom - box.bottom) / vr.height)),
      centerRatio: Math.max(0, Math.min(1, (box.left + box.width / 2 - vr.left) / vr.width))
    };

    try {
      localStorage.setItem(STYLE_KEY, JSON.stringify(nativeStyle));
    } catch (e) {
      console.warn('[Cue] Style save failed:', e);
    }

    statusMessage = '采样成功！可以关闭 Netflix 原生自带字幕。';
    render();
    applyCaptionStyle();
  }

  function restoreDefaultStyle() {
    nativeStyle = null;
    try {
      localStorage.removeItem(STYLE_KEY);
    } catch (e) {
      console.warn('[Cue]', e);
    }
    statusMessage = '已恢复默认字幕样式。';
    render();
    applyCaptionStyle();
  }

  // ===== Fullscreen & Mounting =====
  function ensureMounted() {
    if (!host) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const target = fs && fs.tagName !== 'VIDEO' ? fs : document.body;
    if (target && host.parentNode !== target) {
      target.appendChild(host);
    }
  }

  // ===== Subtitle Synchronization Loop (100ms) =====
  function update() {
    ensureMounted();

    const currentWatchKey = getWatchKey();
    if (currentWatchKey && currentWatchKey !== watchId) {
      watchId = currentWatchKey;
      restoreWatchState();
    }

    if (!shadow) return;
    const caption = shadow.getElementById('caption');
    if (!caption) return;

    const video = getVideo();
    if (!video || !parsedCuesCache || !parsedCuesCache.cues || !parsedCuesCache.cues.length) {
      if (lastText !== '') {
        caption.innerHTML = '';
        lastText = '';
      }
      return;
    }

    const time = video.currentTime - offset;
    const cue = findSubtitle(time);

    let html = '';
    if (cue) {
      const transMap = {};
      if (translatedResult && Array.isArray(translatedResult.translations)) {
        for (const item of translatedResult.translations) {
          transMap[item.id] = cleanSubtitleText(item.text);
        }
      }
      const transText = transMap[cue.id] || cleanSubtitleText(cue.text);
      const origText = cleanSubtitleText(cue.text);

      if (bilingualMode && transText !== origText) {
        html = `<div>${h(transText)}</div><div style="font-size:0.68em;color:#d6d6da;margin-top:4px;">${h(origText)}</div>`;
      } else {
        html = `<div>${h(transText)}</div>`;
      }
    }

    if (html !== lastText) {
      caption.innerHTML = html;
      lastText = html;
    }

    applyCaptionStyle();
  }

  // ===== Auto Hide Controls (2800ms) =====
  function recordActivity() {
    lastActivity = performance.now();
  }

  document.addEventListener('mousemove', recordActivity, { passive: true });
  document.addEventListener('touchstart', recordActivity, { passive: true });
  document.addEventListener('keydown', recordActivity, true);
  document.addEventListener('pointerdown', recordActivity, true);

  function nativeControlsVisible() {
    const el = document.querySelector(
      '.watch-video--bottom-controls-container,[data-uia="player-controls"],.PlayerControlsNeo__layout'
    );
    if (!el) return null;
    let node = el;
    while (node && node.nodeType === 1) {
      const css = getComputedStyle(node);
      if (css.display === 'none' || css.visibility === 'hidden' || Number(css.opacity) < 0.05) {
        return false;
      }
      node = node.parentElement;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
  }

  function updateControls() {
    if (!shadow) return;
    const toggle = shadow.getElementById('toggle');
    const panel = shadow.getElementById('panel');
    if (!toggle || !panel) return;

    const video = getVideo();
    const onWatchPage = /^\/watch\/\d+/.test(location.pathname);

    // Keep visible if not on watch page, video paused, or translation actively running
    const isJobRunning = activeJobId && currentJobStatus && currentJobStatus.percent < 100;
    if (!onWatchPage || !video || video.paused || isJobRunning) {
      toggle.classList.remove('cue-hidden');
      panel.classList.remove('cue-hidden');
      return;
    }

    const recent = performance.now() - lastActivity < AUTO_HIDE_MS;
    const netflixVisible = nativeControlsVisible();
    const show = hoveringUI || (recent && netflixVisible !== false);

    toggle.classList.toggle('cue-hidden', !show);
    panel.classList.toggle('cue-hidden', !show);

    if (!show && opened) {
      opened = false;
      panel.hidden = true;
      toggle.classList.remove('active');
    }
  }

  // ===== Timing Offset & Font Scale Adjustments =====
  function adjustOffset(delta) {
    offset = Math.round((offset + delta) * 10) / 10;
    saveWatchState();
    render();
    update();
    recordActivity();
  }

  function adjustFontScale(delta) {
    fontScale = Math.max(0.5, Math.min(2, Math.round((fontScale + delta) * 100) / 100));
    saveWatchState();
    render();
    applyCaptionStyle();
    recordActivity();
  }

  function adjustBottomOffset(delta) {
    const cur = getBottomOffsetPercent();
    const next = Math.max(-20, Math.min(30, cur + delta));
    setBottomOffsetPercent(next);
    render();
    applyCaptionStyle();
    recordActivity();
  }

  // Keyboard Shortcuts (Option + [ / ], Option + Shift + [ / ])
  document.addEventListener('keydown', (event) => {
    if (!event.altKey || event.metaKey || event.ctrlKey || event.repeat) return;
    if (event.target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;

    const step = event.shiftKey ? 0.5 : 0.1;
    if (event.code === 'BracketLeft') {
      event.preventDefault();
      adjustOffset(-step);
    } else if (event.code === 'BracketRight') {
      event.preventDefault();
      adjustOffset(step);
    }
  });

  // Fullscreen Events
  document.addEventListener('fullscreenchange', ensureMounted);
  document.addEventListener('webkitfullscreenchange', ensureMounted);

  // ---------------- AI Job Actions ----------------
  async function startAiTranslation() {
    const entry = entries.find((e) => e.id === selectedEntryId) || entries[entries.length - 1];
    if (!entry) {
      alert('尚未捕获到有效字幕。请在 Netflix 原生菜单开启字幕并播放数秒。');
      return;
    }
    const parsed = parseCuesFromEntry(entry);
    if (!parsed || !parsed.cues.length) {
      alert('解析字幕失败，请确保所选轨道包含有效明文字幕。');
      return;
    }
    parsedCuesCache = parsed;

    const endpoint = getApiEndpoint();
    const token = getApiToken();
    const model = getSelectedModel();
    const targetLang = getTargetLanguage();

    const fingerprint = await sha256Text(entry.text);
    const payload = {
      schema: 'cue-job-request-v1',
      videoId: watchId || 'unknown',
      sourceFingerprint: fingerprint,
      sourceLanguage: 'ja',
      targetLanguage: targetLang,
      model: model,
      batchSize: 180,
      concurrency: 2,
      cues: parsed.cues.map(({ id, start, end, text }) => ({ id, start, end, text: cleanSubtitleText(text) }))
    };

    statusMessage = `正在提交整集翻译任务（共 ${parsed.cues.length} 条字幕）...`;
    render();

    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Requested-With': 'CueNativeTranslator'
      };
      if (token) headers['X-Cue-Token'] = token;

      const resp = await fetch(`${endpoint}/jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        mode: 'cors'
      });

      if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`HTTP ${resp.status}: ${err}`);
      }

      const jobData = await resp.json();
      activeJobId = jobData.jobId;
      currentJobStatus = jobData.progress || {
        completedBatches: 0,
        totalBatches: Math.ceil(parsed.cues.length / 180),
        completedCues: 0,
        totalCues: parsed.cues.length,
        percent: 0,
        message: '任务已创建'
      };

      if (jobData.status === 'completed') {
        if (Array.isArray(jobData.translations)) {
          for (const item of jobData.translations) item.text = cleanSubtitleText(item.text);
        }
        translatedResult = jobData;
        statusMessage = `✅ 翻译秒级完成（命中 SQLite 缓存，共 ${jobData.translations?.length || 0} 条）！`;
        render();
        return;
      }

      startPollingJob(activeJobId);
    } catch (e) {
      statusMessage = `提交任务失败：${e.message || String(e)}`;
      render();
    }
  }

  function startPollingJob(jobId) {
    if (pollIntervalTimer) clearInterval(pollIntervalTimer);
    const endpoint = getApiEndpoint();
    const token = getApiToken();

    pollIntervalTimer = setInterval(async () => {
      try {
        const headers = { 'X-Requested-With': 'CueNativeTranslator' };
        if (token) headers['X-Cue-Token'] = token;
        const resp = await fetch(`${endpoint}/jobs/${jobId}`, { headers, mode: 'cors' });
        if (!resp.ok) return;

        const data = await resp.json();
        currentJobStatus = data.progress;

        if (data.status === 'completed') {
          clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          if (Array.isArray(data.translations)) {
            for (const item of data.translations) item.text = cleanSubtitleText(item.text);
          }
          translatedResult = data;
          statusMessage = `✅ 翻译完成！共 ${data.translations?.length || 0} 条。已自动同步屏幕字幕。`;
          render();
        } else if (data.status === 'cancelled') {
          clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          statusMessage = '任务已取消。';
          render();
        } else if (data.status === 'failed') {
          clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          statusMessage = `翻译失败: ${data.error || '未知错误'}`;
          render();
        } else {
          statusMessage = data.progress?.message || '正在后台并发翻译中...';
          render();
        }
      } catch (e) {
        console.warn('[Cue] Poll error:', e);
      }
    }, 1500);
  }

  async function cancelAiJob() {
    if (!activeJobId) return;
    try {
      const endpoint = getApiEndpoint();
      const token = getApiToken();
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      await fetch(`${endpoint}/jobs/${activeJobId}/cancel`, {
        method: 'POST',
        headers,
        mode: 'cors'
      });
      if (pollIntervalTimer) clearInterval(pollIntervalTimer);
      pollIntervalTimer = null;
      statusMessage = '已取消翻译任务。';
      render();
    } catch (e) {
      alert(`取消失败: ${e.message}`);
    }
  }

  // ---------------- Export & Downloads ----------------
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function baseName() { return `cue-${watchId || 'unknown'}`; }

  function downloadEntry(id) {
    const item = entries.find((e) => e.id === id);
    if (!item) return;
    const index = entries.indexOf(item) + 1;
    const name = `${baseName()}-native-${String(index).padStart(2, '0')}.${item.ext}`;
    downloadBlob(new Blob([item.bytes], { type: 'application/octet-stream' }), name);
  }

  function buildVttContent(cues, translationsMap, mode = 'translated') {
    let out = 'WEBVTT\n\n';
    for (const cue of cues) {
      const rawTrans = translationsMap ? translationsMap[cue.id] : null;
      const trans = cleanSubtitleText(rawTrans);
      const orig = cleanSubtitleText(cue.text);
      let body = '';
      if (mode === 'bilingual') {
        body = trans ? `${trans}\n${orig}` : orig;
      } else {
        body = trans || orig;
      }
      out += `${cue.id}\n${formatTimeVtt(cue.startSec)} --> ${formatTimeVtt(cue.endSec)}\n${body}\n\n`;
    }
    return out;
  }

  function downloadTranslatedVtt() {
    if (!parsedCuesCache || !translatedResult) return;
    const transMap = {};
    for (const item of (translatedResult.translations || [])) transMap[item.id] = cleanSubtitleText(item.text);
    const vtt = buildVttContent(parsedCuesCache.cues, transMap, bilingualMode ? 'bilingual' : 'translated');
    downloadBlob(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }), `${baseName()}-ai-${getTargetLanguage()}.vtt`);
  }

  function downloadTranslatedTtml() {
    if (!parsedCuesCache || !translatedResult || !parsedCuesCache.xmlDoc) {
      alert('当前轨道不是 TTML 格式，请下载 .vtt 格式。');
      return;
    }
    const transMap = {};
    for (const item of (translatedResult.translations || [])) transMap[item.id] = cleanSubtitleText(item.text);

    const clonedDoc = parsedCuesCache.xmlDoc.cloneNode(true);
    let pElements = clonedDoc.getElementsByTagNameNS ? clonedDoc.getElementsByTagNameNS('*', 'p') : [];
    if (!pElements || pElements.length === 0) {
      pElements = clonedDoc.getElementsByTagName('p');
    }
    for (let i = 0; i < pElements.length; i++) {
      const p = pElements[i];
      const id = p.getAttribute('xml:id') || p.getAttribute('id') || `subtitle${i + 1}`;
      if (transMap[id]) {
        while (p.firstChild) p.removeChild(p.firstChild);
        p.textContent = cleanSubtitleText(transMap[id]);
      }
    }
    const serializer = new XMLSerializer();
    const xmlText = serializer.serializeToString(clonedDoc);
    downloadBlob(new Blob([xmlText], { type: 'application/xml;charset=utf-8' }), `${baseName()}-ai-${getTargetLanguage()}.ttml`);
  }

  function downloadTranslatedJson() {
    if (!translatedResult) return;
    downloadBlob(new Blob([JSON.stringify(translatedResult, null, 2)], { type: 'application/json;charset=utf-8' }),
      `${baseName()}-ai-translation.json`);
  }

  function downloadDiagnostics() {
    const out = {
      schema: 'cue-native-probe-v1', version: VERSION,
      videoId: watchId || null,
      capturedResponses: entries.length,
      candidateRequests: requestMatches,
      captureErrors,
      fullTrackVerified: false,
      tracks: getTracks().map(({ id, lang, label }) => ({ id, lang, label })),
      entries: entries.map(({ id, type, count, bytes, source, host, approximate, capturedAt }) => ({
        id, type, cueMarkers: count, bytes: bytes.length, source, host,
        byteExact: !approximate, capturedAt
      }))
    };
    downloadBlob(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json;charset=utf-8' }),
      `${baseName()}-diagnostic.json`);
  }

  // ---------------- UI Rendering ----------------
  function renderModelOptions() {
    if (!shadow) return;
    const modelSelect = shadow.getElementById('ai-model');
    if (!modelSelect) return;
    const curModel = getSelectedModel();
    modelSelect.innerHTML = availableModels.map((m) =>
      `<option value="${h(m.id)}" ${m.id === curModel ? 'selected' : ''}>${h(m.name || m.id)}</option>`
    ).join('');
  }

  function render() {
    if (!shadow) return;
    const panel = shadow.getElementById('panel');
    const toggle = shadow.getElementById('toggle');
    const toggleText = shadow.getElementById('toggle-text');
    if (!panel || !toggle) return;

    // Toggle button text
    if (activeJobId && currentJobStatus && currentJobStatus.percent < 100) {
      toggleText.textContent = `Cue · ${currentJobStatus.percent.toFixed(0)}%`;
    } else if (translatedResult) {
      toggleText.textContent = bilingualMode ? 'Cue · 双语' : 'Cue · 译文';
    } else if (entries.length > 0) {
      toggleText.textContent = `Cue · ${entries.length}`;
    } else {
      toggleText.textContent = 'Cue';
    }

    panel.hidden = !opened;
    toggle.classList.toggle('active', opened);
    if (!opened) return;

    // Active tab
    shadow.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === activeTab);
    });
    shadow.getElementById('tab-style').hidden = activeTab !== 'style';
    shadow.getElementById('tab-ai').hidden = activeTab !== 'ai';
    shadow.getElementById('tab-raw').hidden = activeTab !== 'raw';
    shadow.getElementById('tab-settings').hidden = activeTab !== 'settings';

    // Status message
    shadow.getElementById('status').textContent = statusMessage;

    // Style Tab Values
    shadow.getElementById('val-offset').textContent = (offset >= 0 ? '+' : '') + offset.toFixed(1) + 's';
    shadow.getElementById('val-size').textContent = Math.round(fontScale * 100) + '%';
    const bottomOff = getBottomOffsetPercent();
    shadow.getElementById('val-bottom').textContent = (bottomOff >= 0 ? '+' : '') + bottomOff + '%';

    const curFontChoice = getFontFamilyChoice();
    const selFont = shadow.getElementById('sel-font-family');
    if (selFont) selFont.value = curFontChoice;
    const inpCustomFontWrap = shadow.getElementById('wrap-custom-font');
    if (inpCustomFontWrap) inpCustomFontWrap.hidden = curFontChoice !== 'custom';
    const inpCustomFont = shadow.getElementById('inp-custom-font');
    if (inpCustomFont) inpCustomFont.value = getCustomFontName();

    const curWeight = getFontWeightChoice();
    shadow.querySelectorAll('.weight-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.weight === curWeight);
    });

    const btnBilingual = shadow.getElementById('btn-toggle-bilingual');
    if (btnBilingual) {
      btnBilingual.classList.toggle('active', bilingualMode);
      btnBilingual.textContent = bilingualMode ? '同屏双语 (译文在上)' : '单语译文模式';
    }

    // AI Tab Values
    const entrySelect = shadow.getElementById('ai-entry-select');
    if (entrySelect) {
      entrySelect.innerHTML = entries.length
        ? entries.map((e, idx) => `<option value="${h(e.id)}" ${e.id === selectedEntryId ? 'selected' : ''}>#${idx + 1}: ${h(e.type)} (${e.count} 条 · ${(e.bytes.length / 1024).toFixed(1)} KB)</option>`).join('')
        : '<option value="">暂未捕获字幕</option>';
    }

    const progWrap = shadow.getElementById('progress-wrap');
    if (currentJobStatus) {
      progWrap.hidden = false;
      const pct = Math.min(100, Math.max(0, currentJobStatus.percent || 0));
      shadow.getElementById('progress-bar').style.width = `${pct}%`;
      shadow.getElementById('progress-text').textContent =
        `${pct.toFixed(1)}% · 已完成 ${currentJobStatus.completedBatches}/${currentJobStatus.totalBatches} 批 (${currentJobStatus.completedCues}/${currentJobStatus.totalCues} 条) · 耗时 ${((currentJobStatus.elapsedMs || 0) / 1000).toFixed(1)}s`;
      shadow.getElementById('btn-cancel-ai').hidden = !activeJobId || (currentJobStatus.percent >= 100);
    } else {
      progWrap.hidden = true;
    }

    const completeActions = shadow.getElementById('ai-complete-actions');
    if (completeActions) completeActions.hidden = !translatedResult;

    // RAW Tab Values
    const tracks = getTracks();
    if (!tracks.some((t) => t.id === activeTrackId)) activeTrackId = tracks[0]?.id || '';
    const trackSelect = shadow.getElementById('tracks');
    if (trackSelect) {
      trackSelect.innerHTML = tracks.length
        ? tracks.map((t) => `<option value="${h(t.id)}" ${t.id === activeTrackId ? 'selected' : ''}>${h(t.label)} (${h(t.lang)})</option>`).join('')
        : '<option value="">等待 Netflix 播放器加载字幕轨道…</option>';
    }

    const list = shadow.getElementById('list');
    if (list) {
      list.innerHTML = entries.length ? entries.map((item, idx) => `
        <div class="entry">
          <div><b>${idx + 1}. ${h(item.type)}</b><small>${h(item.source)} · ${(item.bytes.length / 1024).toFixed(1)} KB</small></div>
          <small>${item.count} 条时间轴标记 · ${item.approximate ? '文本重编码' : '响应字节保留'}</small>
          <div style="display:flex;gap:4px;margin-top:4px;">
            <button data-save="${h(item.id)}" style="flex:1">保存原始响应</button>
            <button data-use-ai="${h(item.id)}" style="flex:1" class="btn-primary">选为源字幕</button>
          </div>
        </div>`).join('') : '<p class="hint">尚未捕获文本字幕。打开原生字幕并播放几秒，必要时刷新页面。</p>';
    }
  }

  function initUI() {
    if (!document.body || host || !getWatchKey()) return;

    host = document.createElement('div');
    host.id = ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';

    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host {
          --cue-bg: #1b1c20;
          --cue-elevated: #292a30;
          --cue-hover: #383940;
          --cue-border: #3c3d44;
          --cue-text: #f5f5f6;
          --cue-muted: #96979f;
          --cue-accent: #e50914;
        }

        * { box-sizing: border-box; }
        [hidden] { display: none !important; }

        button, select, input {
          font: inherit;
          color: var(--cue-text);
          -webkit-tap-highlight-color: transparent;
        }

        button {
          cursor: pointer;
          border: 1px solid var(--cue-border);
          border-radius: 8px;
          background: var(--cue-elevated);
          transition: background .15s, border-color .15s, transform .1s;
        }

        button:hover {
          background: var(--cue-hover);
          border-color: #666872;
        }

        button:active {
          transform: scale(.97);
        }

        button.btn-primary {
          background: var(--cue-accent);
          border-color: var(--cue-accent);
          color: #fff;
          font-weight: 650;
        }

        button.btn-primary:hover {
          background: #b90912;
          border-color: #b90912;
        }

        button.btn-success {
          background: #2e7d32;
          border-color: #2e7d32;
          color: #fff;
          font-weight: 650;
        }

        select, input[type="text"], input[type="password"] {
          background: #24252a;
          border: 1px solid var(--cue-border);
          border-radius: 8px;
          padding: 7px 10px;
          width: 100%;
          outline: none;
        }

        select:focus, input:focus {
          border-color: var(--cue-accent);
        }

        /* Subtitle Overlay Layer (Pure drop shadow, no box background) */
        #caption {
          position: fixed;
          left: 50%;
          bottom: 14%;
          transform: translateX(-50%);
          width: 88vw;
          color: white;
          text-align: center;
          font-family: "Netflix Sans", "Helvetica Neue", "PingFang SC", "Hiragino Sans", sans-serif;
          font-size: 30px;
          font-weight: 600;
          line-height: 1.3;
          white-space: pre-line;
          overflow-wrap: anywhere;
          text-shadow: 0 0 7px #000, 0 2px 4px #000;
          pointer-events: none;
          user-select: none;
        }

        /* Floating Capsule Trigger */
        #toggle {
          position: fixed;
          top: 85px;
          right: 24px;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          min-height: 36px;
          padding: 8px 14px;
          border: 1px solid rgba(255,255,255,.18);
          border-radius: 999px;
          background: rgba(27,28,32,.91);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          color: var(--cue-text);
          font-size: 12px;
          font-weight: 650;
          letter-spacing: .2px;
          box-shadow: 0 4px 18px rgba(0,0,0,.5);
          pointer-events: auto;
          transition: background .2s, opacity .22s, visibility .22s, transform .2s;
        }

        #toggle:hover, #toggle.active {
          background: rgba(56,57,64,.96);
        }

        /* Control Panel */
        #panel {
          position: fixed;
          top: 132px;
          right: 24px;
          width: 340px;
          max-width: calc(100vw - 32px);
          max-height: calc(100vh - 155px);
          overflow-y: auto;
          padding: 16px;
          border: 1px solid var(--cue-border);
          border-radius: 16px;
          background: rgba(27,28,32,.97);
          color: var(--cue-text);
          font: 12.5px -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", sans-serif;
          box-shadow: 0 16px 44px rgba(0,0,0,.75);
          backdrop-filter: blur(20px);
          -webkit-backdrop-filter: blur(20px);
          pointer-events: auto;
          transition: opacity .22s, visibility .22s;
        }

        #toggle.cue-hidden, #panel.cue-hidden {
          opacity: 0;
          visibility: hidden;
          pointer-events: none;
        }

        .header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 12px;
        }

        .header-left {
          display: flex;
          align-items: center;
          gap: 9px;
        }

        .header-icon {
          width: 32px;
          height: 32px;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #fff;
          background: #b90912;
          border-radius: 8px;
        }

        .title {
          font-size: 15px;
          font-weight: 650;
          line-height: 1.2;
        }

        .subtitle {
          margin-top: 2px;
          font-size: 9.5px;
          color: var(--cue-muted);
          letter-spacing: .7px;
        }

        .icon-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 28px;
          height: 28px;
          border: 0;
          border-radius: 6px;
          color: var(--cue-muted);
          background: transparent;
        }

        .icon-btn:hover {
          background: var(--cue-hover);
          color: #fff;
        }

        /* Tabs */
        .tabs {
          display: flex;
          gap: 4px;
          border-bottom: 1px solid var(--cue-border);
          padding-bottom: 8px;
          margin-bottom: 12px;
        }

        .tab-btn {
          flex: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 4px;
          background: transparent;
          border: 0;
          border-radius: 6px;
          padding: 6px 3px;
          font-size: 11px;
          color: var(--cue-muted);
          transition: background .15s, color .15s;
        }

        .tab-btn:hover {
          background: var(--cue-hover);
          color: var(--cue-text);
        }

        .tab-btn.active {
          background: var(--cue-elevated);
          color: #fff;
          font-weight: 600;
        }

        /* Form elements & sections */
        .section {
          margin-top: 14px;
        }

        .section-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 8px;
        }

        .section-title {
          display: flex;
          align-items: center;
          gap: 6px;
          color: #d6d6da;
          font-size: 12px;
          font-weight: 500;
        }

        .value {
          color: var(--cue-text);
          font-variant-numeric: tabular-nums;
          font-size: 12.5px;
          font-weight: 650;
        }

        .grid4 {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 5px;
        }

        .step-button {
          min-height: 32px;
          padding: 6px 2px;
          border: 1px solid var(--cue-border);
          border-radius: 7px;
          background: var(--cue-elevated);
          color: #e4e4e7;
          font-size: 11.5px;
          font-weight: 550;
          font-variant-numeric: tabular-nums;
        }

        .step-button:hover { background: var(--cue-hover); }

        .btn-row {
          display: flex;
          gap: 6px;
          margin-top: 8px;
        }

        .btn-full {
          width: 100%;
          min-height: 34px;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          font-size: 11.5px;
          padding: 6px 10px;
        }

        .segmented {
          display: flex;
          gap: 4px;
          background: #141518;
          padding: 3px;
          border-radius: 8px;
          border: 1px solid var(--cue-border);
        }

        .segmented button {
          flex: 1;
          border: 0;
          background: transparent;
          font-size: 11px;
          padding: 5px 2px;
          border-radius: 6px;
          color: var(--cue-muted);
        }

        .segmented button.active {
          background: var(--cue-elevated);
          color: #fff;
          font-weight: 600;
        }

        .divider {
          height: 1px;
          margin: 14px 0 10px;
          background: var(--cue-border);
        }

        #status {
          margin-bottom: 12px;
          padding: 8px 10px;
          border-radius: 8px;
          background: #25262b;
          color: var(--cue-muted);
          font-size: 11px;
          line-height: 1.45;
          white-space: pre-line;
          overflow-wrap: anywhere;
          border-left: 3px solid var(--cue-accent);
        }

        .form-group {
          margin-bottom: 10px;
        }

        .form-group label {
          display: block;
          font-size: 11px;
          color: var(--cue-muted);
          margin-bottom: 4px;
        }

        .progress-box {
          background: #25262b;
          border-radius: 8px;
          padding: 10px;
          border: 1px solid var(--cue-border);
          margin: 10px 0;
        }

        .progress-track {
          height: 7px;
          background: #151518;
          border-radius: 4px;
          overflow: hidden;
          margin: 6px 0;
        }

        .progress-bar {
          height: 100%;
          width: 0%;
          background: linear-gradient(90deg, #e50914, #ff5252);
          transition: width .3s ease;
        }

        .entry {
          display: flex;
          flex-direction: column;
          gap: 4px;
          background: #24252a;
          border: 1px solid var(--cue-border);
          border-radius: 8px;
          padding: 8px;
          margin: 6px 0;
        }

        .entry div {
          display: flex;
          justify-content: space-between;
          align-items: center;
        }

        .hint {
          color: var(--cue-muted);
          font-size: 10.5px;
          line-height: 1.4;
          margin: 6px 0;
        }
      </style>

      <div id="caption"></div>

      <button id="toggle" aria-label="Cue 字幕设置" title="Cue">
        ${icon('captions', 16)}
        <span id="toggle-text">Cue</span>
      </button>

      <div id="panel" hidden>
        <div class="header">
          <div class="header-left">
            <div class="header-icon">${icon('captions', 18)}</div>
            <div>
              <div class="title">Cue</div>
              <div class="subtitle">AI SUBTITLES · V${VERSION}</div>
            </div>
          </div>
          <button id="close" class="icon-btn" title="关闭面板" aria-label="关闭面板">
            ${icon('close', 16)}
          </button>
        </div>

        <div class="tabs">
          <button class="tab-btn active" data-tab="style">${icon('type', 13)} 样式</button>
          <button class="tab-btn" data-tab="ai">${icon('sparkles', 13)} AI 翻译</button>
          <button class="tab-btn" data-tab="raw">${icon('radar', 13)} 原生捕获</button>
          <button class="tab-btn" data-tab="settings">${icon('settings', 13)} 设置</button>
        </div>

        <div id="status"></div>

        <!-- TAB 1: SUBTITLE STYLE & CONTROLS (Cue v0.3.3 + Font Family/Weight) -->
        <div id="tab-style">
          <!-- Timing Offset -->
          <div class="section" style="margin-top:0">
            <div class="section-head">
              <div class="section-title">${icon('clock', 14)} <span>时间偏移 (Option + [ / ])</span></div>
              <span id="val-offset" class="value">+0.0s</span>
            </div>
            <div class="grid4">
              <button id="btn-offset-m5" class="step-button" title="提前 0.5 秒">−0.5</button>
              <button id="btn-offset-m1" class="step-button" title="提前 0.1 秒">−0.1</button>
              <button id="btn-offset-p1" class="step-button" title="延后 0.1 秒">+0.1</button>
              <button id="btn-offset-p5" class="step-button" title="延后 0.5 秒">+0.5</button>
            </div>
            <div class="btn-row">
              <button id="btn-offset-reset" class="btn-full" style="flex:1">${icon('reset', 13)} 重置偏移</button>
              <button id="btn-toggle-bilingual" class="btn-full" style="flex:1">${icon('layers', 13)} 单语/双语</button>
            </div>
          </div>

          <!-- Font Scale -->
          <div class="section">
            <div class="section-head">
              <div class="section-title">${icon('type', 14)} <span>字幕字号缩放</span></div>
              <span id="val-size" class="value">100%</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <button id="btn-font-smaller" class="step-button" style="flex:1" title="缩小字号">− 5%</button>
              <button id="btn-font-reset" class="step-button" style="flex:1" title="重置 100%">重置</button>
              <button id="btn-font-bigger" class="step-button" style="flex:1" title="放大字号">+ 5%</button>
            </div>
          </div>

          <!-- Font Family & Weight -->
          <div class="section">
            <div class="section-head">
              <div class="section-title">${icon('font', 14)} <span>字体选择 (Font Family)</span></div>
            </div>
            <select id="sel-font-family">
              <option value="default">跟随默认 / 原生采样</option>
              <option value="pingfang">苹方 (PingFang SC)</option>
              <option value="noto-sans">思源黑体 (Noto Sans SC)</option>
              <option value="songti">思源宋体 / 宋体 (Songti SC)</option>
              <option value="yuanti">圆体 (Yuanti SC)</option>
              <option value="kaiti">楷体 (Kaiti SC)</option>
              <option value="heiti">系统黑体 / 微软雅黑</option>
              <option value="custom">自定义字体...</option>
            </select>
            <div id="wrap-custom-font" class="form-group" hidden style="margin-top:6px;">
              <input type="text" id="inp-custom-font" placeholder="输入本机字体名 (例如 LXGW WenKai)" />
            </div>

            <div class="section-head" style="margin-top:8px;">
              <span style="font-size:11px;color:var(--cue-muted);">字重选择 (Font Weight)</span>
            </div>
            <div class="segmented">
              <button class="weight-btn" data-weight="400">常规 (400)</button>
              <button class="weight-btn" data-weight="500">适中 (500)</button>
              <button class="weight-btn active" data-weight="600">半粗 (600)</button>
              <button class="weight-btn" data-weight="700">粗体 (700)</button>
            </div>
          </div>

          <!-- Bottom Position Adjustment -->
          <div class="section">
            <div class="section-head">
              <div class="section-title"><span>垂直高度 (底部距离微调)</span></div>
              <span id="val-bottom" class="value">+0%</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <button id="btn-bottom-down" class="step-button" style="flex:1" title="下移字幕">− 2%</button>
              <button id="btn-bottom-reset" class="step-button" style="flex:1" title="重置位置">默认位置</button>
              <button id="btn-bottom-up" class="step-button" style="flex:1" title="上移字幕">+ 2%</button>
            </div>
          </div>

          <div class="divider"></div>

          <!-- Netflix Sampling & Reset -->
          <button id="btn-sample-style" class="btn-full" style="margin-bottom:6px;">
            ${icon('pipette', 14)} <span>采样 Netflix 原生字幕样式</span>
          </button>
          <button id="btn-default-style" class="btn-full">
            ${icon('reset', 14)} <span>恢复默认字幕样式</span>
          </button>
        </div>

        <!-- TAB 2: AI TRANSLATION -->
        <div id="tab-ai" hidden>
          <div class="form-group">
            <label for="ai-entry-select">源字幕文件</label>
            <select id="ai-entry-select"></select>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
            <div class="form-group">
              <label for="ai-model">AI 模型</label>
              <select id="ai-model"></select>
            </div>
            <div class="form-group">
              <label for="ai-target-lang">目标语言</label>
              <select id="ai-target-lang">
                <option value="zh-Hans">简体中文 (zh-Hans)</option>
                <option value="zh-Hant">繁体中文 (zh-Hant)</option>
                <option value="en">英语 (en)</option>
                <option value="ja">日语 (ja)</option>
              </select>
            </div>
          </div>

          <div style="display:flex;gap:6px;margin:8px 0;">
            <button id="btn-start-ai" class="btn-primary" style="flex:1;min-height:36px;">🚀 开始全片 AI 翻译</button>
            <button id="btn-cancel-ai" hidden style="background:#555;min-height:36px;padding:0 12px;">取消</button>
          </div>

          <!-- Progress Bar -->
          <div id="progress-wrap" class="progress-box" hidden>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <small><b>并发翻译进度</b></small>
              <small id="progress-text">0%</small>
            </div>
            <div class="progress-track"><div id="progress-bar" class="progress-bar"></div></div>
          </div>

          <!-- Export Actions -->
          <div id="ai-complete-actions" hidden style="margin-top:10px;padding-top:10px;border-top:1px solid var(--cue-border)">
            <div style="font-weight:600;font-size:11.5px;color:#4caf50;margin-bottom:6px">🎉 翻译已完成，可导出备份：</div>
            <div style="display:flex;gap:5px;">
              <button id="btn-dl-vtt" style="flex:1;padding:6px 2px;">下载 .vtt</button>
              <button id="btn-dl-ttml" style="flex:1;padding:6px 2px;">下载 .ttml</button>
              <button id="btn-dl-json" style="flex:1;padding:6px 2px;">下载 .json</button>
            </div>
          </div>
        </div>

        <!-- TAB 3: RAW PROBE -->
        <div id="tab-raw" hidden>
          <div class="form-group">
            <label for="tracks">播放器字幕轨道</label>
            <select id="tracks"></select>
          </div>
          <div style="display:flex;gap:6px;margin-bottom:10px;">
            <button id="btn-refresh-tracks" style="flex:1;padding:7px">刷新轨道</button>
            <button id="btn-capture-track" class="btn-primary" style="flex:1;padding:7px">获取所选轨道</button>
          </div>
          <div class="hint">已捕获的字幕网络响应列表：</div>
          <div id="list"></div>
          <button id="btn-diagnostics" style="width:100%;margin-top:8px;padding:7px;">导出诊断 JSON</button>
        </div>

        <!-- TAB 4: SETTINGS -->
        <div id="tab-settings" hidden>
          <div class="form-group">
            <label for="cfg-endpoint">API 网关地址</label>
            <select id="cfg-endpoint-preset" style="margin-bottom:6px">
              ${DEFAULT_ENDPOINTS.map((e) => `<option value="${h(e.url)}">${h(e.label)}</option>`).join('')}
              <option value="custom">自定义输入...</option>
            </select>
            <input type="text" id="cfg-endpoint" placeholder="https://..." />
          </div>

          <div class="form-group">
            <label for="cfg-token">API Token (32 位鉴权凭证)</label>
            <input type="password" id="cfg-token" placeholder="从 Steam Machine 获取的 Token" />
          </div>

          <div style="display:flex;gap:6px;margin-top:10px;">
            <button id="btn-save-settings" class="btn-primary" style="flex:1;padding:8px;">保存设置</button>
            <button id="btn-test-conn" style="flex:1;padding:8px;">测试连通性</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(host);

    // Event Bindings
    const $ = (id) => shadow.getElementById(id);

    // Hover UI for auto-hide
    for (const el of [$('toggle'), $('panel')]) {
      el.addEventListener('mouseenter', () => { hoveringUI = true; recordActivity(); });
      el.addEventListener('mouseleave', () => { hoveringUI = false; recordActivity(); });
    }

    // Toggle & Close
    $('toggle').onclick = () => {
      recordActivity();
      opened = !opened;
      render();
      if (opened) void fetchRemoteModels();
    };
    $('close').onclick = () => {
      opened = false;
      render();
    };

    // Tabs
    shadow.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.tab;
        recordActivity();
        render();
      };
    });

    // Style Tab Controls
    $('btn-offset-m5').onclick = () => adjustOffset(-0.5);
    $('btn-offset-m1').onclick = () => adjustOffset(-0.1);
    $('btn-offset-p1').onclick = () => adjustOffset(0.1);
    $('btn-offset-p5').onclick = () => adjustOffset(0.5);
    $('btn-offset-reset').onclick = () => {
      offset = 0;
      saveWatchState();
      render();
      update();
      recordActivity();
    };

    $('btn-toggle-bilingual').onclick = () => {
      bilingualMode = !bilingualMode;
      saveWatchState();
      render();
      update();
      recordActivity();
    };

    $('btn-font-smaller').onclick = () => adjustFontScale(-0.05);
    $('btn-font-reset').onclick = () => {
      fontScale = 1;
      saveWatchState();
      render();
      applyCaptionStyle();
      recordActivity();
    };
    $('btn-font-bigger').onclick = () => adjustFontScale(0.05);

    // Font Family Select
    $('sel-font-family').onchange = (e) => {
      setFontFamilyChoice(e.target.value);
      render();
      applyCaptionStyle();
      recordActivity();
    };
    $('inp-custom-font').oninput = (e) => {
      setCustomFontName(e.target.value);
      applyCaptionStyle();
      recordActivity();
    };

    // Font Weight
    shadow.querySelectorAll('.weight-btn').forEach((btn) => {
      btn.onclick = () => {
        setFontWeightChoice(btn.dataset.weight);
        render();
        applyCaptionStyle();
        recordActivity();
      };
    });

    // Bottom Position
    $('btn-bottom-down').onclick = () => adjustBottomOffset(-2);
    $('btn-bottom-reset').onclick = () => {
      setBottomOffsetPercent(0);
      render();
      applyCaptionStyle();
      recordActivity();
    };
    $('btn-bottom-up').onclick = () => adjustBottomOffset(2);

    // Style Actions
    $('btn-sample-style').onclick = () => {
      sampleNativeStyle();
      recordActivity();
    };
    $('btn-default-style').onclick = () => {
      restoreDefaultStyle();
      recordActivity();
    };

    // AI Tab Controls
    $('btn-start-ai').onclick = () => void startAiTranslation();
    $('btn-cancel-ai').onclick = () => void cancelAiJob();
    $('ai-entry-select').onchange = (e) => {
      selectedEntryId = e.target.value;
      const entry = entries.find((x) => x.id === selectedEntryId);
      if (entry) parsedCuesCache = parseCuesFromEntry(entry);
    };
    $('ai-model').onchange = (e) => setSelectedModel(e.target.value);
    $('ai-target-lang').onchange = (e) => setTargetLanguage(e.target.value);

    $('btn-dl-vtt').onclick = downloadTranslatedVtt;
    $('btn-dl-ttml').onclick = downloadTranslatedTtml;
    $('btn-dl-json').onclick = downloadTranslatedJson;

    // RAW Tab Controls
    $('btn-refresh-tracks').onclick = render;
    $('tracks').onchange = (e) => { activeTrackId = e.target.value; };
    $('btn-capture-track').onclick = () => void captureSelected();
    $('btn-diagnostics').onclick = downloadDiagnostics;
    $('list').onclick = (e) => {
      const btnSave = e.target.closest('button[data-save]');
      if (btnSave) downloadEntry(btnSave.dataset.save);
      const btnUseAi = e.target.closest('button[data-use-ai]');
      if (btnUseAi) {
        selectedEntryId = btnUseAi.dataset.useAi;
        const entry = entries.find((x) => x.id === selectedEntryId);
        if (entry) parsedCuesCache = parseCuesFromEntry(entry);
        activeTab = 'ai';
        statusMessage = '已选择指定字幕作为 AI 翻译源。';
        render();
      }
    };

    // Settings
    const inputEndpoint = $('cfg-endpoint');
    const selectPreset = $('cfg-endpoint-preset');
    const inputToken = $('cfg-token');

    inputEndpoint.value = getApiEndpoint();
    inputToken.value = getApiToken();

    selectPreset.onchange = (e) => {
      if (e.target.value !== 'custom') inputEndpoint.value = e.target.value;
    };

    $('btn-save-settings').onclick = () => {
      setApiEndpoint(inputEndpoint.value);
      setApiToken(inputToken.value);
      statusMessage = '设置已保存。';
      void fetchRemoteModels();
      render();
    };

    $('btn-test-conn').onclick = async () => {
      const endpoint = inputEndpoint.value.trim().replace(/\/+$/, '');
      const token = inputToken.value.trim();
      statusMessage = '正在测试 API 网关连通性...';
      render();
      try {
        const headers = { 'X-Requested-With': 'CueNativeTranslator' };
        if (token) headers['X-Cue-Token'] = token;
        const resp = await fetch(`${endpoint}/health`, { headers, mode: 'cors' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        statusMessage = `✅ 连接成功！服务：${data.service || 'ok'}，版本：${data.version || '1.0'}`;
        void fetchRemoteModels();
      } catch (e) {
        statusMessage = `❌ 连接失败: ${e.message}`;
      }
      render();
    };

    renderModelOptions();
    render();
    applyCaptionStyle();
  }

  function maintainUI() {
    const nextWatchKey = getWatchKey();
    if (nextWatchKey !== watchId) {
      watchId = nextWatchKey;
      entries.length = 0;
      hashes.clear();
      totalBytes = 0;
      activeTrackId = '';
      selectedEntryId = '';
      requestMatches = 0;
      captureErrors = 0;
      activeJobId = null;
      currentJobStatus = null;
      translatedResult = null;
      parsedCuesCache = null;
      if (pollIntervalTimer) clearInterval(pollIntervalTimer);
      pollIntervalTimer = null;
      statusMessage = '已切换影片。请打开 Netflix 原生字幕播放数秒。';
      restoreWatchState();
      if (shadow) render();
    }

    if (!nextWatchKey) {
      if (host) { host.remove(); host = null; shadow = null; opened = false; }
      return;
    }

    if (host && !host.isConnected) { host = null; shadow = null; }
    initUI();
  }

  // ===== Startup =====
  loadNativeStyle();
  watchId = getWatchKey();
  restoreWatchState();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', maintainUI, { once: true });
  } else {
    maintainUI();
  }

  setInterval(maintainUI, 1000);
  setInterval(update, 100);
  setInterval(updateControls, 150);

  console.info(`[Cue Native Translator ${VERSION}] loaded with Cue v0.3.3 style overlay & font controls.`);
})();
