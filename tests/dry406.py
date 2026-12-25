"""DRY-406：首次引导与总开关。真实脚本 + 无头 Chromium + 模拟的 Netflix 播放器和翻译接口。

不访问外网、不起固定端口。DRY406_SHOTS=<目录> 时顺带存截图。
"""
import http.server
import json
import os
import re
import socketserver
import threading
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(__file__), "..")
SCRIPT = os.environ.get("DRY406_SCRIPT") or os.path.join(ROOT, "userscript", "Cue_Native_Translator_v0.2.user.js")
SHOTS = os.environ.get("DRY406_SHOTS")
HUB_API = "https://hub.example/cue-api/v1"
LOCAL_API = "http://127.0.0.1:18092/cue-api/v1"
TOKEN = "good-token"
VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nこんにちは\n\n00:00:20.000 --> 00:00:22.000\nさようなら\n"
EN_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nHello world\n\n00:00:20.000 --> 00:00:22.000\nSee you tomorrow\n"

CLAUDE_PROVIDER = {
    "id": "claude",
    "name": "Claude Code (Anthropic)",
    "status": "ok",
    "default_model": "claude-sonnet-5",
    "models": [
        {"id": "claude-sonnet-5", "name": "Claude Sonnet 5", "efforts": ["low", "medium", "high"], "default_effort": "low"},
        {"id": "claude-haiku-4-5", "name": "Claude Haiku 4.5", "efforts": ["low", "medium", "high"], "default_effort": "low"},
    ],
}
CODEX_PROVIDER = {
    "id": "codex",
    "name": "OpenAI Codex",
    "status": "ok",
    "default_model": "gpt-6.1-sol",
    "models": [
        {"id": "gpt-6.1-sol", "name": "GPT-6.1 Sol", "efforts": ["low", "medium", "high"], "default_effort": "low"},
    ],
}
AGY_MISSING = {
    "id": "agy",
    "name": "Antigravity (Google AI)",
    "status": "not_installed",
    "default_model": "gemini-4-hydrogen",
    "models": [
        {"id": "gemini-4-hydrogen", "name": "Gemini Hydrogen", "efforts": ["low", "medium", "high"], "default_effort": "low"},
    ],
}
LOCAL_UNAVAILABLE = {
    "id": "local",
    "name": "本地模型 (llama.cpp)",
    "status": "unavailable",
    "default_model": "local:qwen4",
    "models": [{"id": "local:qwen4", "name": "本地 Qwen4", "efforts": ["off"], "default_effort": "off"}],
}

PLAYER_TMPL = """<!doctype html><html><body style="margin:0;background:#000;height:100vh;overflow:hidden">
<div id="stage" style="position:fixed;inset:0;background:linear-gradient(#243044,#0b0d12)"><video></video></div>
<script>
  window.__movie = Number(location.pathname.split('/').pop());
  window.__tracks = __TRACKS__;
  window.netflix = {
    appContext:{state:{playerApp:{getAPI:()=>({videoPlayer:{
      getAllPlayerSessionIds:()=>['watch-1'],
      getVideoPlayerBySessionId:()=>({getMovieId:()=>window.__movie, getTimedTextTrackList:()=>window.__tracks,
        setTimedTextTrack(){}})
    }})}}},
    player:{MediaSession:__MEDIA__}
  };
  const v = document.querySelector('video');
  window.__paused = true; window.__pauses = 0; window.__time = 2;
  Object.defineProperty(v, 'currentTime', {get:()=>window.__time, set:(x)=>{window.__time=x;}});
  Object.defineProperty(v, 'paused', {get:()=>window.__paused});
  v.pause = () => { window.__pauses++; window.__paused = true; };
  v.play = () => { window.__paused = false; return Promise.resolve(); };
</script></body></html>"""


def make_player(en=False):
    if en:
        tracks = [{"trackId": "en1", "bcp47": "en", "displayName": "English"}]
        media = [{"trackId": "en1", "urls": ["https://a.nflxvideo.net/en.vtt"]}]
    else:
        tracks = [{"trackId": "ja1", "bcp47": "ja", "displayName": "日本語"}]
        media = [{"trackId": "ja1", "urls": ["https://a.nflxvideo.net/ja.vtt"]}]
    return PLAYER_TMPL.replace("__TRACKS__", json.dumps(tracks)).replace("__MEDIA__", json.dumps(media))


