// ==UserScript==
// @name         Cue Native Translator
// @namespace    https://www.netflix.com/
// @version      0.5.1
// @description  Cue - Unified subtitle overlay for Netflix: Local file import (.srt/.vtt) or AI full-episode async batch translation (mutually exclusive), single Shadow DOM #caption text layer, timing offset, font scaling, font family & weight controls, native style sampling, 2.8s auto-hide, draggable panel.
// @author       datiewang
// @match        https://www.netflix.com/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  if (window.__cueUnifiedScriptLoaded) return;
  window.__cueUnifiedScriptLoaded = true;

  const VERSION = '0.5.1';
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
      .replace(/\\+[rn]/g, ' ')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // Strip SDH Content (Hearing impaired cues like (Inagaki), (growls), etc.)
  function stripSdhContent(text) {
    if (!text) return '';
    let s = String(text);
    // 1. 移除全角/半角圆括号、方括号、六角括号内的听力辅助内容（及紧随其后的冒号）
    s = s.replace(/(?:（[^）]*）|\([^)]*\)|\[[^\]]*\]|【[^】]*】|〔[^〕]*〕|［[^］]*］)\s*[:：]?/g, ' ');
    // 2. 拆分对话破折号分支，剔除因移除括号而变空的破折号分支
    const hasDashBranch = /(?:^|\s)[-—–]\s*/.test(s);
    if (hasDashBranch) {
      const parts = s
        .split(/(?:^|\s+)[-—–]\s*/)
        .map((p) => p.replace(/^[-—–\s]+|[-—–\s]+$/g, '').trim())
        .filter(Boolean);
      if (parts.length === 0) return '';
      if (parts.length === 1) return parts[0].replace(/\s{2,}/g, ' ').trim();
      return parts.map((p) => `- ${p}`).join(' ').replace(/\s{2,}/g, ' ').trim();
    }
    return s.replace(/\s{2,}/g, ' ').trim();
  }

  // ===== Shared Subtitle State =====
  let activeMode = 'ai'; // 'local' | 'ai'
  let activeTab = getActiveTab(); // 'ai' | 'local' | 'style'
  let activeVideoId = '';
  let activeKey = '';
  let playbackEpoch = 0;
  let currentIdentity = { status: 'none', id: null, urlVid: null, playerVid: null, reason: '' };
  let playbackIdentityStatus = 'none';
  let currentEpisodeMeta = { showTitle: '', epTitle: '', displayTitle: '', displaySub: '' };
  let cues = []; // Global shared cues array for #caption rendering
  let source = '';
  let filename = '';
  let offset = 0;
  let fontScale = getFontScale();
  let nativeStyle = null;
  let statusMessage = '';
  let lastText = null;
  let lastActivity = performance.now();
  let hoveringUI = false;
  let opened = false;
  let host = null;
  let shadow = null;

  // Captured native tracks for AI mode
  const capturedEntries = [];
  const capturedHashes = new Set();
  let totalCapturedBytes = 0;
  let activeTrackId = '';
  let selectedEntryId = '';
  let requestMatches = 0;
  let captureErrors = 0;

  // AI Job State
  let activeJobId = null;
  let isAutoCreatedJob = false;
  let autoEvaluationRunning = false;
  let autoPausedForCurrentSession = false;
  let autoEvaluationState = {
    status: 'idle', // 'idle' | 'evaluating' | 'cached' | 'no_chinese_needed' | 'waiting_track' | 'waiting_activation' | 'capturing' | 'submitting' | 'translating' | 'completed' | 'failed' | 'no_source'
    message: '',
    targetLang: 'zh-Hans',
    sourceTrack: null,
    appliedVersion: null,
    retries: 0
  };
  let pollIntervalTimer = null;
  let currentJobStatus = null;
  let translatedResult = null;
  let episodeVersions = [];
  let lastLibraryFetchError = null;

  // Settings & Presets
  const DEFAULT_ENDPOINTS = [
    { label: '本机服务 (18092)', url: 'http://127.0.0.1:18092/cue-api/v1' }
  ];

  const FONT_FAMILY_MAP = {
    'default': '',
    'pingfang': '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, sans-serif',
    'songti': '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", serif',
    'kaiti': '"Kaiti SC", "STKaiti", "KaiTi", serif',
    'yuanti': '"Yuanti SC", "STYuanti", "Hiragino Maru Gothic ProN", "PingFang SC", sans-serif',
    'monospace': '"SF Mono", Menlo, Monaco, Consolas, monospace',
    'noto-sans': '"Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", sans-serif',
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
  const getAiApiEndpoint = getApiEndpoint;
  const getAiApiToken = getApiToken;
  function getSelectedProvider() {
    return localStorage.getItem('cue_selected_provider') || 'agy';
  }
  function setSelectedProvider(val) {
    localStorage.setItem('cue_selected_provider', val);
  }
  function getSelectedModel() {
    return localStorage.getItem('cue_selected_model') || 'gemini-4-hydrogen';
  }
  function setSelectedModel(val) {
    localStorage.setItem('cue_selected_model', val);
  }
  function getSelectedEffort() {
    return localStorage.getItem('cue_selected_effort') || 'low';
  }
  function setSelectedEffort(val) {
    localStorage.setItem('cue_selected_effort', val);
  }

  function migrateLegacyModelSettings() {
    const rawModel = localStorage.getItem('cue_selected_model');
    const rawProvider = localStorage.getItem('cue_selected_provider');
    if (!rawProvider && rawModel) {
      if (rawModel.startsWith('codex:') || rawModel.startsWith('gpt-6') || rawModel.startsWith('gpt-5.6')) {
        setSelectedProvider('codex');
        setSelectedModel(rawModel.replace(/^codex:/, ''));
        if (!localStorage.getItem('cue_selected_effort')) setSelectedEffort('low');
      } else if (rawModel.startsWith('claude:')) {
        setSelectedProvider('claude');
        setSelectedModel(rawModel.replace(/^claude:/, ''));
        if (!localStorage.getItem('cue_selected_effort')) setSelectedEffort('low');
      } else {
        const m = rawModel.match(/^(.*)-(low|medium|high|xhigh)$/);
        if (m) {
          setSelectedProvider('agy');
          setSelectedModel(m[1]);
          setSelectedEffort(m[2]);
        } else {
          setSelectedProvider('agy');
          setSelectedModel(rawModel);
          if (!localStorage.getItem('cue_selected_effort')) setSelectedEffort('low');
        }
      }
    } else if (rawModel) {
      const m = rawModel.match(/^(.*)-(low|medium|high|xhigh)$/);
      if (m && getSelectedProvider() === 'agy') {
        setSelectedModel(m[1]);
        if (!localStorage.getItem('cue_selected_effort')) setSelectedEffort(m[2]);
      }
    }
  }

  function getTargetLanguage() {
    return localStorage.getItem('cue_target_lang') || 'zh-Hans';
  }
  function setTargetLanguage(val) {
    localStorage.setItem('cue_target_lang', val);
  }
  function getAutoTranslate() {
    return localStorage.getItem('cue_auto_translate') === 'true';
  }
  function setAutoTranslate(val) {
    localStorage.setItem('cue_auto_translate', val ? 'true' : 'false');
  }
  // 总开关与首次引导。总开关和“自动翻译”互不改写
  function isCueEnabled() {
    return localStorage.getItem('cue_enabled') !== 'false';
  }
  function isOnboarded() {
    return localStorage.getItem('cue_onboarded') === 'true';
  }
  function markOnboarded() {
    localStorage.setItem('cue_onboarded', 'true');
  }
  function getAutoPauseUntilReady() {
    const raw = localStorage.getItem('cue_auto_pause_until_ready');
    if (raw === null) return true; // 默认开启保护
    return raw === 'true';
  }
  function setAutoPauseUntilReady(val) {
    localStorage.setItem('cue_auto_pause_until_ready', val ? 'true' : 'false');
  }
  function getWorkMode() {
    return localStorage.getItem('cue_work_mode') || 'hub';
  }
  function setWorkMode(val) {
    localStorage.setItem('cue_work_mode', val === 'direct' ? 'direct' : 'hub');
  }
  function getDirectProvider() {
    return localStorage.getItem('cue_direct_provider') || 'deepseek';
  }
  function setDirectProvider(val) {
    localStorage.setItem('cue_direct_provider', val);
  }
  function getDirectApiKey() {
    return localStorage.getItem('cue_direct_api_key') || '';
  }
  function setDirectApiKey(val) {
    localStorage.setItem('cue_direct_api_key', val);
  }
  function getDirectBaseUrl() {
    const custom = localStorage.getItem('cue_direct_base_url');
    if (custom) return custom;
    const prov = getDirectProvider();
    if (prov === 'deepseek') return 'https://api.deepseek.com/v1';
    if (prov === 'openai') return 'https://api.openai.com/v1';
    return 'https://api.deepseek.com/v1';
  }
  function setDirectBaseUrl(val) {
    localStorage.setItem('cue_direct_base_url', val);
  }
  function getDirectModel() {
    const custom = localStorage.getItem('cue_direct_model');
    if (custom) return custom;
    const prov = getDirectProvider();
    if (prov === 'deepseek') return 'deepseek-chat';
    if (prov === 'openai') return 'gpt-4o-mini';
    return 'deepseek-chat';
  }
  function setDirectModel(val) {
    localStorage.setItem('cue_direct_model', val);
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
  function getFilterSdh() {
    return localStorage.getItem('cue_filter_sdh') !== 'false';
  }
  function setFilterSdh(val) {
    localStorage.setItem('cue_filter_sdh', val ? 'true' : 'false');
  }
  function getBilingualMode() {
    return localStorage.getItem('cue_bilingual_mode') !== 'false';
  }
  function setBilingualMode(val) {
    localStorage.setItem('cue_bilingual_mode', val ? 'true' : 'false');
  }
  function getSubStyle() {
    const val = localStorage.getItem('cue_sub_style');
    if (val === 'gold' || val === 'pill' || val === 'silver') return val;
    return 'gold';
  }
  function setSubStyle(val) {
    const s = (val === 'silver' || val === 'pill' || val === 'gold') ? val : 'gold';
    localStorage.setItem('cue_sub_style', s);
  }
  function getFontScale() {
    const v = parseFloat(localStorage.getItem('cue_font_scale'));
    return (Number.isFinite(v) && v >= 0.5 && v <= 2.0) ? Math.round(v * 100) / 100 : 1.0;
  }
  function setFontScale(val) {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(val * 100) / 100));
    localStorage.setItem('cue_font_scale', String(clamped));
    fontScale = clamped;
  }
  function getActiveTab() {
    const tab = localStorage.getItem('cue_active_tab');
    if (tab === 'ai' || tab === 'local' || tab === 'style') return tab;
    return 'ai';
  }
  function setActiveTab(tab) {
    const t = (tab === 'ai' || tab === 'local' || tab === 'style') ? tab : 'ai';
    localStorage.setItem('cue_active_tab', t);
    activeTab = t;
  }
  function getPanelPosition() {
    try {
      const raw = localStorage.getItem('cue_panel_position');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.left === 'number' && typeof parsed.top === 'number') {
        return parsed;
      }
    } catch (e) {}
    return null;
  }
  function setPanelPosition(pos) {
    if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
      localStorage.setItem('cue_panel_position', JSON.stringify({
        left: Math.round(pos.left),
        top: Math.round(pos.top)
      }));
    }
  }
  function restorePanelPosition() {
    const pos = getPanelPosition();
    const p = (typeof $ === 'function') ? $('panel') : (shadow ? shadow.getElementById('panel') : null);
    if (!pos || !p) return;
    const panelWidth = p.offsetWidth || 340;
    const panelHeight = p.offsetHeight || 420;
    const winWidth = (typeof window !== 'undefined' && typeof window.innerWidth === 'number') ? window.innerWidth : 1920;
    const winHeight = (typeof window !== 'undefined' && typeof window.innerHeight === 'number') ? window.innerHeight : 1080;
    const safeLeft = Math.max(8, Math.min(winWidth - panelWidth - 8, Math.round(pos.left)));
    const safeTop = Math.max(8, Math.min(winHeight - panelHeight - 8, Math.round(pos.top)));
    p.style.right = 'auto';
    p.style.left = `${safeLeft}px`;
    p.style.top = `${safeTop}px`;
  }
  function initDetailsPersistence() {
    const detailsMap = [
      { id: 'ai-model-details', altId: 'details-model', key: 'cue_details_model_open' },
      { id: 'ai-source-details', altId: 'details-source', key: 'cue_details_source_open' },
      { id: 'ai-config-details', altId: 'details-endpoint', key: 'cue_details_endpoint_open' }
    ];

    detailsMap.forEach(({ id, altId, key }) => {
      const el = (typeof $ === 'function') ? ($(id) || $(altId)) : (shadow ? (shadow.getElementById(id) || shadow.getElementById(altId)) : null);
      if (!el) return;
      const saved = localStorage.getItem(key);
      if (saved !== null) {
        el.open = (saved === 'true');
      }
      el.addEventListener('toggle', () => {
        localStorage.setItem(key, el.open ? 'true' : 'false');
      });
    });
  }

  const DEFAULT_PROVIDERS = [
    {
      id: 'agy',
      name: 'Antigravity (Google AI)',
      default_model: 'gemini-4-hydrogen',
      models: [
        { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'low' },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], default_effort: 'low' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], default_effort: 'low' }
      ]
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      default_model: 'gpt-6.1-sol',
      models: [
        { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low' },
        { id: 'gpt-6-astra', name: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low' },
        { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low' },
        { id: 'gpt-6-sol', name: 'GPT-6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low' },
        { id: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low' },
        { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low' }
      ]
    },
    {
      id: 'claude',
      name: 'Claude Code (Anthropic)',
      default_model: 'claude-sonnet-5',
      models: [
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low' },
        { id: 'claude-opus-5', name: 'Claude Opus 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low' },
        { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', efforts: ['low', 'medium', 'high'], default_effort: 'low' }
      ]
    }
  ];

  const EFFORT_LABELS = {
    'low': 'low (极速)',
    'medium': 'medium (均衡)',
    'high': 'high (深度)',
    'xhigh': 'xhigh (超深)',
    'max': 'max (极限)',
    'ultra': 'ultra (终极)'
  };

  let availableProviders = DEFAULT_PROVIDERS;
  // 远程列表加载成功前，内置列表可能缺少新模型：此时渲染不得把回退值写回 localStorage
  let remoteModelsLoaded = false;

  let availableModels = [
    { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
    { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
    { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra (OpenAI Codex)' }
  ];

  // 已确认下线的模型。服务端没读到 agy 实时列表时，只替换这些
  const RETIRED_AGY_MODELS = ['gemini-3.8-flash'];

  // 远程列表里没有这个模型时，能否据此认定它已经不可用
  function canReplaceModel(pObj, model) {
    return remoteModelsLoaded && (pObj?.models_source !== 'fallback' || RETIRED_AGY_MODELS.includes(model));
  }

  // 模型被自动替换后的提示；保存下来，直到用户关掉面板或自己改选模型
  function getModelNotice() {
    return localStorage.getItem('cue_model_notice') || '';
  }
  function clearModelNotice() {
    localStorage.removeItem('cue_model_notice');
  }

  function replaceRetiredModel() {
    if (getSelectedProvider() !== 'agy') return;
    const pObj = availableProviders.find((p) => p.id === 'agy');
    const saved = localStorage.getItem('cue_selected_model');
    if (!pObj || !pObj.default_model || !saved) return;
    if ((pObj.models || []).some((m) => m.id === saved) || !canReplaceModel(pObj, saved)) return;
    const next = (pObj.models || []).find((m) => m.id === pObj.default_model);
    setSelectedModel(pObj.default_model);
    if (next?.efforts && !next.efforts.includes(getSelectedEffort())) {
      setSelectedEffort(next.default_effort || next.efforts[0]);
    }
    localStorage.setItem('cue_model_notice', `模型 ${saved} 已下线，已自动换成 ${next?.name || pObj.default_model} (${getSelectedEffort()})。`);
  }

  async function fetchRemoteModels() {
    try {
      const endpoint = getApiEndpoint();
      const token = getApiToken();
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      const resp = await fetch(`${endpoint}/models`, { headers, mode: 'cors' });
      if (resp.ok) {
        const data = await resp.json();
        if (data && Array.isArray(data.providers)) {
          availableProviders = data.providers;
          remoteModelsLoaded = true;
        }
        if (data && Array.isArray(data.models)) {
          availableModels = data.models;
        }
        replaceRetiredModel();
        renderProviderOptions();
        refreshUI();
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
    upload: `
      <path d="M12 16V3"/>
      <path d="m7 8 5-5 5 5"/>
      <path d="M20 16v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3"/>
    `,
    sparkles: `
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>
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
    trash: `
      <path d="M3 6h18"/>
      <path d="M8 6V4h8v2"/>
      <path d="m6 6 1 15h10l1-15"/>
      <path d="M10 11v6M14 11v6"/>
    `,
    close: `
      <path d="M18 6 6 18M6 6l12 12"/>
    `,
    download: `
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
      <polyline points="7 10 12 15 17 10"/>
      <line x1="12" y1="15" x2="12" y2="3"/>
    `,
    filter: `
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>
    `,
    minus: `
      <path d="M5 12h14"/>
    `,
    plus: `
      <path d="M12 5v14M5 12h14"/>
    `,
    palette: `
      <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/>
      <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/>
      <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/>
      <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/>
      <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>
    `
  };

  function icon(name, size = 16) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);

  // ===== Watch Key, Episode Context & Storage =====
  function detectVideoIdentity() {
    let urlVid = null;
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    if (m && m[1]) urlVid = m[1];

    let playerVid = null;
    try {
      const p = getPlayer();
      const mid = p?.getMovieId?.();
      if (mid != null && /^\d+$/.test(String(mid))) {
        playerVid = String(mid);
      }
    } catch {}

    if (!urlVid && !playerVid) {
      return { status: 'none', id: null, urlVid: null, playerVid: null, reason: '未在播放页' };
    }

    if (urlVid && playerVid && urlVid !== playerVid) {
      return { status: 'conflict', id: null, urlVid, playerVid, reason: `播放身份冲突: URL(${urlVid}) ≠ 播放器(${playerVid})` };
    }

    if (urlVid && playerVid && urlVid === playerVid) {
      return { status: 'confirmed', id: urlVid, urlVid, playerVid, reason: '' };
    }

    if (urlVid && !playerVid) {
      return { status: 'unconfirmed', id: urlVid, urlVid, playerVid: null, reason: '播放器初始化中，待确认' };
    }

    return { status: 'unconfirmed', id: playerVid, urlVid: null, playerVid, reason: '播放地址识别中，待确认' };
  }

  function detectCurrentVideoId() {
    const ident = detectVideoIdentity();
    if (ident.status === 'confirmed' || ident.status === 'unconfirmed') {
      return ident.id;
    }
    return null;
  }

  function isCurrentVideoConfirmed() {
    return currentIdentity && currentIdentity.status === 'confirmed';
  }

  function getKey() {
    return activeVideoId || detectCurrentVideoId() || '';
  }

  function extractEpisodeMeta() {
    let showTitle = '';
    let epTitle = '';

    const titleContainers = [
      '[data-uia="video-title"]',
      '.video-title',
      '.watch-video--bottom-controls-container .video-title',
      '.PlayerControlsNeo__layout .video-title',
      '.ellipsize-text'
    ];
    for (const sel of titleContainers) {
      const container = document.querySelector(sel);
      if (container) {
        const h4 = container.querySelector('h4, [data-uia*="title"]');
        const span = container.querySelector('span, [data-uia*="episode"]');
        if (h4 && h4.textContent.trim()) {
          showTitle = h4.textContent.trim();
        }
        if (span && span.textContent.trim()) {
          epTitle = span.textContent.trim();
        }
        if (showTitle || epTitle) break;
        const text = container.textContent.trim();
        if (text) {
          showTitle = text;
          break;
        }
      }
    }

    if (!showTitle && document.title) {
      const dt = document.title.replace(/\s*\|\s*Netflix\s*$/i, '').trim();
      if (dt && dt !== 'Netflix') {
        showTitle = dt;
      }
    }

    const ident = detectVideoIdentity();
    const vid = ident.id || activeVideoId;
    let displayTitle = showTitle || (vid ? `视频 ID: ${vid}` : '未在播放');
    let displaySub = '';

    if (ident.status === 'conflict') {
      displayTitle = showTitle ? `${showTitle} (身份冲突)` : '播放身份冲突';
      displaySub = `${epTitle ? epTitle + ' · ' : ''}ID冲突: URL(${ident.urlVid}) ≠ 播放器(${ident.playerVid}) (已禁止提交/写库)`;
    } else if (ident.status === 'unconfirmed') {
      displaySub = `${epTitle ? epTitle + ' · ' : ''}ID: ${vid || '未知'} (识别中/待确认)`;
    } else if (vid) {
      displaySub = epTitle ? `${epTitle} · ID: ${vid}` : `ID: ${vid}`;
    } else {
      displaySub = epTitle ? `${epTitle} · 请进入 Netflix 播放页` : '请进入 Netflix 播放页';
    }

    return {
      showTitle,
      epTitle,
      displayTitle,
      displaySub
    };
  }

  // Stage 17: Show & Episode Title Resolution (Netflix Player API -> DOM -> document.title)
  function getNetflixShowMetadata(videoId) {
    const curVid = videoId || activeVideoId;
    let seriesTitle = '';
    let episodeTitle = '';
    let seasonNumber = null;
    let episodeNumber = null;

    // 1. 优先从 Netflix 播放器 API 提取
    try {
      if (typeof netflix !== 'undefined' && netflix?.player?.getMetadata) {
        const meta = netflix.player.getMetadata(curVid);
        if (meta) {
          if (meta.title) seriesTitle = meta.title.trim();
          if (meta.episodeTitle) episodeTitle = meta.episodeTitle.trim();
          if (meta.seasonNumber != null) seasonNumber = parseInt(meta.seasonNumber, 10) || null;
          if (meta.episodeNumber != null) episodeNumber = parseInt(meta.episodeNumber, 10) || null;
        }
      }
    } catch (e) {}

    if (!seriesTitle) {
      try {
        const vp = window.netflix?.appContext?.getPlayerApp?.()?.getState?.()?.videoPlayer;
        if (vp) {
          const sid = vp.getCurrentSessionId?.();
          const sess = sid ? vp.getVideoPlayerBySessionId?.(sid) : null;
          if (sess) {
            const meta = sess.getMetadata?.();
            if (meta) {
              if (meta.title) seriesTitle = meta.title.trim();
              if (meta.episodeTitle) episodeTitle = meta.episodeTitle.trim();
              if (meta.seasonNumber != null) seasonNumber = parseInt(meta.seasonNumber, 10) || null;
              if (meta.episodeNumber != null) episodeNumber = parseInt(meta.episodeNumber, 10) || null;
            }
          }
        }
      } catch (e) {}
    }

    // 2. 回退从 DOM 控制栏提取：.video-title h4 或 [data-uia="video-title"]（提取剧名），.video-title span（提取季数/集数）
    if (!seriesTitle || !episodeTitle) {
      try {
        const titleContainers = [
          '[data-uia="video-title"]',
          '.video-title',
          '.watch-video--bottom-controls-container .video-title',
          '.PlayerControlsNeo__layout .video-title',
          '.ellipsize-text'
        ];
        for (const sel of titleContainers) {
          const container = document.querySelector(sel);
          if (container) {
            const h4 = container.querySelector('h4, [data-uia*="title"]');
            const span = container.querySelector('span, [data-uia*="episode"]');
            if (!seriesTitle && h4 && h4.textContent.trim()) {
              seriesTitle = h4.textContent.trim();
            }
            if (!episodeTitle && span && span.textContent.trim()) {
              episodeTitle = span.textContent.trim();
            }
            if (seriesTitle && episodeTitle) break;
            if (!seriesTitle && !episodeTitle) {
              const text = container.textContent.trim();
              if (text) {
                seriesTitle = text;
                break;
              }
            }
          }
        }
      } catch (e) {}
    }

    // 3. 回退从 document.title 正则清洗提取（如 Netflix - 我家的故事 - 第 1 季 第 1 集）
    if (!seriesTitle && document.title) {
      try {
        let rawTitle = document.title
          .replace(/\s*-\s*Netflix\s*$/i, '')
          .replace(/\s*\|\s*Netflix\s*$/i, '')
          .replace(/^Netflix\s*-\s*/i, '')
          .trim();
        if (rawTitle && rawTitle !== 'Netflix') {
          const parts = rawTitle.split(/\s*[-–—|]\s*/);
          if (parts.length >= 2) {
            seriesTitle = parts[0].trim();
            if (!episodeTitle) episodeTitle = parts.slice(1).join(' - ').trim();
          } else if (parts.length === 1 && parts[0]) {
            seriesTitle = parts[0].trim();
          }
        }
      } catch (e) {}
    }

    // 4. 解析季数与集数 (seasonNumber, episodeNumber)
    const combinedStr = `${episodeTitle} ${seriesTitle} ${document.title || ''}`;
    if (seasonNumber === null) {
      const sMatch = combinedStr.match(/(?:第\s*(\d+)\s*季|S(\d+)|Season\s*(\d+))/i);
      if (sMatch) {
        seasonNumber = parseInt(sMatch[1] || sMatch[2] || sMatch[3], 10);
      }
    }
    if (episodeNumber === null) {
      const eMatch = combinedStr.match(/(?:第\s*(\d+)\s*集|E(\d+)|Episode\s*(\d+))/i);
      if (eMatch) {
        episodeNumber = parseInt(eMatch[1] || eMatch[2] || eMatch[3], 10);
      }
    }

    return {
      seriesTitle: seriesTitle || '',
      episodeTitle: episodeTitle || '',
      seasonNumber: seasonNumber || null,
      episodeNumber: episodeNumber || null
    };
  }

  function syncPlaybackContext(force = false) {
    const ident = detectVideoIdentity();
    currentIdentity = ident;

    if (ident.status === 'conflict') {
      if (activeVideoId !== '' || playbackIdentityStatus !== 'conflict' || force) {
        playbackEpoch++;
        cancelAiJob();
        activeVideoId = '';
        activeKey = '';
        cues = [];
        source = '';
        filename = '';
        lastText = '';
        capturedEntries.length = 0;
        capturedHashes.clear();
        selectedEntryId = '';
        episodeVersions = [];
        if (shadow) {
          const cap = shadow.getElementById('caption');
          if (cap) cap.textContent = '';
        }
        playbackIdentityStatus = 'conflict';
        isAutoCreatedJob = false;
        invalidateAutoEvaluation();
        autoPausedForCurrentSession = false;
        autoEvaluationState = { status: 'idle', message: '', targetLang: 'zh-Hans', sourceTrack: null, appliedVersion: null, retries: 0 };
        currentEpisodeMeta = extractEpisodeMeta();
        statusMessage = `播放身份冲突: URL(${ident.urlVid}) ≠ 播放器(${ident.playerVid})。已禁止提交、上屏与写库。请点击「重新识别」或核对播放状态。`;
        refreshUI();
      }
      return;
    }

    if (ident.status === 'none') {
      if (activeVideoId || playbackIdentityStatus !== 'none' || force) {
        playbackEpoch++;
        cancelAiJob();
        activeVideoId = '';
        activeKey = '';
        cues = [];
        source = '';
        filename = '';
        lastText = '';
        capturedEntries.length = 0;
        capturedHashes.clear();
        selectedEntryId = '';
        episodeVersions = [];
        if (shadow) {
          const cap = shadow.getElementById('caption');
          if (cap) cap.textContent = '';
        }
        playbackIdentityStatus = 'none';
        isAutoCreatedJob = false;
        invalidateAutoEvaluation();
        autoPausedForCurrentSession = false;
        autoEvaluationState = { status: 'idle', message: '', targetLang: 'zh-Hans', sourceTrack: null, appliedVersion: null, retries: 0 };
        currentEpisodeMeta = { showTitle: '', epTitle: '', displayTitle: '未在播放', displaySub: '请打开 Netflix 播放页' };
        refreshUI();
      }
      return;
    }

    const curVid = ident.id;
    const sameVidTransition = (curVid === activeVideoId && curVid !== null && curVid !== '');

    if (curVid !== activeVideoId || playbackIdentityStatus !== ident.status) {
      const prevStatus = playbackIdentityStatus;
      playbackIdentityStatus = ident.status;

      // URL 预测抢跑过渡处理：当相同剧集从 unconfirmed 确认为 confirmed 时，保留已在内存中就绪的字幕和 epoch
      if (sameVidTransition && prevStatus === 'unconfirmed' && ident.status === 'confirmed') {
        currentEpisodeMeta = extractEpisodeMeta();
        if (cues.length === 0) {
          restore(curVid);
          void fetchEpisodeLibrary(curVid, playbackEpoch);
          if (getAutoTranslate() && activeMode === 'ai') {
            void evaluateAutoTranslation();
          }
        }
        refreshUI();
        return;
      }

      playbackEpoch++;
      const currentEpoch = playbackEpoch;
      cancelAiJob();

      activeVideoId = curVid;
      activeKey = curVid;
      isAutoCreatedJob = false;
      invalidateAutoEvaluation();
      autoPausedForCurrentSession = false;
      autoEvaluationState = { status: 'idle', message: '', targetLang: 'zh-Hans', sourceTrack: null, appliedVersion: null, retries: 0 };
      cues = [];
      source = '';
      filename = '';
      lastText = '';
      capturedEntries.length = 0;
      capturedHashes.clear();
      selectedEntryId = '';
      episodeVersions = [];
      if (shadow) {
        const cap = shadow.getElementById('caption');
        if (cap) cap.textContent = '';
      }

      currentEpisodeMeta = extractEpisodeMeta();
      if (ident.status === 'confirmed') {
        restore(curVid);
        void fetchEpisodeLibrary(curVid, currentEpoch);
        if (getAutoTranslate() && activeMode === 'ai') {
          void evaluateAutoTranslation();
        }
      } else if (ident.status === 'unconfirmed' && ident.urlVid) {
        // Stage 15: 第 0 秒立即触发预查缓存（URL-Driven Speculative Cache Hit）
        restore(ident.urlVid);
        void fetchEpisodeLibrary(ident.urlVid, currentEpoch, true);
        statusMessage = `已识别 URL 剧集 ID (${ident.urlVid})，正在抢跑查验缓存…`;
      } else {
        statusMessage = '播放身份识别中（待确认），已暂停自动提交与写库。';
      }
      refreshUI();
    } else {
      if (force || !currentEpisodeMeta.showTitle || !currentEpisodeMeta.epTitle) {
        const newMeta = extractEpisodeMeta();
        if (force || newMeta.showTitle !== currentEpisodeMeta.showTitle || newMeta.epTitle !== currentEpisodeMeta.epTitle) {
          currentEpisodeMeta = newMeta;
        }
      }
      if (force && ident.status === 'confirmed') {
        void fetchEpisodeLibrary(curVid, playbackEpoch);
        if (getAutoTranslate() && activeMode === 'ai') {
          void evaluateAutoTranslation(true);
        }
      }
      refreshUI();
    }
  }

  function save() {
    if (!activeVideoId || !/^\d+$/.test(String(activeVideoId)) || !isCurrentVideoConfirmed()) return;
    try {
      const key = PREFIX + activeVideoId;
      if (!source && !cues.length && offset === 0) {
        localStorage.removeItem(key);
        return;
      }
      const toSave = {
        activeMode,
        videoId: activeVideoId,
        source: activeMode === 'local' ? source : '',
        filename,
        offset,
        fontScale
      };
      if (cues && cues.length) {
        try {
          const cuesJson = JSON.stringify(cues);
          if (cuesJson.length < 500000) {
            toSave.cues = cues;
          }
        } catch (e) {}
      }
      localStorage.setItem(key, JSON.stringify(toSave));
    } catch (e) {
      console.warn('[Cue]', e);
    }
  }

  function restore(vid) {
    const targetVid = vid || activeVideoId;
    cues = [];
    source = '';
    filename = '';
    offset = 0;
    fontScale = getFontScale();
    statusMessage = '';
    if (!targetVid || !/^\d+$/.test(String(targetVid))) return;

    try {
      const saved = JSON.parse(localStorage.getItem(PREFIX + targetVid) || 'null');
      if (saved && (!saved.videoId || String(saved.videoId) === String(targetVid))) {
        activeMode = saved.activeMode || 'ai';
        source = saved.source || '';
        filename = saved.filename || '';
        offset = Number(saved.offset) || 0;
        if (saved.fontScale !== undefined && saved.fontScale !== null) {
          const sScale = Number(saved.fontScale);
          if (Number.isFinite(sScale) && sScale >= 0.5 && sScale <= 2.0) {
            fontScale = Math.round(sScale * 100) / 100;
          }
        }
        if (Array.isArray(saved.cues) && saved.cues.length > 0) {
          cues = saved.cues;
        } else if (source && activeMode === 'local') {
          cues = parseSubtitles(source);
        }
      }
    } catch (e) {
      console.warn('[Cue]', e);
    }

    if (shadow) {
      const caption = shadow.getElementById('caption');
      if (caption) caption.textContent = '';
    }
    lastText = null;
    refreshUI();
  }

  function loadNativeStyle() {
    try {
      nativeStyle = JSON.parse(localStorage.getItem(STYLE_KEY) || 'null');
    } catch (e) {
      nativeStyle = null;
    }
  }

  // ===== Subtitle Parser for Local File Upload (.srt / .vtt) =====
  function parseTime(s) {
    const m = s.trim().match(/^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})$/);
    if (!m) return NaN;
    return Number(m[1] || 0) * 3600 +
      Number(m[2]) * 60 +
      Number(m[3]) +
      Number(m[4].padEnd(3, '0')) / 1000;
  }

  function parseSubtitles(input) {
    const pattern = /((?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})/;
    const blocks = input
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split(/\n[ \t]*\n/);

    const result = [];
    let counter = 1;
    const cjkRegex = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7af]/;

    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const i = lines.findIndex((x) => pattern.test(x));
      if (i < 0) continue;

      const match = lines[i].match(pattern);
      const start = parseTime(match[1]);
      const end = parseTime(match[2]);
      const contentLines = lines.slice(i + 1)
        .map((l) => l.replace(/<[^>]*>/g, '').trim())
        .filter(Boolean);

      if (!contentLines.length) continue;

      let text = '';
      let origText = '';
      if (contentLines.length >= 2 && (cjkRegex.test(contentLines[0]) !== cjkRegex.test(contentLines[1]))) {
        text = cleanSubtitleText(contentLines[0]);
        origText = cleanSubtitleText(contentLines.slice(1).join(' '));
      } else {
        text = cleanSubtitleText(contentLines.join(' '));
        origText = '';
      }

      if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
        result.push({ id: `subtitle${counter++}`, start, end, startSec: start, endSec: end, text, origText });
      }
    }
    return result.sort((a, b) => a.startSec - b.startSec);
  }

  // ===== Video Player & Subtitle Synchronization =====
  function getVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;
    videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    return videos[0];
  }

  function purgeLegacyTracks(video) {
    if (!video) return;
    // 1. Remove all legacy custom tracks injected into <video> to prevent giant double lines
    const customTracks = video.querySelectorAll('track[data-cue-track="true"], track[label*="Cue"]');
    customTracks.forEach((t) => t.remove());

    // 2. Disable any active non-native text tracks
    if (video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i++) {
        const tt = video.textTracks[i];
        if (tt && (tt.label?.includes('Cue') || tt.id?.includes('cue') || tt.kind === 'subtitles')) {
          if (!tt.label || tt.label.includes('Cue') || tt.id?.includes('cue')) {
            tt.mode = 'disabled';
          }
        }
      }
    }

    // 3. Remove any old legacy overlay elements outside Shadow DOM
    const oldRoots = document.querySelectorAll('#cue-translator-root, #cue-subtitle-overlay, #cue-native-translator-root');
    oldRoots.forEach((el) => el.remove());
  }

  function findSubtitleCue(time) {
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

  function findSubtitle(time) {
    const cue = findSubtitleCue(time);
    return cue ? cue.text : '';
  }

  // ===== Subtitle Appearance & Style Calculation =====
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

    caption.style.fontFamily = getResolvedFontFamily(style?.fontFamily);
    caption.style.fontWeight = getFontWeightChoice() || style?.fontWeight || '600';
    caption.style.fontStyle = style?.fontStyle || 'normal';
    caption.style.color = style?.color || '#fff';
    caption.style.textShadow = style?.textShadow && style.textShadow !== 'none'
      ? style.textShadow
      : '0 0 7px #000, 0 2px 4px #000';
    caption.style.backgroundColor = 'transparent';
    caption.style.webkitTextStrokeWidth = style?.strokeWidth || '0px';
    caption.style.webkitTextStrokeColor = style?.strokeColor || 'transparent';
    caption.style.letterSpacing = style?.letterSpacing || 'normal';

    // Font size with ratio & scaling
    caption.style.fontSize = Math.max(14, Math.min(100,
      (style?.fontPx || 30) * ratio * fontScale
    )) + 'px';

    caption.style.lineHeight = String(style?.lineRatio || 1.3);

    // Vertical height with bottom offset
    const bottomAdj = getBottomOffsetPercent() / 100;
    const baseBottom = style?.bottomRatio ?? 0.14;
    const finalBottom = Math.max(0.02, Math.min(0.8, baseBottom + bottomAdj));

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
      statusMessage = '请先开启 Netflix 原生字幕，并在字幕出现时点击采样。';
      refreshUI();
      return;
    }

    // Exclude <rt>, <rp>, and [ruby="text"] annotations, and select the span with the MAXIMUM font size
    const spans = Array.from(container.querySelectorAll('span'));
    const validSpans = spans.filter((el) => {
      if (!el.textContent.trim()) return false;
      if (el.closest && el.closest('rt, rp, [ruby="text"]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });

    let sample = container;
    let maxFontSize = 0;
    for (const el of validSpans) {
      const fs = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (fs > maxFontSize) {
        maxFontSize = fs;
        sample = el;
      }
    }

    const style = getComputedStyle(sample);
    const box = container.getBoundingClientRect();
    const vr = video.getBoundingClientRect();
    const rawFontPx = parseFloat(style.fontSize);

    if (!rawFontPx || vr.height <= 0) {
      statusMessage = '无法读取原生字幕字号';
      refreshUI();
      return;
    }

    // Clamp fontRatio to a safe range (0.025 ~ 0.065) to prevent abnormal giant fonts
    const fontRatio = rawFontPx / vr.height;
    const clampedFontRatio = Math.max(0.025, Math.min(0.065, fontRatio || 0.042));
    const fontPx = clampedFontRatio * vr.height;
    const lineHeight = parseFloat(style.lineHeight);

    nativeStyle = {
      fontFamily: style.fontFamily,
      fontWeight: style.fontWeight,
      fontStyle: style.fontStyle,
      fontPx,
      color: style.color,
      textShadow: style.textShadow,
      backgroundColor: 'transparent',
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

    statusMessage = '采样成功！可以关闭 Netflix 原生字幕。';
    refreshUI();
    applyCaptionStyle();
  }

  function restoreDefaultStyle() {
    nativeStyle = null;
    try {
      localStorage.removeItem(STYLE_KEY);
    } catch (e) {
      console.warn('[Cue]', e);
    }
    setFontScale(1.0);
    setFontFamilyChoice('default');
    setCustomFontName('');
    setFontWeightChoice('600');
    setBottomOffsetPercent(0);
    setSubStyle('gold');
    setFilterSdh(true);
    setBilingualMode(true);
    statusMessage = '已恢复所有字幕样式为默认配置 (字号 100% · 暖金撞色 · 默认字体)';
    save();
    refreshUI();
    applyCaptionStyle();
  }

  // ===== Auto-Pause Buffer Until Ready State & Controls =====
  let autoPauseBufferActive = false;
  let autoPauseBufferTimer = null;
  let isWaitingFirstMicroBatch = false;

  function showBufferToast(text) {
    if (!shadow) return;
    let toast = shadow.getElementById('cue-buffer-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'cue-buffer-toast';
      toast.className = 'cue-buffer-toast';
      shadow.appendChild(toast);
    }
    toast.textContent = text || '🍿 正在就绪开场字幕 (预计 ~1 秒)...';
    toast.classList.add('show');
    toast.removeAttribute('hidden');
  }

  function hideBufferToast() {
    if (!shadow) return;
    const toast = shadow.getElementById('cue-buffer-toast');
    if (toast) {
      toast.classList.remove('show');
      toast.setAttribute('hidden', '');
    }
  }

  function triggerAutoPauseBuffer() {
    const v = getVideo();
    if (!v) return;
    if (autoPauseBufferActive) return;

    autoPauseBufferActive = true;
    try {
      v.pause();
    } catch (e) {}

    showBufferToast('🍿 正在就绪开场字幕 (预计 ~1 秒)...');

    if (autoPauseBufferTimer) clearTimeout(autoPauseBufferTimer);
    // 超时防死锁：若超过 4 秒未出结果（网络异常），自动放行
    autoPauseBufferTimer = setTimeout(() => {
      dismissAutoPauseBuffer('timeout');
    }, 4000);
  }

  function dismissAutoPauseBuffer(reason) {
    if (autoPauseBufferTimer) {
      clearTimeout(autoPauseBufferTimer);
      autoPauseBufferTimer = null;
    }
    isWaitingFirstMicroBatch = false;
    hideBufferToast();

    if (autoPauseBufferActive) {
      autoPauseBufferActive = false;
      const v = getVideo();
      if (v && v.paused) {
        try {
          v.play().catch(() => {});
        } catch (e) {}
      }
    }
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

  // ===== High-Frequency Subtitle Synchronization Loop (100ms) =====
  function update() {
    ensureMounted();

    syncPlaybackContext();

    const video = getVideo();
    purgeLegacyTracks(video);

    if (!shadow) return;
    const caption = shadow.getElementById('caption');
    if (!caption) return;

    // Auto-Pause Buffer Until Ready Check
    // 引导打开期间不暂停视频
    if (isCueEnabled() && guideStep === 0 && getAutoTranslate() && getAutoPauseUntilReady() && isWaitingFirstMicroBatch && !autoPauseBufferActive) {
      if (video && video.currentTime < 1.0 && !video.paused) {
        triggerAutoPauseBuffer();
      }
    }

    const ident = detectVideoIdentity();
    if (!isCueEnabled() || !video || !cues.length || ident.status === 'conflict' || (!isCurrentVideoConfirmed() && !ident.urlVid)) {
      if (lastText !== '') {
        caption.textContent = '';
        lastText = '';
      }
      return;
    }

    const time = video.currentTime - offset;
    const cue = findSubtitleCue(time);
    if (!cue) {
      if (lastText !== '') {
        caption.textContent = '';
        lastText = '';
      }
      return;
    }

    let mainText = cleanSubtitleText(cue.text);
    let subText = cleanSubtitleText(cue.origText || '');
    if (getFilterSdh()) {
      mainText = stripSdhContent(mainText);
      if (subText) {
        subText = stripSdhContent(subText);
      }
    }

    if (!mainText) {
      if (lastText !== '') {
        caption.textContent = '';
        lastText = '';
      }
      return;
    }

    const bilingual = getBilingualMode();
    const subStyle = getSubStyle();
    const showSub = bilingual && Boolean(subText) && subText !== mainText;
    const renderKey = `${mainText}\n__SUB__\n${showSub ? subText : ''}__STYLE__${subStyle}`;

    if (renderKey !== lastText) {
      if (showSub) {
        caption.innerHTML = `<span class="cue-line-main">${h(mainText)}</span><span class="cue-line-sub sub-style-${h(subStyle)}">${h(subText)}</span>`;
      } else {
        caption.innerHTML = `<span class="cue-line-main">${h(mainText)}</span>`;
        // caption.textContent = text;
      }
      lastText = renderKey;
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

    const chip = shadow.getElementById('guide-chip');
    const video = getVideo();
    const onWatchPage = /^\/watch\/\d+/.test(location.pathname);
    const isJobRunning = activeJobId && currentJobStatus && currentJobStatus.percent < 100;

    if (!onWatchPage || !video || video.paused || isJobRunning) {
      toggle.classList.remove('cue-hidden');
      panel.classList.remove('cue-hidden');
      chip?.classList.remove('cue-hidden');
      return;
    }

    const recent = performance.now() - lastActivity < AUTO_HIDE_MS;
    const netflixVisible = nativeControlsVisible();
    const show = hoveringUI || (recent && netflixVisible !== false);

    toggle.classList.toggle('cue-hidden', !show);
    panel.classList.toggle('cue-hidden', !show);
    chip?.classList.toggle('cue-hidden', !show);

    if (!show && opened) {
      opened = false;
      panel.hidden = true;
      toggle.classList.remove('active');
    }

    // Periodic check for auto-translate when tracks arrive or newly confirmed
    if (getAutoTranslate() && isCurrentVideoConfirmed() && activeMode === 'ai' && cues.length === 0 && !activeJobId && !autoPausedForCurrentSession && !autoEvaluationRunning) {
      if (autoEvaluationState.status === 'idle' || autoEvaluationState.status === 'waiting_track') {
        void evaluateAutoTranslation();
      }
    }
  }

  // ===== Timing Offset & Font Adjustments =====
  function adjustOffset(delta) {
    offset = Math.round((offset + delta) * 10) / 10;
    save();
    refreshUI();
    update();
    recordActivity();
  }

  function adjustFont(delta) {
    const next = Math.max(0.5, Math.min(2.0, Math.round((fontScale + delta) * 100) / 100));
    setFontScale(next);
    save();
    refreshUI();
    applyCaptionStyle();
    recordActivity();
  }

  function adjustBottom(delta) {
    const cur = getBottomOffsetPercent();
    const next = Math.max(-20, Math.min(30, cur + delta));
    setBottomOffsetPercent(next);
    refreshUI();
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

  // ===== Network Capture for AI Mode =====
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
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return ''; }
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
  function countCueMarkers(type, text) {
    if (type === 'WebVTT' || type === 'SRT') return (text.match(/-->/g) || []).length;
    if (type === 'TTML / DFXP') return (text.match(/<(?:[\w.-]+:)?p(?:\s|>)/g) || []).length;
    return 0;
  }

  function storeCapturedEntry(raw, bytes, sourceLabel, boundVideoId, boundEpoch, metadata = {}) {
    const vid = boundVideoId || activeVideoId;
    const ep = boundEpoch ?? playbackEpoch;
    if (!vid || vid !== activeVideoId || ep !== playbackEpoch || !isCurrentVideoConfirmed()) return null;
    if (!bytes || !bytes.length || bytes.length > MAX_BYTES) return null;
    const kind = classifySubtitles(bytes);
    if (!kind) return null;

    // Detect language from metadata or content
    let detectedLang = metadata.lang || '';
    if (!detectedLang) {
      if (kind.type === 'TTML / DFXP') {
        const mLang = kind.text.match(/xml:lang=["']([^"']+)["']/i);
        if (mLang) detectedLang = mLang[1].trim();
      } else if (kind.type === 'WebVTT') {
        const mVtt = kind.text.match(/Language:\s*([a-zA-Z0-9_-]+)/i);
        if (mVtt) detectedLang = mVtt[1].trim();
      }
    }
    const finalLang = detectedLang || 'unknown';

    // Verify attribution against prefetch and cross-episode contamination
    let attribution = 'unverified';
    const rawUrl = String(raw || '');

    // Check if URL carries an explicit videoId of another episode (prefetch check)
    const urlVidMatch = rawUrl.match(/(?:movieId|video_id|watch)[=\/](\d+)/i);
    if (urlVidMatch && urlVidMatch[1]) {
      const urlVid = urlVidMatch[1];
      if (urlVid !== vid) {
        console.warn('[Cue] Discarding prefetch/mismatched subtitle URL for another video:', urlVid, 'current:', vid);
        return null;
      }
      attribution = 'verified';
    }

    if (metadata.verified) {
      attribution = 'verified';
    }

    const signature = `${vid}-${finalLang}-${hashBytes(bytes)}`;
    const already = capturedEntries.find((e) => e.signature === signature);
    if (already) return already;
    if (capturedHashes.has(signature)) return null;
    capturedHashes.add(signature);

    while (capturedEntries.length && (totalCapturedBytes + bytes.length > MAX_TOTAL || capturedEntries.length >= MAX_ENTRIES)) {
      const removed = capturedEntries.shift();
      totalCapturedBytes -= removed.bytes.length;
    }
    const entry = {
      id: `${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      videoId: vid,
      epoch: ep,
      signature,
      bytes,
      type: kind.type,
      ext: kind.ext,
      text: kind.text,
      count: countCueMarkers(kind.type, kind.text),
      source: sourceLabel || 'network',
      host: safeHost(raw),
      lang: finalLang,
      trackId: metadata.trackId || '',
      attribution,
      url: rawUrl.slice(0, 500)
    };
    capturedEntries.push(entry);
    totalCapturedBytes += bytes.length;

    // Only auto-select verified entries
    if (attribution === 'verified') {
      selectedEntryId = entry.id;
    }

    refreshUI();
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

  function observeFetch(response, requestUrl, sourceLabel = 'fetch', boundVid, boundEp) {
    try {
      if (!boundVid || boundVid !== activeVideoId || boundEp !== playbackEpoch || !isCurrentVideoConfirmed()) return;
      const raw = response.url || requestUrl;
      const ct = response.headers?.get('content-type') || '';
      const length = response.headers?.get('content-length') || '';
      if (!response.ok || !shouldInspect(raw, ct, length)) return;
      requestMatches++;
      void readLimitedResponse(response).then((bytes) => {
        if (bytes && boundVid === activeVideoId && boundEp === playbackEpoch && isCurrentVideoConfirmed()) {
          storeCapturedEntry(raw, bytes, sourceLabel, boundVid, boundEp);
        }
      }).catch(() => { captureErrors++; });
    } catch { captureErrors++; }
  }

  // SPA Navigation Hooks (intercept route transitions immediately before 100ms interval)
  try {
    const origPushState = history.pushState;
    if (typeof origPushState === 'function') {
      history.pushState = function (...args) {
        const ret = Reflect.apply(origPushState, this, args);
        try { syncPlaybackContext(); } catch {}
        return ret;
      };
    }
    const origReplaceState = history.replaceState;
    if (typeof origReplaceState === 'function') {
      history.replaceState = function (...args) {
        const ret = Reflect.apply(origReplaceState, this, args);
        try { syncPlaybackContext(); } catch {}
        return ret;
      };
    }
    window.addEventListener('popstate', () => { try { syncPlaybackContext(); } catch {} });
    window.addEventListener('hashchange', () => { try { syncPlaybackContext(); } catch {} });
  } catch {}

  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      syncPlaybackContext();
      const requestUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const boundVid = activeVideoId;
      const boundEp = playbackEpoch;
      const boundConfirmed = isCurrentVideoConfirmed();

      const outcome = Reflect.apply(originalFetch, this, args);
      return outcome.then((response) => {
        if (boundVid && boundVid === activeVideoId && boundEp === playbackEpoch && boundConfirmed && isCurrentVideoConfirmed()) {
          observeFetch(response, requestUrl, 'fetch', boundVid, boundEp);
        }
        return response;
      });
    };
  }

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    syncPlaybackContext();
    this.__cueProbeUrl = String(url || '');
    this.__cueOpenVid = activeVideoId;
    this.__cueOpenEp = playbackEpoch;
    this.__cueOpenConfirmed = isCurrentVideoConfirmed();
    return Reflect.apply(xhrOpen, this, [method, url, ...rest]);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    syncPlaybackContext();
    const requestUrl = this.__cueProbeUrl;
    const sendVid = activeVideoId;
    const sendEp = playbackEpoch;
    const sendConfirmed = isCurrentVideoConfirmed();

    const isContextMismatched = !this.__cueOpenVid ||
      this.__cueOpenVid !== sendVid ||
      this.__cueOpenEp !== sendEp ||
      !this.__cueOpenConfirmed ||
      !sendConfirmed;

    if (isNetflixResource(requestUrl) && !isContextMismatched) {
      this.addEventListener('loadend', () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          if (sendVid !== activeVideoId || sendEp !== playbackEpoch || !isCurrentVideoConfirmed()) return;
          const ct = this.getResponseHeader('content-type') || '';
          const length = this.getResponseHeader('content-length') || '';
          if (!shouldInspect(this.responseURL || requestUrl, ct, length)) return;
          requestMatches++;
          const type = this.responseType;
          if (type === '' || type === 'text') {
            const text = this.responseText;
            if (text.length > MAX_BYTES) return;
            storeCapturedEntry(this.responseURL || requestUrl, new TextEncoder().encode(text), 'XHR', sendVid, sendEp);
          } else if (type === 'arraybuffer' && this.response?.byteLength <= MAX_BYTES) {
            storeCapturedEntry(this.responseURL || requestUrl, new Uint8Array(this.response), 'XHR', sendVid, sendEp);
          } else if (type === 'blob' && this.response?.size <= MAX_BYTES) {
            void this.response.arrayBuffer().then((buffer) => {
              if (sendVid === activeVideoId && sendEp === playbackEpoch && isCurrentVideoConfirmed()) {
                storeCapturedEntry(this.responseURL || requestUrl, new Uint8Array(buffer), 'XHR', sendVid, sendEp);
              }
            }).catch(() => { captureErrors++; });
          }
        } catch { captureErrors++; }
      }, { once: true });
    }
    return Reflect.apply(xhrSend, this, args);
  };

  // ---------------- Subtitle Language & Track Classification ----------------
  function normalizeBcp47(langStr) {
    if (!langStr) return '';
    return String(langStr).trim().replace(/_/g, '-').toLowerCase();
  }

  function isChineseLang(langStr, label = '') {
    const s = normalizeBcp47(langStr);
    const lbl = String(label || '').toLowerCase();
    if (s === 'zh' || s.startsWith('zh-') || s === 'chinese' || s.includes('chinese')) return true;
    if (/(?:中文|汉语|华语|chinese|mandarin|cantonese|国语|普通话)/i.test(lbl)) return true;
    return false;
  }

  function isZhHans(langStr, label = '') {
    const s = normalizeBcp47(langStr);
    const lbl = String(label || '').toLowerCase();
    if (['zh-hans', 'zh-cn', 'zh-sg'].some((p) => s === p || s.startsWith(p + '-'))) return true;
    if (/(?:简体|简中|hans|simplified)/i.test(lbl)) return true;
    return false;
  }

  function isZhHant(langStr, label = '') {
    const s = normalizeBcp47(langStr);
    const lbl = String(label || '').toLowerCase();
    if (['zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'].some((p) => s === p || s.startsWith(p + '-'))) return true;
    if (/(?:繁体|繁中|hant|traditional)/i.test(lbl)) return true;
    return false;
  }

  function isJapaneseLang(langStr, label = '') {
    const s = normalizeBcp47(langStr);
    const lbl = String(label || '').toLowerCase();
    if (s === 'ja' || s.startsWith('ja-') || s === 'jpn' || s === 'japanese' || s.includes('japanese')) return true;
    if (/(?:日语|日文|japanese)/i.test(lbl)) return true;
    return false;
  }

  function isEnglishLang(langStr, label = '') {
    const s = normalizeBcp47(langStr);
    const lbl = String(label || '').toLowerCase();
    if (s === 'en' || s.startsWith('en-') || s === 'eng' || s === 'english' || s.includes('english')) return true;
    if (/(?:英语|英文|english)/i.test(lbl)) return true;
    return false;
  }

  function isTrackNone(track) {
    if (!track) return true;
    const raw = track.raw || {};
    if (raw.isNoneTrack) return true;
    const tt = String(raw.trackType || '').toUpperCase();
    if (tt === 'OFF' || tt === 'NONE') return true;
    const lang = normalizeBcp47(track.lang);
    return lang === 'off' || lang === 'none';
  }

  function isTrackForced(track) {
    if (!track) return false;
    const raw = track.raw || {};
    if (raw.isForcedNarrative || raw.isForced || raw.forced) return true;
    const rtt = String(raw.rawTrackType || raw.trackType || '').toLowerCase();
    if (rtt.includes('forced')) return true;
    const lbl = String(track.label || '').toLowerCase();
    return /(?:forced|叙事)/i.test(lbl);
  }

  function isTrackSdh(track) {
    if (!track) return false;
    const raw = track.raw || {};
    if (raw.isSDH || raw.isClosedCaptions) return true;
    const rtt = String(raw.rawTrackType || raw.trackType || '').toLowerCase();
    if (rtt.includes('sdh') || rtt.includes('cc')) return true;
    const lbl = String(track.label || '').toLowerCase();
    return /\b(?:sdh|cc)\b|\[cc\]/.test(lbl);
  }

  // ---------------- Player Native Subtitle Tracks & Manual Capture ----------------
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

  function isAudioTrackAssistive(track) {
    if (!track) return false;
    if (track.isAudioDescription || track.isDescriptive) return true;
    const tt = String(track.trackType || track.rawTrackType || '').toLowerCase();
    if (tt === 'assistive' || tt.includes('assistive') || tt.includes('description') || tt.includes('commentary')) return true;
    const lbl = String(track.displayName || track.label || '').toLowerCase();
    return /(?:audio\s*description|口述影像|音频描述|解説放送|音声解説)/i.test(lbl);
  }

  function getAudioTracks() {
    const player = getPlayer();
    if (!player) return [];
    try {
      const list = player.getAudioTrackList?.();
      if (!Array.isArray(list)) return [];
      return list.filter((t) => t && typeof t === 'object');
    } catch { return []; }
  }

  function getOriginalAudioLanguage() {
    const tracks = getAudioTracks();
    if (!tracks.length) return null;

    const pickLang = (track) => {
      if (!track) return null;
      const rawLang = track.bcp47 || track.language || track.lang || '';
      const norm = normalizeBcp47(rawLang);
      if (norm) return norm;
      const lbl = String(track.displayName || track.label || '');
      if (isJapaneseLang('', lbl)) return 'ja';
      if (isEnglishLang('', lbl)) return 'en';
      return null;
    };

    const pickFirst = (candidates) => {
      if (!candidates.length) return null;
      const primary = candidates.find((t) => !isAudioTrackAssistive(t));
      return pickLang(primary || candidates[0]);
    };

    // 1. Canonical Netflix Cadmium audio track flag: isNative === true
    const nativeTracks = tracks.filter((t) => t.isNative === true);
    const fromNative = pickFirst(nativeTracks);
    if (fromNative) return fromNative;

    // 2. Alternate manifest/wrapper flag: isOriginal === true or original === true
    const explicitOrigTracks = tracks.filter((t) => t.isOriginal === true || t.original === true);
    const fromExplicit = pickFirst(explicitOrigTracks);
    if (fromExplicit) return fromExplicit;

    // 3. Fallback: localized "[Original]" / "(原声)" / "（オリジナル）" suffix in displayName
    const labelOrigTracks = tracks.filter((t) => {
      if (t.isNative === false) return false;
      const lbl = String(t.displayName || t.label || '');
      return /(?:\[|\(|（)\s*(?:original|原声|原音|オリジナル)\s*(?:\]|\)|）)/i.test(lbl);
    });
    return pickFirst(labelOrigTracks);
  }

  function selectAutoSourceTrack(usableTracks, originalAudioLang = getOriginalAudioLanguage()) {
    if (!Array.isArray(usableTracks) || !usableTracks.length) return null;

    const jaTracks = usableTracks.filter((t) => isJapaneseLang(t.lang, t.label));
    jaTracks.sort((a, b) => (isTrackSdh(a) ? 1 : 0) - (isTrackSdh(b) ? 1 : 0));

    const enTracks = usableTracks.filter((t) => isEnglishLang(t.lang, t.label));
    enTracks.sort((a, b) => (isTrackSdh(a) ? 1 : 0) - (isTrackSdh(b) ? 1 : 0));

    if (originalAudioLang) {
      if (isEnglishLang(originalAudioLang) && enTracks[0]) return enTracks[0];
      if (isJapaneseLang(originalAudioLang) && jaTracks[0]) return jaTracks[0];
    }

    return jaTracks[0] || enTracks[0] || null;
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
    syncPlaybackContext();
    if (!activeVideoId || !isCurrentVideoConfirmed()) {
      statusMessage = currentIdentity?.reason || '未在播放状态或剧集身份存在冲突，请确认位于 Netflix 播放页。';
      refreshUI();
      return null;
    }
    const curVid = activeVideoId;
    const curEp = playbackEpoch;
    const tracks = getTracks();
    const track = tracks.find((t) => t.id === activeTrackId) || tracks[0];
    if (!track) {
      statusMessage = '播放器尚未提供字幕轨道，请开始播放后重试。';
      refreshUI();
      return null;
    }
    activeTrackId = track.id;
    statusMessage = `正在查找 ${track.label} 字幕地址…`;
    refreshUI();
    const url = findResolvedSubtitleUrl(track.id);
    if (!url) {
      statusMessage = `未找到 ${track.label} 字幕网络地址。请在播放器原生菜单中短暂切换至该字幕以激活加载。`;
      refreshUI();
      return null;
    }
    try {
      const fetchFn = typeof originalFetch === 'function' ? originalFetch : fetch;
      const resp = await fetchFn.call(window, url, { credentials: 'same-origin' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = await readLimitedResponse(resp);
      if (!bytes) throw new Error('字幕流读取失败');
      if (curVid !== activeVideoId || curEp !== playbackEpoch || !isCurrentVideoConfirmed()) {
        console.log('[Cue] Discarding captured track for outdated episode', curVid);
        return null;
      }
      const item = storeCapturedEntry(url, bytes, `播放器轨道 ${track.lang}`, curVid, curEp, {
        lang: track.lang,
        trackId: track.id,
        verified: true
      });
      if (!item) {
        statusMessage = '地址已找到，但返回内容不是可识别的字幕。';
        refreshUI();
        return null;
      } else {
        selectedEntryId = item.id;
        statusMessage = `成功获取 ${track.label} (${item.type}，共 ${item.count} 条字幕 · 已验证)！`;
        refreshUI();
        return item;
      }
    } catch (e) {
      if (curVid === activeVideoId && curEp === playbackEpoch) {
        statusMessage = `字幕获取失败：${e?.message || String(e)}`;
        captureErrors++;
        refreshUI();
      }
      return null;
    }
  }

  function downloadSourceFile() {
    const curEntries = capturedEntries.filter((e) => e.videoId === activeVideoId);
    const entry = curEntries.find((e) => e.id === selectedEntryId) || curEntries[curEntries.length - 1];
    if (!entry || !entry.text) {
      statusMessage = '当前无选中的原生源字幕可下载。';
      refreshUI();
      return;
    }
    const blob = new Blob([entry.text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `source-${activeVideoId || 'netflix'}-${entry.id}.${entry.ext || 'xml'}`;
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function parseCuesFromRawEntry(entry) {
    if (!entry || !entry.text) return [];
    const text = entry.text;
    const parsed = [];

    if (entry.type === 'TTML / DFXP') {
      try {
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(text, 'text/xml');
        let pElements = xmlDoc.getElementsByTagNameNS ? xmlDoc.getElementsByTagNameNS('*', 'p') : [];
        if (!pElements || pElements.length === 0) pElements = xmlDoc.getElementsByTagName('p');
        for (let i = 0; i < pElements.length; i++) {
          const p = pElements[i];
          const id = p.getAttribute('xml:id') || p.getAttribute('id') || `subtitle${i + 1}`;
          const begin = p.getAttribute('begin') || '00:00:00.000';
          const end = p.getAttribute('end') || '00:00:00.000';
          const cloneP = p.cloneNode(true);
          cloneP.querySelectorAll('[*|ruby="text"], [ruby="text"], span[tts\\:ruby="text"]').forEach((n) => n.remove());
          cloneP.querySelectorAll('br').forEach((br) => br.replaceWith(' '));
          const cueText = cleanSubtitleText(cloneP.textContent);
          parsed.push({
            id,
            startSec: parseTimeSeconds(begin),
            endSec: parseTimeSeconds(end),
            text: cueText
          });
        }
        return parsed.sort((a, b) => a.startSec - b.startSec);
      } catch (e) {
        console.error('Failed to parse TTML:', e);
      }
    }

    if (entry.type === 'WebVTT' || entry.type === 'SRT') {
      return parseSubtitles(text);
    }
    return [];
  }

  function parseTimeSeconds(timeStr) {
    if (!timeStr) return 0;
    if (timeStr.endsWith('t')) {
      const ticks = parseInt(timeStr.slice(0, -1), 10);
      return ticks / 10000000;
    }
    const parts = timeStr.trim().split(':');
    if (parts.length === 3) {
      return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2].replace(',', '.'));
    }
    if (parts.length === 2) {
      return parseFloat(parts[0]) * 60 + parseFloat(parts[1].replace(',', '.'));
    }
    return parseFloat(timeStr) || 0;
  }

  async function sha256Text(text) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ===== Stage 6: Episode Version Library =====
  function formatShortTime(dateStr) {
    if (!dateStr) return '';
    try {
      const str = String(dateStr).trim();
      const d = new Date(str.includes('T') ? str : str.replace(' ', 'T') + (str.endsWith('Z') ? '' : 'Z'));
      if (!isNaN(d.getTime())) {
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        const h = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        return `[${m}-${day} ${h}:${min}]`;
      }
    } catch (e) {}
    return `[${String(dateStr).slice(5, 16)}]`;
  }

  function resolveModelKey(provider, model, effort) {
    provider = String(provider || 'agy').toLowerCase();
    model = String(model || '').toLowerCase();
    effort = String(effort || 'low').toLowerCase();
    if (provider === 'agy') {
      return `${model}-${effort}`;
    } else if (provider === 'codex') {
      return `codex:${model}:${effort}`;
    } else if (provider === 'claude') {
      return `claude:${model}:${effort}`;
    }
    return `${provider}:${model}:${effort}`;
  }

  function findMatchingVersion(provider, model, effort, targetLang) {
    const normKey = resolveModelKey(provider, model, effort);
    return episodeVersions.find((v) => {
      const vTarget = v.targetLanguage || v.target_lang;
      if (vTarget !== targetLang) return false;
      if (v.model === normKey) return true;
      if (v.provider === provider && (v.modelBase === model || v.model === model) && v.effort === effort) return true;
      return false;
    });
  }

  async function fetchVersionCuesAndApply(ver, videoId, epoch) {
    if (!ver || !ver.versionId) return;
    try {
      const endpoint = getApiEndpoint();
      const token = getApiToken();
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      const resp = await fetch(`${endpoint}/library/${encodeURIComponent(ver.versionId)}`, { headers, mode: 'cors' });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.cues) && data.cues.length > 0) {
          ver.cues = data.cues;
          if (epoch === playbackEpoch && (videoId === activeVideoId || detectVideoIdentity().urlVid === videoId) && cues.length === 0) {
            applyLibraryVersion(ver, true);
          }
        }
      }
    } catch (e) {}
  }

  async function fetchEpisodeLibrary(videoId, expectedEpoch, allowUnconfirmed = false) {
    if (!videoId || !/^\d+$/.test(String(videoId))) {
      videoId = activeVideoId;
    }
    const ident = detectVideoIdentity();
    if (!videoId || !/^\d+$/.test(String(videoId)) || ident.status === 'conflict' || (!isCurrentVideoConfirmed() && !allowUnconfirmed)) {
      episodeVersions = [];
      refreshUI();
      return [];
    }
    const epochAtStart = expectedEpoch ?? playbackEpoch;

    const endpoint = getApiEndpoint();
    const token = getApiToken();
    const localKey = `cue_lib_${videoId}`;

    let localVersions = [];
    try {
      const raw = localStorage.getItem(localKey);
      if (raw) localVersions = JSON.parse(raw);
      if (!Array.isArray(localVersions)) localVersions = [];
    } catch (e) {}

    let remoteVersions = [];
    let remoteFailed = false;
    let remoteErr = null;
    try {
      const url = `${endpoint}/library?videoId=${encodeURIComponent(videoId)}&includeCues=1`;
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      const resp = await fetch(url, { headers, mode: 'cors' });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.versions)) {
          remoteVersions = data.versions;
        }
      } else {
        remoteFailed = true;
        remoteErr = new Error(`HTTP ${resp.status}`);
      }
    } catch (e) {
      remoteFailed = true;
      remoteErr = e;
      console.warn('[Cue] fetchEpisodeLibrary remote failed, using local mirror:', e);
    }
    lastLibraryFetchError = remoteFailed ? remoteErr : null;

    if ((videoId !== activeVideoId && !allowUnconfirmed) || epochAtStart !== playbackEpoch || (ident.status === 'conflict') || (!isCurrentVideoConfirmed() && !allowUnconfirmed)) {
      console.log('[Cue] Discarding library response for outdated episode', videoId);
      return [];
    }

    const map = new Map();
    for (const v of localVersions) {
      if (!v) continue;
      const k = `${v.targetLanguage || 'zh-Hans'}::${v.model || v.displayModel}`;
      map.set(k, { ...v, videoId });
    }
    for (const v of remoteVersions) {
      if (!v) continue;
      const k = `${v.targetLanguage || 'zh-Hans'}::${v.model || v.displayModel}`;
      map.set(k, { ...v, videoId });
    }

    const merged = Array.from(map.values()).sort((a, b) => {
      const ta = new Date((a.updatedAt || a.createdAt || '').replace(' ', 'T')).getTime() || 0;
      const tb = new Date((b.updatedAt || b.createdAt || '').replace(' ', 'T')).getTime() || 0;
      return tb - ta;
    }).slice(0, 3);

    episodeVersions = merged;

    try {
      localStorage.setItem(localKey, JSON.stringify(merged));
    } catch (e) {}

    // Stage 15: 如果处于抢跑查验状态且命中中文缓存，立即在内存中完成准备，0 毫秒贴上双语字幕
    if (allowUnconfirmed && cues.length === 0 && activeMode !== 'local') {
      const bestCache = findBestCachedChineseVersion(merged, videoId);
      if (bestCache) {
        if (Array.isArray(bestCache.cues) && bestCache.cues.length > 0) {
          applyLibraryVersion(bestCache, true);
        } else if (bestCache.versionId) {
          void fetchVersionCuesAndApply(bestCache, videoId, epochAtStart);
        }
      }
    }

    refreshUI();
    return merged;
  }

  function applyLibraryVersion(ver, allowSpeculative = false) {
    if (!ver || !Array.isArray(ver.cues) || ver.cues.length === 0) {
      statusMessage = '该版本无可用字幕数据';
      refreshUI();
      return false;
    }
    const ident = detectVideoIdentity();
    if (!activeVideoId || (ver.videoId && String(ver.videoId) !== String(activeVideoId))) {
      statusMessage = (!isCurrentVideoConfirmed() && !allowSpeculative)
        ? '播放身份未就绪或存在冲突，无法应用版本库字幕。'
        : `版本不匹配：所选版本属于剧集 ${ver.videoId}，当前正在播放 ${activeVideoId}`;
      refreshUI();
      return false;
    }
    if (!isCurrentVideoConfirmed() && !allowSpeculative) {
      statusMessage = '播放身份未就绪或存在冲突，无法应用版本库字幕。';
      refreshUI();
      return false;
    }
    if (ident.status === 'conflict') {
      statusMessage = '播放身份冲突，已禁止应用版本库字幕。';
      refreshUI();
      return false;
    }
    cues = ver.cues.map((c, i) => {
      return {
        id: c.id || `subtitle${i + 1}`,
        startSec: parseTimeSeconds(c.start),
        endSec: parseTimeSeconds(c.end),
        text: cleanSubtitleText(c.text),
        origText: cleanSubtitleText(c.origText || '')
      };
    });
    activeMode = 'ai';
    filename = '本地库 · ' + (ver.displayModel || ver.model) + ' (' + formatShortTime(ver.updatedAt || ver.createdAt) + ')';
    statusMessage = `已从本地库载入版本：${ver.displayModel || ver.model}`;
    save();
    refreshUI();
    update();
    return true;
  }

  function findBestCachedChineseVersion(versions, videoId) {
    if (!Array.isArray(versions) || !versions.length) return null;
    const p = getSelectedProvider();
    const m = getSelectedModel();
    const eff = getSelectedEffort();
    const normKey = resolveModelKey(p, m, eff);

    const valid = versions.filter((v) => {
      if (!v || typeof v !== 'object') return false;
      if (v.videoId && String(v.videoId) !== String(videoId)) return false;
      if (v.attribution === 'unverified' || v.unverified) return false;
      const lang = v.targetLanguage || v.target_lang || '';
      if (!isChineseLang(lang)) return false;
      if (!Array.isArray(v.cues) || v.cues.length === 0) {
        if (!v.cueCount || v.cueCount <= 0) return false;
      }
      if (Array.isArray(v.cues) && v.cues.length > 0) {
        const validCues = v.cues.filter((c) => c && (c.text || c.origText));
        if (validCues.length === 0) return false;
      }
      return true;
    });

    if (!valid.length) return null;

    function matchesModel(v) {
      if (v.provider === p && (v.modelBase === m || v.model === m) && v.effort === eff) return true;
      if (v.model === `${m}-${eff}` || v.model === normKey || v.model === m) return true;
      return false;
    }

    function getTimestamp(v) {
      return new Date((v.updatedAt || v.createdAt || '').replace(' ', 'T')).getTime() || 0;
    }

    valid.sort((a, b) => {
      const aLang = a.targetLanguage || a.target_lang || '';
      const bLang = b.targetLanguage || b.target_lang || '';
      const aHans = isZhHans(aLang);
      const bHans = isZhHans(bLang);
      const aHant = isZhHant(aLang);
      const bHant = isZhHant(bLang);

      const aMatch = aHans && matchesModel(a);
      const bMatch = bHans && matchesModel(b);

      if (aMatch && !bMatch) return -1;
      if (!aMatch && bMatch) return 1;

      if (aHans && !bHans) return -1;
      if (!aHans && bHans) return 1;

      if (aHant && !bHant) return -1;
      if (!aHant && bHant) return 1;

      return getTimestamp(b) - getTimestamp(a);
    });

    return valid[0];
  }

  let autoEvaluationToken = 0;

  function isAutoEvaluationValid(evalToken, curVid, curEpoch) {
    if (evalToken == null || evalToken !== autoEvaluationToken) return false;
    if (curVid !== activeVideoId) return false;
    if (curEpoch !== playbackEpoch) return false;
    if (!isCurrentVideoConfirmed() || !activeVideoId) return false;
    if (!isCueEnabled() || !getAutoTranslate()) return false;
    if (activeMode === 'local') return false;
    if (autoPausedForCurrentSession) return false;
    return true;
  }

  function invalidateAutoEvaluation() {
    autoEvaluationToken++;
    autoEvaluationRunning = false;
    currentEvaluationPromise = null;
    if (
      autoEvaluationState.status === 'evaluating' ||
      autoEvaluationState.status === 'capturing' ||
      autoEvaluationState.status === 'submitting' ||
      autoEvaluationState.status === 'waiting_track' ||
      autoEvaluationState.status === 'waiting_activation'
    ) {
      autoEvaluationState.status = 'idle';
      autoEvaluationState.message = '';
    }
  }

  async function autoCaptureTrack(track, curVid, curEpoch, evalToken = null) {
    if (!track || !curVid) return null;
    if (evalToken != null && !isAutoEvaluationValid(evalToken, curVid, curEpoch)) return null;
    if (evalToken == null && (curVid !== activeVideoId || curEpoch !== playbackEpoch || !isCurrentVideoConfirmed())) return null;

    activeTrackId = track.id;
    let url = findResolvedSubtitleUrl(track.id);
    if (!url) {
      const player = getPlayer();
      try {
        player?.setTimedTextTrack?.(track.raw);
      } catch (e) {}
      url = findResolvedSubtitleUrl(track.id);
    }
    if (!url) {
      if (evalToken != null ? isAutoEvaluationValid(evalToken, curVid, curEpoch) : (curVid === activeVideoId && curEpoch === playbackEpoch)) {
        statusMessage = `未找到 ${track.label} 字幕网络地址。请在播放器原生菜单中短暂切换至该字幕以激活加载。`;
        autoEvaluationState.status = 'waiting_activation';
        refreshUI();
      }
      return null;
    }
    try {
      const fetchFn = typeof originalFetch === 'function' ? originalFetch : fetch;
      const resp = await fetchFn.call(window, url, { credentials: 'same-origin' });
      if (evalToken != null ? !isAutoEvaluationValid(evalToken, curVid, curEpoch) : (curVid !== activeVideoId || curEpoch !== playbackEpoch)) {
        return null;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = await readLimitedResponse(resp);
      if (!bytes) throw new Error('字幕流读取失败');
      if (evalToken != null ? !isAutoEvaluationValid(evalToken, curVid, curEpoch) : (curVid !== activeVideoId || curEpoch !== playbackEpoch || !isCurrentVideoConfirmed())) {
        console.log('[Cue] Discarding captured track for outdated episode or invalidated evaluation', curVid);
        return null;
      }
      const item = storeCapturedEntry(url, bytes, `播放器轨道 ${track.lang}`, curVid, curEpoch, {
        lang: track.lang,
        trackId: track.id,
        verified: true
      });
      if (item && (evalToken != null ? isAutoEvaluationValid(evalToken, curVid, curEpoch) : true)) {
        selectedEntryId = item.id;
      }
      return item;
    } catch (e) {
      if (evalToken != null ? isAutoEvaluationValid(evalToken, curVid, curEpoch) : (curVid === activeVideoId && curEpoch === playbackEpoch)) {
        statusMessage = `自动字幕获取失败：${e?.message || String(e)}`;
        refreshUI();
      }
      return null;
    }
  }

  let currentEvaluationPromise = null;

  async function evaluateAutoTranslation(force = false) {
    if (!isCueEnabled() || !getAutoTranslate()) return;
    if (activeMode === 'local') return;
    if (autoPausedForCurrentSession && !force) return;
    if (!isCurrentVideoConfirmed() || !activeVideoId) return;

    if (currentEvaluationPromise && !force) {
      return currentEvaluationPromise;
    }

    const curVid = activeVideoId;
    const curEpoch = playbackEpoch;
    const myEvalToken = ++autoEvaluationToken;

    if (activeJobId) return;
    if (cues.length > 0 && autoEvaluationState.status === 'completed') return;

    autoEvaluationRunning = true;
    autoEvaluationState.status = 'evaluating';
    autoEvaluationState.message = '正在自动评估当前集字幕…';
    refreshUI();

    currentEvaluationPromise = (async () => {
      try {
        // Step 1: Query cached Chinese versions (remote + local mirror)
        let versions = episodeVersions;
        if (!versions || !versions.length || String(versions[0]?.videoId) !== String(curVid)) {
          versions = await fetchEpisodeLibrary(curVid, curEpoch);
        }

        // BOUNDARY 1: after fetchEpisodeLibrary
        if (!isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          console.log('[Cue] Discarding auto evaluation after library fetch (invalidated)', curVid);
          return;
        }

        // If remote failed and no local mirror versions exist, do not treat as "no cache"
        // 直连模式不依赖私有服务的版本库，读不到时照常翻译
        if (lastLibraryFetchError && (!versions || versions.length === 0) && getWorkMode() !== 'direct') {
          autoEvaluationState.status = 'failed';
          autoEvaluationState.message = `版本库连接异常（${lastLibraryFetchError.message || '网络或Token错误'}），已暂停自动翻译`;
          statusMessage = autoEvaluationState.message;
          refreshUI();
          return;
        }

        // Check valid Chinese cache hit
        const bestCache = findBestCachedChineseVersion(versions, curVid);
        if (bestCache) {
          if ((!bestCache.cues || !bestCache.cues.length) && bestCache.versionId) {
            try {
              const endpoint = getApiEndpoint();
              const token = getApiToken();
              const headers = { 'X-Requested-With': 'CueNativeTranslator' };
              if (token) headers['X-Cue-Token'] = token;
              const cResp = await fetch(`${endpoint}/library/${encodeURIComponent(bestCache.versionId)}`, { headers, mode: 'cors' });
              if (cResp.ok) {
                const cData = await cResp.json();
                if (Array.isArray(cData.cues)) bestCache.cues = cData.cues;
              }
            } catch (e) {}
          }

          // BOUNDARY 2: after fetch library detail
          if (!isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
            console.log('[Cue] Discarding auto evaluation after version cue fetch (invalidated)', curVid);
            return;
          }

          const applied = applyLibraryVersion(bestCache);
          if (applied !== false) {
            autoEvaluationState.status = 'cached';
            autoEvaluationState.appliedVersion = bestCache;
            statusMessage = `已自动应用中文字幕缓存 (${bestCache.displayModel || bestCache.model})`;
            refreshUI();
            return;
          }
        }

        // Step 2: No valid cache -> Check subtitle tracks
        const allTracks = getTracks();
        if (!allTracks || allTracks.length === 0) {
          autoEvaluationState.status = 'waiting_track';
          autoEvaluationState.message = '正在等待播放器字幕轨道就绪…';
          statusMessage = autoEvaluationState.message;
          refreshUI();
          return;
        }

        const usableTracks = allTracks.filter((t) => !isTrackNone(t) && !isTrackForced(t));

        // Check if complete Chinese track exists
        const hasCompleteChinese = usableTracks.some((t) => isChineseLang(t.lang, t.label));
        if (hasCompleteChinese) {
          autoEvaluationState.status = 'no_chinese_needed';
          autoEvaluationState.message = '已有中文字幕，无需自动翻译';
          statusMessage = '已有中文字幕，无需自动翻译';
          refreshUI();
          return;
        }

        // Step 3: Source selection: Original audio language (EN/JA) first, then JA > EN (prefer regular over SDH, exclude forced)
        const originalAudioLang = getOriginalAudioLanguage();
        const chosenTrack = selectAutoSourceTrack(usableTracks, originalAudioLang);
        if (!chosenTrack) {
          autoEvaluationState.status = 'no_source';
          autoEvaluationState.message = '无可用日/英字幕，保留手动操作';
          statusMessage = '无可用日/英字幕，保留手动操作';
          refreshUI();
          return;
        }

        // Step 4: Auto-capture chosen track
        autoEvaluationState.status = 'capturing';
        autoEvaluationState.sourceTrack = chosenTrack;
        autoEvaluationState.message = `正在自动抓取 ${chosenTrack.label} 轨道…`;
        statusMessage = autoEvaluationState.message;
        refreshUI();

        let item = await autoCaptureTrack(chosenTrack, curVid, curEpoch, myEvalToken);

        // BOUNDARY 3: after autoCaptureTrack
        if (!item || !isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          console.log('[Cue] Discarding auto evaluation after track capture (invalidated)', curVid);
          return;
        }

        const rawCues = parseCuesFromRawEntry(item);
        if (!rawCues.length) {
          autoEvaluationState.status = 'failed';
          autoEvaluationState.message = '解析原生字幕失败，请确认轨道包含有效字幕';
          statusMessage = autoEvaluationState.message;
          refreshUI();
          return;
        }

        // Step 5: Submit translation job
        autoEvaluationState.status = 'submitting';
        autoEvaluationState.message = `正在提交整集自动翻译 (${chosenTrack.label} -> 简体中文)...`;
        statusMessage = autoEvaluationState.message;
        refreshUI();

        const endpoint = getApiEndpoint();
        const token = getApiToken();
        const provider = getSelectedProvider();
        const model = getSelectedModel();
        const effort = getSelectedEffort();
        const targetLang = 'zh-Hans';
        const fingerprint = await sha256Text(item.text);

        // BOUNDARY 4: after sha256Text
        if (!isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          console.log('[Cue] Discarding auto evaluation after fingerprint (invalidated)', curVid);
          return;
        }

        if (getWorkMode() === 'direct') {
          const apiKey = getDirectApiKey();
          if (!apiKey) {
            autoEvaluationState.status = 'failed';
            autoEvaluationState.message = '未配置直连 API Key，已暂停自动翻译';
            statusMessage = autoEvaluationState.message;
            refreshUI();
            return;
          }
          isAutoCreatedJob = true;
          activeMode = 'ai';
          filename = `AI · 简体中文 · Direct/${getDirectModel()} [自动]`;
          if (getAutoPauseUntilReady()) {
            isWaitingFirstMicroBatch = true;
          }
          autoEvaluationState.status = 'translating';
          refreshUI();
          void runDirectTranslation(rawCues, targetLang, curVid, curEpoch, true);
          return;
        }

        if (getAutoPauseUntilReady()) {
          isWaitingFirstMicroBatch = true;
        }

        const meta = getNetflixShowMetadata(curVid);
        const payload = {
          schema: 'cue-job-request-v1',
          videoId: curVid,
          sourceFingerprint: fingerprint,
          sourceLanguage: (chosenTrack.lang || 'ja').toLowerCase(),
          targetLanguage: targetLang,
          provider,
          model,
          effort,
          overwrite: false, // Strictly false for auto translation
          batchSize: 80,
          concurrency: 3,
          seriesTitle: meta.seriesTitle || undefined,
          episodeTitle: meta.episodeTitle || undefined,
          seasonNumber: meta.seasonNumber != null ? meta.seasonNumber : undefined,
          episodeNumber: meta.episodeNumber != null ? meta.episodeNumber : undefined,
          cues: rawCues.map(({ id, startSec, endSec, text }) => ({
            id,
            start: formatTimeVtt(startSec),
            end: formatTimeVtt(endSec),
            text: cleanSubtitleText(text)
          }))
        };

        const headers = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CueNativeTranslator'
        };
        if (token) headers['X-Cue-Token'] = token;

        // BOUNDARY 5: right before fetch /jobs
        if (!isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          console.log('[Cue] Discarding auto evaluation right before job submission (invalidated)', curVid);
          return;
        }

        const resp = await fetch(`${endpoint}/jobs`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          mode: 'cors'
        });

        // BOUNDARY 6: after fetch /jobs response received
        let jobData = null;
        if (resp.ok) {
          try {
            jobData = await resp.json();
          } catch (e) {}
        }

        // BOUNDARY 7: after parsing response JSON
        if (!isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          console.log('[Cue] Discarding auto translation response for invalidated evaluation', curVid);
          if (jobData && jobData.jobId) {
            console.log('[Cue] Cleaning up late auto-created job on server:', jobData.jobId);
            try {
              fetch(`${endpoint}/jobs/${jobData.jobId}/cancel`, {
                method: 'POST',
                headers,
                mode: 'cors'
              }).catch(() => {});
            } catch (e) {}
          }
          return;
        }

        if (!resp.ok) {
          const err = jobData?.error || (await resp.text().catch(() => ''));
          throw new Error(`HTTP ${resp.status}: ${err}`);
        }

        if (!jobData) {
          throw new Error('无法解析任务响应数据');
        }

        isAutoCreatedJob = true;
        activeMode = 'ai';
        filename = `AI · 简体中文 · ${provider}/${model}(${effort}) [自动]`;

        if (jobData.status === 'completed') {
          applyTranslatedCues(rawCues, jobData.translations || [], curVid, curEpoch);
          statusMessage = `自动翻译秒级完成（命中缓存，共 ${jobData.translations?.length || 0} 条）！`;
          if (autoPauseBufferActive) {
            dismissAutoPauseBuffer('ready');
          }
          autoEvaluationState.status = 'completed';
          refreshUI();
          save();
          update();
          void fetchEpisodeLibrary(curVid, curEpoch);
          return;
        }

        activeJobId = jobData.jobId;
        currentJobStatus = jobData.progress || {
          completedBatches: 0,
          totalBatches: Math.ceil(rawCues.length / 80),
          completedCues: 0,
          totalCues: rawCues.length,
          percent: 0,
          elapsedSec: 0,
          message: '自动任务已创建'
        };
        autoEvaluationState.status = 'translating';
        refreshUI();
        startPollingJob(activeJobId, rawCues, curVid, curEpoch);
      } catch (e) {
        if (isAutoEvaluationValid(myEvalToken, curVid, curEpoch)) {
          autoEvaluationState.status = 'failed';
          autoEvaluationState.message = `自动翻译失败：${e.message || String(e)}`;
          statusMessage = autoEvaluationState.message;
          refreshUI();
        }
      }
    })().finally(() => {
      if (myEvalToken === autoEvaluationToken) {
        autoEvaluationRunning = false;
        currentEvaluationPromise = null;
      }
    });

    return currentEvaluationPromise;
  }

  function toggleAutoTranslate(enabled) {
    const val = Boolean(enabled);
    setAutoTranslate(val);
    if (!val) {
      invalidateAutoEvaluation();
      autoPausedForCurrentSession = false;
      autoEvaluationState.status = 'idle';
      autoEvaluationState.message = '';
      if (isAutoCreatedJob && activeJobId) {
        cancelAiJob(true);
        statusMessage = '已关闭自动翻译并取消自动任务';
      }
    } else {
      autoPausedForCurrentSession = false;
      if (isCurrentVideoConfirmed() && activeMode !== 'local') {
        void evaluateAutoTranslation(true);
      }
    }
    refreshUI();
  }

  // ===== Master Switch =====
  // 被总开关打断的自动任务所属剧集；重新打开时需要接着做完
  let autoInterruptedVideoId = '';

  function setCueEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === isCueEnabled()) return;
    localStorage.setItem('cue_enabled', next ? 'true' : 'false');
    lastText = null;
    if (!next) {
      const autoRunning = isAutoCreatedJob && Boolean(activeJobId || isDirectTranslating);
      invalidateAutoEvaluation();
      dismissAutoPauseBuffer('cancel');
      if (autoRunning) {
        autoInterruptedVideoId = activeVideoId;
        cancelAiJob(true);
        autoEvaluationState.status = 'idle';
        autoEvaluationState.message = '';
        statusMessage = '已取消自动翻译任务';
      }
      update();
    } else {
      update();
      const interrupted = Boolean(autoInterruptedVideoId) && autoInterruptedVideoId === activeVideoId;
      autoInterruptedVideoId = '';
      if (getAutoTranslate() && activeMode === 'ai' && !activeJobId && !isDirectTranslating && (interrupted || cues.length === 0)) {
        void evaluateAutoTranslation(interrupted);
      }
    }
    refreshUI();
  }

  // ===== First-run Guide =====
  // 0 = 未打开。输入先存在草稿里，第 2 步点“下一步”才写入设置
  let guideStep = 0;
  let guideCollapsed = false;
  let guideDraft = null;
  let guideTestSeq = 0;

  const GUIDE_TITLES = ['连接翻译服务', '自动翻译', '设置完成'];
  const LOCAL_DEFAULT_ENDPOINT = 'http://127.0.0.1:18092/cue-api/v1';
  const CUE_REPO_URL = 'https://github.com/datiewang/cue-translation-api';
  const DIRECT_PRESETS = {
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
  };

  function isLoopbackEndpoint(url) {
    if (!url) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch (e) {
      return false;
    }
  }

  function pickGuideProviderModel(pObj) {
    const models = Array.isArray(pObj?.models) ? pObj.models : [];
    const defaultId = pObj?.default_model || models[0]?.id || '';
    const mObj = models.find((m) => m.id === defaultId) || models[0] || null;
    const efforts = Array.isArray(mObj?.efforts) && mObj.efforts.length ? mObj.efforts : ['low', 'medium', 'high'];
    const effort = (mObj?.default_effort && efforts.includes(mObj.default_effort)) ? mObj.default_effort : efforts[0];
    return {
      modelId: mObj?.id || defaultId,
      modelName: mObj?.name || mObj?.id || defaultId,
      effort
    };
  }

  function resetGuideProbe() {
    guideTestSeq++;
    setGuideTestResult('', '');
    if (!guideDraft) return;
    guideDraft.remoteProviders = null;
    guideDraft.okProviders = [];
    guideDraft.testedOkCount = null;
    guideDraft.selectedProvider = '';
    guideDraft.selectedModel = '';
    guideDraft.selectedEffort = '';
    renderGuideProviders();
  }

  function renderGuideProviders() {
    const wrap = $('guide-provider-wrap');
    const sel = $('guide-provider');
    const hint = $('guide-provider-model');
    if (!wrap || !sel || !hint) return;
    const ok = Array.isArray(guideDraft?.okProviders) ? guideDraft.okProviders : [];
    const show = guideDraft && guideDraft.mode !== 'direct' && ok.length > 0;
    wrap.hidden = !show;
    if (!show) {
      sel.innerHTML = '';
      hint.textContent = '';
      return;
    }
    const cur = ok.some((p) => p.id === guideDraft.selectedProvider) ? guideDraft.selectedProvider : ok[0].id;
    const pObj = ok.find((p) => p.id === cur) || ok[0];
    const picked = pickGuideProviderModel(pObj);
    guideDraft.selectedProvider = pObj.id;
    guideDraft.selectedModel = picked.modelId;
    guideDraft.selectedEffort = picked.effort;
    sel.innerHTML = ok.map((p) =>
      `<option value="${h(p.id)}" ${p.id === pObj.id ? 'selected' : ''}>${h(p.name || p.id)}</option>`
    ).join('');
    sel.value = pObj.id;
    hint.textContent = picked.modelName ? `默认模型：${picked.modelName}` : '';
  }

  function openGuide(isFirstRun = false) {
    const savedEndpoint = (localStorage.getItem('cue_api_endpoint') || '').trim();
    const savedToken = getApiToken();
    const savedIsLoopback = isLoopbackEndpoint(savedEndpoint);
    let initialMode = 'local';
    if (!isFirstRun) {
      if (getWorkMode() === 'direct') initialMode = 'direct';
      else if (savedIsLoopback) initialMode = 'local';
      else if (savedEndpoint || savedToken) initialMode = 'hub';
    }
    guideDraft = {
      mode: initialMode,
      localEndpoint: savedIsLoopback ? savedEndpoint : LOCAL_DEFAULT_ENDPOINT,
      hubEndpoint: (!isFirstRun && savedEndpoint && !savedIsLoopback) ? savedEndpoint : '',
      hubToken: (!isFirstRun && !savedIsLoopback) ? savedToken : '',
      remoteProviders: null,
      okProviders: [],
      testedOkCount: null,
      selectedProvider: '',
      selectedModel: '',
      selectedEffort: '',
      provider: getDirectProvider(),
      key: getDirectApiKey(),
      baseUrl: getDirectBaseUrl(),
      model: getDirectModel(),
      auto: isFirstRun ? true : getAutoTranslate()
    };
    guideStep = 1;
    guideCollapsed = false;
    $('guide-local-endpoint').value = guideDraft.localEndpoint;
    $('guide-endpoint').value = guideDraft.hubEndpoint;
    $('guide-token').value = guideDraft.hubToken;
    $('guide-direct-provider').value = guideDraft.provider;
    $('guide-direct-key').value = guideDraft.key;
    $('guide-direct-url').value = guideDraft.baseUrl;
    $('guide-direct-model').value = guideDraft.model;
    $('guide-auto').checked = guideDraft.auto;
    setGuideTestResult('', '');
    renderGuideProviders();
    renderGuide();
  }

  function closeGuide() {
    guideStep = 0;
    guideDraft = null;
    guideTestSeq++;
    markOnboarded();
    renderGuide();
  }

  function collapseGuide(collapsed) {
    guideCollapsed = collapsed;
    if (!collapsed && opened) closePanel();
    renderGuide();
  }

  function renderGuide() {
    const card = $('guide');
    if (!card) return;
    card.hidden = guideStep === 0 || guideCollapsed;
    $('guide-chip').hidden = guideStep === 0 || !guideCollapsed;
    if (guideStep === 0) return;
    $('guide-chip').textContent = `继续设置 Cue · ${guideStep}/3`;
    $('guide-step').textContent = `第 ${guideStep} 步，共 3 步`;
    $('guide-title').textContent = GUIDE_TITLES[guideStep - 1];
    for (const n of [1, 2, 3]) $(`guide-page-${n}`).hidden = guideStep !== n;
    const mode = guideDraft.mode;
    const isLocal = mode === 'local';
    const isHub = mode === 'hub';
    const isDirect = mode === 'direct';
    $('guide-local').hidden = !isLocal;
    $('guide-hub').hidden = !isHub;
    $('guide-remote-test').hidden = isDirect;
    $('guide-direct').hidden = !isDirect;
    for (const [id, active] of [['guide-mode-local', isLocal], ['guide-mode-hub', isHub], ['guide-mode-direct', isDirect]]) {
      const btn = $(id);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    }
    renderGuideProviders();
    let missingMsg = '';
    if (isDirect && !guideDraft.key.trim()) {
      missingMsg = '还没有填 API Key，填好之前无法翻译。可以返回上一步填写。';
    } else if (isHub) {
      if (!guideDraft.hubEndpoint.trim()) missingMsg = '还没有填服务地址，填好之前无法翻译。可以返回上一步填写。';
      else if (!guideDraft.hubToken.trim()) missingMsg = '还没有填 Token，填好之前无法翻译。可以返回上一步填写。';
    } else if (isLocal) {
      if (!guideDraft.localEndpoint.trim()) missingMsg = '还没有填本机服务地址，填好之前无法翻译。可以返回上一步填写。';
      else if (guideDraft.testedOkCount === 0) missingMsg = '还没有检测到可用的本机工具，请先安装并登录后再试。';
    }
    $('guide-missing').hidden = !missingMsg;
    $('guide-missing').textContent = missingMsg;
    $('guide-skip').hidden = guideStep === 3;
    $('guide-back').hidden = guideStep === 1;
    $('guide-next').textContent = guideStep === 3 ? '完成' : '下一步';
  }

  function setGuideTestResult(kind, text) {
    const el = $('guide-test-result');
    el.className = `guide-result ${kind}`;
    el.textContent = text;
    el.hidden = !text;
  }

  // 请求 /v1/models，区分连上了、Token 不对、连不上服务；本机模式免 Token
  async function testGuideConnection() {
    const isLocal = guideDraft.mode === 'local';
    const endpoint = (isLocal ? guideDraft.localEndpoint : guideDraft.hubEndpoint).trim().replace(/\/+$/, '');
    const token = isLocal ? '' : guideDraft.hubToken.trim();
    const seq = ++guideTestSeq;
    guideDraft.remoteProviders = null;
    guideDraft.okProviders = [];
    guideDraft.testedOkCount = null;
    guideDraft.selectedProvider = '';
    guideDraft.selectedModel = '';
    guideDraft.selectedEffort = '';
    renderGuideProviders();
    if (!endpoint) {
      setGuideTestResult('error', isLocal ? '请先填写本机服务地址。' : '请先填写服务地址。');
      return;
    }
    if (!isLocal && !token) {
      setGuideTestResult('error', '请先粘贴 Token。');
      return;
    }
    setGuideTestResult('pending', '正在连接…');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8000);
    let kind = 'error';
    let text = isLocal
      ? '连不上服务：请确认已运行 python3 server.py；若浏览器弹出“允许访问本地网络”，请点允许。'
      : '连不上服务：请检查网络和服务地址，确认服务正在运行。';
    try {
      const headers = { 'X-Requested-With': 'CueNativeTranslator' };
      if (token) headers['X-Cue-Token'] = token;
      const resp = await fetch(`${endpoint}/models`, {
        headers,
        mode: 'cors',
        signal: abort.signal
      });
      if (resp.status === 401 || resp.status === 403) {
        text = isLocal
          ? `服务拒绝了访问（HTTP ${resp.status}）：请确认服务运行在本机，或改用“连接已有的服务”填写 Token。`
          : 'Token 不对：服务拒绝了它，请重新复制完整的 Token。';
      } else if (!resp.ok) {
        text = `连不上服务：这个地址返回了 HTTP ${resp.status}。`;
      } else {
        const data = await resp.json();
        if (Array.isArray(data?.providers)) {
          const okProviders = data.providers.filter((p) => p && p.status === 'ok');
          if (seq === guideTestSeq) {
            guideDraft.remoteProviders = data.providers;
            guideDraft.okProviders = okProviders;
            guideDraft.testedOkCount = okProviders.length;
            if (okProviders.length > 0) {
              const first = okProviders[0];
              const picked = pickGuideProviderModel(first);
              guideDraft.selectedProvider = first.id;
              guideDraft.selectedModel = picked.modelId;
              guideDraft.selectedEffort = picked.effort;
              kind = 'ok';
              text = isLocal
                ? `连上了，检测到 ${okProviders.length} 个可用工具。`
                : `连上了，Token 有效，检测到 ${okProviders.length} 个可用工具。`;
            } else {
              kind = 'error';
              text = '连上了，但没有检测到可用工具。请先安装 Claude Code、Codex 或 agy 后再试。';
            }
            renderGuideProviders();
          }
        } else if (Array.isArray(data?.models)) {
          kind = 'ok';
          text = isLocal ? '连上了。' : '连上了，Token 有效。';
        } else {
          text = '连不上服务：这个地址的回应不是 Cue 翻译服务。';
        }
      }
    } catch (e) {
    } finally {
      clearTimeout(timer);
    }
    // 期间改过输入或关了引导，丢弃这次结果
    if (seq === guideTestSeq) setGuideTestResult(kind, text);
  }

  function commitGuideSettings() {
    const d = guideDraft;
    const before = [
      getWorkMode(),
      localStorage.getItem('cue_api_endpoint') || '',
      getApiToken(),
      getSelectedProvider(),
      getSelectedModel(),
      getSelectedEffort(),
      getDirectApiKey(),
      getDirectBaseUrl(),
      getDirectModel()
    ].join('\n');
    if (d.mode === 'local') {
      setWorkMode('hub');
      const endpoint = d.localEndpoint.trim().replace(/\/+$/, '');
      if (endpoint) setApiEndpoint(endpoint);
      setApiToken('');
    } else if (d.mode === 'hub') {
      setWorkMode('hub');
      const endpoint = d.hubEndpoint.trim().replace(/\/+$/, '');
      if (endpoint) setApiEndpoint(endpoint);
      setApiToken(d.hubToken);
    } else {
      setWorkMode('direct');
      setDirectProvider(d.provider);
      setDirectApiKey(d.key.trim());
      setDirectBaseUrl(d.baseUrl.trim());
      setDirectModel(d.model.trim());
    }
    if (d.mode !== 'direct' && d.selectedProvider) {
      if (Array.isArray(d.remoteProviders)) {
        availableProviders = d.remoteProviders;
        remoteModelsLoaded = true;
      }
      setSelectedProvider(d.selectedProvider);
      if (d.selectedModel) setSelectedModel(d.selectedModel);
      if (d.selectedEffort) setSelectedEffort(d.selectedEffort);
      renderProviderOptions();
    }
    const after = [
      getWorkMode(),
      localStorage.getItem('cue_api_endpoint') || '',
      getApiToken(),
      getSelectedProvider(),
      getSelectedModel(),
      getSelectedEffort(),
      getDirectApiKey(),
      getDirectBaseUrl(),
      getDirectModel()
    ].join('\n');
    const connectionChanged = before !== after;
    if (connectionChanged) {
      void fetchRemoteModels();
      void fetchEpisodeLibrary(getKey());
    }
    if (d.auto !== getAutoTranslate()) {
      toggleAutoTranslate(d.auto);
    } else if (d.auto && connectionChanged && cues.length === 0 && !activeJobId) {
      void evaluateAutoTranslation(true);
    }
    refreshUI();
  }

  function initGuide() {
    const bindProbeField = (id, field) => {
      $(id).oninput = (e) => {
        guideDraft[field] = e.target.value;
        resetGuideProbe();
      };
    };
    const bindDirectField = (id, field) => {
      $(id).oninput = (e) => {
        guideDraft[field] = e.target.value;
      };
    };
    bindProbeField('guide-local-endpoint', 'localEndpoint');
    bindProbeField('guide-endpoint', 'hubEndpoint');
    bindProbeField('guide-token', 'hubToken');
    bindDirectField('guide-direct-key', 'key');
    bindDirectField('guide-direct-url', 'baseUrl');
    bindDirectField('guide-direct-model', 'model');
    $('guide-provider').onchange = (e) => {
      const ok = Array.isArray(guideDraft?.okProviders) ? guideDraft.okProviders : [];
      const pObj = ok.find((p) => p.id === e.target.value);
      if (!pObj) return;
      const picked = pickGuideProviderModel(pObj);
      guideDraft.selectedProvider = pObj.id;
      guideDraft.selectedModel = picked.modelId;
      guideDraft.selectedEffort = picked.effort;
      $('guide-provider-model').textContent = picked.modelName ? `默认模型：${picked.modelName}` : '';
    };
    $('guide-direct-provider').onchange = (e) => {
      guideDraft.provider = e.target.value;
      const preset = DIRECT_PRESETS[guideDraft.provider];
      if (preset) {
        Object.assign(guideDraft, preset);
        $('guide-direct-url').value = preset.baseUrl;
        $('guide-direct-model').value = preset.model;
      }
    };
    const switchMode = (nextMode) => {
      if (guideDraft.mode !== nextMode) {
        guideDraft.mode = nextMode;
        resetGuideProbe();
      }
      renderGuide();
    };
    $('guide-mode-local').onclick = () => switchMode('local');
    $('guide-mode-hub').onclick = () => switchMode('hub');
    $('guide-mode-direct').onclick = () => switchMode('direct');
    $('guide-test').onclick = () => { void testGuideConnection(); };
    $('guide-auto').onchange = (e) => { guideDraft.auto = Boolean(e.target.checked); };
    $('guide-skip').onclick = closeGuide;
    $('guide-collapse').onclick = () => collapseGuide(true);
    $('guide-chip').onclick = () => collapseGuide(false);
    $('guide-back').onclick = () => { guideStep = Math.max(1, guideStep - 1); renderGuide(); };
    $('guide-next').onclick = () => {
      if (guideStep === 3) {
        closeGuide();
        return;
      }
      if (guideStep === 2) commitGuideSettings();
      guideStep++;
      renderGuide();
    };
    // 在引导里打字时，不把按键传给 Netflix 播放器快捷键
    for (const type of ['keydown', 'keyup', 'keypress']) {
      $('guide').addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === 'keydown' && e.key === 'Escape') collapseGuide(true);
      });
    }
    $('btn-reopen-guide').onclick = () => {
      closePanel();
      openGuide(false);
    };
  }

  // ===== Stage 15: Pure Frontend Direct Translation Mode (Dual-Track Architecture) =====
  let activeDirectAbortController = null;
  let isDirectTranslating = false;

  async function directApiTranslateBatch(batchCues, targetLang, apiKey, baseUrl, model, signal) {
    if (!apiKey) {
      throw new Error('未配置直连 API Key，请在服务连接配置中填写');
    }
    const cleanBaseUrl = (baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const cleanModel = model || 'deepseek-chat';
    const cleanTargetLang = targetLang || 'zh-Hans';

    const systemPrompt = `你是一名专业影视字幕翻译家。请将输入的 cues 数组准确翻译成自然、口语化、符合影视字幕习惯的 ${cleanTargetLang}。
严格遵守规范：
1. 只翻译 cues 的 text 字段，保留所有 id；严禁合并、拆分、调换或新增字幕。
2. 每条字幕译文必须输出为紧凑的单行文本，严禁在译文文本中包含 \\n 或 \\\\n 换行符。
3. 必须输出 JSON 格式，根对象包含 translations 数组，每个元素包含 id 与 text 字段：
{"translations": [{"id": "...", "text": "..."}]}`;

    const userPrompt = `输入 cues (共 ${batchCues.length} 条):\n${JSON.stringify(batchCues.map((c) => ({ id: c.id, text: cleanSubtitleText(c.text) })))}`;

    const reqBody = {
      model: cleanModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      response_format: { type: 'json_object' },
      temperature: 0.3
    };

    const resp = await fetch(`${cleanBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(reqBody),
      signal
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`直连 API 请求失败 (HTTP ${resp.status}): ${errText}`);
    }

    const data = await resp.json();
    const rawContent = data?.choices?.[0]?.message?.content;
    if (!rawContent) {
      throw new Error('直连 API 返回内容为空');
    }

    let parsed;
    try {
      parsed = JSON.parse(rawContent);
    } catch (e) {
      const m = rawContent.match(/\{[\s\S]*\}/);
      if (m) {
        parsed = JSON.parse(m[0]);
      } else {
        throw new Error(`解析 API 返回 JSON 失败: ${rawContent.slice(0, 150)}`);
      }
    }

    let list = parsed.translations;
    if (!Array.isArray(list)) {
      if (Array.isArray(parsed)) list = parsed;
      else if (Array.isArray(parsed.cues)) list = parsed.cues;
      else throw new Error('API 返回数据未包含 translations 数组');
    }

    return list.map((item) => ({
      id: String(item.id || ''),
      text: cleanSubtitleText(item.text || '')
    }));
  }

  function saveDirectToLocalLibrary(videoId, model, targetLang, cueList) {
    if (!videoId || !cueList || !cueList.length) return;
    const localKey = `cue_lib_${videoId}`;
    let list = [];
    try {
      const raw = localStorage.getItem(localKey);
      if (raw) list = JSON.parse(raw);
      if (!Array.isArray(list)) list = [];
    } catch (e) {}

    const newVer = {
      versionId: `direct_${Date.now()}`,
      videoId: String(videoId),
      provider: 'direct',
      model: model,
      displayModel: `Direct · ${model}`,
      targetLanguage: targetLang,
      cues: cueList,
      createdAt: new Date().toISOString().replace('T', ' ').substring(0, 19),
      updatedAt: new Date().toISOString().replace('T', ' ').substring(0, 19)
    };

    const filtered = list.filter((v) => !(v.provider === 'direct' && v.model === model && (v.targetLanguage || v.target_lang) === targetLang));
    filtered.unshift(newVer);
    const pruned = filtered.slice(0, 3);
    try {
      localStorage.setItem(localKey, JSON.stringify(pruned));
    } catch (e) {}
  }

  async function runDirectTranslation(rawCues, targetLang, curVid, curEpoch, isAuto = false) {
    if (!rawCues || !rawCues.length) return;
    const apiKey = getDirectApiKey();
    if (!apiKey) {
      statusMessage = '未配置直连 API Key，无法使用纯前端直连模式';
      refreshUI();
      return;
    }
    const baseUrl = getDirectBaseUrl();
    const model = getDirectModel();

    if (activeDirectAbortController) {
      try {
        activeDirectAbortController.abort();
      } catch (e) {}
    }
    activeDirectAbortController = new AbortController();
    const signal = activeDirectAbortController.signal;
    isDirectTranslating = true;

    // 首批 5 句极速微批次切分
    const batches = [];
    if (rawCues.length > 8) {
      batches.push(rawCues.slice(0, 5));
      const secondBatch = rawCues.slice(5, Math.min(30, rawCues.length));
      batches.push(secondBatch);
      for (let i = 30; i < rawCues.length; i += 50) {
        batches.push(rawCues.slice(i, i + 50));
      }
    } else if (rawCues.length > 5) {
      batches.push(rawCues.slice(0, 5));
      batches.push(rawCues.slice(5));
    } else {
      batches.push(rawCues.slice());
    }

    currentJobStatus = {
      completedBatches: 0,
      totalBatches: batches.length,
      completedCues: 0,
      totalCues: rawCues.length,
      percent: 0,
      elapsedSec: 0,
      message: `直连模式 (${model}): 正在并发翻译首批微批次 (1/${batches.length})...`
    };
    refreshUI();

    const allTranslations = [];
    const t0 = Date.now();

    try {
      for (let bIdx = 0; bIdx < batches.length; bIdx++) {
        if (signal.aborted || curVid !== activeVideoId || curEpoch !== playbackEpoch) {
          throw new Error('任务已取消');
        }

        const bCues = batches[bIdx];
        currentJobStatus.message = `直连模式 (${model}): 正在并发翻译第 ${bIdx + 1}/${batches.length} 批...`;
        refreshUI();

        const bTrans = await directApiTranslateBatch(bCues, targetLang, apiKey, baseUrl, model, signal);
        allTranslations.push(...bTrans);

        currentJobStatus.completedBatches = bIdx + 1;
        currentJobStatus.completedCues = allTranslations.length;
        currentJobStatus.percent = Math.round((allTranslations.length / rawCues.length) * 100);
        currentJobStatus.elapsedSec = Math.round((Date.now() - t0) / 1000);

        // 立即增量渲染到画面
        applyTranslatedCues(rawCues, allTranslations, curVid, curEpoch);
        update();

        // 首批微批次完成，立刻放行视频播放
        if (bIdx === 0 && autoPauseBufferActive) {
          dismissAutoPauseBuffer('ready');
        }

        refreshUI();
      }

      isDirectTranslating = false;
      activeDirectAbortController = null;
      currentJobStatus = null;
      statusMessage = `直连翻译完成！已更新全部字幕（共 ${allTranslations.length} 条）。`;
      autoEvaluationState.status = 'completed';

      saveDirectToLocalLibrary(curVid, model, targetLang, cues);
      save();
      refreshUI();
      void fetchEpisodeLibrary(curVid, curEpoch);
    } catch (e) {
      isDirectTranslating = false;
      activeDirectAbortController = null;
      if (signal.aborted || e.message === '任务已取消') {
        statusMessage = '直连任务已取消';
      } else {
        statusMessage = `直连翻译异常: ${e.message || String(e)}`;
        autoEvaluationState.status = 'failed';
        autoEvaluationState.message = statusMessage;
      }
      dismissAutoPauseBuffer('error');
      refreshUI();
    }
  }

  // ---------------- AI Subtitle Workflow ----------------
  async function startAiTranslation() {
    activeMode = 'ai';
    isAutoCreatedJob = false;
    source = ''; // Clear local file source

    if (!activeVideoId || !/^\d+$/.test(String(activeVideoId))) {
      statusMessage = '未检测到有效的正在播放剧集 ID，请确认位于 Netflix 播放页。';
      refreshUI();
      return;
    }

    if (!activeVideoId || !isCurrentVideoConfirmed()) {
      statusMessage = currentIdentity?.reason || '播放身份未就绪或存在冲突，禁止提交。';
      refreshUI();
      return;
    }

    const curVid = activeVideoId;
    const curEpoch = playbackEpoch;

    const currentEntries = capturedEntries.filter((e) => e.videoId === curVid && e.epoch === curEpoch);
    let entry = currentEntries.find((e) => e.id === selectedEntryId) || currentEntries[currentEntries.length - 1];
    if (!entry) {
      if (activeTrackId || getTracks().length > 0) {
        statusMessage = '正在自动抓取当前集原生字幕轨道…';
        refreshUI();
        await captureSelected();
        const refreshed = capturedEntries.filter((e) => e.videoId === curVid && e.epoch === curEpoch && e.attribution === 'verified');
        entry = refreshed.find((e) => e.id === selectedEntryId) || refreshed[refreshed.length - 1];
      }
    }

    if (!entry || entry.videoId !== curVid) {
      statusMessage = '当前集尚未捕获到有效原生字幕，请先播放原生字幕数秒或点击「抓取所选轨道」。';
      refreshUI();
      return;
    }

    if (entry.attribution !== 'verified') {
      statusMessage = '当前字幕来源待确认（未验证是否归属当前集），正在尝试抓取播放器轨道以验证…';
      refreshUI();
      const verifiedItem = await captureSelected();
      if (!verifiedItem) {
        statusMessage = '字幕来源归属待确认。请在播放器原生菜单切换语言并播放数秒，再点击「抓取所选轨道」。';
        refreshUI();
        return;
      }
      entry = verifiedItem;
    }

    const rawCues = parseCuesFromRawEntry(entry);
    if (!rawCues.length) {
      statusMessage = '解析原生字幕失败，请确保所选轨道包含有效明文字幕。';
      refreshUI();
      return;
    }

    const targetLang = getTargetLanguage();

    if (getWorkMode() === 'direct') {
      const apiKey = getDirectApiKey();
      if (!apiKey) {
        statusMessage = '未配置直连 API Key，请在服务连接配置中填写';
        refreshUI();
        return;
      }
      filename = `AI · ${targetLang} · Direct/${getDirectModel()}`;
      statusMessage = `正在启动纯前端直连翻译 (${getDirectModel()}，共 ${rawCues.length} 条)...`;
      refreshUI();
      void runDirectTranslation(rawCues, targetLang, curVid, curEpoch, false);
      return;
    }

    const endpoint = getApiEndpoint();
    const token = getApiToken();
    const provider = getSelectedProvider();
    const model = getSelectedModel();
    const effort = getSelectedEffort();
    const fingerprint = await sha256Text(entry.text);

    let srcLang = 'ja';
    const langMatch = String(entry.source || '').match(/\b([a-z]{2}(?:-[A-Za-z]+)?)\b/i);
    if (langMatch) {
      srcLang = langMatch[1].toLowerCase();
    } else {
      const trk = getTracks().find((t) => t.id === activeTrackId);
      if (trk?.lang) srcLang = trk.lang.toLowerCase();
    }

    filename = `AI · ${targetLang} · ${provider}/${model}(${effort})`;
    statusMessage = `正在提交整集翻译（${provider}/${model}(${effort})，共 ${rawCues.length} 条）...`;
    refreshUI();

    const matchingVer = findMatchingVersion(provider, model, effort, targetLang);

    const meta = getNetflixShowMetadata(curVid);
    const payload = {
      schema: 'cue-job-request-v1',
      videoId: curVid,
      sourceFingerprint: fingerprint,
      sourceLanguage: srcLang,
      targetLanguage: targetLang,
      provider,
      model,
      effort,
      overwrite: Boolean(matchingVer),
      batchSize: 80,
      concurrency: 3,
      seriesTitle: meta.seriesTitle || undefined,
      episodeTitle: meta.episodeTitle || undefined,
      seasonNumber: meta.seasonNumber != null ? meta.seasonNumber : undefined,
      episodeNumber: meta.episodeNumber != null ? meta.episodeNumber : undefined,
      cues: rawCues.map(({ id, startSec, endSec, text }) => ({
        id,
        start: formatTimeVtt(startSec),
        end: formatTimeVtt(endSec),
        text: cleanSubtitleText(text)
      }))
    };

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

      if (curVid !== activeVideoId || curEpoch !== playbackEpoch) {
        console.log('[Cue] Discarding translation job response for outdated episode', curVid);
        return;
      }

      if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`HTTP ${resp.status}: ${err}`);
      }

      const jobData = await resp.json();
      activeJobId = jobData.jobId;
      currentJobStatus = jobData.progress || {
        completedBatches: 0,
        totalBatches: Math.ceil(rawCues.length / 80),
        completedCues: 0,
        totalCues: rawCues.length,
        percent: 0,
        elapsedSec: 0,
        message: '任务已创建'
      };

      if (jobData.status === 'completed') {
        applyTranslatedCues(rawCues, jobData.translations || [], curVid, curEpoch);
        statusMessage = `翻译秒级完成（命中缓存，共 ${jobData.translations?.length || 0} 条）！`;
        refreshUI();
        save();
        update();
        void fetchEpisodeLibrary(curVid, curEpoch);
        return;
      }

      startPollingJob(activeJobId, rawCues, curVid, curEpoch);
    } catch (e) {
      if (curVid === activeVideoId && curEpoch === playbackEpoch) {
        statusMessage = `提交任务失败：${e.message || String(e)}`;
        refreshUI();
      }
    }
  }

  function applyTranslatedCues(rawCues, translations, boundVideoId, boundEpoch) {
    if (activeMode === 'local') {
      console.warn('[Cue] Refusing to apply AI translated cues while in local subtitle mode');
      return false;
    }
    if (boundVideoId && String(boundVideoId) !== String(activeVideoId)) {
      console.warn('[Cue] Refusing to apply subtitles from video', boundVideoId, 'to current video', activeVideoId);
      return false;
    }
    if (boundEpoch != null && boundEpoch !== playbackEpoch) {
      console.warn('[Cue] Refusing to apply subtitles from outdated epoch', boundEpoch, 'current epoch', playbackEpoch);
      return false;
    }
    if (!isCurrentVideoConfirmed()) {
      console.warn('[Cue] Refusing to apply subtitles while video identity is unconfirmed or in conflict');
      return false;
    }
    const map = {};
    for (const item of translations) {
      map[item.id] = cleanSubtitleText(item.text);
    }
    cues = rawCues.map((c) => ({
      ...c,
      text: map[c.id] || cleanSubtitleText(c.text),
      origText: cleanSubtitleText(c.origText || c.text)
    }));
    translatedResult = { translations, videoId: boundVideoId || activeVideoId };
    return true;
  }

  function startPollingJob(jobId, rawCues, expectedVideoId, expectedEpoch) {
    if (pollIntervalTimer) clearInterval(pollIntervalTimer);
    const endpoint = getApiEndpoint();
    const token = getApiToken();
    const vidAtStart = expectedVideoId || activeVideoId;
    const epochAtStart = expectedEpoch ?? playbackEpoch;

    const doPoll = async () => {
      if (vidAtStart !== activeVideoId || epochAtStart !== playbackEpoch || activeJobId !== jobId) {
        if (pollIntervalTimer) clearInterval(pollIntervalTimer);
        pollIntervalTimer = null;
        return;
      }
      try {
        const headers = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CueNativeTranslator'
        };
        if (token) headers['X-Cue-Token'] = token;
        const resp = await fetch(`${endpoint}/jobs/${jobId}?include_partial=1`, { headers, mode: 'cors' });
        if (!resp.ok) return;

        if (vidAtStart !== activeVideoId || epochAtStart !== playbackEpoch || activeJobId !== jobId) {
          if (pollIntervalTimer) clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          return;
        }

        const data = await resp.json();
        currentJobStatus = data.progress;

        if (data.status === 'completed') {
          if (pollIntervalTimer) clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          activeJobId = null;
          currentJobStatus = null;
          applyTranslatedCues(rawCues, data.translations || [], vidAtStart, epochAtStart);
          statusMessage = `翻译完成！已自动更新当前屏幕字幕（共 ${data.translations?.length || 0} 条）。`;
          if (autoPauseBufferActive) {
            dismissAutoPauseBuffer('ready');
          }
          refreshUI();
          save();
          update();
          void fetchEpisodeLibrary(vidAtStart, epochAtStart);
        } else if (data.status === 'cancelled') {
          if (pollIntervalTimer) clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          activeJobId = null;
          currentJobStatus = null;
          statusMessage = '任务已取消。';
          if (autoPauseBufferActive) {
            dismissAutoPauseBuffer('cancel');
          }
          refreshUI();
        } else if (data.status === 'failed') {
          if (pollIntervalTimer) clearInterval(pollIntervalTimer);
          pollIntervalTimer = null;
          activeJobId = null;
          currentJobStatus = null;
          statusMessage = `翻译失败: ${data.error || '未知错误'}`;
          if (autoPauseBufferActive) {
            dismissAutoPauseBuffer('failed');
          }
          refreshUI();
        } else {
          if (Array.isArray(data.translations) && data.translations.length > 0) {
            applyTranslatedCues(rawCues, data.translations, vidAtStart, epochAtStart);
            update();
            if (autoPauseBufferActive) {
              dismissAutoPauseBuffer('ready');
            }
          }
          statusMessage = data.progress?.message || '正在后台并发翻译中...';
          refreshUI();
        }
      } catch (e) {
        console.warn('[Cue] Poll error:', e);
      }
    };

    // 开场首批 5 句极速微批次：350ms 抢先轮询，后续 850ms 定期刷新
    setTimeout(doPoll, 350);
    pollIntervalTimer = setInterval(doPoll, 850);
  }

  function cancelAiJob(isAutoCancel = false) {
    invalidateAutoEvaluation();
    dismissAutoPauseBuffer('cancel');
    if (activeDirectAbortController) {
      try {
        activeDirectAbortController.abort();
      } catch (e) {}
      activeDirectAbortController = null;
      isDirectTranslating = false;
    }
    const jobToCancel = activeJobId;
    if (pollIntervalTimer) {
      clearInterval(pollIntervalTimer);
      pollIntervalTimer = null;
    }
    activeJobId = null;
    currentJobStatus = null;
    if (!isAutoCancel) {
      isAutoCreatedJob = false;
    }
    if (jobToCancel) {
      try {
        const endpoint = getApiEndpoint();
        const token = getApiToken();
        const headers = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CueNativeTranslator'
        };
        if (token) headers['X-Cue-Token'] = token;
        fetch(`${endpoint}/jobs/${jobToCancel}/cancel`, { method: 'POST', headers, mode: 'cors' }).catch(() => {});
      } catch (e) {
        console.warn('[Cue] Cancel error:', e);
      }
    }
    statusMessage = '已取消翻译任务。';
    refreshUI();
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

  function downloadVtt(customVer) {
    if (!cues.length) return;
    const filterSdh = getFilterSdh();
    const bilingual = getBilingualMode();
    let out = 'WEBVTT\n\n';
    for (const cue of cues) {
      let cueText = cleanSubtitleText(cue.text);
      let origText = cleanSubtitleText(cue.origText || '');
      if (filterSdh) {
        cueText = stripSdhContent(cueText);
        if (origText) {
          origText = stripSdhContent(origText);
        }
      }
      if (!cueText) continue;
      let body = cueText;
      if (bilingual && origText && origText !== cueText) {
        body = `${cueText}\n${origText}`;
      }
      out += `${cue.id}\n${formatTimeVtt(cue.startSec)} --> ${formatTimeVtt(cue.endSec)}\n${body}\n\n`;
    }
    const blob = new Blob([out], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    if (customVer) {
      const vId = customVer.videoId || getKey();
      const prov = customVer.provider || 'ai';
      const mod = customVer.modelBase || customVer.model || 'model';
      const eff = customVer.effort ? `-${customVer.effort}` : '';
      a.download = `cue-${vId}-${prov}-${mod}${eff}.vtt`;
    } else {
      a.download = `cue-${getKey()}-${activeMode === 'ai' ? getTargetLanguage() : 'local'}.vtt`;
    }
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // ===== Create UI (Shadow DOM Aligned with Cue v0.3.3) =====
  host = document.createElement('div');
  host.id = ID;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';

  shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host {
        --cue-bg: #141518;
        --cue-elevated: #1e2025;
        --cue-card: #252830;
        --cue-hover: #2e323b;
        --cue-border: rgba(255, 255, 255, 0.08);
        --cue-border-hover: rgba(255, 255, 255, 0.16);
        --cue-text: #f3f4f6;
        --cue-muted: #9ca3af;
        --cue-accent: #e50914;
        --cue-accent-hover: #f40d17;
        --cue-success: #22c55e;
      }

      * { box-sizing: border-box; }
      [hidden] { display: none !important; }

      button {
        font: inherit;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }

      button:focus-visible, select:focus-visible, input:focus-visible {
        outline: 2px solid rgba(229, 9, 20, 0.85);
        outline-offset: 2px;
      }

      button svg { flex-shrink: 0; }

      /* Subtitle Overlay (Single text layer, pure drop shadow, no box background) */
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

      #caption .cue-line-main {
        display: block;
        font-size: 1em;
        line-height: 1.28;
        color: inherit;
        font-weight: inherit;
        text-shadow: 0 0 7px rgba(0,0,0,0.95), 0 2px 4px rgba(0,0,0,0.95);
      }

      #caption .cue-line-sub {
        display: block;
        font-size: 0.68em;
        line-height: 1.22;
        margin-top: 0.22em;
        color: rgba(235, 235, 242, 0.86);
        font-weight: 400;
        letter-spacing: 0.01em;
        text-shadow: 0 0 5px rgba(0,0,0,0.95), 0 1px 3px rgba(0,0,0,0.95);
      }

      #caption .cue-line-sub.sub-style-silver {
        display: block;
        font-size: 0.68em;
        line-height: 1.22;
        margin-top: 0.22em;
        color: rgba(235, 235, 242, 0.86);
        font-weight: 400;
        background: transparent;
        padding: 0;
        border-radius: 0;
        text-shadow: 0 0 5px rgba(0,0,0,0.95), 0 1px 3px rgba(0,0,0,0.95);
      }

      #caption .cue-line-sub.sub-style-gold {
        display: block;
        font-size: 0.70em;
        line-height: 1.22;
        margin-top: 0.24em;
        color: rgba(253, 224, 71, 0.94);
        font-weight: 500;
        background: transparent;
        padding: 0;
        border-radius: 0;
        text-shadow: 0 0 6px rgba(0,0,0,0.98), 0 2px 4px rgba(0,0,0,0.95);
      }

      #caption .cue-line-sub.sub-style-pill {
        display: inline-block;
        font-size: 0.66em;
        line-height: 1.25;
        margin-top: 0.26em;
        color: rgba(244, 244, 248, 0.96);
        font-weight: 450;
        background: rgba(15, 16, 20, 0.66);
        padding: 2px 10px;
        border-radius: 6px;
        backdrop-filter: blur(4px);
        -webkit-backdrop-filter: blur(4px);
        text-shadow: 0 1px 2px rgba(0,0,0,0.9);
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
        background: rgba(20, 21, 24, 0.92);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        color: var(--cue-text);
        font-size: 12px;
        font-weight: 650;
        letter-spacing: .15px;
        box-shadow: 0 4px 18px rgba(0,0,0,0.4);
        pointer-events: auto;
        transition: background .18s, opacity .22s, visibility .22s, transform .15s;
      }

      #toggle:hover, #toggle.active {
        background: rgba(46, 50, 59, 0.96);
      }

      /* Control Panel (Draggable, Content-first, Notion Clean Aesthetic) */
      #panel {
        position: fixed;
        top: 132px;
        right: 24px;
        width: 328px;
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 140px);
        overflow-y: auto;
        padding: 14px;
        border: 1px solid var(--cue-border);
        border-radius: 14px;
        background: rgba(20, 21, 24, 0.96);
        color: var(--cue-text);
        font: 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", sans-serif;
        box-shadow: 0 18px 48px rgba(0,0,0,0.65);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        pointer-events: auto;
        transition: opacity .22s, visibility .22s;
      }

      #panel::-webkit-scrollbar {
        width: 4px;
      }
      #panel::-webkit-scrollbar-track {
        background: transparent;
      }
      #panel::-webkit-scrollbar-thumb {
        background: rgba(255, 255, 255, 0.16);
        border-radius: 4px;
      }
      #panel::-webkit-scrollbar-thumb:hover {
        background: rgba(255, 255, 255, 0.3);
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
        cursor: grab;
        user-select: none;
        padding: 2px 2px 6px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.05);
      }

      .header:active { cursor: grabbing; }

      .header-left {
        display: flex;
        align-items: center;
        gap: 8px;
      }

      .header-icon {
        width: 28px;
        height: 28px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #fff;
        background: #e50914;
        border-radius: 7px;
      }

      .title {
        font-size: 13.5px;
        font-weight: 700;
        line-height: 1.2;
        display: flex;
        align-items: center;
        gap: 6px;
      }

      .version-tag {
        font-size: 9px;
        font-weight: 500;
        color: var(--cue-muted);
        background: rgba(255, 255, 255, 0.08);
        padding: 1px 5px;
        border-radius: 4px;
      }

      .subtitle {
        margin-top: 1px;
        font-size: 9px;
        color: var(--cue-muted);
        letter-spacing: .5px;
      }

      .icon-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 26px;
        height: 26px;
        border: 0;
        border-radius: 6px;
        color: var(--cue-muted);
        background: transparent;
        transition: background .15s, color .15s;
      }

      .icon-button:hover {
        background: var(--cue-hover);
        color: white;
      }

      /* Mode Switcher: Mutually Exclusive [ 🤖 AI 字幕 | 📁 本地字幕 | 🎨 样式设置 ] */
      .mode-switcher {
        display: flex;
        gap: 3px;
        background: #111215;
        padding: 3px;
        border-radius: 8px;
        border: 1px solid var(--cue-border);
        margin-bottom: 12px;
      }

      .mode-btn {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        border: 0;
        border-radius: 6px;
        padding: 6px 3px;
        font-size: 11px;
        color: var(--cue-muted);
        background: transparent;
        transition: all .15s ease;
        white-space: nowrap;
      }

      .mode-btn.active {
        background: var(--cue-elevated);
        color: #fff;
        font-weight: 650;
      }

      /* Primary Action Buttons */
      .ai-action-btn {
        width: 100%;
        min-height: 36px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        border: 1px solid var(--cue-accent);
        border-radius: 8px;
        background: var(--cue-accent);
        color: #fff;
        font-weight: 650;
        font-size: 12px;
        transition: background .15s ease, opacity .15s ease;
      }

      .ai-action-btn:hover { background: var(--cue-accent-hover); }

      .upload-button {
        width: 100%;
        min-height: 34px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        border: 1px solid var(--cue-border);
        border-radius: 8px;
        background: var(--cue-elevated);
        color: #fff;
        font-weight: 600;
        font-size: 11.5px;
        transition: background .15s, border-color .15s;
      }

      .upload-button:hover {
        background: var(--cue-hover);
        border-color: var(--cue-border-hover);
      }

      /* Drag & Drop Zone */
      .drop-zone {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 22px 14px;
        border: 1.5px dashed rgba(255, 255, 255, 0.18);
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.02);
        cursor: pointer;
        text-align: center;
        transition: border-color .15s, background .15s;
      }

      .drop-zone:hover, .drop-zone.dragover {
        border-color: var(--cue-accent);
        background: rgba(229, 9, 20, 0.06);
      }

      .drop-zone-icon {
        color: var(--cue-muted);
        margin-bottom: 6px;
      }

      .drop-zone-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--cue-text);
      }

      .drop-zone-hint {
        font-size: 10px;
        color: var(--cue-muted);
        margin-top: 3px;
      }

      .file-name {
        margin-top: 6px;
        font-size: 10.5px;
        color: var(--cue-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        text-align: center;
      }

      /* Cards & Containers */
      .section-card {
        background: #17181c;
        border: 1px solid var(--cue-border);
        border-radius: 8px;
        padding: 9px 10px;
        margin-bottom: 8px;
      }

      .section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .sub-label {
        font-size: 10.5px;
        color: var(--cue-muted);
        font-weight: 500;
      }

      .value {
        color: var(--cue-text);
        font-variant-numeric: tabular-nums;
        font-size: 12px;
        font-weight: 650;
      }

      .offset-controls {
        display: grid;
        grid-template-columns: repeat(4, minmax(0,1fr));
        gap: 5px;
      }

      .step-button {
        min-height: 28px;
        padding: 4px 2px;
        border: 1px solid transparent;
        border-radius: 6px;
        background: var(--cue-elevated);
        color: #e4e4e7;
        font-size: 11px;
        font-weight: 550;
        font-variant-numeric: tabular-nums;
        transition: background .15s, transform .1s;
      }

      .step-button:hover { background: var(--cue-hover); }
      .step-button:active { transform: scale(.96); }

      .step-circle {
        border-radius: 50%;
        background: var(--cue-elevated);
      }

      .size-controls {
        display: flex;
        align-items: center;
        gap: 5px;
      }

      .size-value {
        min-width: 40px;
        text-align: center;
      }

      select, input[type="text"], input[type="password"] {
        background: #202228;
        border: 1px solid var(--cue-border);
        border-radius: 6px;
        padding: 5px 8px;
        width: 100%;
        color: var(--cue-text);
        font-size: 11px;
        outline: none;
        transition: border-color .15s;
      }

      select:focus, input:focus { border-color: var(--cue-accent); }

      .segmented {
        display: flex;
        gap: 2px;
        background: #111215;
        padding: 2px;
        border-radius: 6px;
        border: 1px solid var(--cue-border);
      }

      .segmented button {
        flex: 1;
        border: 0;
        background: transparent;
        font-size: 10px;
        padding: 4px 2px;
        border-radius: 4px;
        color: var(--cue-muted);
        transition: all .12s;
      }

      .segmented button.active {
        background: var(--cue-elevated);
        color: #fff;
        font-weight: 600;
      }

      /* Collapsible Sections (<details>) */
      .cue-details {
        margin-bottom: 7px;
        background: #17181c;
        border: 1px solid var(--cue-border);
        border-radius: 8px;
        overflow: hidden;
        transition: border-color .15s ease, background .15s ease;
      }

      .cue-details:hover {
        border-color: var(--cue-border-hover);
      }

      .cue-details[open] {
        background: #191b20;
        border-color: rgba(255, 255, 255, 0.16);
      }

      .cue-details-summary {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 7px 9px;
        cursor: pointer;
        color: var(--cue-text);
        user-select: none;
        outline: none;
        font-size: 11px;
        font-weight: 550;
      }

      .cue-details-summary::-webkit-details-marker {
        display: none;
      }

      .cue-details-summary::after {
        content: '';
        margin-left: auto;
        width: 5px;
        height: 5px;
        border-right: 1.5px solid var(--cue-muted);
        border-bottom: 1.5px solid var(--cue-muted);
        transform: rotate(45deg);
        transition: transform .18s ease;
      }

      .cue-details[open] .cue-details-summary::after {
        transform: rotate(-135deg);
      }

      .cue-details-body {
        padding: 4px 9px 9px;
        border-top: 1px solid rgba(255, 255, 255, 0.05);
      }

      .cue-pill-badge {
        font-size: 9.5px;
        padding: 1px 6px;
        border-radius: 4px;
        background: rgba(255,255,255,0.08);
        color: var(--cue-muted);
        font-weight: 500;
        white-space: nowrap;
      }

      .toggle-row-button {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        padding: 6px 8px;
        border: 1px solid rgba(255, 255, 255, 0.05);
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.02);
        color: var(--cue-text);
        text-align: left;
        transition: background .15s, border-color .15s;
      }

      .toggle-row-button:hover {
        background: rgba(255, 255, 255, 0.05);
        border-color: rgba(255, 255, 255, 0.12);
      }

      .toggle-row-title {
        display: block;
        font-size: 11px;
        font-weight: 600;
      }

      .toggle-row-desc {
        display: block;
        font-size: 9.5px;
        color: var(--cue-muted);
        margin-top: 1px;
      }

      /* Style Groups */
      .style-group {
        margin-bottom: 10px;
      }

      .style-group-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 5px;
        padding: 0 1px;
      }

      .style-group-title {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 10.5px;
        font-weight: 650;
        color: #e4e4e7;
        letter-spacing: .3px;
      }

      .style-group-tip {
        font-size: 9.5px;
        color: var(--cue-muted);
      }

      .divider {
        height: 1px;
        margin: 10px 0 8px;
        background: var(--cue-border);
      }

      .action-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 5px;
      }

      .action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        min-height: 30px;
        padding: 5px 8px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: #c7c7cd;
        font-size: 10.5px;
        transition: background .15s, color .15s;
      }

      .action:hover { color: white; background: var(--cue-hover); }
      .action.danger:hover { color: #ff626b; background: rgba(229,9,20,.12); }
      .action.full { width: 100%; justify-content: flex-start; }

      .progress-box {
        background: #1c1d22;
        border-radius: 7px;
        padding: 8px;
        border: 1px solid var(--cue-border);
        margin: 8px 0;
      }

      .progress-track {
        height: 5px;
        background: #101114;
        border-radius: 3px;
        overflow: hidden;
        margin: 5px 0 2px;
      }

      @keyframes cue-progress-stripes {
        0% { background-position: 0 0; }
        100% { background-position: 24px 0; }
      }

      .progress-bar {
        height: 100%;
        width: 0%;
        background: linear-gradient(90deg, #e50914, #ff5252);
        background-image: linear-gradient(
          45deg,
          rgba(255, 255, 255, 0.22) 25%,
          transparent 25%,
          transparent 50%,
          rgba(255, 255, 255, 0.22) 50%,
          rgba(255, 255, 255, 0.22) 75%,
          transparent 75%,
          transparent
        );
        background-size: 24px 24px;
        animation: cue-progress-stripes 0.8s linear infinite;
        transition: width .35s ease;
      }

      #status {
        margin-top: 8px;
        padding: 7px 9px;
        border-radius: 6px;
        background: #17181c;
        color: var(--cue-muted);
        font-size: 10.5px;
        line-height: 1.4;
        white-space: pre-line;
        overflow-wrap: anywhere;
      }

      /* 总开关：面板滚动时固定在顶部 */
      .master-row {
        position: sticky;
        top: -6px;
        z-index: 2;
        box-shadow: 0 -9px 0 var(--cue-bg), 0 6px 0 var(--cue-bg);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        margin: 0 0 10px;
        padding: 9px 10px;
        border: 1px solid var(--cue-border-hover);
        border-radius: 8px;
        background: var(--cue-elevated);
        color: var(--cue-text);
        text-align: left;
      }
      .master-title { display: block; font-size: 12px; font-weight: 650; }
      .master-desc { display: block; margin-top: 2px; font-size: 10px; color: var(--cue-muted); }
      .switch {
        position: relative;
        flex-shrink: 0;
        width: 34px;
        height: 20px;
        border-radius: 999px;
        background: #4b5058;
        transition: background .12s ease;
      }
      .switch::after {
        content: '';
        position: absolute;
        top: 2px;
        left: 2px;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: #fff;
        transition: transform .12s ease;
      }
      .master-row[aria-checked="true"] .switch { background: #16a34a; }
      .master-row[aria-checked="true"] .switch::after { transform: translateX(14px); }
      #toggle.cue-off { color: var(--cue-muted); border-style: dashed; }
      #toggle.cue-off svg { opacity: .5; }

      /* 首次引导：停在右上角，不加遮罩，不挡住画面中部 */
      #guide, #guide-chip {
        position: fixed;
        top: 132px;
        right: 24px;
        pointer-events: auto;
        border: 1px solid var(--cue-border-hover);
        background: var(--cue-bg);
        color: var(--cue-text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      }
      #guide {
        display: flex;
        flex-direction: column;
        width: min(340px, calc(100vw - 16px));
        max-height: calc(100vh - 140px);
        border-radius: 12px;
        font-size: 12px;
        line-height: 1.5;
        text-align: left;
      }
      @media (max-width: 420px) { #guide, #guide-chip { right: 8px; } }
      @media (max-height: 460px) { #guide { top: 62px; max-height: calc(100vh - 74px); } }
      #guide-chip { padding: 7px 12px; border-radius: 999px; font-size: 12px; }
      #guide-chip.cue-hidden { opacity: 0; visibility: hidden; pointer-events: none; }
      .guide-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 12px 14px 0; }
      .guide-step { font-size: 10px; color: var(--cue-muted); }
      .guide-title { font-size: 14px; font-weight: 650; }
      .guide-body { overflow-y: auto; min-height: 0; padding: 10px 14px; }
      .guide-body p { margin: 0 0 8px; color: #d1d5db; }
      .guide-body label.guide-field { display: block; margin: 8px 0 0; font-size: 10.5px; color: var(--cue-muted); }
      .guide-field input, .guide-field select { display: block; width: 100%; margin-top: 3px; padding: 6px 8px; font-size: 12px; }
      .guide-modes { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; }
      .guide-mode-opt { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; padding: 7px 10px; border: 1px solid var(--cue-border); border-radius: 7px; background: rgba(255, 255, 255, 0.03); color: var(--cue-text); font-size: 11.5px; text-align: left; cursor: pointer; transition: background 120ms ease, border-color 120ms ease; }
      .guide-mode-opt:hover { background: rgba(255, 255, 255, 0.07); }
      .guide-mode-opt.active { border-color: var(--cue-accent); background: rgba(229, 9, 20, 0.12); font-weight: 600; }
      .guide-mode-opt:focus-visible, #guide button:focus-visible { outline: 2px solid #fca5a5; outline-offset: 1px; }
      .guide-mode-badge { flex-shrink: 0; font-size: 9.5px; font-weight: 500; padding: 1px 6px; border-radius: 4px; background: rgba(255, 255, 255, 0.08); color: var(--cue-muted); }
      .guide-mode-opt.active .guide-mode-badge { background: rgba(229, 9, 20, 0.22); color: #fecaca; }
      .guide-note { margin: 8px 0 0; font-size: 10.5px; line-height: 1.45; color: var(--cue-muted); }
      .guide-note code { padding: 1px 4px; border-radius: 4px; background: rgba(255, 255, 255, 0.08); color: #e5e7eb; font-family: "SF Mono", Menlo, Monaco, Consolas, monospace; font-size: 10.5px; user-select: all; }
      .guide-hint { margin-top: 4px; font-size: 10.5px; color: var(--cue-muted); }
      .guide-provider-wrap { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--cue-border); }
      .guide-body a { color: #93c5fd; }
      .guide-check { display: flex; gap: 8px; align-items: center; margin-top: 10px; font-weight: 600; cursor: pointer; }
      .guide-check input { width: 16px; height: 16px; margin: 0; accent-color: var(--cue-accent); }
      .guide-result { margin-top: 8px; font-size: 11px; }
      .guide-result.ok { color: #4ade80; }
      .guide-result.error { color: #f87171; }
      .guide-result.pending { color: var(--cue-muted); }
      .guide-foot { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--cue-border); }
      .guide-foot .spacer { flex: 1; }
      #guide .step-button { min-height: 30px; padding: 4px 12px; font-size: 11.5px; }
      #guide .guide-primary { background: var(--cue-accent); border-color: var(--cue-accent); color: #fff; font-weight: 650; }
      .text-button { border: 0; background: none; padding: 4px 2px; color: var(--cue-muted); font-size: 11px; text-decoration: underline; }
      .text-button:hover { color: var(--cue-text); }
      @media (prefers-reduced-motion: reduce) {
        .switch, .switch::after, .guide-mode-opt { transition: none; }
      }

      .cue-buffer-toast {
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        background: rgba(20, 21, 24, 0.92);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(255, 255, 255, 0.18);
        color: #f3f4f6;
        padding: 10px 22px;
        border-radius: 9999px;
        font-size: 13.5px;
        font-weight: 550;
        box-shadow: 0 8px 30px rgba(0, 0, 0, 0.6);
        pointer-events: none;
        user-select: none;
        z-index: 2147483647;
        transition: opacity 0.25s ease, transform 0.25s ease;
        opacity: 0;
      }
      .cue-buffer-toast.show {
        opacity: 1;
        display: block !important;
      }
    </style>

    <div id="caption"></div>
    <div id="cue-buffer-toast" class="cue-buffer-toast" hidden>🍿 正在就绪开场字幕 (预计 ~1 秒)...</div>

    <button id="toggle" aria-label="Cue 字幕设置" title="Cue">
      ${icon('captions', 17)}
      <span id="toggle-label">Cue</span>
    </button>

    <button id="guide-chip" hidden>继续设置 Cue</button>

    <div id="guide" role="dialog" aria-labelledby="guide-title" hidden>
      <div class="guide-head">
        <div>
          <div id="guide-step" class="guide-step"></div>
          <div id="guide-title" class="guide-title"></div>
        </div>
        <button id="guide-collapse" class="text-button">收起</button>
      </div>
      <div class="guide-body">
        <div id="guide-page-1">
          <div class="guide-modes" role="radiogroup" aria-label="连接方式">
            <button id="guide-mode-local" class="guide-mode-opt active" type="button" role="radio" aria-checked="true">
              <span>用我电脑上的 Claude Code / Codex / agy</span>
              <span class="guide-mode-badge">默认</span>
            </button>
            <button id="guide-mode-hub" class="guide-mode-opt" type="button" role="radio" aria-checked="false">
              <span>连接已有的服务</span>
            </button>
            <button id="guide-mode-direct" class="guide-mode-opt" type="button" role="radio" aria-checked="false">
              <span>直连 API</span>
            </button>
          </div>
          <div id="guide-local">
            <p class="guide-note" style="margin-top:0">下载仓库 <a href="${CUE_REPO_URL}" target="_blank" rel="noopener noreferrer">github.com/datiewang/cue-translation-api ↗</a>，终端运行 <code>python3 server.py</code>；请先在电脑上登录所选工具。</p>
            <label class="guide-field">本机服务地址（无需 Token）<input id="guide-local-endpoint" type="text" autocomplete="off" spellcheck="false" placeholder="${LOCAL_DEFAULT_ENDPOINT}"></label>
            <p class="guide-note">若浏览器弹出“允许访问本地网络”，请点允许。Safari 会拦截 HTTPS 页面访问本机 HTTP 地址，请用 Chrome 或 Edge。</p>
          </div>
          <div id="guide-hub" hidden>
            <label class="guide-field">服务地址<input id="guide-endpoint" type="text" autocomplete="off" spellcheck="false" placeholder="https://your-server.example/cue-api/v1"></label>
            <label class="guide-field">Token<input id="guide-token" type="password" autocomplete="off" placeholder="粘贴访问 Token"></label>
          </div>
          <div id="guide-remote-test" style="margin-top:8px">
            <button id="guide-test" class="step-button" type="button">测试连接</button>
            <div id="guide-test-result" class="guide-result" role="status" hidden></div>
            <div id="guide-provider-wrap" class="guide-provider-wrap" hidden>
              <label class="guide-field">选择要使用的工具（已检测到程序，请确认已在电脑上登录）<select id="guide-provider"></select></label>
              <div id="guide-provider-model" class="guide-hint"></div>
            </div>
          </div>
          <div id="guide-direct" hidden>
            <label class="guide-field">服务商<select id="guide-direct-provider">
              <option value="deepseek">DeepSeek</option>
              <option value="openai">OpenAI</option>
              <option value="custom">自定义兼容接口</option>
            </select></label>
            <label class="guide-field">API Key（只保存在本机浏览器）<input id="guide-direct-key" type="password" autocomplete="off" placeholder="sk-..."></label>
            <label class="guide-field">Base URL<input id="guide-direct-url" type="text" autocomplete="off" spellcheck="false"></label>
            <label class="guide-field">模型名称<input id="guide-direct-model" type="text" autocomplete="off" spellcheck="false"></label>
          </div>
        </div>
        <div id="guide-page-2" hidden>
          <p>开启后，没有中文字幕的剧集会自动翻译成简体中文。</p>
          <p>翻译会消耗所选模型的额度。</p>
          <label class="guide-check"><input id="guide-auto" type="checkbox"><span>自动翻译</span></label>
          <div id="guide-missing" class="guide-result error" hidden></div>
        </div>
        <div id="guide-page-3" hidden>
          <p><b>Cue 按钮</b>在画面右上角。播放时它会自动隐藏，移动鼠标就会出现。</p>
          <p><b>总开关</b>在 Cue 面板顶部，关掉后不显示字幕，也不自动翻译。</p>
          <p>自动翻译支持<b>日语和英语</b>字幕。</p>
        </div>
      </div>
      <div class="guide-foot">
        <button id="guide-skip" class="text-button">跳过</button>
        <span class="spacer"></span>
        <button id="guide-back" class="step-button">上一步</button>
        <button id="guide-next" class="step-button guide-primary">下一步</button>
      </div>
    </div>

    <div id="panel" hidden>
      <div class="header" id="panel-header" title="按住拖拽面板">
        <div class="header-left">
          <div class="header-icon">${icon('captions', 16)}</div>
          <div>
            <div class="title">
              <span>Cue</span>
              <span class="version-tag">v${VERSION}</span>
            </div>
            <div class="subtitle">SUBTITLE OVERLAY</div>
          </div>
        </div>
        <button id="close" class="icon-button" title="关闭面板" aria-label="关闭面板">
          ${icon('close', 15)}
        </button>
      </div>

      <button id="btn-master" class="master-row" role="switch" aria-checked="true">
        <span>
          <span class="master-title">Cue 总开关</span>
          <span id="master-desc" class="master-desc"></span>
        </span>
        <span class="switch" aria-hidden="true"></span>
      </button>

      <!-- Mode & Tab Switcher: [ 🤖 AI 智能字幕 | 📁 本地导入字幕 | 🎨 样式菜单 ] -->
      <div class="mode-switcher">
        <button id="btn-mode-ai" class="mode-btn active">
          ${icon('sparkles', 13)} <span>AI 智能字幕</span>
        </button>
        <button id="btn-mode-local" class="mode-btn">
          ${icon('upload', 13)} <span>本地导入字幕</span>
        </button>
        <button id="btn-tab-style" class="mode-btn">
          ${icon('palette', 13)} <span>样式菜单</span>
        </button>
      </div>

      <!-- MODE 1: AI SUBTITLES -->
      <div id="section-ai-mode">
        <!-- 1. Episode Info Banner -->
        <div id="ai-episode-banner">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div style="min-width:0;flex:1;">
              <div id="ai-ep-title" style="font-size:11.5px;font-weight:650;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                检测中...
              </div>
              <div id="ai-ep-sub" style="font-size:9.5px;color:var(--cue-muted);margin-top:2px;">
                视频 ID: --
              </div>
            </div>
            <button id="btn-recheck-ep" class="step-button" style="min-height:22px;padding:1px 7px;font-size:10px;font-weight:600;white-space:nowrap;margin-left:8px;" title="重新检测正在播放的剧集并刷新轨道">
              重新识别
            </button>
          </div>
        </div>

        <!-- 2. Auto Translation Switch & Status Banner -->
        <div id="ai-auto-translate-box" class="section-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;font-size:11px;font-weight:550;color:var(--cue-text);">
              <input type="checkbox" id="chk-auto-translate" style="cursor:pointer;accent-color:#e50914;">
              <span>自动翻译 (无中文字幕时自动执行)</span>
            </label>
            <span id="auto-translate-badge" class="cue-pill-badge">已关闭</span>
          </div>
          <div id="ai-auto-status-desc" style="font-size:10px;color:#a1a1aa;margin-top:5px;line-height:1.35;">
            就绪 · 换集或播放时自动优先匹配中文缓存
          </div>
          <div id="auto-translate-target-label" style="font-size:9.5px;color:var(--cue-muted);margin-top:3px;">
            目标语言：简体中文 (zh-Hans) · 优先级：有效缓存 > 原声语言 > 日语 > 英语
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.06);">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;font-size:10.5px;color:var(--cue-text);" title="开播时若为全新无缓存剧集，微暂停片头约1秒等待首批微批次就绪，防止漏听开场对白">
              <input type="checkbox" id="chk-auto-pause-ready" style="cursor:pointer;accent-color:#e50914;">
              <span>开播字幕就绪保护 (Auto-Pause)</span>
            </label>
            <span id="auto-pause-ready-badge" class="cue-pill-badge">已开启</span>
          </div>
        </div>

        <!-- 3. Episode Version Library Card (Shown when cache hits / versions detected) -->
        <div id="ai-library-box" hidden class="section-card" style="background:rgba(34,197,94,0.06);border-color:rgba(34,197,94,0.25);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
            <span id="ai-library-title" style="font-size:10.5px;font-weight:650;color:#4ade80;">📚 检测到本集已有版本 (1/3)</span>
            <span style="font-size:9px;color:var(--cue-muted);">最多保存3版</span>
          </div>
          <select id="ai-library-select" style="margin-bottom:6px;"></select>
          <div style="display:flex;gap:5px;">
            <button id="btn-apply-library-version" class="step-button" style="flex:1;min-height:26px;font-size:10.5px;" title="将所选历史版本直接载入当前播放器">
              ▶️ 仅载入字幕
            </button>
            <button id="btn-dl-library-version" class="step-button" style="flex:1.2;min-height:26px;font-size:10.5px;font-weight:650;background:#166534;color:#dcfce7;border:1px solid #22c55e;" title="直接下载所选历史版本的 .vtt 字幕文件并载入">
              ⬇️ 下载所选版本
            </button>
          </div>
        </div>

        <!-- 4. Primary AI Translation Action Button -->
        <button id="btn-start-ai" class="ai-action-btn">
          ${icon('sparkles', 14)} <span>一键开始全片 AI 翻译</span>
        </button>

        <!-- 5. In-flight Progress Box -->
        <div id="ai-progress-box" class="progress-box" hidden>
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <small id="ai-progress-label" style="font-size:10px"><b>翻译中...</b></small>
            <div style="display:flex;align-items:center;gap:6px;">
              <small id="ai-progress-text" style="font-size:10px">0%</small>
              <button id="btn-cancel-ai" class="step-button" style="min-height:18px;padding:1px 5px;font-size:9.5px;color:#ff626b;" title="中止进行中的任务">取消</button>
            </div>
          </div>
          <div class="progress-track"><div id="ai-progress-bar" class="progress-bar"></div></div>
        </div>

        <div class="file-name" id="aiFileName">尚未开始翻译</div>

        <!-- 6. Low-Frequency Settings (Collapsible Accordions) -->
        <div style="margin-top:10px;">
          <!-- 6a. AI Model & Target Language Details -->
          <details id="ai-model-details" class="cue-details">
            <summary class="cue-details-summary">
              ${icon('sparkles', 13)}
              <span>AI 模型与语言参数</span>
              <span id="summary-model-badge" class="cue-pill-badge" style="margin-left:auto;">Gemini Hydrogen</span>
            </summary>
            <div class="cue-details-body">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:4px;">
                <div>
                  <label style="display:block;font-size:10px;color:var(--cue-muted);margin-bottom:2px">服务商</label>
                  <select id="ai-provider"></select>
                </div>
                <div>
                  <label style="display:block;font-size:10px;color:var(--cue-muted);margin-bottom:2px">模型</label>
                  <select id="ai-model"></select>
                </div>
                <div>
                  <label style="display:block;font-size:10px;color:var(--cue-muted);margin-bottom:2px">推理强度 (Effort)</label>
                  <select id="ai-effort"></select>
                </div>
                <div>
                  <label style="display:block;font-size:10px;color:var(--cue-muted);margin-bottom:2px">目标语言</label>
                  <select id="ai-target-lang">
                    <option value="zh-Hans">简体中文 (zh-Hans)</option>
                    <option value="zh-Hant">繁体中文 (zh-Hant)</option>
                    <option value="en">英语 (en)</option>
                    <option value="ja">日语 (ja)</option>
                  </select>
                </div>
              </div>
            </div>
          </details>

          <!-- 6b. Native Track Capture & Source Selection Details -->
          <details id="ai-source-details" class="cue-details">
            <summary class="cue-details-summary">
              ${icon('captions', 13)}
              <span>原生字幕来源与抓取</span>
              <span id="summary-source-badge" class="cue-pill-badge" style="margin-left:auto;">播放器轨道</span>
            </summary>
            <div class="cue-details-body">
              <div style="margin-top:4px;margin-bottom:6px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px;">
                  <label style="font-size:10px;color:var(--cue-muted);">播放器原生字幕轨道</label>
                  <button id="btn-refresh-tracks" class="step-button" style="min-height:18px;padding:1px 5px;font-size:9.5px;" title="重新扫描播放器当前提供的字幕轨道">刷新</button>
                </div>
                <div style="display:flex;gap:4px;">
                  <select id="tracks" style="flex:1;"></select>
                  <button id="btn-capture-track" class="step-button" style="min-height:26px;padding:2px 7px;font-size:10.5px;font-weight:600;white-space:nowrap;" title="主动拉取所选原生语言轨道字幕">抓取轨道</button>
                </div>
              </div>

              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px;">
                  <label style="font-size:10px;color:var(--cue-muted);">要翻译的字幕源 (已捕获)</label>
                  <button id="btn-dl-source" class="step-button" style="min-height:18px;padding:1px 5px;font-size:9.5px;" title="下载当前选中的原始字幕文件">下载原件</button>
                </div>
                <select id="ai-entry-select"></select>
              </div>
            </div>
          </details>

          <!-- 6c. API Endpoint & Token Configuration -->
          <details id="ai-config-details" class="cue-details">
            <summary class="cue-details-summary">
              ${icon('font', 13)}
              <span>AI 服务连接配置 (私有 Hub / 直连)</span>
            </summary>
            <div class="cue-details-body">
              <div style="margin-top:4px;display:flex;flex-direction:column;gap:5px;">
                <div>
                  <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">运行架构模式</label>
                  <select id="ai-work-mode" style="font-size:10.5px;padding:3px 6px;">
                    <option value="hub">模式 A：私有服务中心 (Steam Machine / 自建 Hub)</option>
                    <option value="direct">模式 B：纯前端直连模式 (零后端 · 适合独立用户)</option>
                  </select>
                </div>

                <!-- Hub Mode Fields -->
                <div id="config-hub-fields" style="display:flex;flex-direction:column;gap:5px;">
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">API 服务地址</label>
                    <input id="ai-api-endpoint" type="text" placeholder="http://127.0.0.1:18092" style="font-size:10.5px;padding:4px 6px;">
                  </div>
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">访问令牌 (Token)</label>
                    <input id="ai-api-token" type="password" placeholder="输入 X-Cue-Token" style="font-size:10.5px;padding:4px 6px;">
                  </div>
                </div>

                <!-- Direct Mode Fields -->
                <div id="config-direct-fields" hidden style="display:flex;flex-direction:column;gap:5px;">
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">直连服务商</label>
                    <select id="direct-provider" style="font-size:10.5px;padding:3px 6px;">
                      <option value="deepseek">DeepSeek (推荐 · 价格实惠)</option>
                      <option value="openai">OpenAI (GPT-4o mini 等)</option>
                      <option value="custom">自定义兼容接口 (Custom OpenAI-compatible)</option>
                    </select>
                  </div>
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">直连 API Key (本地保存，保护隐私)</label>
                    <input id="direct-api-key" type="password" placeholder="输入 API Key (如 sk-...)" style="font-size:10.5px;padding:4px 6px;">
                  </div>
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">Base URL</label>
                    <input id="direct-base-url" type="text" placeholder="https://api.deepseek.com/v1" style="font-size:10.5px;padding:4px 6px;">
                  </div>
                  <div>
                    <label style="display:block;font-size:9.5px;color:var(--cue-muted);margin-bottom:1px;">模型名称</label>
                    <input id="direct-model" type="text" placeholder="deepseek-chat" style="font-size:10.5px;padding:4px 6px;">
                  </div>
                </div>
              </div>
            </div>
          </details>
        </div>
      </div>

      <!-- MODE 2: LOCAL SUBTITLE IMPORT -->
      <div id="section-local-mode" hidden>
        <input id="file" type="file" accept=".srt,.vtt" hidden>
        <div id="drop-zone" class="drop-zone" role="button" tabindex="0">
          <div class="drop-zone-icon">${icon('upload', 24)}</div>
          <div class="drop-zone-title">导入本地字幕文件</div>
          <div class="drop-zone-hint">点击选择文件，或直接拖拽 .srt / .vtt 文件至此处</div>
          <button id="open" class="upload-button" style="margin-top:12px;width:auto;padding:0 18px;">
            ${icon('upload', 14)} <span>浏览本地字幕</span>
          </button>
        </div>
        <div id="localFileName" class="file-name">支持本地拖拽或导入 .srt / .vtt</div>
      </div>

      <!-- MODE 3: STYLE MENU -->
      <div id="section-style-mode" hidden>
        <!-- GROUP 1: 时间同步 (Timing Synchronization) -->
        <div class="style-group" id="section-timing-controls">
          <div class="style-group-head">
            <span class="style-group-title">${icon('clock', 13)} <span>时间同步</span></span>
            <span class="style-group-tip">快捷键 Option + [ / ]</span>
          </div>
          <div class="section-card">
            <div class="section-head" style="margin-bottom:6px;">
              <span class="sub-label">当前时间偏移</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span id="offset" class="value">+0.0s</span>
                <button id="btn-offset-reset" class="step-button" style="min-height:18px;padding:1px 6px;font-size:9.5px;" title="重置时间偏移为 0">重置</button>
              </div>
            </div>
            <div class="offset-controls">
              <button id="minus5" class="step-button" title="字幕提前 0.5 秒">−0.5s</button>
              <button id="minus1" class="step-button" title="字幕提前 0.1 秒">−0.1s</button>
              <button id="plus1" class="step-button" title="字幕延后 0.1 秒">+0.1s</button>
              <button id="plus5" class="step-button" title="字幕延后 0.5 秒">+0.5s</button>
            </div>
          </div>
        </div>

        <!-- GROUP 2: 字幕显示 (Subtitle Display & Content) -->
        <div class="style-group">
          <div class="style-group-head">
            <span class="style-group-title">${icon('captions', 13)} <span>字幕显示</span></span>
          </div>
          <div class="section-card" style="display:flex;flex-direction:column;gap:7px;">
            <!-- Bilingual Toggle -->
            <button id="btn-toggle-bilingual" class="toggle-row-button">
              <div class="toggle-row-left">
                <span class="toggle-row-title">双语字幕</span>
                <span class="toggle-row-desc">主字幕下方显示原语言小字</span>
              </div>
              <span id="bilingual-status-badge" class="cue-pill-badge">已开启</span>
            </button>

            <!-- Sub-style Presets -->
            <div id="wrap-sub-style">
              <div class="sub-label" style="margin-bottom:3px;">副字幕样式预设</div>
              <select id="sel-sub-style" style="display:none;">
                <option value="silver">经典银灰 · 柔和电影感</option>
                <option value="gold" selected>暖金撞色 · 经典黄白双语 (默认)</option>
                <option value="pill">磨砂胶囊 · 沉浸学习底衬</option>
              </select>
              <div class="segmented" id="sub-style-segmented">
                <button class="sub-style-btn" data-sub-style="silver">银灰 (经典)</button>
                <button class="sub-style-btn active" data-sub-style="gold">暖金 (撞色)</button>
                <button class="sub-style-btn" data-sub-style="pill">胶囊 (底衬)</button>
              </div>
            </div>

            <!-- SDH Filter -->
            <button id="btn-toggle-sdh" class="toggle-row-button">
              <div class="toggle-row-left">
                <span class="toggle-row-title">过滤听力辅助 (SDH)</span>
                <span class="toggle-row-desc">净化括号音效、叹词及说话人标签</span>
              </div>
              <span id="sdh-status-badge" class="cue-pill-badge">已开启</span>
            </button>
          </div>
        </div>

        <!-- GROUP 3: 外观样式 (Appearance & Typography) -->
        <div class="style-group">
          <div class="style-group-head">
            <span class="style-group-title">${icon('palette', 13)} <span>外观样式</span></span>
          </div>
          <div class="section-card" style="display:flex;flex-direction:column;gap:9px;">
            <!-- Font Size -->
            <div class="section-head">
              <span class="sub-label">字号缩放比例</span>
              <div class="size-controls">
                <button id="small" class="icon-button step-circle" title="缩小字号" aria-label="缩小字号">
                  ${icon('minus', 13)}
                </button>
                <span id="size" class="value size-value">100%</span>
                <button id="big" class="icon-button step-circle" title="放大字号" aria-label="放大字号">
                  ${icon('plus', 13)}
                </button>
              </div>
            </div>

            <!-- Font Family -->
            <div>
              <div class="sub-label" style="margin-bottom:3px;">字体族 (Font Family)</div>
              <select id="sel-font-family">
                <option value="default">Netflix 原生 / 系统默认</option>
                <option value="pingfang">苹方 / 微软雅黑 (现代黑体)</option>
                <option value="songti">宋体 / 明体 (典雅衬线)</option>
                <option value="kaiti">楷体 (舒展书法)</option>
                <option value="yuanti">圆体 (温润圆黑)</option>
                <option value="monospace">等宽字体 (SF Mono / Menlo)</option>
                <option value="noto-sans">思源黑体 (Noto Sans SC)</option>
                <option value="custom">自定义字体...</option>
              </select>
              <div id="wrap-custom-font" hidden style="margin-top:5px;">
                <input type="text" id="inp-custom-font" placeholder="输入本机字体名 (例如 LXGW WenKai)" />
              </div>
            </div>

            <!-- Font Weight -->
            <div>
              <div class="sub-label" style="margin-bottom:3px;">字重 (Font Weight)</div>
              <div class="segmented">
                <button class="weight-btn" data-weight="400">常规 (400)</button>
                <button class="weight-btn" data-weight="500">适中 (500)</button>
                <button class="weight-btn active" data-weight="600">半粗 (600)</button>
                <button class="weight-btn" data-weight="700">粗体 (700)</button>
              </div>
            </div>

            <!-- Vertical Position -->
            <div>
              <div class="section-head" style="margin-bottom:3px;">
                <span class="sub-label">垂直位置 (底部边距)</span>
                <span id="val-bottom" class="value">+0%</span>
              </div>
              <div style="display:flex;align-items:center;gap:5px;">
                <button id="btn-bottom-down" class="step-button" style="flex:1" title="下移字幕">− 2%</button>
                <button id="btn-bottom-reset" class="step-button" style="flex:1" title="重置位置">默认位置</button>
                <button id="btn-bottom-up" class="step-button" style="flex:1" title="上移字幕">+ 2%</button>
              </div>
            </div>

            <!-- Style Sample & Reset -->
            <div style="display:flex;flex-direction:column;gap:5px;margin-top:2px;">
              <button id="sample" class="action full">
                ${icon('pipette', 14)} <span>采样 Netflix 原生字幕样式</span>
              </button>
              <button id="defaultStyle" class="action full">
                ${icon('reset', 14)} <span>恢复默认字幕样式</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="divider"></div>

      <div class="action-row">
        <button id="reset" class="action">
          ${icon('reset', 14)} <span>重置偏移</span>
        </button>
        <button id="btn-download" class="action" title="导出 .vtt 字幕文件">
          ${icon('download', 14)} <span>导出 .vtt</span>
        </button>
        <button id="clear" class="action danger">
          ${icon('trash', 14)} <span>移除字幕</span>
        </button>
      </div>

      <div id="status">尚未导入字幕</div>
      <button id="btn-reopen-guide" class="text-button" style="margin-top:6px;">重新查看引导</button>
    </div>
  `;

  document.body.appendChild(host);

  // Element lookup helper supporting #details-model, #details-source, #details-endpoint aliases
  const $ = (id) => {
    let el = shadow.getElementById(id);
    if (!el) {
      if (id === 'details-model') el = shadow.getElementById('ai-model-details');
      else if (id === 'details-source') el = shadow.getElementById('ai-source-details');
      else if (id === 'details-endpoint') el = shadow.getElementById('ai-config-details');
      else if (id === 'ai-model-details') el = shadow.getElementById('details-model');
      else if (id === 'ai-source-details') el = shadow.getElementById('details-source');
      else if (id === 'ai-config-details') el = shadow.getElementById('details-endpoint');
    }
    return el;
  };
  const caption = $('caption');

  function renderProviderOptions() {
    const sel = $('ai-provider');
    if (!sel) return;
    const cur = getSelectedProvider();
    sel.innerHTML = availableProviders.map((p) =>
      `<option value="${h(p.id)}" ${p.id === cur ? 'selected' : ''}>${h(p.name || p.id)}</option>`
    ).join('');
    renderModelOptions();
  }

  function renderModelOptions() {
    const sel = $('ai-model');
    if (!sel) return;
    const pId = getSelectedProvider();
    const pObj = availableProviders.find((p) => p.id === pId) || availableProviders[0];
    const models = pObj ? (pObj.models || []) : [];
    let curModel = getSelectedModel();
    let shown = models;
    if (!models.some((m) => m.id === curModel)) {
      if (canReplaceModel(pObj, curModel)) {
        curModel = pObj?.default_model || (models[0]?.id || 'gemini-4-hydrogen');
        setSelectedModel(curModel);
      } else if (curModel) {
        // 列表尚未从服务端加载，或服务端只给了不完整的写死列表：保留已保存的选择，只在界面上临时列出
        shown = models.concat([{ id: curModel, name: curModel }]);
      }
    }
    sel.innerHTML = shown.map((m) =>
      `<option value="${h(m.id)}" ${m.id === curModel ? 'selected' : ''}>${h(m.name || m.id)}</option>`
    ).join('');
    renderEffortOptions();
  }

  function renderEffortOptions() {
    const sel = $('ai-effort');
    if (!sel) return;
    const pId = getSelectedProvider();
    const pObj = availableProviders.find((p) => p.id === pId) || availableProviders[0];
    const models = pObj ? (pObj.models || []) : [];
    const curModel = getSelectedModel();
    const known = models.find((m) => m.id === curModel);
    const mObj = known || models[0];
    let efforts = mObj ? (mObj.efforts || ['low', 'medium', 'high']) : ['low', 'medium', 'high'];
    let curEffort = getSelectedEffort();
    if (!efforts.includes(curEffort)) {
      if ((known ? remoteModelsLoaded : canReplaceModel(pObj, curModel)) || !curEffort) {
        curEffort = mObj?.default_effort || efforts[0] || 'low';
        setSelectedEffort(curEffort);
      } else if (curEffort) {
        efforts = efforts.concat([curEffort]);
      }
    }
    sel.innerHTML = efforts.map((eff) =>
      `<option value="${h(eff)}" ${eff === curEffort ? 'selected' : ''}>${h(EFFORT_LABELS[eff] || eff)}</option>`
    ).join('');
  }

  function refreshUI() {
    $('offset').textContent = (offset >= 0 ? '+' : '') + offset.toFixed(1) + 's';
    $('size').textContent = Math.round(fontScale * 100) + '%';
    const bOff = getBottomOffsetPercent();
    $('val-bottom').textContent = (bOff >= 0 ? '+' : '') + bOff + '%';

    // Toggle button label
    if (activeJobId && currentJobStatus && currentJobStatus.percent < 100) {
      const pct = Math.min(100, Math.max(0, currentJobStatus.percent || 0));
      $('toggle-label').textContent = `Cue · ${pct.toFixed(0)}%`;
    } else if (cues.length > 0) {
      $('toggle-label').textContent = activeMode === 'ai' ? 'Cue · AI' : 'Cue · 本地';
    } else {
      $('toggle-label').textContent = 'Cue';
    }

    const enabled = isCueEnabled();
    if (!enabled) {
      const running = (activeJobId || isDirectTranslating) && currentJobStatus && currentJobStatus.percent < 100;
      $('toggle-label').textContent = running ? `Cue · 关 · ${(currentJobStatus.percent || 0).toFixed(0)}%` : 'Cue · 关';
    }
    $('toggle').classList.toggle('cue-off', !enabled);
    $('toggle').title = enabled ? 'Cue' : 'Cue 已关闭，点开可重新打开';
    $('btn-master').setAttribute('aria-checked', enabled ? 'true' : 'false');
    $('master-desc').textContent = enabled ? '已开启' : '已关闭：不显示字幕，不自动翻译';

    // Mode Switcher buttons & sections
    $('btn-mode-ai').classList.toggle('active', activeTab === 'ai');
    $('btn-mode-local').classList.toggle('active', activeTab === 'local');
    $('btn-tab-style').classList.toggle('active', activeTab === 'style');
    $('section-ai-mode').hidden = activeTab !== 'ai';
    $('section-local-mode').hidden = activeTab !== 'local';
    $('section-style-mode').hidden = activeTab !== 'style';
    if ($('section-timing-controls')) {
      $('section-timing-controls').hidden = activeTab !== 'style';
    }

    // Auto Translate switch & badge
    const autoOn = getAutoTranslate();
    const chkAuto = $('chk-auto-translate');
    if (chkAuto) chkAuto.checked = autoOn;
    const badgeAuto = $('auto-translate-badge');
    if (badgeAuto) {
      badgeAuto.textContent = autoOn ? '已开启' : '已关闭';
      badgeAuto.style.color = autoOn ? '#22c55e' : 'var(--cue-muted)';
      badgeAuto.style.background = autoOn ? 'rgba(34,197,94,0.15)' : 'rgba(255,255,255,0.08)';
    }

    // Auto Pause Until Ready switch & badge
    const autoPauseOn = getAutoPauseUntilReady();
    const chkAutoPause = $('chk-auto-pause-ready');
    if (chkAutoPause) chkAutoPause.checked = autoPauseOn;
    const badgeAutoPause = $('auto-pause-ready-badge');
    if (badgeAutoPause) {
      badgeAutoPause.textContent = autoPauseOn ? '已开启' : '已关闭';
      badgeAutoPause.style.color = autoPauseOn ? '#22c55e' : 'var(--cue-muted)';
      badgeAutoPause.style.background = autoPauseOn ? 'rgba(34,197,94,0.15)' : 'rgba(255,255,255,0.08)';
    }

    // Auto Translate Detailed Status Description
    const autoDescEl = $('ai-auto-status-desc');
    if (autoDescEl) {
      if (!autoOn) {
        autoDescEl.textContent = '已暂停自动评估 · 保留手动一键翻译与下载';
        autoDescEl.style.color = 'var(--cue-muted)';
      } else if (autoPausedForCurrentSession) {
        autoDescEl.textContent = '本集已手动取消 · 本次播放暂停自动翻译';
        autoDescEl.style.color = '#f59e0b';
      } else if (autoEvaluationState.status === 'cached') {
        const mName = autoEvaluationState.appliedVersion?.displayModel || autoEvaluationState.appliedVersion?.model || '中文字幕';
        autoDescEl.textContent = `⚡ 已自动命中并载入缓存 (${mName})`;
        autoDescEl.style.color = '#4ade80';
      } else if (autoEvaluationState.status === 'no_chinese_needed') {
        autoDescEl.textContent = '🟢 播放器已提供完整中文字幕，无需翻译';
        autoDescEl.style.color = '#38bdf8';
      } else if (autoEvaluationState.status === 'waiting_track') {
        autoDescEl.textContent = '⏳ 等待播放器字幕轨道加载就绪...';
        autoDescEl.style.color = 'var(--cue-muted)';
      } else if (autoEvaluationState.status === 'waiting_activation') {
        autoDescEl.textContent = '⚠️ 需在原生菜单短暂切换该语言激活网络流';
        autoDescEl.style.color = '#fbbf24';
      } else if (autoEvaluationState.status === 'capturing') {
        autoDescEl.textContent = `📥 正在自动抓取 ${autoEvaluationState.sourceTrack?.label || '原生'} 字幕轨道...`;
        autoDescEl.style.color = '#38bdf8';
      } else if (autoEvaluationState.status === 'submitting') {
        autoDescEl.textContent = '🚀 正在提交整集全量翻译任务...';
        autoDescEl.style.color = '#e50914';
      } else if (autoEvaluationState.status === 'translating') {
        const pct = currentJobStatus?.percent?.toFixed?.(0) || '0';
        autoDescEl.textContent = `🔄 正在后台并发翻译中 (${pct}%)...`;
        autoDescEl.style.color = '#e50914';
      } else if (autoEvaluationState.status === 'completed') {
        autoDescEl.textContent = '✅ 自动翻译已完成并成功上屏';
        autoDescEl.style.color = '#4ade80';
      } else if (autoEvaluationState.status === 'failed') {
        autoDescEl.textContent = `❌ ${autoEvaluationState.message || '自动评估失败'}`;
        autoDescEl.style.color = '#f87171';
      } else if (autoEvaluationState.status === 'no_source') {
        autoDescEl.textContent = 'ℹ️ 无可用日/英字幕源，保留手动操作';
        autoDescEl.style.color = 'var(--cue-muted)';
      } else {
        autoDescEl.textContent = '就绪 · 换集或播放时自动优先匹配中文缓存';
        autoDescEl.style.color = 'var(--cue-muted)';
      }
    }

    if (!enabled && $('ai-auto-status-desc')) {
      $('ai-auto-status-desc').textContent = 'Cue 已关闭，重新打开后按此设置执行';
      $('ai-auto-status-desc').style.color = 'var(--cue-muted)';
    }

    // Dynamic Badges for Collapsible Details
    const sumModel = $('summary-model-badge');
    if (sumModel) {
      const curMod = getSelectedModel();
      const curEff = getSelectedEffort();
      sumModel.textContent = `${curMod} (${curEff})`;
    }
    const sumSource = $('summary-source-badge');
    if (sumSource) {
      const activeEntries = capturedEntries.filter((e) => e.videoId === activeVideoId && e.epoch === playbackEpoch);
      const curEntry = activeEntries.find((e) => e.id === selectedEntryId);
      if (curEntry) {
        sumSource.textContent = `${curEntry.lang || '已抓取'} (${curEntry.count}条)`;
      } else if (activeTrackId) {
        sumSource.textContent = '轨道已选';
      } else {
        sumSource.textContent = '自动侦测';
      }
    }

    // Episode Library UI Rendering
    const libBox = $('ai-library-box');
    const libTitle = $('ai-library-title');
    const libSel = $('ai-library-select');
    if (libBox) {
      if (episodeVersions && episodeVersions.length > 0) {
        libBox.hidden = false;
        if (libTitle) {
          libTitle.textContent = `📚 本集已有 ${episodeVersions.length}/3 个版本`;
        }
        if (libSel) {
          const prevVal = libSel.value;
          libSel.innerHTML = episodeVersions.map((v, idx) => {
            const timeStr = formatShortTime(v.updatedAt || v.createdAt);
            const modelStr = v.displayModel || v.model || 'AI Model';
            const langStr = v.targetLanguage || v.target_lang || 'zh-Hans';
            const countStr = v.cueCount != null ? v.cueCount : (v.cues ? v.cues.length : 0);
            return `<option value="${idx}">${timeStr} · ${h(modelStr)} · ${h(langStr)} (${countStr}条)</option>`;
          }).join('');
          if (prevVal && libSel.querySelector(`option[value="${prevVal}"]`)) {
            libSel.value = prevVal;
          }
        }
      } else {
        libBox.hidden = true;
      }
    }

    // Episode Info Banner
    const epTitleEl = $('ai-ep-title');
    const epSubEl = $('ai-ep-sub');
    if (epTitleEl && epSubEl) {
      const meta = currentEpisodeMeta || extractEpisodeMeta();
      epTitleEl.textContent = meta.displayTitle;
      epSubEl.textContent = meta.displaySub;
      if (currentIdentity && currentIdentity.status === 'conflict') {
        epTitleEl.style.color = '#ff6b6b';
      } else if (!activeVideoId || !isCurrentVideoConfirmed()) {
        epTitleEl.style.color = 'var(--cue-muted)';
      } else {
        epTitleEl.style.color = '#fff';
      }
    }

    // Dynamic #btn-start-ai Text and Disabled State
    const btnStartAi = $('btn-start-ai');
    if (btnStartAi) {
      const span = btnStartAi.querySelector('span');
      if (!activeVideoId || !isCurrentVideoConfirmed()) {
        btnStartAi.disabled = true;
        btnStartAi.style.opacity = '0.5';
        btnStartAi.style.cursor = 'not-allowed';
        const reason = currentIdentity?.status === 'conflict'
          ? '播放身份冲突，已禁止提交'
          : (currentIdentity?.reason || '等待识别播放剧集...');
        btnStartAi.title = reason;
        if (span) span.textContent = reason;
        else btnStartAi.innerHTML = `${icon('sparkles', 14)} <span>${reason}</span>`;
      } else {
        btnStartAi.disabled = false;
        btnStartAi.style.opacity = '';
        btnStartAi.style.cursor = '';
        btnStartAi.title = '';
        const curProvider = getSelectedProvider();
        const curModel = getSelectedModel();
        const curEffort = getSelectedEffort();
        const curTargetLang = getTargetLanguage();
        const matching = findMatchingVersion(curProvider, curModel, curEffort, curTargetLang);
        if (matching) {
          if (span) span.textContent = '🔄 同模型重新翻译 (覆盖旧版)';
          else btnStartAi.innerHTML = `${icon('sparkles', 14)} <span>🔄 同模型重新翻译 (覆盖旧版)</span>`;
        } else if (episodeVersions && episodeVersions.length >= 3) {
          if (span) span.textContent = '开始 AI 翻译 (满3版将覆盖最早版本)';
          else btnStartAi.innerHTML = `${icon('sparkles', 14)} <span>开始 AI 翻译 (满3版将覆盖最早版本)</span>`;
        } else {
          if (span) span.textContent = '一键开始全片 AI 翻译';
          else btnStartAi.innerHTML = `${icon('sparkles', 14)} <span>一键开始全片 AI 翻译</span>`;
        }
      }
    }

    // Tracks dropdown
    const tracksSel = $('tracks');
    if (tracksSel) {
      const playerTracks = getTracks();
      if (playerTracks.length) {
        if (!activeTrackId || !playerTracks.some((t) => t.id === activeTrackId)) {
          activeTrackId = playerTracks[0].id;
        }
        tracksSel.innerHTML = playerTracks.map((t) =>
          `<option value="${h(t.id)}" ${t.id === activeTrackId ? 'selected' : ''}>${h(t.label)} (${h(t.lang)})</option>`
        ).join('');
      } else {
        tracksSel.innerHTML = '<option value="">未检测到原生字幕轨道 (播放中刷新)</option>';
      }
    }

    // AI Entry Select dropdown
    const entrySel = $('ai-entry-select');
    if (entrySel) {
      const activeEntries = capturedEntries.filter((e) => e.videoId === activeVideoId && e.epoch === playbackEpoch);
      if (activeEntries.length) {
        if (!selectedEntryId || !activeEntries.some((e) => e.id === selectedEntryId)) {
          const lastVerified = [...activeEntries].reverse().find((e) => e.attribution === 'verified');
          selectedEntryId = lastVerified ? lastVerified.id : activeEntries[activeEntries.length - 1].id;
        }
        entrySel.innerHTML = activeEntries.map((e, idx) => {
          const isSel = e.id === selectedEntryId;
          const attrLabel = e.attribution === 'verified' ? '已验证' : '待确认归属';
          const langLabel = e.lang && e.lang !== 'unknown' ? ` · ${e.lang}` : '';
          return `<option value="${h(e.id)}" ${isSel ? 'selected' : ''}>#${idx + 1} · ${h(e.source || 'fetch')}${langLabel} · ${e.count || 0} 条 · [${attrLabel}]</option>`;
        }).join('');
      } else {
        selectedEntryId = '';
        entrySel.innerHTML = '<option value="">尚未捕获当前集字幕 (请播放或点击上方「抓取」)</option>';
      }
    }

    if ($('ai-api-endpoint') && shadow.activeElement !== $('ai-api-endpoint')) {
      $('ai-api-endpoint').value = getApiEndpoint();
    }
    if ($('ai-api-token') && shadow.activeElement !== $('ai-api-token')) {
      $('ai-api-token').value = getApiToken();
    }

    // Work Mode & Direct API Configuration Fields
    const curWorkMode = getWorkMode();
    if ($('ai-work-mode')) $('ai-work-mode').value = curWorkMode;
    if ($('config-hub-fields')) $('config-hub-fields').hidden = curWorkMode !== 'hub';
    if ($('config-direct-fields')) $('config-direct-fields').hidden = curWorkMode !== 'direct';

    const dirProv = getDirectProvider();
    if ($('direct-provider')) $('direct-provider').value = dirProv;
    if ($('direct-api-key') && shadow.activeElement !== $('direct-api-key')) {
      $('direct-api-key').value = getDirectApiKey();
    }
    if ($('direct-base-url') && shadow.activeElement !== $('direct-base-url')) {
      $('direct-base-url').value = getDirectBaseUrl();
    }
    if ($('direct-model') && shadow.activeElement !== $('direct-model')) {
      $('direct-model').value = getDirectModel();
    }

    if (activeMode === 'local') {
      $('localFileName').textContent = filename || '支持本地拖拽或导入 .srt / .vtt';
      $('localFileName').title = filename || '';
    } else {
      const activeEntries = capturedEntries.filter((e) => e.videoId === activeVideoId && e.epoch === playbackEpoch);
      const curEntry = activeEntries.find((e) => e.id === selectedEntryId);
      if (filename) {
        $('aiFileName').textContent = filename;
      } else if (curEntry) {
        const attrLabel = curEntry.attribution === 'verified' ? '已验证' : '待确认归属';
        const langLabel = curEntry.lang && curEntry.lang !== 'unknown' ? ` ${curEntry.lang}` : '';
        $('aiFileName').textContent = `已选源: #${activeEntries.indexOf(curEntry) + 1} (${curEntry.source || 'fetch'}${langLabel}, ${curEntry.count} 条, ${attrLabel})`;
      } else {
        $('aiFileName').textContent = activeVideoId ? (activeEntries.length ? '请在上方下拉框选择字幕源' : '播放影片或抓取轨道以捕获原生字幕') : '未在播放，请打开 Netflix 播放页';
      }
      $('aiFileName').title = $('aiFileName').textContent;
    }

    // Progress box
    const progBox = $('ai-progress-box');
    if ((activeJobId || isDirectTranslating) && currentJobStatus && currentJobStatus.status !== 'completed' && currentJobStatus.percent < 100) {
      progBox.hidden = false;
      const realPct = currentJobStatus.totalCues > 0
        ? Math.min(99.0, Math.max(0, (currentJobStatus.completedCues / currentJobStatus.totalCues) * 100))
        : (currentJobStatus.percent || 0);
      const estPct = currentJobStatus.estimatedPercent || realPct;
      const visualPct = Math.min(100, Math.max(4, estPct));
      $('ai-progress-bar').style.width = `${visualPct}%`;

      const estNote = (currentJobStatus.inFlightBatches > 0 && estPct > realPct)
        ? ` (估算 ~${estPct.toFixed(1)}%)`
        : '';
      $('ai-progress-text').textContent = `已完成 ${realPct.toFixed(1)}% (${currentJobStatus.completedCues || 0}/${currentJobStatus.totalCues || 0})${estNote}`;

      const elapsedSec = currentJobStatus.elapsedSec ?? Math.floor((currentJobStatus.elapsedMs || 0) / 1000);
      if ($('ai-progress-label')) {
        const batchHint = currentJobStatus.inFlightBatches > 0
          ? `翻译中 (${currentJobStatus.inFlightBatches} 批在途估算) · ${elapsedSec}s`
          : `翻译中 · ${elapsedSec}s`;
        $('ai-progress-label').textContent = batchHint;
      }
    } else {
      progBox.hidden = true;
    }

    // Font Family Select & Custom Input
    const curFont = getFontFamilyChoice();
    $('sel-font-family').value = curFont;
    $('wrap-custom-font').hidden = curFont !== 'custom';
    $('inp-custom-font').value = getCustomFontName();

    // Font Weight
    const curWeight = getFontWeightChoice();
    shadow.querySelectorAll('.weight-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.weight === curWeight);
    });

    // Bilingual Mode state
    const bilingualActive = getBilingualMode();
    const bilingualBadge = $('bilingual-status-badge');
    const bilingualBtn = $('btn-toggle-bilingual');
    if (bilingualBadge) {
      bilingualBadge.textContent = bilingualActive ? '已开启' : '已关闭';
      bilingualBadge.style.color = bilingualActive ? '#22c55e' : 'var(--cue-muted)';
      bilingualBadge.style.background = bilingualActive ? 'rgba(34,197,94,0.15)' : 'rgba(255,255,255,0.08)';
    }
    if (bilingualBtn) {
      bilingualBtn.classList.toggle('active', bilingualActive);
    }

    // Sub-style preset select & segmented buttons
    const curSubStyle = getSubStyle();
    if ($('sel-sub-style')) {
      $('sel-sub-style').value = curSubStyle;
    }
    shadow.querySelectorAll('.sub-style-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.subStyle === curSubStyle);
    });

    // SDH Filter state
    const sdhActive = getFilterSdh();
    const sdhBadge = $('sdh-status-badge');
    const sdhBtn = $('btn-toggle-sdh');
    if (sdhBadge) {
      sdhBadge.textContent = sdhActive ? '已开启' : '已关闭';
      sdhBadge.style.color = sdhActive ? '#22c55e' : 'var(--cue-muted)';
      sdhBadge.style.background = sdhActive ? 'rgba(34,197,94,0.15)' : 'rgba(255,255,255,0.08)';
    }
    if (sdhBtn) {
      sdhBtn.classList.toggle('active', sdhActive);
    }

    // Status Message text
    $('status').textContent = [
      cues.length ? `已加载 ${cues.length} 条字幕 (${activeMode === 'ai' ? 'AI 翻译' : '本地文件'})` : '尚未载入字幕',
      nativeStyle ? '外观：Netflix 原生样式采样' : '外观：默认样式',
      getModelNotice(),
      statusMessage
    ].filter(Boolean).join('\n');
  }

  function render() {
    refreshUI();
    applyCaptionStyle();
  }

  // ===== Draggable Panel Implementation =====
  const panel = $('panel');
  const panelHeader = $('panel-header');
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let panelInitialLeft = 0;
  let panelInitialTop = 0;

  panelHeader.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) return;
    isDragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    const rect = panel.getBoundingClientRect();
    panelInitialLeft = rect.left;
    panelInitialTop = rect.top;
    panel.style.right = 'auto';
    panel.style.left = `${panelInitialLeft}px`;
    panel.style.top = `${panelInitialTop}px`;
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    const newLeft = Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, panelInitialLeft + dx));
    const newTop = Math.max(8, Math.min(window.innerHeight - panel.offsetHeight - 8, panelInitialTop + dy));
    panel.style.left = `${newLeft}px`;
    panel.style.top = `${newTop}px`;
  });

  document.addEventListener('mouseup', () => {
    if (isDragging) {
      isDragging = false;
      const left = parseFloat(panel.style.left);
      const top = parseFloat(panel.style.top);
      if (Number.isFinite(left) && Number.isFinite(top)) {
        setPanelPosition({ left, top });
      }
    }
  });

  restorePanelPosition();

  // ===== Panel Toggle & Close =====
  function closePanel() {
    clearModelNotice();
    opened = false;
    panel.hidden = true;
    $('toggle').classList.remove('active');
  }

  $('toggle').onclick = () => {
    recordActivity();
    if (guideStep && !guideCollapsed) collapseGuide(true);
    opened = !opened;
    panel.hidden = !opened;
    $('toggle').classList.toggle('active', opened);
    if (opened) {
      restorePanelPosition();
      void fetchRemoteModels();
      void fetchEpisodeLibrary(getKey());
    } else {
      clearModelNotice();
    }
  };

  $('close').onclick = closePanel;
  $('btn-master').onclick = () => {
    setCueEnabled(!isCueEnabled());
    recordActivity();
  };

  // Hover UI for auto hide
  for (const el of [$('toggle'), panel, $('guide-chip')]) {
    el.addEventListener('mouseenter', () => { hoveringUI = true; recordActivity(); });
    el.addEventListener('mouseleave', () => { hoveringUI = false; recordActivity(); });
  }

  // ===== Mode Switcher Events (Mutually Exclusive) =====
  $('btn-mode-ai').onclick = () => {
    activeMode = 'ai';
    setActiveTab('ai');
    refreshUI();
    save();
    recordActivity();
    if (getAutoTranslate() && cues.length === 0 && !activeJobId && isCurrentVideoConfirmed()) {
      void evaluateAutoTranslation();
    }
  };

  $('btn-mode-local').onclick = () => {
    activeMode = 'local';
    setActiveTab('local');
    invalidateAutoEvaluation();
    if (isAutoCreatedJob && activeJobId) {
      cancelAiJob(true);
    }
    refreshUI();
    save();
    recordActivity();
  };

  if ($('btn-tab-style')) {
    $('btn-tab-style').onclick = () => {
      setActiveTab('style');
      refreshUI();
      recordActivity();
    };
  }

  // Local File Upload & Drag-and-Drop Handlers
  async function handleLocalSubtitleFile(file) {
    if (!file) return;

    try {
      const content = await file.text();
      const parsed = parseSubtitles(content);
      if (!parsed.length) {
        statusMessage = '解析失败，请检查字幕格式或编码';
        refreshUI();
        return;
      }

      // Invalidate pending auto evaluations and cancel auto AI job if running
      invalidateAutoEvaluation();
      if (isAutoCreatedJob && activeJobId) {
        cancelAiJob(true);
      }
      activeMode = 'local';
      setActiveTab('local');
      source = content;
      filename = file.name;
      cues = parsed;
      offset = 0;
      statusMessage = `已成功导入本地字幕：${file.name} (共 ${parsed.length} 条)`;

      save();
      refreshUI();
      update();
      recordActivity();
    } catch (e) {
      statusMessage = '字幕读取失败';
      refreshUI();
      console.error('[Cue]', e);
    }
  }

  $('open').onclick = () => {
    recordActivity();
    $('file').click();
  };

  const dropZone = $('drop-zone');
  if (dropZone) {
    dropZone.onclick = (e) => {
      if (e.target && e.target.closest('#open')) return;
      recordActivity();
      $('file').click();
    };
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
    });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleLocalSubtitleFile(file);
    });
  }

  $('file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (file) {
      await handleLocalSubtitleFile(file);
    }
    event.target.value = '';
  });

  // Tracks & Captured Entries Controls
  if ($('tracks')) {
    $('tracks').onchange = (e) => {
      activeTrackId = e.target.value;
      recordActivity();
    };
  }
  if ($('btn-refresh-tracks')) {
    $('btn-refresh-tracks').onclick = () => {
      refreshUI();
      recordActivity();
    };
  }
  if ($('btn-capture-track')) {
    $('btn-capture-track').onclick = async () => {
      recordActivity();
      await captureSelected();
    };
  }
  if ($('ai-entry-select')) {
    $('ai-entry-select').onchange = (e) => {
      selectedEntryId = e.target.value;
      refreshUI();
      recordActivity();
    };
  }
  if ($('btn-dl-source')) {
    $('btn-dl-source').onclick = () => {
      downloadSourceFile();
      recordActivity();
    };
  }

  // Episode Library Version Actions
  if ($('btn-dl-library-version')) {
    $('btn-dl-library-version').onclick = () => {
      recordActivity();
      const sel = $('ai-library-select');
      const idx = sel ? parseInt(sel.value, 10) : 0;
      const ver = episodeVersions[idx];
      if (ver) {
        applyLibraryVersion(ver);
        downloadVtt(ver);
      }
    };
  }

  if ($('btn-apply-library-version')) {
    $('btn-apply-library-version').onclick = () => {
      recordActivity();
      const sel = $('ai-library-select');
      const idx = sel ? parseInt(sel.value, 10) : 0;
      const ver = episodeVersions[idx];
      if (ver) {
        applyLibraryVersion(ver);
        statusMessage = `已从本地库载入版本：${ver.displayModel || ver.model}`;
        refreshUI();
      }
    };
  }

  if ($('ai-library-select')) {
    $('ai-library-select').onchange = () => {
      recordActivity();
      refreshUI();
    };
  }

  // Re-check Episode Button
  if ($('btn-recheck-ep')) {
    $('btn-recheck-ep').onclick = () => {
      recordActivity();
      syncPlaybackContext(true);
    };
  }

  // AI Mode Start Button
  $('btn-start-ai').onclick = () => {
    recordActivity();
    if (!activeVideoId || !isCurrentVideoConfirmed()) {
      statusMessage = currentIdentity?.reason || '未识别到当前播放剧集或存在冲突，请在 Netflix 播放页使用。';
      refreshUI();
      return;
    }
    void startAiTranslation();
  };

  if ($('ai-provider')) {
    $('ai-provider').onchange = (e) => {
      setSelectedProvider(e.target.value);
      renderModelOptions();
      refreshUI();
      recordActivity();
    };
  }
  if ($('ai-model')) {
    $('ai-model').onchange = (e) => {
      clearModelNotice();
      setSelectedModel(e.target.value);
      renderEffortOptions();
      refreshUI();
      recordActivity();
    };
  }
  if ($('ai-effort')) {
    $('ai-effort').onchange = (e) => {
      setSelectedEffort(e.target.value);
      refreshUI();
      recordActivity();
    };
  }
  if ($('ai-target-lang')) {
    $('ai-target-lang').onchange = (e) => {
      setTargetLanguage(e.target.value);
      refreshUI();
      recordActivity();
    };
  }

  if ($('ai-api-endpoint')) {
    $('ai-api-endpoint').onchange = (e) => {
      setApiEndpoint(e.target.value);
      recordActivity();
    };
  }
  if ($('ai-api-token')) {
    $('ai-api-token').onchange = (e) => {
      setApiToken(e.target.value);
      recordActivity();
    };
  }
  if ($('btn-cancel-ai')) {
    $('btn-cancel-ai').onclick = () => {
      autoPausedForCurrentSession = true;
      invalidateAutoEvaluation();
      cancelAiJob();
      statusMessage = '任务已手动取消，本集暂停自动翻译';
      refreshUI();
      recordActivity();
    };
  }

  // Auto Translate Switch
  if ($('chk-auto-translate')) {
    $('chk-auto-translate').onchange = (e) => {
      toggleAutoTranslate(Boolean(e.target.checked));
      recordActivity();
    };
  }

  // Auto Pause Until Ready Switch
  if ($('chk-auto-pause-ready')) {
    $('chk-auto-pause-ready').onchange = (e) => {
      setAutoPauseUntilReady(Boolean(e.target.checked));
      refreshUI();
      recordActivity();
    };
  }

  // Work Mode & Direct Mode Configuration
  if ($('ai-work-mode')) {
    $('ai-work-mode').onchange = (e) => {
      setWorkMode(e.target.value);
      refreshUI();
      recordActivity();
    };
  }
  if ($('direct-provider')) {
    $('direct-provider').onchange = (e) => {
      const prov = e.target.value;
      setDirectProvider(prov);
      if (prov === 'deepseek') {
        setDirectBaseUrl('https://api.deepseek.com/v1');
        setDirectModel('deepseek-chat');
      } else if (prov === 'openai') {
        setDirectBaseUrl('https://api.openai.com/v1');
        setDirectModel('gpt-4o-mini');
      }
      refreshUI();
      recordActivity();
    };
  }
  if ($('direct-api-key')) {
    $('direct-api-key').oninput = (e) => {
      setDirectApiKey(e.target.value.trim());
      recordActivity();
    };
  }
  if ($('direct-base-url')) {
    $('direct-base-url').onchange = (e) => {
      setDirectBaseUrl(e.target.value.trim());
      recordActivity();
    };
  }
  if ($('direct-model')) {
    $('direct-model').onchange = (e) => {
      setDirectModel(e.target.value.trim());
      recordActivity();
    };
  }

  // Timing Offset (in Style Menu)
  if ($('minus5')) $('minus5').onclick = () => adjustOffset(-0.5);
  if ($('minus1')) $('minus1').onclick = () => adjustOffset(-0.1);
  if ($('plus1')) $('plus1').onclick = () => adjustOffset(0.1);
  if ($('plus5')) $('plus5').onclick = () => adjustOffset(0.5);
  if ($('btn-offset-reset')) {
    $('btn-offset-reset').onclick = () => {
      offset = 0;
      save();
      refreshUI();
      update();
      recordActivity();
    };
  }

  // Font Scale
  $('small').onclick = () => adjustFont(-0.05);
  $('big').onclick = () => adjustFont(0.05);

  // Font Family & Weight
  $('sel-font-family').onchange = (e) => {
    setFontFamilyChoice(e.target.value);
    refreshUI();
    applyCaptionStyle();
    recordActivity();
  };
  $('inp-custom-font').oninput = (e) => {
    setCustomFontName(e.target.value);
    applyCaptionStyle();
    recordActivity();
  };
  shadow.querySelectorAll('.weight-btn').forEach((btn) => {
    btn.onclick = () => {
      setFontWeightChoice(btn.dataset.weight);
      refreshUI();
      applyCaptionStyle();
      recordActivity();
    };
  });

  // Bottom Adjustment
  $('btn-bottom-down').onclick = () => adjustBottom(-2);
  $('btn-bottom-reset').onclick = () => {
    setBottomOffsetPercent(0);
    refreshUI();
    applyCaptionStyle();
    recordActivity();
  };
  $('btn-bottom-up').onclick = () => adjustBottom(2);

  // Bilingual Toggle
  const btnBilingual = $('btn-toggle-bilingual');
  if (btnBilingual) {
    btnBilingual.onclick = () => {
      const next = !getBilingualMode();
      setBilingualMode(next);
      lastText = null;
      render();
      update();
      recordActivity();
    };
  }

  // Subtitle Style Preset
  if ($('sel-sub-style')) {
    $('sel-sub-style').onchange = (e) => {
      setSubStyle(e.target.value);
      lastText = null;
      render();
      update();
      recordActivity();
    };
  }
  shadow.querySelectorAll('.sub-style-btn').forEach((btn) => {
    btn.onclick = () => {
      const s = btn.dataset.subStyle;
      if (s) {
        setSubStyle(s);
        lastText = null;
        render();
        update();
        recordActivity();
      }
    };
  });

  // SDH Toggle
  $('btn-toggle-sdh').onclick = () => {
    const next = !getFilterSdh();
    setFilterSdh(next);
    lastText = null;
    render();
    update();
    recordActivity();
  };

  // Style Actions
  $('sample').onclick = () => {
    sampleNativeStyle();
    recordActivity();
  };

  $('defaultStyle').onclick = () => {
    restoreDefaultStyle();
    recordActivity();
  };

  // Reset & Clear
  $('reset').onclick = () => {
    offset = 0;
    save();
    refreshUI();
    update();
    recordActivity();
  };

  $('btn-download').onclick = () => {
    downloadVtt();
    recordActivity();
  };

  $('clear').onclick = () => {
    cancelAiJob();
    source = '';
    filename = '';
    cues = [];
    offset = 0;
    statusMessage = '';
    caption.textContent = '';
    lastText = '';
    save();
    refreshUI();
    recordActivity();
  };

  // ===== Startup & Loops =====
  loadNativeStyle();
  migrateLegacyModelSettings();
  renderProviderOptions();
  initDetailsPersistence();
  restorePanelPosition();
  void fetchRemoteModels();
  void fetchEpisodeLibrary(getKey());

  setInterval(update, 100);
  setInterval(updateControls, 150);

  refreshUI();
  update();
  updateControls();

  // 只在从未配置过时自动弹出；已有 Token 或直连 Key 的老用户直接记为已完成
  initGuide();
  if (!isOnboarded()) {
    if (getApiToken() || getDirectApiKey()) markOnboarded();
    else openGuide(true);
  }

  // Expose test inspection hooks for real headless test verification
  if (typeof window !== 'undefined') {
    window.__cueTestContext = {
      VERSION,
      getId: () => ID,
      getActiveVideoId: () => activeVideoId,
      getPlaybackEpoch: () => playbackEpoch,
      getCapturedEntries: () => capturedEntries,
      getSelectedEntryId: () => selectedEntryId,
      setSelectedEntryId: (id) => { selectedEntryId = id; },
      getCurrentIdentity: () => currentIdentity,
      getCues: () => cues,
      setCues: (c) => { cues = c; },
      getEpisodeVersions: () => episodeVersions,
      detectVideoIdentity,
      detectCurrentVideoId,
      isCurrentVideoConfirmed,
      syncPlaybackContext,
      storeCapturedEntry,
      applyTranslatedCues,
      fetchEpisodeLibrary,
      cancelAiJob,
      captureSelected,
      extractEpisodeMeta,
      getNetflixShowMetadata,
      save,
      restore,
      // Stage 11 additions
      isCueEnabled,
      setCueEnabled,
      getAutoTranslate,
      setAutoTranslate,
      toggleAutoTranslate,
      evaluateAutoTranslation,
      invalidateAutoEvaluation,
      isAutoEvaluationValid,
      getAutoEvaluationToken: () => autoEvaluationToken,
      getAutoEvaluationState: () => autoEvaluationState,
      isAutoCreatedJob: () => isAutoCreatedJob,
      getOffset: () => offset,
      adjustOffset,
      getActiveTab: () => activeTab,
      setActiveTab: (t) => { activeTab = t; refreshUI(); },
      findBestCachedChineseVersion,
      normalizeBcp47,
      isChineseLang,
      isZhHans,
      isZhHant,
      isJapaneseLang,
      isEnglishLang,
      isTrackNone,
      isTrackForced,
      isTrackSdh,
      getAudioTracks,
      getOriginalAudioLanguage,
      selectAutoSourceTrack,
      // Stage 14 additions
      getFontScale,
      setFontScale,
      getFontScaleValue: () => fontScale,
      adjustFont,
      getPanelPosition,
      setPanelPosition,
      restorePanelPosition,
      initDetailsPersistence,
      restoreDefaultStyle,
      getNativeStyle: () => nativeStyle,
      getFontFamilyChoice,
      setFontFamilyChoice,
      getCustomFontName,
      setCustomFontName,
      getFontWeightChoice,
      setFontWeightChoice,
      getBottomOffsetPercent,
      setBottomOffsetPercent,
      getSubStyle,
      setSubStyle,
      getFilterSdh,
      setFilterSdh,
      getBilingualMode,
      setBilingualMode,
      // Stage 15 additions
      getAutoPauseUntilReady,
      setAutoPauseUntilReady,
      getWorkMode,
      setWorkMode,
      getDirectProvider,
      setDirectProvider,
      getDirectApiKey,
      setDirectApiKey,
      getDirectBaseUrl,
      setDirectBaseUrl,
      getDirectModel,
      setDirectModel,
      directApiTranslateBatch,
      runDirectTranslation,
      triggerAutoPauseBuffer,
      dismissAutoPauseBuffer,
      isAutoPauseBufferActive: () => autoPauseBufferActive,
      isWaitingFirstMicroBatch: () => isWaitingFirstMicroBatch
    };
  }

  console.log(`[Cue] Unified Subtitle Translator v${VERSION} loaded`);
})();
