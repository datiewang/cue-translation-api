// ==UserScript==
// @name         Cue Native Translator
// @namespace    https://www.netflix.com/
// @version      0.2.0
// @description  Cue phase 2: Native Netflix subtitle capture, AI full-episode async batch translation (Gemini 3.8/4 / Claude / Codex), live progress bar, player injection & bilingual rendering, multi-format export.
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
  const MAX_BYTES = 2 * 1024 * 1024;
  const MAX_TOTAL = 8 * 1024 * 1024;
  const MAX_ENTRIES = 64;
  const entries = [];
  const hashes = new Set();
  let totalBytes = 0;
  let watchId = '';
  let opened = false;
  let activeTab = 'ai'; // 'ai' | 'raw' | 'settings'
  let ui = null;
  let shadow = null;
  let activeTrackId = '';
  let selectedEntryId = '';
  let statusMessage = '已就绪。请播放影片并打开原生字幕。';
  let requestMatches = 0;
  let captureErrors = 0;

  // AI Job State
  let activeJobId = null;
  let pollIntervalTimer = null;
  let currentJobStatus = null; // job progress object
  let translatedResult = null; // completed translation payload
  let parsedCuesCache = null; // currently parsed cues from selected entry
  let activeOverlay = null; // custom on-screen subtitle overlay
  let bilingualMode = false;

  // Settings
  const DEFAULT_ENDPOINTS = [
    { label: 'Caddy 网关 (推荐)', url: 'https://remote.drycola.com/cue-api/v1' },
    { label: 'Tailscale 直连', url: 'https://faye.tailfb6ec.ts.net/cue-api/v1' },
    { label: '本机回环 (18092)', url: 'http://127.0.0.1:18092/cue-api/v1' }
  ];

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

  const originalFetch = window.fetch;
  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;

  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);

  function getWatchId() {
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    return m ? m[1] : '';
  }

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

  function decode(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { return ''; }
  }

  function classify(bytes) {
    const text = decode(bytes);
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

  function cueCount(type, text) {
    if (type === 'WebVTT' || type === 'SRT') return (text.match(/-->/g) || []).length;
    if (type === 'TTML / DFXP') return (text.match(/<(?:[\w.-]+:)?p(?:\s|>)/g) || []).length;
    return 0;
  }

  function store(raw, bytes, source, approximate = false) {
    if (!bytes || !bytes.length || bytes.length > MAX_BYTES) return null;
    const kind = classify(bytes);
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
      count: cueCount(kind.type, kind.text),
      source: source || 'network', host: safeHost(raw),
      approximate, watched: watchId, capturedAt: new Date().toISOString()
    };
    entries.push(entry);
    totalBytes += bytes.length;
    if (!selectedEntryId) selectedEntryId = entry.id;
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
      let offset = 0;
      for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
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
        if (bytes && getWatchId() === watchId) store(raw, bytes, source);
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
            store(this.responseURL || requestUrl, new TextEncoder().encode(text), 'XHR', true);
          } else if (type === 'arraybuffer' && this.response?.byteLength <= MAX_BYTES) {
            store(this.responseURL || requestUrl, new Uint8Array(this.response), 'XHR');
          } else if (type === 'blob' && this.response?.size <= MAX_BYTES) {
            void this.response.arrayBuffer().then((buffer) => {
              store(this.responseURL || requestUrl, new Uint8Array(buffer), 'XHR');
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
      const item = store(url, bytes, `播放器轨道 ${track.lang}`);
      if (!item) {
        statusMessage = '地址已找到，但返回内容不是可识别的明文 VTT/TTML/SRT。';
      } else {
        selectedEntryId = item.id;
        statusMessage = `成功获取 ${track.label}：${item.type}，共 ${item.count} 条字幕！`;
      }
    } catch (e) {
      statusMessage = `字幕获取失败：${e?.message || String(e)}`;
      captureErrors++;
    }
    render();
  }

  // ---------------- Subtitle Parsers & TTML Handlers ----------------

  function parseTimeSeconds(timeStr) {
    if (!timeStr) return 0;
    // Format: 00:01:09.778 or 00:01:09:12 or 780780000t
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

          // Clone node to safely remove ruby annotation text
          const cloneP = p.cloneNode(true);
          const rubyTextNodes = cloneP.querySelectorAll('[*|ruby="text"], [ruby="text"], span[tts\\:ruby="text"]');
          rubyTextNodes.forEach((node) => node.remove());

          // Replace br tags with \n
          const brs = cloneP.querySelectorAll('br');
          brs.forEach((br) => br.replaceWith('\n'));

          const cueText = cloneP.textContent.trim();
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
          cues.push({
            id: cid,
            start: startStr,
            end: endStr,
            startSec: parseTimeSeconds(startStr),
            endSec: parseTimeSeconds(endStr),
            text: textLines.join('\n').trim()
          });
        } else {
          idx++;
        }
      }
      return { type: entry.type, cues, xmlDoc: null };
    }
    return null;
  }

  // ---------------- Subtitle Injection & Rendering ----------------

  function buildVttContent(cues, translationsMap, mode = 'translated') {
    let out = 'WEBVTT\n\n';
    for (const cue of cues) {
      const trans = translationsMap ? translationsMap[cue.id] : null;
      let body = '';
      if (mode === 'bilingual') {
        body = trans ? `${trans}\n${cue.text}` : cue.text;
      } else {
        body = trans || cue.text;
      }
      out += `${cue.id}\n${formatTimeVtt(cue.startSec)} --> ${formatTimeVtt(cue.endSec)}\n${body}\n\n`;
    }
    return out;
  }

  function injectSubtitleTrackToPlayer(vttText) {
    const video = document.querySelector('video');
    if (!video) {
      alert('未找到 Netflix 播放器 <video> 元素，请先开始播放影片。');
      return false;
    }

    // Remove existing cue tracks
    const existingTracks = video.querySelectorAll('track[data-cue-track="true"]');
    existingTracks.forEach((t) => t.remove());

    const blob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);

    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = 'Cue AI 译文';
    track.srclang = 'zh';
    track.src = blobUrl;
    track.default = true;
    track.dataset.cueTrack = 'true';
    video.appendChild(track);

    // Setup custom high-visibility overlay on top of video container
    setupSubtitleOverlay(video);
    return true;
  }

  function setupSubtitleOverlay(video) {
    if (activeOverlay && activeOverlay.isConnected) {
      activeOverlay.remove();
    }
    const container = video.parentElement || document.body;
    activeOverlay = document.createElement('div');
    activeOverlay.id = 'cue-subtitle-overlay';
    activeOverlay.style.cssText = `
      position: absolute;
      left: 5%;
      right: 5%;
      bottom: 8%;
      z-index: 2147483640;
      text-align: center;
      pointer-events: none;
      user-select: none;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-weight: 600;
      font-size: 28px;
      line-height: 1.4;
      color: #ffffff;
      text-shadow: 0 0 4px #000, 0 0 8px #000, 0 2px 4px #000;
    `;
    container.style.position = container.style.position || 'relative';
    container.appendChild(activeOverlay);

    // Time update loop
    const onTimeUpdate = () => {
      if (!parsedCuesCache || !translatedResult) return;
      const t = video.currentTime;
      const transMap = {};
      for (const item of (translatedResult.translations || [])) {
        transMap[item.id] = item.text;
      }
      const activeCues = parsedCuesCache.cues.filter((c) => t >= c.startSec && t <= c.endSec);
      if (activeCues.length === 0) {
        activeOverlay.innerHTML = '';
        return;
      }
      const htmlParts = activeCues.map((c) => {
        const trans = transMap[c.id] || c.text;
        if (bilingualMode) {
          return `<div><span style="background:rgba(0,0,0,0.65);padding:2px 8px;border-radius:4px;">${h(trans)}</span></div>
                  <div style="font-size:18px;color:#d8d8d8;margin-top:2px;"><span style="background:rgba(0,0,0,0.5);padding:1px 6px;border-radius:3px;">${h(c.text)}</span></div>`;
        } else {
          return `<div><span style="background:rgba(0,0,0,0.7);padding:3px 10px;border-radius:5px;">${h(trans)}</span></div>`;
        }
      });
      activeOverlay.innerHTML = htmlParts.join('<div style="height:6px"></div>');
    };

    video.removeEventListener('timeupdate', video.__cueTimeUpdate);
    video.__cueTimeUpdate = onTimeUpdate;
    video.addEventListener('timeupdate', onTimeUpdate);
  }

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
      cues: parsed.cues.map(({ id, start, end, text }) => ({ id, start, end, text }))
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
        translatedResult = jobData;
        statusMessage = `✅ 翻译秒级完成（命中 SQLite 缓存，共 ${jobData.translations.length} 条）！`;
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
          translatedResult = data;
          statusMessage = `✅ 翻译完成！共 ${data.translations?.length || 0} 条。可一键导回播放器。`;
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

  function downloadTranslatedVtt() {
    if (!parsedCuesCache || !translatedResult) return;
    const transMap = {};
    for (const item of (translatedResult.translations || [])) transMap[item.id] = item.text;
    const vtt = buildVttContent(parsedCuesCache.cues, transMap, bilingualMode ? 'bilingual' : 'translated');
    downloadBlob(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }), `${baseName()}-ai-${getTargetLanguage()}.vtt`);
  }

  function downloadTranslatedTtml() {
    if (!parsedCuesCache || !translatedResult || !parsedCuesCache.xmlDoc) {
      alert('当前轨道不是 TTML 格式，请下载 .vtt 格式。');
      return;
    }
    const transMap = {};
    for (const item of (translatedResult.translations || [])) transMap[item.id] = item.text;

    // Clone XML and replace <p> texts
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
        p.textContent = transMap[id];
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
    const tab = shadow.getElementById('toggle');
    if (!panel || !tab) return;
    tab.textContent = `CUE AI ${entries.length}`;
    panel.hidden = !opened;
    if (!opened) return;

    // Active tab button states
    shadow.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === activeTab);
    });
    shadow.getElementById('tab-ai').hidden = activeTab !== 'ai';
    shadow.getElementById('tab-raw').hidden = activeTab !== 'raw';
    shadow.getElementById('tab-settings').hidden = activeTab !== 'settings';

    // Status & Stats
    shadow.getElementById('status').textContent = statusMessage;
    shadow.getElementById('stats').textContent = `文本响应 ${entries.length} · 候选请求 ${requestMatches} · 错误 ${captureErrors}`;

    // Tracks
    const tracks = getTracks();
    if (!tracks.some((t) => t.id === activeTrackId)) activeTrackId = tracks[0]?.id || '';
    const trackSelect = shadow.getElementById('tracks');
    if (trackSelect) {
      trackSelect.innerHTML = tracks.length
        ? tracks.map((t) => `<option value="${h(t.id)}" ${t.id === activeTrackId ? 'selected' : ''}>${h(t.label)} (${h(t.lang)})</option>`).join('')
        : '<option value="">等待 Netflix 播放器加载字幕轨道…</option>';
    }

    // Selected entry select for AI translation
    const entrySelect = shadow.getElementById('ai-entry-select');
    if (entrySelect) {
      entrySelect.innerHTML = entries.length
        ? entries.map((e, idx) => `<option value="${h(e.id)}" ${e.id === selectedEntryId ? 'selected' : ''}>#${idx + 1}: ${h(e.type)} (${e.count} 条 · ${(e.bytes.length / 1024).toFixed(1)} KB)</option>`).join('')
        : '<option value="">暂未捕获字幕</option>';
    }

    // Progress Bar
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

    // Completion action buttons
    const completeActions = shadow.getElementById('ai-complete-actions');
    completeActions.hidden = !translatedResult;

    // RAW List
    const list = shadow.getElementById('list');
    if (list) {
      list.innerHTML = entries.length ? entries.map((item, idx) => `
        <div class="entry">
          <div><b>${idx + 1}. ${h(item.type)}</b><small>${h(item.source)} · ${(item.bytes.length / 1024).toFixed(1)} KB</small></div>
          <small>${item.count} 条时间轴标记 · ${item.approximate ? '文本重编码' : '响应字节保留'}</small>
          <div style="display:flex;gap:4px;margin-top:4px;">
            <button data-save="${h(item.id)}" style="flex:1">保存原始响应</button>
            <button data-use-ai="${h(item.id)}" style="flex:1" class="primary">选为 AI 源</button>
          </div>
        </div>`).join('') : '<p class="hint">尚未捕获文本字幕。打开原生字幕并播放几秒，必要时刷新页面。</p>';
    }
  }

  function initUI() {
    if (!document.body || ui || !getWatchId()) return;
    ui = document.createElement('div');
    ui.id = 'cue-native-translator-root';
    ui.style.cssText = 'position:fixed;right:14px;bottom:82px;z-index:2147483646;pointer-events:auto;';
    shadow = ui.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>
      :host{all:initial} *{box-sizing:border-box}
      #wrap{font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',sans-serif;color:#fff;font-size:12px}
      button,select,input{font:inherit;color:#fff}
      button{cursor:pointer;border:1px solid #525252;border-radius:8px;padding:7px 10px;background:#292929;transition:all 0.15s ease}
      button:hover{background:#404040}
      button.primary{background:#e50914;border-color:#e50914;font-weight:600}
      button.primary:hover{background:#b80710}
      button.success{background:#2e7d32;border-color:#2e7d32;font-weight:600}
      button.success:hover{background:#1b5e20}
      select,input{background:#242424;border:1px solid #505050;border-radius:8px;padding:6px 8px;width:100%}
      select:focus,input:focus{border-color:#e50914;outline:none}
      #toggle{background:#141414;border:1px solid #e50914;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.4px;padding:8px 14px;box-shadow:0 6px 18px rgba(0,0,0,0.7);cursor:pointer}
      #panel{width:min(380px,calc(100vw - 24px));max-height:min(75vh,640px);overflow-y:auto;background:rgba(18,18,20,0.98);border:1px solid #444;border-radius:14px;padding:14px;margin-bottom:9px;box-shadow:0 18px 60px rgba(0,0,0,0.85);backdrop-filter:blur(8px)}
      #panel[hidden]{display:none}
      .head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
      .head b{font-size:15px;color:#fff;display:flex;align-items:center;gap:6px}
      .badge{font-size:10px;background:#e50914;padding:2px 6px;border-radius:4px;font-weight:700}
      .tabs{display:flex;gap:4px;border-bottom:1px solid #383838;padding-bottom:8px;margin-bottom:12px}
      .tab-btn{flex:1;background:transparent;border:none;border-radius:6px;padding:6px 4px;font-size:11px;color:#aaa}
      .tab-btn.active{background:#303030;color:#fff;font-weight:600}
      .form-group{margin-bottom:10px}
      .form-group label{display:block;font-size:11px;color:#aaa;margin-bottom:4px}
      .buttons{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
      .buttons button{flex:1}
      .hint{color:#9e9e9e;font-size:11px;line-height:1.45;margin:6px 0}
      .entry{display:flex;flex-direction:column;gap:4px;background:#242426;border:1px solid #383838;border-radius:8px;padding:8px;margin:6px 0}
      .entry div{display:flex;justify-content:space-between;align-items:center;gap:6px}
      small{font-size:10px;color:#aaa}
      #status{padding:8px;border-radius:8px;background:#202022;line-height:1.4;overflow-wrap:anywhere;margin-bottom:8px;border-left:3px solid #e50914}
      #stats{color:#888;font-size:10px;margin-bottom:10px}
      .progress-container{background:#262628;border-radius:8px;padding:10px;border:1px solid #3c3c3e;margin:10px 0}
      .progress-track{height:8px;background:#151515;border-radius:4px;overflow:hidden;margin:6px 0}
      .progress-bar{height:100%;width:0%;background:linear-gradient(90deg,#e50914,#ff5252);transition:width 0.3s ease}
      .grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px}
    </style><div id="wrap">
      <div id="panel" hidden>
        <div class="head">
          <b><span>Cue</span><span class="badge">v0.2</span></b>
          <button id="close" aria-label="关闭" style="padding:4px 8px;border-radius:6px">✕</button>
        </div>

        <div class="tabs">
          <button class="tab-btn active" data-tab="ai">✨ AI 翻译</button>
          <button class="tab-btn" data-tab="raw">📡 原生捕获</button>
          <button class="tab-btn" data-tab="settings">⚙️ 设置</button>
        </div>

        <div id="status"></div>
        <div id="stats"></div>

        <!-- TAB: AI TRANSLATION -->
        <div id="tab-ai">
          <div class="form-group">
            <label for="ai-entry-select">源字幕文件</label>
            <select id="ai-entry-select"></select>
          </div>

          <div class="grid2">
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

          <div class="buttons">
            <button id="btn-start-ai" class="primary">🚀 开始全片 AI 翻译</button>
            <button id="btn-cancel-ai" hidden style="background:#555">取消</button>
          </div>

          <!-- Progress Bar -->
          <div id="progress-wrap" class="progress-container" hidden>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <small><b>翻译进度</b></small>
              <small id="progress-text">0%</small>
            </div>
            <div class="progress-track"><div id="progress-bar" class="progress-bar"></div></div>
          </div>

          <!-- Completed Actions -->
          <div id="ai-complete-actions" hidden style="margin-top:12px;padding-top:10px;border-top:1px solid #383838">
            <div style="font-weight:600;font-size:12px;color:#4caf50;margin-bottom:8px">🎉 翻译已就绪，请选择操作：</div>
            <div class="buttons">
              <button id="btn-inject-player" class="success">🎬 导回播放器观看</button>
              <button id="btn-toggle-bilingual">切换双语/单语</button>
            </div>
            <div class="buttons">
              <button id="btn-dl-vtt">下载 .vtt</button>
              <button id="btn-dl-ttml">下载 .ttml</button>
              <button id="btn-dl-json">下载 .json</button>
            </div>
          </div>
        </div>

        <!-- TAB: RAW PROBE -->
        <div id="tab-raw" hidden>
          <div class="form-group">
            <label for="tracks">播放器字幕轨道</label>
            <select id="tracks"></select>
          </div>
          <div class="buttons">
            <button id="refresh">刷新轨道</button>
            <button id="capture" class="primary">获取所选轨道</button>
          </div>
          <div class="hint">已捕获的字幕网络响应列表：</div>
          <div id="list"></div>
          <button id="diagnostics" style="width:100%;margin-top:8px">导出诊断 JSON</button>
        </div>

        <!-- TAB: SETTINGS -->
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
            <label for="cfg-token">API Token (轻量鉴权凭证)</label>
            <input type="password" id="cfg-token" placeholder="从 Steam Machine 获取的 32 位 Token" />
          </div>

          <div class="buttons">
            <button id="btn-save-settings" class="primary">保存设置</button>
            <button id="btn-test-conn">测试连接</button>
          </div>
          <div class="hint">Token 与地址保存在本地浏览器的 localStorage 中。</div>
        </div>

      </div>
      <button id="toggle">CUE AI 0</button>
    </div>`;

    document.body.appendChild(ui);

    // Tab switcher
    shadow.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        render();
      });
    });

    shadow.getElementById('toggle').addEventListener('click', () => {
      opened = !opened;
      render();
      if (opened) void fetchRemoteModels();
    });
    shadow.getElementById('close').addEventListener('click', () => { opened = false; render(); });

    // AI actions
    shadow.getElementById('btn-start-ai').addEventListener('click', () => void startAiTranslation());
    shadow.getElementById('btn-cancel-ai').addEventListener('click', () => void cancelAiJob());
    shadow.getElementById('ai-entry-select').addEventListener('change', (e) => {
      selectedEntryId = e.target.value;
    });
    shadow.getElementById('ai-model').addEventListener('change', (e) => setSelectedModel(e.target.value));
    shadow.getElementById('ai-target-lang').addEventListener('change', (e) => setTargetLanguage(e.target.value));

    // Player injection & exports
    shadow.getElementById('btn-inject-player').addEventListener('click', () => {
      if (!parsedCuesCache || !translatedResult) return;
      const transMap = {};
      for (const item of (translatedResult.translations || [])) transMap[item.id] = item.text;
      const vtt = buildVttContent(parsedCuesCache.cues, transMap, bilingualMode ? 'bilingual' : 'translated');
      if (injectSubtitleTrackToPlayer(vtt)) {
        statusMessage = `✅ 已成功注入播放器！${bilingualMode ? '（双语模式）' : '（单语译文）'}`;
        render();
      }
    });

    shadow.getElementById('btn-toggle-bilingual').addEventListener('click', () => {
      bilingualMode = !bilingualMode;
      shadow.getElementById('btn-toggle-bilingual').textContent = bilingualMode ? '当前：双语' : '当前：单语';
      if (parsedCuesCache && translatedResult) {
        const transMap = {};
        for (const item of (translatedResult.translations || [])) transMap[item.id] = item.text;
        const vtt = buildVttContent(parsedCuesCache.cues, transMap, bilingualMode ? 'bilingual' : 'translated');
        injectSubtitleTrackToPlayer(vtt);
      }
    });

    shadow.getElementById('btn-dl-vtt').addEventListener('click', downloadTranslatedVtt);
    shadow.getElementById('btn-dl-ttml').addEventListener('click', downloadTranslatedTtml);
    shadow.getElementById('btn-dl-json').addEventListener('click', downloadTranslatedJson);

    // Raw Tab Actions
    shadow.getElementById('refresh').addEventListener('click', render);
    shadow.getElementById('tracks').addEventListener('change', (e) => { activeTrackId = e.target.value; });
    shadow.getElementById('capture').addEventListener('click', () => { void captureSelected(); });
    shadow.getElementById('diagnostics').addEventListener('click', downloadDiagnostics);
    shadow.getElementById('list').addEventListener('click', (e) => {
      const btnSave = e.target.closest('button[data-save]');
      if (btnSave) downloadEntry(btnSave.dataset.save);
      const btnUseAi = e.target.closest('button[data-use-ai]');
      if (btnUseAi) {
        selectedEntryId = btnUseAi.dataset.useAi;
        activeTab = 'ai';
        statusMessage = '已选择指定字幕作为 AI 翻译源。';
        render();
      }
    });

    // Settings
    const inputEndpoint = shadow.getElementById('cfg-endpoint');
    const selectPreset = shadow.getElementById('cfg-endpoint-preset');
    const inputToken = shadow.getElementById('cfg-token');

    inputEndpoint.value = getApiEndpoint();
    inputToken.value = getApiToken();

    selectPreset.addEventListener('change', (e) => {
      if (e.target.value !== 'custom') {
        inputEndpoint.value = e.target.value;
      }
    });

    shadow.getElementById('btn-save-settings').addEventListener('click', () => {
      setApiEndpoint(inputEndpoint.value);
      setApiToken(inputToken.value);
      statusMessage = '设置已保存。';
      void fetchRemoteModels();
      render();
    });

    shadow.getElementById('btn-test-conn').addEventListener('click', async () => {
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
    });

    renderModelOptions();
    render();
  }

  function maintainUI() {
    const next = getWatchId();
    if (next !== watchId) {
      watchId = next;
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
      if (activeOverlay) { activeOverlay.remove(); activeOverlay = null; }
      statusMessage = '已切换影片。请打开 Netflix 原生字幕播放数秒。';
      if (shadow) render();
    }
    if (!next) {
      if (ui) { ui.remove(); ui = null; shadow = null; opened = false; }
      return;
    }
    if (ui && !ui.isConnected) { ui = null; shadow = null; }
    initUI();
  }

  watchId = getWatchId();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', maintainUI, { once: true });
  } else {
    maintainUI();
  }
  setInterval(maintainUI, 1000);
  console.info(`[Cue Native Translator ${VERSION}] loaded in page context; ready for AI subtitle workflow.`);
})();