class Backend:
    """假的翻译服务：记录请求；任务停在进行中，直到 finish()。"""

    def __init__(self, require_token=True, providers=None):
        self.require_token = require_token
        self.providers = providers
        self.log, self.jobs, self.library, self.held, self.job_headers = [], {}, {}, [], []
        self.down = False

    def posts(self):
        return [p for m, p in self.log if m == "POST" and p == "/jobs"]

    def cancels(self):
        return [p for m, p in self.log if p.endswith("/cancel")]

    def finish(self, job_id):
        job = self.jobs[job_id]
        job["status"] = "completed"
        cues = [{"id": c["id"], "start": c["start"], "end": c["end"], "text": "译文：" + c["text"],
                 "origText": c["text"]} for c in job["cues"]]
        self.library.setdefault(job["videoId"], []).append({
            "versionId": "ver_" + job_id, "videoId": job["videoId"], "targetLanguage": "zh-Hans",
            "model": f"{job['model']}-{job['effort']}", "displayModel": job["model"], "cues": cues,
            "cueCount": len(cues), "updatedAt": "2026-01-01 00:00:00"})

    def handle(self, route):
        req = route.request
        cors = {"Access-Control-Allow-Origin": "https://www.netflix.com", "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"}

        def reply(status, body):
            route.fulfill(status=status, headers=cors, content_type="application/json", body=json.dumps(body))

        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        if self.down:
            return route.abort("connectionrefused")
        url = urlparse(req.url)
        path = url.path.split("/v1", 1)[-1]
        self.log.append((req.method, path))
        if self.require_token and req.headers.get("x-cue-token") != TOKEN:
            return reply(401, {"error": "Unauthorized"})
        if path == "/models":
            body = {"models": [{"id": "m-low", "name": "M"}]}
            if self.providers is not None:
                body["providers"] = self.providers
            return reply(200, body)
        if path == "/library":
            video = parse_qs(url.query).get("videoId", [""])[0]
            return reply(200, {"versions": self.library.get(video, [])})
        if path == "/jobs" and req.method == "POST":
            job_id = f"job{len(self.jobs) + 1}"
            self.jobs[job_id] = dict(req.post_data_json, status="running")
            self.job_headers.append(dict(req.headers))
            return reply(200, {"jobId": job_id, "status": "running",
                               "progress": {"percent": 0, "totalCues": 2, "completedCues": 0}})
        m = re.match(r"/jobs/(\w+)(/cancel)?$", path)
        if m:
            job = self.jobs[m[1]]
            if m[2]:
                job["status"] = "cancelled"
                return reply(200, {"status": "cancelled"})
            if job["status"] == "completed":
                return reply(200, {"status": "completed", "progress": {"percent": 100},
                                   "translations": [{"id": c["id"], "text": "译文：" + c["text"]} for c in job["cues"]]})
            return reply(200, {"status": job["status"], "progress": {"percent": 30, "totalCues": 2, "completedCues": 0}})
        return reply(404, {})


def open_page(browser, backend, stored=None, viewport=(1280, 720), en=False, local_backend=None):
    ctx = browser.new_context(viewport={"width": viewport[0], "height": viewport[1]})
    if stored:
        ctx.add_init_script(
            "if (location.hostname === 'www.netflix.com' && !sessionStorage.getItem('seeded')) {"
            "sessionStorage.setItem('seeded','1');"
            f"for (const [k,v] of Object.entries({json.dumps(stored)})) localStorage.setItem(k,v); }}")
    ctx.route("https://hub.example/**", backend.handle)
    if local_backend is not None:
        ctx.route("http://127.0.0.1:18092/**", local_backend.handle)
    ctx.route("https://api.deepseek.com/**", lambda r: backend.held.append(r))  # 直连请求挂起不回
    ctx.route("https://a.nflxvideo.net/**", lambda r: r.fulfill(
        body=EN_VTT if "en.vtt" in r.request.url else VTT,
        content_type="text/vtt",
        headers={"Access-Control-Allow-Origin": "https://www.netflix.com",
                 "Access-Control-Allow-Credentials": "true"}))
    ctx.route("https://www.netflix.com/**", lambda r: r.fulfill(
        content_type="text/html; charset=utf-8", body=make_player(en=en)))
    page = ctx.new_page()
    page.errors = []
    page.on("pageerror", lambda e: page.errors.append(str(e)))
    page.goto("https://www.netflix.com/watch/123")
    load_script(page)
    return page


