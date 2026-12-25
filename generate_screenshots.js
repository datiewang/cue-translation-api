const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

function resolveChromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const playwrightRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(playwrightRoot)) {
    const dirs = fs.readdirSync(playwrightRoot).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const dir of dirs) {
      const candidate = path.join(playwrightRoot, dir, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'chromium';
}

const CHROME = resolveChromePath();
const USERSCRIPT_PATH = path.join(__dirname, 'userscript', 'Cue_Native_Translator_v0.2.user.js');
const OUT_DIR = path.join(__dirname, 'screenshots');

const states = [
  {
    name: 'shot_ai_default',
    title: 'AI 翻译默认视图（剧集卡片、自动翻译就绪、低频配置折叠）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      // Open panel
      $('toggle').click();

      // Show episode banner
      $('ai-ep-title').textContent = '怪兽8号 第1季 第1集';
      $('ai-ep-sub').textContent = 'ID: 81767635 · 24m · 1080p';

      // Auto translate state
      $('chk-auto-translate').checked = true;
      $('auto-translate-badge').textContent = '已开启';
      $('auto-translate-badge').className = 'cue-pill-badge active';
      $('ai-auto-status-desc').textContent = '就绪 · 换集或播放时自动优先匹配中文缓存';

      // Ensure details are closed
      $('ai-model-details').open = false;
      $('ai-source-details').open = false;
      $('ai-config-details').open = false;

      // Status
      $('status').textContent = '准备就绪 · 点击开始或自动翻译';
      $('aiFileName').textContent = '尚未开始翻译';
    `
  },
  {
    name: 'shot_ai_running',
    title: 'AI 翻译执行中（条纹动态进度条、在途并发批次、取消按钮）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      // Episode banner
      $('ai-ep-title').textContent = '怪兽8号 第1季 第1集';
      $('ai-ep-sub').textContent = 'ID: 81767635 · 24m · 1080p';

      // Auto translate state
      $('chk-auto-translate').checked = true;
      $('auto-translate-badge').textContent = '翻译中';
      $('auto-translate-badge').className = 'cue-pill-badge active';
      $('ai-auto-status-desc').textContent = '进行中 · 正在进行多批次异步并发翻译';

      // Progress bar
      $('ai-progress-box').hidden = false;
      $('ai-progress-bar').style.width = '64%';
      $('ai-progress-text').textContent = '64%';
      $('ai-progress-label').textContent = '正在并发翻译 (2/3 批已完成 · 1 批在途估算中 · 已耗时 12s)...';

      // Action buttons
      $('btn-start-ai').hidden = true;
      $('btn-cancel-ai').hidden = false;

      // Status
      $('status').textContent = '正在并发翻译中... (已完成 115/180 条)';
      $('aiFileName').textContent = '正在流式接收双语字幕 (已渲染 115 条)...';
    `
  },
  {
    name: 'shot_ai_cache_hit',
    title: 'AI 翻译缓存命中（版本库就绪、直接载入、双语字幕生效）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      // Episode banner
      $('ai-ep-title').textContent = '怪兽8号 第1季 第1集';
      $('ai-ep-sub').textContent = 'ID: 81767635 · 24m · 1080p';

      // Auto translate state
      $('chk-auto-translate').checked = true;
      $('auto-translate-badge').textContent = '已命中';
      $('auto-translate-badge').className = 'cue-pill-badge active';
      $('ai-auto-status-desc').textContent = '命中已缓存版本 · 自动加载并应用双语字幕';

      // Library box
      $('ai-library-box').hidden = false;
      $('ai-library-title').textContent = '📚 检测到本集历史版本 (2/3)';
      $('ai-library-select').innerHTML = '<option value="v2">v2 · Gemini 3.8 Flash (1,767条 · 刚刚)</option><option value="v1">v1 · Claude Sonnet 3.5 (1,767条 · 昨天)</option>';
      $('ai-library-select').value = 'v2';

      // Status
      $('status').textContent = '已自动载入双语字幕 (1,767 条 · 缓存命中 12.8ms)';
      $('aiFileName').textContent = '怪兽8号_S01E01_双语.vtt (1,767 条)';

      // Preview subtitle on mock screen
      const cap = $('caption');
      cap.innerHTML = '<div>（日野）怪獣８号の反応が消失しました！</div><div style="font-size:0.85em;opacity:0.85;margin-top:4px;">（日野）怪兽8号的反应消失了！</div>';
      cap.style.opacity = '1';
    `
  },
  {
    name: 'shot_ai_failed',
    title: 'AI 翻译失败与错误状态（清晰错误描述与重试入口）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      // Episode banner
      $('ai-ep-title').textContent = '怪兽8号 第1季 第1集';
      $('ai-ep-sub').textContent = 'ID: 81767635 · 24m · 1080p';

      // Auto translate state
      $('chk-auto-translate').checked = true;
      $('auto-translate-badge').textContent = '需处理';
      $('auto-translate-badge').className = 'cue-pill-badge danger';
      $('ai-auto-status-desc').textContent = '未捕获到原生字幕轨道，请在播放器控制条中开启任意语言字幕后重试';
      $('ai-auto-status-desc').style.color = '#f87171';

      // Button
      $('btn-start-ai').hidden = false;
      $('btn-start-ai').innerHTML = '<span>重试翻译</span>';

      // Status
      const statusEl = $('status');
      statusEl.textContent = '错误: 401 Unauthorized - API Token 无效或服务未响应';
      statusEl.style.color = '#ef4444';
      statusEl.style.background = 'rgba(239, 68, 68, 0.12)';
      statusEl.style.padding = '6px 8px';
      statusEl.style.borderRadius = '6px';
    `
  },
  {
    name: 'shot_local_mode',
    title: '本地字幕导入模式（支持拖拽区域、编码识别与文件概览）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      // Switch to Local Tab
      $('btn-mode-local').click();

      // Dropzone state
      $('localFileName').textContent = 'Kaiju_No8_S01E01_CHS.srt (1,420 条字幕)';
      $('status').textContent = '本地字幕加载成功 (1,420 条 · UTF-8 编码)';
    `
  },
  {
    name: 'shot_style_mode',
    title: '样式控制模式（时间同步、字幕显示、外观样式三模块规整）',
    viewport: '1280,800',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      // Switch to Style Tab
      $('btn-tab-style').click();

      $('status').textContent = '已应用双语样式 · 偏移 +0.50s';

      // Preview subtitle on screen
      const cap = $('caption');
      cap.innerHTML = '<div>（亜白ミナ）全隊員、射撃準備！</div><div style="font-size:0.85em;opacity:0.85;margin-top:4px;">（亚白米娜）全体队员，射击准备！</div>';
      cap.style.opacity = '1';
    `
  },
  {
    name: 'shot_narrow_screen',
    title: '窄屏自适应布局（375px 移动端/窄视口不截断、元素规整）',
    viewport: '375,720',
    setup: `
      const host = document.getElementById('nf-subtitles-v3');
      const shadow = host.shadowRoot;
      const $ = (id) => shadow.getElementById(id);

      $('toggle').click();

      const panel = $('panel');
      panel.style.top = '60px';
      panel.style.right = '8px';
      panel.style.width = '359px';
      panel.style.maxWidth = 'calc(100vw - 16px)';

      // Episode banner
      $('ai-ep-title').textContent = '怪兽8号 第1季 第1集';
      $('ai-ep-sub').textContent = 'ID: 81767635 · 24m';

      $('chk-auto-translate').checked = true;
      $('auto-translate-badge').textContent = '已开启';
      $('auto-translate-badge').className = 'cue-pill-badge active';
      $('ai-auto-status-desc').textContent = '就绪 · 换集或播放时自动优先匹配中文缓存';

      $('status').textContent = '准备就绪 · 窄屏适配无溢出';
    `
  }
];

function generateHtml(state) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${state.title}</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      background: #0f1012 radial-gradient(circle at 50% 30%, #1a1c23 0%, #0c0d0f 100%);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      overflow: hidden;
      color: #fff;
    }
    .mock-netflix-player {
      position: fixed;
      inset: 0;
      pointer-events: none;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 30px 40px;
      box-sizing: border-box;
    }
    .player-header {
      display: flex;
      align-items: center;
      gap: 16px;
      opacity: 0.7;
    }
    .netflix-logo {
      font-weight: 900;
      font-size: 20px;
      color: #e50914;
      letter-spacing: 1px;
    }
    .player-title {
      font-size: 15px;
      font-weight: 500;
      color: #e5e7eb;
    }
    .player-footer {
      display: flex;
      flex-direction: column;
      gap: 12px;
      opacity: 0.7;
      max-width: 700px;
    }
    .progress-bar-mock {
      height: 4px;
      background: rgba(255,255,255,0.2);
      border-radius: 2px;
      overflow: hidden;
    }
    .progress-fill-mock {
      width: 35%;
      height: 100%;
      background: #e50914;
    }
    .time-mock {
      font-size: 12px;
      color: #9ca3af;
    }
  </style>
