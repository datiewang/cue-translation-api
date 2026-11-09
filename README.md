# Cue Native Translator

> 🍿 **Cue** 是一款专为 Netflix 打造的原生体验 AI 双语字幕与全集异步翻译系统。基于轻量异步后端与单层 Shadow DOM 渲染，支持整集提交、首批秒级出字、双语字幕预设、听力辅助 (SDH) 清洗、智能切集隔离与 100% 本地 SQLite 持久化缓存。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/Version-v0.3.8-brightgreen.svg)](userscript/Cue_Native_Translator_v0.2.user.js)
[![Python](https://img.shields.io/badge/Python-3.9+-blue.svg)](server.py)
[![Platform](https://img.shields.io/badge/Platform-Netflix-red.svg)](https://www.netflix.com)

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

- ⚡️ **整集一次性并发翻译**：告别旧版逐句翻译的卡顿与断流。油猴脚本一次性提交整集全量字幕（如 1,800+ 条 cues），后端自动分批调度并发翻译；首批 30 条译文秒级极速出字，支持在途进度估算与边看边流式上屏。
- 🎬 **电影级双语字幕**：主译文 + 原文小字组合，内置三种精美副字幕预设（**经典银灰** · 柔和电影感 / **暖金撞色** · 经典黄白双语 / **磨砂胶囊** · 沉浸学习底衬）。
- 🎨 **外观偏好全局持久化**：支持字号百分比缩放（`50% ~ 200%`）、字体族（苹方、宋体、楷体、圆体、等宽、思源黑体及自定义字体）、4 档字重调节（400~700）与字幕垂直位置调节。设置自动全局记忆，切集/刷新不再丢失。
- 🧹 **听力辅助 (SDH) 智能清洗**：自动净化字幕中的音效说明（如 `（プロペラの音）`、`[GUNSHOT]`）、背景杂音与说话人标签，还原纯粹影视对白。
- 💾 **SQLite 双重哈希持久化缓存**：采用 SQLite WAL 模式，实行「整批哈希 + 单句哈希」双重缓存。同一影片二次播放、断网刷新或他人观看相同内容时，**100% 毫秒级命中缓存，0 重复 Token 消耗**。
- 🎯 **切集生命周期隔离与自动决策**：精准监听 Netflix 播放器切集事件；已有中文时自动静默免翻，无中文且无缓存时智能选择音轨（日语优先、英语次选），切集时自动清理旧任务，杜绝网络竞态与串台。
- 📦 **纯 Python 标准库零依赖**：后端服务仅依赖 Python 3 标准库（内置 `sqlite3`, `http.server`, `subprocess` 等），无须安装任何第三方 pip 轮子，极速启动、内存占用低（~70MB）。
- 🛡️ **安全跨域 (CORS) 与轻量 Token 鉴权**：打通 Netflix 页面与外部接口的 CORS 限制，支持 Safari `@grant none` 原生 `fetch()` 直连，配合 API Token 严防公网盗刷。

---

## 🚀 快速开始

### 方式 A：普通观众（仅使用前端脚本）

如果你只需要在浏览器中使用该功能（连接他人或自建的 API 网关）：

1. **安装浏览器脚本管理器**：
   - **Chrome / Edge / Firefox**：安装 [Tampermonkey (油猴)](https://www.tampermonkey.net/)
   - **Mac Safari**：从 Mac App Store 安装 [Userscripts](https://itunes.apple.com/app/userscripts/id1463298887) 扩展
2. **安装 Cue 油猴脚本**：
   - 下载并安装 [userscript/Cue_Native_Translator_v0.2.user.js](userscript/Cue_Native_Translator_v0.2.user.js)。
3. **配置连接**：
   - 打开 Netflix 任意影片播放页面，点击右上方悬浮的 **Cue 图标** 展开面板；
   - 展开 **「API 服务连接与凭证」**，填入你的 API 网关地址及 Token，点击保存；
4. **开始观影**：
   - 开启「全自动翻译」，或点击「开始智能翻译」，系统将自动抓取字幕并呈现双语字幕。

---

### 方式 B：自建私有后端（Self-Host）

如果你希望在自己的 Linux 服务器、NAS、VPS 或个人电脑上自建翻译服务：

#### 1. 准备环境
- Python 3.9 或更高版本（无需安装任何 pip 依赖）；
- 配置大模型 CLI 工具（例如支持 Google Gemini / Claude 的 `agy` CLI，或 OpenAI Codex 工具）。

#### 2. 下载并运行服务
```bash
git clone https://github.com/datiewang/cue-translation-api.git
cd cue-translation-api

# 直接运行（默认监听 127.0.0.1:18092）
python3 server.py
```
> 首次启动时，程序会在 `data/api_token.txt` 自动生成一个 32 位安全随机 API Token。

#### 3. 配置 systemd 后台常驻（可选）
将示例服务单元复制到 systemd 用户目录：
```bash
mkdir -p ~/.config/systemd/user/
cp cue-translation-api.service.example ~/.config/systemd/user/cue-translation-api.service
systemctl --user daemon-reload
systemctl --user enable --now cue-translation-api.service
```

#### 4. 配置反向代理与 HTTPS（Caddy 示例）
Netflix 页面要求所有 API 请求走 HTTPS。使用 Caddy 或 Cloudflare Tunnel 代理示例：
```caddyfile
handle /cue-api/* {
    reverse_proxy 127.0.0.1:18092 {
        header_up X-Forwarded-Proto https
        header_up X-Forwarded-For {http.request.header.Cf-Connecting-Ip}
        flush_interval -1
    }
}
```

---

## 📡 API 接口参考

服务端同时支持 `/cue-api/v1/*` 与 `/v1/*` 路径访问：

| 端点 | 请求方法 | 鉴权要求 | 说明 |
| :--- | :---: | :---: | :--- |
| `/v1/health` | `GET` | 免密 | 服务健康检查 |
| `/v1/models` | `GET` | Token | 获取当前可用 AI 模型列表及通道就绪状态 |
| `/v1/jobs` | `POST` | Token | 一次性提交整集字幕翻译任务（异步批次队列） |
| `/v1/jobs/<jobId>` | `GET` | Token | 轮询任务进度、完成百分比与已完成分批译文 |
| `/v1/jobs/<jobId>` | `DELETE` | Token | 取消正在执行的任务（立即终结子进程树，杜绝配额浪费） |
| `/v1/library?videoId=<id>` | `GET` | Token | 获取当前剧集历史翻译版本库 |
| `/v1/translate-batch` | `POST` | Token | 单批次同步翻译接口 |

**鉴权方式**（满足任意一种即可）：
- 请求头：`X-Cue-Token: <token>`
- 请求头：`Authorization: Bearer <token>`
- URL 参数：`?token=<token>`

---

## 🛠️ 项目结构

```text
cue-translation-api/
├── userscript/
│   └── Cue_Native_Translator_v0.2.user.js   # 油猴脚本前端源码 (v0.3.8)
├── server.py                               # 核心后端服务 (纯 Python 标准库)
├── test_server.py                          # 自动化全链路测试套件 (21/21 passed)
├── screenshots/                            # 真实界面渲染快照
├── cue-translation-api.service.example     # systemd 服务模板
├── .env.example                            # 环境变量配置模板
├── .gitignore                              # Git 忽略配置 (保护数据与缓存安全)
├── LICENSE                                 # MIT 开源协议
└── README.md                               # 项目使用文档
```

---

## 🧪 自动化测试

项目内置完整的单元测试与端到端模拟测试套件：
```bash
python3 test_server.py
```
覆盖 CORS 预检、Token 鉴权、多层模型调度、任务分批并发与取消、SDH 正则脱敏、Shadow DOM 节点完整性及持久化记忆等 **21 项深度测试**。

---

## 📄 开源协议

本项目采用 [MIT 许可证](LICENSE) 开源。欢迎提 Issue 与 PR！
