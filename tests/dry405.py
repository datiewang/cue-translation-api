#!/usr/bin/env python3
"""DRY-405：默认 agy 模型跟随 `agy models`，已下线模型自动替换。

在临时目录里跑一份服务副本（假的 agy、独立数据库、空闲端口），脚本部分用无头 Chromium
加载真实的用户脚本。运行：netns-run python3 tests/dry405.py
"""
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "userscript", "Cue_Native_Translator_v0.2.user.js")
TOKEN = "dry405-test-token"

FAKE_AGY = r'''#!/usr/bin/env python3
import json, os, re, sys
here = os.path.dirname(os.path.abspath(__file__))
models = open(os.path.join(here, "models.txt")).read().split()
if sys.argv[1] == "models":
    if not models:
        sys.exit(1)
    for m in models:
        print(m + "\t" + m)
    sys.exit(0)
args = sys.argv
model = args[args.index("--model") + 1]
known = models or ["gemini-4-hydrogen-low", "gemini-4-hydrogen-high"]
if model not in known:
    sys.stderr.write('error: invalid model selection (--model "%s")' % model)
    sys.exit(1)
ids = re.findall(r'"id":\s*"(c\d+)"', args[args.index("-p") + 1])
print(json.dumps({"structured_output": {"translations": [{"id": i, "text": "译文" + i} for i in dict.fromkeys(ids)]}}))
'''

LIVE = ["gemini-4-neon-low", "gemini-4-carbon-low", "gemini-4-carbon-high",
        "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high",
        "claude-sonnet-5-5-low", "claude-sonnet-5-5-high"]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self, models):
        self.dir = tempfile.mkdtemp(prefix="dry405-")
        shutil.copy(os.path.join(ROOT, "server.py"), self.dir)
        bin_dir = os.path.join(self.dir, "home", ".local", "bin")
        os.makedirs(bin_dir)
        agy = os.path.join(bin_dir, "agy")
        with open(agy, "w") as f:
            f.write(FAKE_AGY)
        os.chmod(agy, 0o755)
        with open(os.path.join(bin_dir, "models.txt"), "w") as f:
            f.write("\n".join(models))
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}/v1"
        env = dict(os.environ, HOME=os.path.join(self.dir, "home"), CUE_API_PORT=str(self.port),
                   CUE_API_TOKEN=TOKEN, LOCAL_LLM_URL="http://127.0.0.1:1/v1")
        self.proc = subprocess.Popen([sys.executable, "server.py"], cwd=self.dir, env=env,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                self.call("/health")
                return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError("服务没起来")

    def call(self, path, body=None):
        headers = {"X-Cue-Token": TOKEN}
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, headers=headers,
                                     data=json.dumps(body).encode() if body is not None else None)
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())

    def db(self, sql, args=()):
        conn = sqlite3.connect(os.path.join(self.dir, "data", "cue_cache.db"))
        try:
            rows = conn.execute(sql, args).fetchall()
            conn.commit()
            return rows
        finally:
            conn.close()

    def job(self, fingerprint, **model):
        cues = [{"id": f"c{i}", "start": "00:00:01.000", "end": "00:00:02.000", "text": f"{fingerprint} {i}"}
                for i in range(1, 4)]
        job = self.call("/jobs", dict(videoId=fingerprint, sourceFingerprint=fingerprint, cues=cues, **model))
        for _ in range(100):
            state = self.call(f"/jobs/{job['jobId']}")
            if state["status"] not in ("queued", "running"):
                return job, state
            time.sleep(0.1)
        raise RuntimeError("任务没结束")

    def close(self):
        self.proc.kill()
        self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)


def defaults(server):
    reg = server.call("/models")
    agy = next(p for p in reg["providers"] if p["id"] == "agy")
    ids = [m["id"] for m in agy["models"]]
    assert agy["default_model"] in ids, (agy["default_model"], ids)
    assert reg["default_model"] == agy["default_model"]
    assert reg["default"] == agy["default_model"] + "-low"
    assert reg["default"] in [m["id"] for m in reg["models"]]
    assert not any("3.8" in m["id"] for m in reg["models"])
    return reg, agy


