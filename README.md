# Cue Native Translator

> 🍿 **Cue** 是一款专为 Netflix 打造的原生体验 AI 双语字幕与全集异步翻译系统。基于纯 Python 标准库轻量异步后端与单层 Shadow DOM 渲染，支持整集提交、首批快速出字、双语字幕预设、听力辅助 (SDH) 清洗、智能切集隔离与本地 SQLite 持久化缓存。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-v0.5.1-brightgreen.svg)](userscript/Cue_Native_Translator_v0.2.user.js)
[![Python](https://img.shields.io/badge/Python-3.9+-blue.svg)](server.py)
[![Platform](https://img.shields.io/badge/Platform-Netflix-red.svg)](https://www.netflix.com)

---

## 🚀 快速开始

### 推荐方式：在自己电脑上用 Claude Code / Codex / agy（不需要 API Key）

只要你已经在自己电脑上登录了以下任意一个 AI CLI 工具，就可以直接拿来翻译 Netflix 字幕，无需额外申请或填写 API Key：

1. **安装并登录任意一个命令行工具**：
   - [Claude Code](https://docs.anthropic.com/en/docs/claude-code)（`claude`）
   - [OpenAI Codex CLI](https://github.com/openai/codex)（`codex`）
   - Antigravity CLI（`agy`）
2. **下载代码并启动本机后端**（需要 Python 3.9+，无需 `pip install` 任何第三方依赖）：
   ```bash
   git clone https://github.com/datiewang/cue-translation-api.git
   cd cue-translation-api
   python3 server.py
   ```
   服务默认监听 `http://127.0.0.1:18092`。
3. **安装浏览器油猴脚本**：
   - 安装浏览器脚本管理器：Chrome 可装 [Tampermonkey](https://www.tampermonkey.net/)，macOS Safari 可装 [Userscripts](https://itunes.apple.com/app/userscripts/id1463298887)；
   - 安装仓库中的 [userscript/Cue_Native_Translator_v0.2.user.js](userscript/Cue_Native_Translator_v0.2.user.js)。
4. **连接本机服务（Token 留空）**：
   - 打开 Netflix 任意影片播放页，点击右上角悬浮的 **Cue** 图标展开面板；
   - 服务地址默认即为 `http://127.0.0.1:18092/cue-api/v1`（也可手动确认），**访问令牌（Token）留空**；
   - 在模型列表中选择你已登录的服务商，开启自动翻译或点击开始翻译即可。

> 说明：本机回环（`127.0.0.1` / `localhost`）访问免 Token，但仍受来源校验（`Origin` / `Host` / `X-Requested-With` / `Content-Type`）保护，阻止其他网页向本机接口提交任务。

---

### 系统与浏览器验证情况

- **已实际验证**：
  - 操作系统：Linux（SteamOS / Arch 系，Python 3.9+ / 3.14）
  - 浏览器：Chrome / Chromium、macOS Safari（搭配 Userscripts 扩展）
- **尚未实测**：
  - 操作系统：macOS 本机后端、Windows（纯 Python 标准库理论上可运行，但未在 Windows 上做过端到端验证）
  - 浏览器：Firefox、Edge（标准油猴脚本理论上兼容，但未做过实测）

---

### 进阶方式：远程自建后端（NAS / 服务器 + HTTPS 反代）

如果你希望在一台服务器上运行后端，再从多台设备连接：

#### 1. 配置环境变量
参考 `.env.example`，按需配置：
- `CUE_ALLOWED_ORIGINS`：允许跨域与 `Host` 校验的额外域名（逗号分隔，例如 `https://cue.example.com`）。
- `LOCAL_LLM_URL`（可选）：本地 OpenAI 兼容推理服务地址（如 `http://127.0.0.1:8080/v1`）；未配置时该服务商自动显示为不可用。
- `CUE_API_TOKEN`（可选）：固定访问令牌；不设时首次启动会在 `data/api_token.txt` 自动生成 32 位随机 Token。

#### 2. 配置 systemd 后台常驻（Linux 可选）
```bash
mkdir -p ~/.config/systemd/user/
cp cue-translation-api.service.example ~/.config/systemd/user/cue-translation-api.service
systemctl --user daemon-reload
systemctl --user enable --now cue-translation-api.service
```

#### 3. 配置反向代理与 HTTPS（Caddy 示例）
远程访问 Netflix 页面要求 API 走 HTTPS：
```caddyfile
handle /cue-api/* {
    reverse_proxy 127.0.0.1:18092 {
        header_up X-Forwarded-Proto https
        header_up X-Forwarded-For {http.request.header.Cf-Connecting-Ip}
        flush_interval -1
    }
}
```
然后在脚本面板中填入你的 HTTPS 网关地址和 `data/api_token.txt` 中的 Token 即可。

---

## 📸 界面预览

| AI 智能字幕主页 | 运行与进度反馈 | 样式与外观定制 |
| :---: | :---: | :---: |
| ![AI主页](screenshots/shot_ai_default.png) | ![运行进度](screenshots/shot_ai_running.png) | ![样式菜单](screenshots/shot_style_mode.png) |

| 缓存秒级命中 | 本地字幕导入 | 窄视口自适应 |
| :---: | :---: | :---: |
| ![缓存命中](screenshots/shot_ai_cache_hit.png) | ![本地字幕](screenshots/shot_local_mode.png) | ![窄屏适配](screenshots/shot_narrow_screen.png) |

---

## ✨ 核心特性

- ⚡️ **整集一次性并发翻译**：油猴脚本一次性提交整集全量字幕，后端自动分批调度并发翻译；首批译文快速出字，支持在途进度估算与边看边流式上屏。
- 🎬 **电影级双语字幕**：主译文 + 原文小字组合，内置三种副字幕预设（暖金撞色（默认）/ 经典银灰 / 磨砂胶囊）。
- 🎨 **外观偏好全局持久化**：支持字号缩放（`50% ~ 200%`）、字体族、4 档字重（400~700）与字幕垂直位置调节。
- 🧹 **听力辅助 (SDH) 清洗**：自动移除音效说明（如 `（プロペラの音）`、`[GUNSHOT]`）与说话人标签。
- 💾 **SQLite 双重哈希持久化缓存**：采用 SQLite WAL 模式，支持整批哈希 + 单句哈希缓存，二次播放直接命中缓存。
- 🎯 **切集生命周期隔离与智能选源**：监听 Netflix 切集事件，已有中文时静默免翻，切集时自动取消旧任务；自动翻译按「有效缓存 > 原声语言 > 日语 > 英语」优先级选择源字幕轨。
- 📦 **纯 Python 标准库零依赖**：后端仅依赖 Python 3 标准库（`sqlite3`、`http.server`、`subprocess` 等）。
- 🛡️ **本机接口安全防护**：校验 `Host`（防 DNS 重绑定）、`Origin` 白名单、`X-Requested-With: CueNativeTranslator`（或有效 Token）以及 `POST` 请求的 `Content-Type: application/json`；调用 CLI 时采用最小权限参数（Claude Code 禁用内置工具 `--tools ""`、Codex 使用只读沙箱 `-s read-only`、agy 使用 `--sandbox --disable-slash-commands`）。

---

## 📡 API 接口参考

服务端同时支持 `/cue-api/v1/*` 与 `/v1/*` 路径访问：

| 端点 | 请求方法 | 鉴权要求 | 说明 |
| :--- | :---: | :---: | :--- |
| `/v1/health` | `GET` | 免密 | 服务健康检查 |
| `/v1/models` | `GET` | 本机免密 / 远程 Token | 获取当前可用 AI 模型列表及通道就绪状态 |
| `/v1/jobs` | `POST` | 本机免密 / 远程 Token | 提交整集字幕翻译任务（异步批次队列） |
| `/v1/jobs/<jobId>` | `GET` | 本机免密 / 远程 Token | 轮询任务进度与已完成分批译文 |
| `/v1/jobs/<jobId>/cancel` | `POST` | 本机免密 / 远程 Token | 取消正在执行的任务并终结子进程 |
| `/v1/jobs/<jobId>` | `DELETE` | 本机免密 / 远程 Token | 取消正在执行的任务并终结子进程 |
| `/v1/library?videoId=<id>` | `GET` | 本机免密 / 远程 Token | 获取当前剧集历史翻译版本库 |
| `/v1/translate-batch` | `POST` | 本机免密 / 远程 Token | 单批次同步翻译接口 |

**请求安全要求**：
- 远程请求鉴权（满足其一）：`X-Cue-Token: <token>`、`Authorization: Bearer <token>` 或 `?token=<token>`
- `POST` / `DELETE` 必须携带 `X-Requested-With: CueNativeTranslator` 或有效 Token
- `POST` 请求的 `Content-Type` 必须为 `application/json`
- 带 `Origin` 时须在允许名单内（`https://www.netflix.com`、浏览器扩展、本机回环或 `CUE_ALLOWED_ORIGINS`）

---

## 🛠️ 项目结构

```text
cue-translation-api/
├── userscript/
│   └── Cue_Native_Translator_v0.2.user.js   # 油猴脚本前端源码 (v0.5.1)
├── server.py                               # 核心后端服务 (纯 Python 标准库)
├── test_server.py                          # 自动化测试套件
├── tests/                                  # 专项回归测试
├── screenshots/                            # 界面渲染快照
├── cue-translation-api.service.example     # systemd 服务模板
├── .env.example                            # 环境变量配置模板
├── AGENTS.md                               # 仓库协作与推送规范
├── LICENSE                                 # MIT 开源协议
└── README.md                               # 项目使用文档
```

---

## 🧪 自动化测试

```bash
python3 test_server.py
```

---

## 📄 开源协议

本项目采用 [MIT 许可证](LICENSE) 开源。欢迎提 Issue 与 PR！