def load_script(page):
    page.add_script_tag(path=SCRIPT)
    page.wait_for_timeout(500)
    assert not page.errors, page.errors


def reload(page):
    page.reload()
    load_script(page)


def store(page):
    return page.evaluate("Object.fromEntries(Object.entries(localStorage))")


def caption(page):
    return page.locator("#caption").inner_text().strip()


def shot(page, name):
    if SHOTS:
        page.screenshot(path=os.path.join(SHOTS, name + ".png"))


def inside(page, selector):
    box = page.locator(selector).bounding_box()
    size = page.viewport_size
    assert box, selector + " 不可见"
    assert box["x"] >= 0 and box["y"] >= 0 and box["x"] + box["width"] <= size["width"] + 1 \
        and box["y"] + box["height"] <= size["height"] + 1, (selector, box, size)


CONFIGURED = {"cue_api_endpoint": HUB_API, "cue_api_token": TOKEN}


def assert_no_private_domain(page):
    html = page.locator("#guide").inner_html().lower()
    for bad in ("dry" + "cola", "tail" + "fb6ec", "wiki.", "remote."):
        assert bad not in html, f"引导里出现了私人域名片段 {bad!r}"


def test_guide(browser):
    be = Backend(require_token=True, providers=[AGY_MISSING, CODEX_PROVIDER, CLAUDE_PROVIDER, LOCAL_UNAVAILABLE])
    page = open_page(browser, be)
    guide = page.locator("#guide")
    assert guide.is_visible()
    assert_no_private_domain(page)
    assert page.locator("#guide-mode-local").get_attribute("aria-checked") == "true"
    assert page.locator("#guide-local-endpoint").input_value() == LOCAL_API
    assert "python3 server.py" in guide.inner_text()
    assert "允许访问本地网络" in guide.inner_text()
    assert "Safari" in guide.inner_text() and "Chrome" in guide.inner_text()
    assert page.locator('#guide a').get_attribute("href") == "https://github.com/datiewang/cue-translation-api"
    shot(page, "after-guide-1-local")

    # 切换到“连接已有的服务”，地址必须留空且无私人域名
    page.locator("#guide-mode-hub").click()
    assert page.locator("#guide-endpoint").input_value() == ""
    assert_no_private_domain(page)
    page.wait_for_timeout(200)
    shot(page, "after-guide-1-hub")

    result = page.locator("#guide-test-result")
    test = page.locator("#guide-test")
    test.click()
    assert "请先填写服务地址" in result.inner_text(), result.inner_text()
    page.locator("#guide-endpoint").fill(HUB_API)
    test.click()
    assert "请先粘贴 Token" in result.inner_text(), result.inner_text()
    page.locator("#guide-token").fill("wrong")
    test.click()
    page.wait_for_timeout(300)
    assert "Token 不对" in result.inner_text(), result.inner_text()
    shot(page, "after-guide-wrong-token")
    be.down = True
    test.click()
    page.wait_for_timeout(300)
    assert "连不上服务" in result.inner_text(), result.inner_text()
    be.down = False
    page.locator("#guide-token").fill(TOKEN)
    assert result.is_hidden()
    test.click()
    page.wait_for_timeout(300)
    assert "连上了" in result.inner_text(), result.inner_text()
    assert "已登录" not in result.inner_text()
    # 只列出 status === 'ok' 的服务商（codex, claude），默认第一个
    opts = page.locator("#guide-provider option").evaluate_all("els => els.map(e => e.value)")
    assert opts == ["codex", "claude"], opts
    assert page.locator("#guide-provider").input_value() == "codex"
    page.locator("#guide-provider").select_option("claude")
    assert "Claude Sonnet 5" in page.locator("#guide-provider-model").inner_text()
    shot(page, "after-guide-ok")

    page.locator("#guide-next").click()
    assert page.locator("#guide-auto").is_checked() and page.locator("#guide-missing").is_hidden()
    assert "cue_api_token" not in store(page) and "cue_auto_translate" not in store(page)
    assert "cue_selected_provider" not in store(page)
    shot(page, "after-guide-2")
    page.locator("#guide-back").click()
    assert page.locator("#guide-endpoint").input_value() == HUB_API
    assert page.locator("#guide-token").input_value() == TOKEN
    assert page.locator("#guide-provider").input_value() == "claude"
    page.locator("#guide-next").click()
    assert not be.posts()
    page.locator("#guide-next").click()
    saved = store(page)
    assert saved["cue_api_endpoint"] == HUB_API and saved["cue_api_token"] == TOKEN, saved
    assert saved["cue_selected_provider"] == "claude" and saved["cue_selected_model"] == "claude-sonnet-5", saved
    assert saved["cue_auto_translate"] == "true", saved
    shot(page, "after-guide-3")
    page.locator("#guide-next").click()
    assert guide.is_hidden() and page.locator("#guide-chip").is_hidden()
    page.wait_for_timeout(500)
    assert len(be.posts()) == 1, be.log  # 当前集没有中文字幕，开启后自动翻译一次
    assert be.jobs["job1"]["provider"] == "claude" and be.jobs["job1"]["model"] == "claude-sonnet-5", be.jobs["job1"]
    reload(page)
    assert guide.is_hidden()
    print("PASS 引导：三选项、无私人域名、三种连接结果、仅列出 ok 服务商、第 2 步下一步才写入、刷新不再出现")