def test_server():
    s = Server(LIVE)
    try:
        reg, agy = defaults(s)
        assert reg["default"] == "gemini-4-hydrogen-low" and agy["models_source"] == "live"
        assert s.call("/health")["default_model"] == reg["default"]

        cases = [
            ("old-full", {"model": "gemini-3.8-flash-low"}, "gemini-4-hydrogen-low"),
            ("old-split", {"provider": "agy", "model": "gemini-3.8-flash", "effort": "high"}, "gemini-4-hydrogen-high"),
            ("gone", {"provider": "agy", "model": "gemini-4-argon", "effort": "low"}, "gemini-4-hydrogen-low"),
            ("empty", {}, "gemini-4-hydrogen-low"),
            ("kept", {"provider": "agy", "model": "gemini-4-carbon", "effort": "high"}, "gemini-4-carbon-high"),
        ]
        for name, model, want in cases:
            job, state = s.job(name, **model)
            assert job["model"] == want, (name, job["model"])
            assert state["status"] == "completed", (name, state)
            stored = s.db("SELECT model FROM jobs WHERE job_id=?", (job["jobId"],))[0][0]
            assert stored == want, (name, stored)

        batch = s.call("/translate-batch", {"model": "gemini-3.8-flash-low", "cues": [{"id": "c1", "text": "hi"}]})
        assert batch["model"] == "gemini-4-hydrogen-low"

        # 旧模型翻好的历史版本和历史任务照原样读出
        s.db("""INSERT INTO episode_library (version_id, video_id, source_lang, target_lang, model_key,
                provider, model_base, effort, display_model, cue_count, cues_json)
                VALUES ('ver_old','999','ja','zh-Hans','gemini-3.8-flash-low','agy','gemini-3.8-flash',
                'low','agy/gemini-3.8-flash(low)',1,?)""", (json.dumps([{"id": "c1", "text": "旧"}]),))
        lib = s.call("/library?videoId=999&includeCues=1")
        assert lib["versions"][0]["model"] == "gemini-3.8-flash-low" and lib["versions"][0]["cues"]
        s.db("""INSERT INTO jobs (job_id, video_id, source_fingerprint, source_lang, target_lang, model, status,
                batch_size, concurrency, total_cues, completed_cues, total_batches, completed_batches,
                cached_batches, percent, elapsed_ms, message)
                VALUES ('job_old','1','f','ja','zh-Hans','gemini-3.8-flash-low','failed',80,3,1,0,1,0,0,0,0,'')""")
        assert s.call("/jobs/job_old")["model"] == "gemini-3.8-flash-low"
    finally:
        s.close()
    print("PASS 服务端：默认模型、替换下线模型、历史记录")

    s = Server([m for m in LIVE if "hydrogen" not in m])
    try:
        assert defaults(s)[0]["default"] == "gemini-4-neon-low"
    finally:
        s.close()
    print("PASS 首选模型缺席时取第一个支持 low 的 Gemini")

    s = Server([])  # agy models 失败
    try:
        reg, agy = defaults(s)
        assert reg["default"] == "gemini-4-hydrogen-low" and agy["models_source"] == "fallback"
        assert s.job("fb-old", model="gemini-3.8-flash-low")[0]["model"] == "gemini-4-hydrogen-low"
        assert s.job("fb-unknown", provider="agy", model="gemini-4-carbon", effort="low")[0]["model"] == "gemini-4-carbon-low"
    finally:
        s.close()
    print("PASS 读取失败时用写死列表，只替换确认下线的模型")


def open_panel(browser, server, stored):
    """在假的 Netflix 播放页上运行真实脚本，返回页面。stored 是预置的 localStorage。"""
    ctx = browser.new_context()
    stored = dict(stored, cue_api_endpoint=server.base, cue_api_token=TOKEN)
    ctx.add_init_script(
        "if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded','1');"
        f"for (const [k,v] of Object.entries({json.dumps(stored)})) localStorage.setItem(k,v); }}")

    def relay(route):
        req = route.request
        cors = {"Access-Control-Allow-Origin": "https://www.netflix.com",
                "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS"}
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        url = req.url
        upstream = urllib.request.Request(url, data=req.post_data_buffer, headers={"X-Cue-Token": TOKEN})
        with urllib.request.urlopen(upstream, timeout=30) as r:
            route.fulfill(status=r.status, headers=cors, body=r.read(), content_type="application/json")

    ctx.route(server.base + "/**", relay)
    ctx.route("https://www.netflix.com/**",
              lambda r: r.fulfill(content_type="text/html", body="<!doctype html><body><video></video></body>"))
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto("https://www.netflix.com/watch/123")
    with page.expect_response(lambda r: r.url.endswith("/models")):
        page.add_script_tag(path=SCRIPT)
    page.wait_for_timeout(500)
    assert not errors, errors
    return page


def state(page):
    return page.evaluate("""() => {
      const root = [...document.querySelectorAll('*')].find((e) => e.shadowRoot).shadowRoot;
      return { model: localStorage.getItem('cue_selected_model'), effort: localStorage.getItem('cue_selected_effort'),
        shown: root.getElementById('ai-model').value, status: root.getElementById('status').textContent };
    }""")


def test_userscript():
    live, fallback = Server(LIVE), Server([])
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch()

            page = open_panel(browser, live, {"cue_selected_provider": "agy",
                                              "cue_selected_model": "gemini-3.8-flash", "cue_selected_effort": "high"})
            got = state(page)
            assert got["model"] == got["shown"] == "gemini-4-hydrogen" and got["effort"] == "high", got
            assert "模型 gemini-3.8-flash 已下线，已自动换成" in got["status"], got
            shot = os.environ.get("DRY405_SHOT")
            if shot:
                page.locator("#toggle").click()
                page.screenshot(path=shot)
                page.locator("#close").click()
            else:
                page.locator("#toggle").click()
                page.locator("#close").click()
            assert page.evaluate("localStorage.getItem('cue_model_notice')") is None

            for provider, model, effort in (("claude", "claude-sonnet-5", "max"), ("agy", "gemini-4-carbon", "high")):
                got = state(open_panel(browser, live, {"cue_selected_provider": provider,
                                                       "cue_selected_model": model, "cue_selected_effort": effort}))
                assert (got["model"], got["shown"], got["effort"]) == (model, model, effort), got
                assert "已下线" not in got["status"], got

            got = state(open_panel(browser, live, {}))
            assert got["shown"] == "gemini-4-hydrogen" and "已下线" not in got["status"], got

            got = state(open_panel(browser, fallback, {"cue_selected_provider": "agy",
                                                       "cue_selected_model": "gemini-4-carbon", "cue_selected_effort": "high"}))
            assert (got["model"], got["effort"]) == ("gemini-4-carbon", "high"), got
            browser.close()
    finally:
        live.close()
        fallback.close()
    print("PASS 用户脚本：旧默认值替换并提示，仍可用的选择保持不变")


if __name__ == "__main__":
    test_server()
    test_userscript()