</head>
<body>
  <div class="mock-netflix-player">
    <div class="player-header">
      <div class="netflix-logo">NETFLIX</div>
      <div class="player-title">怪兽8号 S1:E1 「怪兽变成的那一天」</div>
    </div>
    <div class="player-footer">
      <div class="progress-bar-mock"><div class="progress-fill-mock"></div></div>
      <div class="time-mock">08:24 / 24:12 · 1080p · Dolby Vision</div>
    </div>
  </div>

  <script src="${USERSCRIPT_PATH}"></script>
  <script>
    try {
      ${state.setup}
    } catch (e) {
      console.error("Setup error:", e);
    }
  </script>
</body>
</html>`;
}

async function run() {
  for (const s of states) {
    const htmlPath = path.join('/tmp', `${s.name}.html`);
    const pngPath = path.join(OUT_DIR, `${s.name}.png`);
    fs.writeFileSync(htmlPath, generateHtml(s), 'utf8');

    const cmd = `${CHROME} --headless --disable-gpu --screenshot="${pngPath}" --window-size=${s.viewport} "file://${htmlPath}"`;
    console.log(`Rendering ${s.name} (${s.viewport})...`);
    execSync(cmd, { stdio: 'inherit' });

    if (fs.existsSync(pngPath)) {
      const stats = fs.statSync(pngPath);
      console.log(`✓ Generated ${pngPath} (${stats.size} bytes)`);
    } else {
      console.error(`✗ Failed to generate ${pngPath}`);
    }
  }
}

run();