def test_local_claude_only(browser):
    """验收标准 2：全新浏览器 + 本机服务 + 只有 Claude Code -> 免 Token 走完引导并拿到英文→中文译文。"""
    hub = Backend()
    local_be = Backend(require_token=False, providers=[AGY_MISSING, CLAUDE_PROVIDER, LOCAL_UNAVAILABLE])
    page = open_page(browser, hub, en=True, local_backend=local_be)
    assert page.locator("#guide").is_visible()
    assert_no_private_domain(page)
    assert page.locator("#guide-mode-local").get_attribute("aria-checked") == "true"

    # 不填 Token 直接测试连接
    page.locator("#guide-test").click()
    page.wait_for_timeout(300)
    res_txt = page.locator("#guide-test-result").inner_text()
    assert "连上了" in res_txt and "已登录" not in res_txt, res_txt
    opts = page.locator("#guide-provider option").evaluate_all("els => els.map(e => e.value)")
    assert opts == ["claude"], opts
    assert page.locator("#guide-provider").input_value() == "claude"
    assert "Claude Sonnet 5" in page.locator("#guide-provider-model").inner_text()
    shot(page, "after-guide-local-claude-only")

    page.locator("#guide-next").click()
    assert page.locator("#guide-auto").is_checked()
    assert page.locator("#guide-missing").is_hidden(), page.locator("#guide-missing").inner_text()
    page.locator("#guide-next").click()
    saved = store(page)
    assert saved["cue_api_endpoint"] == LOCAL_API, saved
    assert saved["cue_api_token"] == "", saved
    assert saved["cue_selected_provider"] == "claude", saved
    assert saved["cue_selected_model"] == "claude-sonnet-5", saved
    assert saved["cue_auto_translate"] == "true", saved
    page.locator("#guide-next").click()
    assert page.locator("#guide").is_hidden()

    page.wait_for_timeout(600)
    assert len(local_be.posts()) == 1, local_be.log
    assert "x-cue-token" not in local_be.job_headers[0], local_be.job_headers[0]
    job = local_be.jobs["job1"]
    assert job["provider"] == "claude" and job["model"] == "claude-sonnet-5", job
    assert any("Hello world" in c["text"] for c in job["cues"]), job["cues"]
    local_be.finish("job1")
    page.wait_for_timeout(1500)
    assert "译文：Hello world" in caption(page), caption(page)

    # 边界：本机服务返回 0 个 ok 服务商时明确提示，不显示下拉框
    empty_local = Backend(require_token=False, providers=[AGY_MISSING, LOCAL_UNAVAILABLE])
    page2 = open_page(browser, hub, en=True, local_backend=empty_local)
    page2.locator("#guide-test").click()
    page2.wait_for_timeout(300)
    assert "没有检测到可用工具" in page2.locator("#guide-test-result").inner_text()
    assert page2.locator("#guide-provider-wrap").is_hidden()
    print("PASS 引导（本机仅 Claude Code）：免 Token 走完引导、选中 Claude Code、英文译出中文")


def test_real_loopback_no_token(browser):
    """使用真实 TCP 回环服务（系统分配空闲端口）+ Chromium local-network-access 权限验证免 Token 请求。"""
    providers = [AGY_MISSING, CLAUDE_PROVIDER]

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "https://www.netflix.com")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Cue-Token, X-Requested-With")
            self.end_headers()

        def do_GET(self):
            if self.path.endswith("/models"):
                body = json.dumps({"providers": providers, "models": []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Access-Control-Allow-Origin", "https://www.netflix.com")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *args):
            pass

    srv = socketserver.TCPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        ctx = browser.new_context(viewport={"width": 1280, "height": 720}, permissions=["local-network-access"])
        ctx.route("https://www.netflix.com/**", lambda r: r.fulfill(
            content_type="text/html; charset=utf-8", body=make_player(en=True)))
        page = ctx.new_page()
        page.errors = []
        page.on("pageerror", lambda e: page.errors.append(str(e)))
        page.goto("https://www.netflix.com/watch/123")
        load_script(page)
        page.locator("#guide-local-endpoint").fill(f"http://127.0.0.1:{port}/cue-api/v1")
        page.locator("#guide-test").click()
        page.wait_for_timeout(400)
        assert "连上了" in page.locator("#guide-test-result").inner_text(), page.locator("#guide-test-result").inner_text()
        assert page.locator("#guide-provider").input_value() == "claude"
        print(f"PASS 真实回环服务 (:{port})：免 Token 经 local-network-access 连接成功并选中 Claude Code")
    finally:
        srv.shutdown()
        srv.server_close()


def test_skip_reopen(browser):
    be = Backend()
    page = open_page(browser, be)
    before = store(page)
    page.locator("#guide-mode-hub").click()
    page.locator("#guide-endpoint").fill("https://typed.example/cue-api/v1")
    page.locator("#guide-token").fill("typed-but-skipped")
    page.locator("#guide-skip").click()
    after = store(page)
    assert after.pop("cue_onboarded") == "true" and after == before, (before, after)
    reload(page)
    assert page.locator("#guide").is_hidden()

    page = open_page(browser, be, {"cue_api_endpoint": HUB_API, "cue_api_token": TOKEN, "cue_auto_translate": "false"})
    assert page.locator("#guide").is_hidden(), "已有 Token 不应自动弹出"
    page.locator("#toggle").click()
    page.locator("#btn-reopen-guide").click()
    assert page.locator("#guide").is_visible() and page.locator("#panel").is_hidden()
    assert page.locator("#guide-mode-hub").get_attribute("aria-checked") == "true"
    assert page.locator("#guide-endpoint").input_value() == HUB_API
    assert page.locator("#guide-token").input_value() == TOKEN
    page.locator("#guide-next").click()
    assert not page.locator("#guide-auto").is_checked()
    before = store(page)
    page.locator("#guide-skip").click()
    assert store(page) == dict(before, cue_onboarded="true")

    # 只有 Token 没有显式存过地址的老用户：不自动弹出，重开时地址留空不带私人域名
    page = open_page(browser, be, {"cue_api_token": TOKEN})
    assert page.locator("#guide").is_hidden()
    page.locator("#toggle").click()
    page.locator("#btn-reopen-guide").click()
    assert page.locator("#guide-mode-hub").get_attribute("aria-checked") == "true"
    assert page.locator("#guide-endpoint").input_value() == ""
    assert page.locator("#guide-token").input_value() == TOKEN
    assert_no_private_domain(page)

    page = open_page(browser, be, {"cue_work_mode": "direct", "cue_direct_api_key": "sk-x"})
    assert page.locator("#guide").is_hidden(), "已有直连 Key 不应自动弹出"

    page = open_page(browser, be)
    page.locator("#guide-mode-direct").click()
    assert page.locator("#guide-direct-url").input_value() == "https://api.deepseek.com/v1"
    page.locator("#guide-direct-key").fill("sk-new")
    shot(page, "after-guide-direct")
    page.locator("#guide-next").click()
    page.locator("#guide-auto").uncheck()
    page.locator("#guide-next").click()
    saved = store(page)
    assert (saved["cue_work_mode"], saved["cue_direct_api_key"]) == ("direct", "sk-new"), saved
    assert saved.get("cue_auto_translate", "false") == "false", saved
    print("PASS 引导：跳过不改设置、重开带出现有设置、老用户不弹出、直连模式")


def test_master_switch(browser):
    be = Backend()
    page = open_page(browser, be, dict(CONFIGURED, cue_auto_translate="true"))
    assert len(be.posts()) == 1
    be.finish("job1")
    page.wait_for_timeout(1500)
    assert "译文：こんにちは" in caption(page), caption(page)
    page.locator("#toggle").click()
    page.wait_for_timeout(300)
    shot(page, "after-panel-on")
    page.locator("#btn-master").click()
    assert caption(page) == "" and store(page)["cue_enabled"] == "false"
    assert store(page)["cue_auto_translate"] == "true" and page.locator("#chk-auto-translate").is_checked()
    assert page.locator("#toggle-label").inner_text() == "Cue · 关"
    assert page.locator("#btn-master").get_attribute("aria-checked") == "false"
    page.wait_for_timeout(300)
    shot(page, "after-panel-off")
    for tab in ("#btn-mode-local", "#btn-tab-style", "#btn-mode-ai"):
        page.locator(tab).click()
        assert page.locator("#btn-master").is_visible()

    reload(page)
    page.wait_for_timeout(500)
    assert store(page)["cue_enabled"] == "false" and caption(page) == ""
    page.evaluate("window.__movie = 124; history.pushState({}, '', '/watch/124')")
    page.wait_for_timeout(800)
    assert len(be.posts()) == 1 and caption(page) == "", be.log
    page.evaluate("window.__movie = 123; history.pushState({}, '', '/watch/123')")
    page.wait_for_timeout(500)
    page.locator("#toggle").click()
    page.locator("#btn-master").click()
    page.wait_for_timeout(600)
    assert "译文：こんにちは" in caption(page), caption(page)
    assert len(be.posts()) == 1 and not be.cancels(), be.log
    print("PASS 总开关：立即隐藏、刷新和切集后仍关闭且不建任务、重开恢复且不重新翻译")


def test_switch_jobs(browser):
    be = Backend()
    page = open_page(browser, be, dict(CONFIGURED, cue_auto_translate="true"))
    page.locator("#toggle").click()
    page.locator("#btn-master").click()
    page.wait_for_timeout(300)
    assert be.cancels() == ["/jobs/job1/cancel"], be.log
    page.wait_for_timeout(1000)
    assert len(be.posts()) == 1
    page.locator("#btn-master").click()
    page.wait_for_timeout(800)
    assert len(be.posts()) == 2, "被打断的自动任务应在重新打开后接着做"

    be = Backend()
    page = open_page(browser, be, CONFIGURED)
    page.locator("#toggle").click()
    page.locator("#ai-source-details summary").click()
    page.locator("#btn-capture-track").click()
    page.wait_for_timeout(300)
    page.locator("#btn-start-ai").click()
    page.wait_for_timeout(500)
    page.locator("#btn-master").click()
    page.wait_for_timeout(500)
    assert len(be.posts()) == 1 and not be.cancels(), be.log
    be.finish("job1")
    page.wait_for_timeout(1500)
    assert caption(page) == ""
    assert page.locator("#ai-library-box").is_visible()
    assert page.locator("#ai-library-select option").count() == 1
    page.locator("#btn-master").click()
    page.wait_for_timeout(300)
    assert "译文：こんにちは" in caption(page) and len(be.posts()) == 1

    be = Backend()
    page = open_page(browser, be, {"cue_work_mode": "direct", "cue_direct_api_key": "sk-x",
                                   "cue_auto_translate": "true"})
    page.wait_for_timeout(500)
    assert len(be.held) == 1
    page.locator("#toggle").click()
    page.locator("#btn-master").click()
    page.wait_for_timeout(300)
    assert "直连任务已取消" in page.locator("#status").inner_text(), page.locator("#status").inner_text()
    print("PASS 总开关：自动任务取消（私有服务、直连），手动任务跑完并进版本库")


def test_playback_and_layout(browser):
    be = Backend()
    page = open_page(browser, be)
    page.evaluate("window.__paused = false; window.__time = 0.2; window.__keys = 0;"
                  "document.addEventListener('keydown', () => window.__keys++)")
    page.locator("#guide-mode-hub").click()
    page.locator("#guide-token").press("f")
    assert page.evaluate("window.__keys") == 0
    page.locator("#guide-collapse").click()
    assert page.locator("#guide").is_hidden() and page.locator("#guide-chip").is_visible()
    shot(page, "after-guide-collapsed")
    page.locator("#guide-chip").click()
    assert page.locator("#guide-token").input_value() == "f"
    page.locator("#guide-endpoint").fill(HUB_API)
    page.locator("#guide-token").fill(TOKEN)
    page.locator("#guide-next").click()
    page.locator("#guide-next").click()
    page.wait_for_timeout(800)
    assert page.evaluate("window.__pauses") == 0, "引导打开时不应暂停视频"
    page.locator("#toggle").click()
    assert page.locator("#panel").is_visible() and page.locator("#guide").is_hidden()

    for size in ((360, 640), (640, 360)):
        page = open_page(browser, be, viewport=size)
        for step in (1, 2, 3):
            inside(page, "#guide")
            inside(page, "#guide-next")
            inside(page, "#guide-collapse")
            shot(page, f"after-guide-{size[0]}x{size[1]}-{step}")
            page.locator("#guide-next").click()
        page.locator("#toggle").click()
        inside(page, "#btn-master")
        page.locator("#panel").evaluate("e => e.scrollTop = e.scrollHeight")
        inside(page, "#btn-master")
        shot(page, f"after-panel-{size[0]}x{size[1]}")

    page = open_page(browser, be)
    page.evaluate("document.body.addEventListener('click', () => document.getElementById('stage').requestFullscreen(), {once:true})")
    page.mouse.click(400, 400)
    page.wait_for_timeout(500)
    assert page.evaluate("document.fullscreenElement?.id") == "stage"
    inside(page, "#guide")
    page.locator("#guide-skip").click()
    page.locator("#toggle").click()
    page.locator("#btn-master").click()
    assert page.locator("#btn-master").get_attribute("aria-checked") == "false"
    print("PASS 播放中可收起且不暂停、按键不漏给播放器、窄窗口与全屏可操作")


def test_kept_controls(browser):
    page = open_page(browser, Backend(), CONFIGURED)
    page.locator("#toggle").click()
    ids = ("chk-auto-translate chk-auto-pause-ready ai-library-box btn-apply-library-version btn-dl-library-version "
           "ai-provider ai-model ai-effort ai-target-lang tracks btn-capture-track ai-entry-select btn-dl-source "
           "ai-work-mode ai-api-endpoint ai-api-token direct-api-key drop-zone file btn-toggle-bilingual "
           "btn-toggle-sdh sel-font-family sel-sub-style small big btn-bottom-up btn-bottom-down sample "
           "defaultStyle reset btn-download clear btn-reopen-guide btn-master").split()
    missing = [i for i in ids if not page.locator("#" + i).count()]
    assert not missing, missing
    page.locator("#btn-tab-style").click()
    page.locator("#plus1").click()
    page.keyboard.press("Alt+BracketRight")
    assert page.locator("#offset").inner_text() == "+0.2s"
    page.locator("#btn-mode-local").click()
    page.locator("#file").set_input_files({"name": "a.srt", "mimeType": "text/plain",
                                           "buffer": "1\n00:00:00,500 --> 00:00:09,000\n本地字幕\n".encode()})
    page.wait_for_timeout(400)
    assert caption(page) == "本地字幕"
    page.locator("#btn-master").click()
    assert caption(page) == ""
    with page.expect_download():
        page.locator("#btn-download").click()
    page.locator("#btn-master").click()
    page.wait_for_timeout(300)
    assert caption(page) == "本地字幕"
    before = page.locator("#panel").bounding_box()
    page.mouse.move(before["x"] + 90, before["y"] + 25)
    page.mouse.down()
    page.mouse.move(before["x"] - 110, before["y"] + 25)
    page.mouse.up()
    assert page.locator("#panel").bounding_box()["x"] < before["x"] - 100
    page.locator("#clear").click()
    assert caption(page) == ""
    print("PASS 原有控件仍在；偏移与快捷键、本地导入、导出、移除、拖动可用")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for t in (test_guide, test_local_claude_only, test_real_loopback_no_token, test_skip_reopen,
                  test_master_switch, test_switch_jobs, test_playback_and_layout, test_kept_controls):
            t(browser)
        browser.close()
