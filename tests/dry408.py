"""DRY-408：自动翻译优先原声语言字幕，双语小字默认暖金。

真实油猴脚本 + 无头 Chromium + 模拟 Netflix 播放器与翻译后端。
不访问外网、不绑定固定端口。
"""
import http.server
import json
import os
import re
import socketserver
import threading
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(__file__), "..")
SCRIPT = os.environ.get("DRY408_SCRIPT") or os.path.join(ROOT, "userscript", "Cue_Native_Translator_v0.2.user.js")
README = os.path.join(ROOT, "README.md")
API_BASE = "https://hub.example/cue-api/v1"
TOKEN = "test-token"

JA_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nこんにちは\n"
EN_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nHello world\n"
SDH_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\n[MUSIC] Hello SDH\n"
FORCED_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nSIGN\n"

PLAYER_TMPL = """<!doctype html><html><body style="margin:0;background:#000;height:100vh;overflow:hidden">
<div id="stage" style="position:fixed;inset:0;background:#111"><video></video></div>
<script>
  window.__movie = Number(location.pathname.split('/').pop());
  window.__tracks = __TRACKS__;
  window.__audioTracks = __AUDIO_TRACKS__;
  window.__currentAudio = __CURRENT_AUDIO__;
  window.netflix = {
    appContext: {
      state: {
        playerApp: {
          getAPI: () => ({
            videoPlayer: {
              getAllPlayerSessionIds: () => ['watch-1'],
              getVideoPlayerBySessionId: () => ({
                getMovieId: () => window.__movie,
                getTimedTextTrackList: () => window.__tracks,
                getAudioTrackList: () => window.__audioTracks,
                getAudioTrack: () => window.__currentAudio,
                setTimedTextTrack() {}
              })
            }
          })
        }
      }
    },
    player: {
      MediaSession: {
        tracks: __MEDIA_URLS__
      }
    }
  };
</script></body></html>"""


def _start_static_server():
    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    srv = socketserver.TCPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def _run_auto_scenario(
    browser,
    script_code,
    *,
    video_id,
    subtitle_tracks,
    audio_tracks,
    current_audio=None,
    library_versions=None,
):
    jobs = []
    media_urls = []
    vtt_by_url = {}
    for t in subtitle_tracks:
        tid = t["trackId"]
        url = f"https://occ-0.nflxvideo.net/subs/{tid}.vtt"
        media_urls.append({"trackId": tid, "urls": [{"url": url}]})
        if t.get("isForcedNarrative"):
            vtt_by_url[url] = FORCED_VTT
        elif t.get("isSDH"):
            vtt_by_url[url] = SDH_VTT
        elif str(t.get("bcp47", "")).startswith("en"):
            vtt_by_url[url] = EN_VTT
        else:
            vtt_by_url[url] = JA_VTT

    html = (
        PLAYER_TMPL
        .replace("__TRACKS__", json.dumps(subtitle_tracks))
        .replace("__AUDIO_TRACKS__", json.dumps(audio_tracks))
        .replace("__CURRENT_AUDIO__", json.dumps(current_audio))
        .replace("__MEDIA_URLS__", json.dumps(media_urls))
    )

    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    page = ctx.new_page()

    def route_handler(route):
        url = route.request.url
        parsed = urlparse(url)
        if parsed.netloc == "www.netflix.com" and parsed.path.startswith("/watch/"):
            route.fulfill(status=200, content_type="text/html; charset=utf-8", body=html)
            return
        if url in vtt_by_url:
            route.fulfill(
                status=200,
                content_type="text/vtt; charset=utf-8",
                headers={"Access-Control-Allow-Origin": "*"},
                body=vtt_by_url[url],
            )
            return
        if url.startswith(API_BASE):
            path = parsed.path[len("/cue-api/v1"):]
            cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"}
            if route.request.method == "OPTIONS":
                route.fulfill(status=204, headers=cors)
                return
            if path == "/models":
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    headers=cors,
                    body=json.dumps({
                        "providers": [{
                            "id": "claude",
                            "name": "Claude",
                            "status": "ok",
                            "default_model": "claude-sonnet-5",
                            "models": [{"id": "claude-sonnet-5", "name": "Sonnet", "efforts": ["low"], "default_effort": "low"}],
                        }]
                    }),
                )
                return
            if path.startswith("/library"):
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    headers=cors,
                    body=json.dumps({"versions": library_versions or []}),
                )
                return
            if path == "/jobs" and route.request.method == "POST":
                body = json.loads(route.request.post_data or "{}")
                jobs.append(body)
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    headers=cors,
                    body=json.dumps({"jobId": f"job-{video_id}", "status": "running", "progress": {"percent": 10}}),
                )
                return
            if path.startswith("/jobs/"):
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    headers=cors,
                    body=json.dumps({
                        "jobId": f"job-{video_id}",
                        "status": "completed",
                        "translations": [{"id": "c1", "text": "你好世界"}],
                        "progress": {"percent": 100},
                    }),
                )
                return
        route.abort()

    page.route("**/*", route_handler)
    page.add_init_script(f"""
        localStorage.setItem('cue_enabled', 'true');
        localStorage.setItem('cue_onboarding_done', '1');
        localStorage.setItem('cue_work_mode', 'hub');
        localStorage.setItem('cue_api_endpoint', {json.dumps(API_BASE)});
        localStorage.setItem('cue_api_token', {json.dumps(TOKEN)});
        localStorage.setItem('cue_auto_translate', 'true');
        localStorage.setItem('cue_auto_pause_ready', 'false');
    """)
    page.goto(f"https://www.netflix.com/watch/{video_id}", wait_until="domcontentloaded")
    page.add_script_tag(path=SCRIPT)
    page.wait_for_function("() => Boolean(window.__cueTestContext)", timeout=5000)

    # Wait until either a job is submitted or cache is applied
    if library_versions:
        page.wait_for_function(
            "() => window.__cueTestContext.getAutoEvaluationState().status === 'cached'",
            timeout=5000,
        )
    else:
        page.wait_for_function(
            "() => ['translating', 'completed'].includes(window.__cueTestContext.getAutoEvaluationState().status)",
            timeout=5000,
        )

    state = page.evaluate("""() => ({
        evalState: window.__cueTestContext.getAutoEvaluationState(),
        origLang: window.__cueTestContext.getOriginalAudioLanguage(),
        cuesCount: window.__cueTestContext.getCues().length,
        priorityText: document.getElementById('nf-subtitles-v3')?.shadowRoot?.getElementById('auto-translate-target-label')?.textContent?.trim() || ''
    })""")
    ctx.close()
    return jobs, state


def _run_style_scenario(browser, script_code, pre_saved_style=None, click_reset=False):
    html = (
        PLAYER_TMPL
        .replace("__TRACKS__", "[]")
        .replace("__AUDIO_TRACKS__", "[]")
        .replace("__CURRENT_AUDIO__", "null")
        .replace("__MEDIA_URLS__", "[]")
    )
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    page = ctx.new_page()

    def route_handler(route):
        url = route.request.url
        parsed = urlparse(url)
        if parsed.netloc == "www.netflix.com":
            route.fulfill(status=200, content_type="text/html; charset=utf-8", body=html)
            return
        if url.startswith(API_BASE):
            cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*"}
            if route.request.method == "OPTIONS":
                route.fulfill(status=204, headers=cors)
                return
            route.fulfill(status=200, content_type="application/json", headers=cors, body=json.dumps({"providers": [], "versions": []}))
            return
        route.abort()

    page.route("**/*", route_handler)
    saved_js = f"localStorage.setItem('cue_sub_style', {json.dumps(pre_saved_style)});" if pre_saved_style is not None else "localStorage.removeItem('cue_sub_style');"
    page.add_init_script(f"""
        localStorage.setItem('cue_enabled', 'true');
        localStorage.setItem('cue_onboarding_done', '1');
        localStorage.setItem('cue_work_mode', 'hub');
        localStorage.setItem('cue_api_endpoint', {json.dumps(API_BASE)});
        localStorage.setItem('cue_api_token', {json.dumps(TOKEN)});
        localStorage.setItem('cue_auto_translate', 'false');
        {saved_js}
    """)
    page.goto("https://www.netflix.com/watch/81000099", wait_until="domcontentloaded")
    page.add_script_tag(path=SCRIPT)
    page.wait_for_function("() => Boolean(window.__cueTestContext)", timeout=5000)

    if click_reset:
        page.evaluate("""() => {
            const sr = document.getElementById('nf-subtitles-v3').shadowRoot;
            sr.getElementById('defaultStyle').click();
        }""")

    # Render a bilingual cue and wait for the 100ms render loop
    page.evaluate("""() => {
        window.__cueTestContext.applyTranslatedCues(
            [{ id: 'c1', startSec: 0, endSec: 10, text: 'Hello', origText: 'Hello' }],
            [{ id: 'c1', text: '你好' }]
        );
        const video = document.querySelector('video');
        if (video) {
            Object.defineProperty(video, 'currentTime', { value: 2, configurable: true });
        }
    }""")
    page.wait_for_function(
        "() => Boolean(document.getElementById('nf-subtitles-v3')?.shadowRoot?.querySelector('#caption .cue-line-sub'))",
        timeout=3000,
    )
    result = page.evaluate("""() => {
        const sr = document.getElementById('nf-subtitles-v3').shadowRoot;
        const sel = sr.getElementById('sel-sub-style');
        const options = Array.from(sel.options).map(o => ({ value: o.value, text: o.textContent.trim(), selected: o.selected }));
        const buttons = Array.from(sr.querySelectorAll('.sub-style-btn')).map(b => ({
            style: b.dataset.subStyle,
            active: b.classList.contains('active')
        }));
        const subEl = sr.querySelector('#caption .cue-line-sub');
        return {
            subStyle: window.__cueTestContext.getSubStyle(),
            selectValue: sel.value,
            options,
            buttons,
            statusText: sr.getElementById('status')?.textContent || '',
            renderedSubClass: subEl ? subEl.className : ''
        };
    }""")
    ctx.close()
    return result


def main():
    with open(SCRIPT, "r", encoding="utf-8") as f:
        script_code = f.read()
    with open(README, "r", encoding="utf-8") as f:
        readme_text = f.read()

    # Static version & doc checks
    assert "// @version      0.5.1" in script_code, "Userscript @version must be 0.5.1"
    assert "const VERSION = '0.5.1';" in script_code, "Userscript VERSION constant must be 0.5.1"
    assert "有效缓存 > 原声语言 > 日语 > 英语" in script_code, "Panel priority text must be updated"
    assert "有效缓存 > 原声语言 > 日语 > 英语" in readme_text, "README must document new priority order"
    assert "v0.5.1" in readme_text, "README must reference v0.5.1"

    both_tracks = [
        {"trackId": "t-ja-forced", "bcp47": "ja", "displayName": "Japanese (Forced)", "isForcedNarrative": True},
        {"trackId": "t-ja-sdh", "bcp47": "ja", "displayName": "Japanese [CC]", "isSDH": True},
        {"trackId": "t-ja", "bcp47": "ja", "displayName": "Japanese"},
        {"trackId": "t-en-forced", "bcp47": "en", "displayName": "English (Forced)", "isForcedNarrative": True},
        {"trackId": "t-en-sdh", "bcp47": "en", "displayName": "English [CC]", "isSDH": True},
        {"trackId": "t-en", "bcp47": "en", "displayName": "English"},
    ]

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            # 1a. Both JA & EN subtitles, original audio is EN, current selected dub is JA -> must pick EN regular
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000001,
                subtitle_tracks=both_tracks,
                audio_tracks=[
                    {"bcp47": "ja", "displayName": "Japanese", "isNative": False, "trackType": "PRIMARY"},
                    {"bcp47": "en", "displayName": "English [Original]", "isNative": True, "trackType": "PRIMARY"},
                ],
                current_audio={"bcp47": "ja", "displayName": "Japanese", "isNative": False},
            )
            assert len(jobs) == 1, f"Expected 1 job, got {len(jobs)}"
            assert jobs[0]["sourceLanguage"] == "en", f"Expected en, got {jobs[0]['sourceLanguage']}"
            assert jobs[0]["cues"][0]["text"] == "Hello world", f"Must pick regular EN over SDH/forced: {jobs[0]['cues']}"
            assert state["origLang"] == "en"
            assert "有效缓存 > 原声语言 > 日语 > 英语" in state["priorityText"]
            print("[PASS] 1a: EN original + JA dub selected -> picked regular EN subtitle")

            # 1b. Both JA & EN subtitles, original audio is JA -> must pick JA regular
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000002,
                subtitle_tracks=both_tracks,
                audio_tracks=[
                    {"bcp47": "ja", "displayName": "Japanese [Original]", "isNative": True, "trackType": "PRIMARY"},
                    {"bcp47": "en", "displayName": "English", "isNative": False, "trackType": "PRIMARY"},
                ],
                current_audio={"bcp47": "en", "displayName": "English", "isNative": False},
            )
            assert len(jobs) == 1 and jobs[0]["sourceLanguage"] == "ja", f"Expected ja, got {jobs}"
            assert jobs[0]["cues"][0]["text"] == "こんにちは"
            print("[PASS] 1b: JA original + EN dub selected -> picked regular JA subtitle")

            # 1c. Both JA & EN subtitles, original audio unknown -> fallback JA > EN -> JA
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000003,
                subtitle_tracks=both_tracks,
                audio_tracks=[],
            )
            assert len(jobs) == 1 and jobs[0]["sourceLanguage"] == "ja", f"Expected ja fallback, got {jobs}"
            assert state["origLang"] is None
            print("[PASS] 1c: Unknown original audio -> fallback to JA")

            # 1d. Both JA & EN subtitles, original audio Korean -> fallback JA > EN -> JA
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000004,
                subtitle_tracks=both_tracks,
                audio_tracks=[
                    {"bcp47": "ko", "displayName": "Korean [Original]", "isNative": True, "trackType": "PRIMARY"},
                    {"bcp47": "en", "displayName": "English", "isNative": False, "trackType": "PRIMARY"},
                ],
            )
            assert len(jobs) == 1 and jobs[0]["sourceLanguage"] == "ja", f"Expected ja fallback for ko, got {jobs}"
            assert state["origLang"] == "ko"
            print("[PASS] 1d: Korean original audio -> fallback to JA")

            # 1e. Fallback detection via localized displayName when isNative is absent
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000005,
                subtitle_tracks=both_tracks,
                audio_tracks=[
                    {"bcp47": "ja", "displayName": "日语"},
                    {"bcp47": "en", "displayName": "英语（原声）"},
                ],
            )
            assert len(jobs) == 1 and jobs[0]["sourceLanguage"] == "en", f"Expected en via displayName, got {jobs}"
            print("[PASS] 1e: Localized displayName '英语（原声）' detected as EN original")

            # 2. EN original audio, but only JA subtitle exists -> pick JA
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000006,
                subtitle_tracks=[
                    {"trackId": "t-ja", "bcp47": "ja", "displayName": "Japanese"},
                ],
                audio_tracks=[
                    {"bcp47": "en", "displayName": "English [Original]", "isNative": True, "trackType": "PRIMARY"},
                ],
            )
            assert len(jobs) == 1 and jobs[0]["sourceLanguage"] == "ja", f"Expected ja when only JA sub exists, got {jobs}"
            print("[PASS] 2: EN original with only JA subtitle -> picked JA")

            # 3. Cached Chinese version exists -> loads cache directly, no /jobs POST
            jobs, state = _run_auto_scenario(
                browser, script_code,
                video_id=81000007,
                subtitle_tracks=both_tracks,
                audio_tracks=[
                    {"bcp47": "en", "displayName": "English [Original]", "isNative": True, "trackType": "PRIMARY"},
                ],
                library_versions=[{
                    "versionId": "v-cached-zh",
                    "videoId": "81000007",
                    "targetLanguage": "zh-Hans",
                    "model": "claude/claude-sonnet-5(low)",
                    "cues": [{"id": "c1", "start": "00:00:01.000", "end": "00:00:09.000", "text": "缓存中文", "origText": "こんにちは"}],
                }],
            )
            assert len(jobs) == 0, f"Expected 0 jobs on cache hit, got {jobs}"
            assert state["evalState"]["status"] == "cached"
            assert state["cuesCount"] == 1
            print("[PASS] 3: Cached Chinese version loaded directly with 0 translation requests")

            # 4a. Clean settings -> gold default, UI options/buttons/caption consistent
            res = _run_style_scenario(browser, script_code, pre_saved_style=None)
            assert res["subStyle"] == "gold", f"Expected gold default, got {res}"
            assert res["selectValue"] == "gold"
            gold_opt = next(o for o in res["options"] if o["value"] == "gold")
            silver_opt = next(o for o in res["options"] if o["value"] == "silver")
            assert "(默认)" in gold_opt["text"], f"gold option must have (默认): {gold_opt}"
            assert "(默认)" not in silver_opt["text"], f"silver option must not have (默认): {silver_opt}"
            gold_btn = next(b for b in res["buttons"] if b["style"] == "gold")
            silver_btn = next(b for b in res["buttons"] if b["style"] == "silver")
            assert gold_btn["active"] and not silver_btn["active"], f"Active button mismatch: {res['buttons']}"
            assert "sub-style-gold" in res["renderedSubClass"], f"Caption must render sub-style-gold: {res}"
            print("[PASS] 4a: Clean settings -> gold default & UI consistent")

            # 4b. Saved silver preserved
            res_silver = _run_style_scenario(browser, script_code, pre_saved_style="silver")
            assert res_silver["subStyle"] == "silver"
            assert "sub-style-silver" in res_silver["renderedSubClass"]
            assert next(b for b in res_silver["buttons"] if b["style"] == "silver")["active"]
            print("[PASS] 4b: Saved silver preserved")

            # 4c. Saved pill preserved
            res_pill = _run_style_scenario(browser, script_code, pre_saved_style="pill")
            assert res_pill["subStyle"] == "pill"
            assert "sub-style-pill" in res_pill["renderedSubClass"]
            assert next(b for b in res_pill["buttons"] if b["style"] == "pill")["active"]
            print("[PASS] 4c: Saved pill preserved")

            # 4d. Click "恢复默认字幕样式" resets silver -> gold
            res_reset = _run_style_scenario(browser, script_code, pre_saved_style="silver", click_reset=True)
            assert res_reset["subStyle"] == "gold", f"Reset must restore gold: {res_reset}"
            assert "暖金撞色" in res_reset["statusText"], f"Reset status must mention 暖金撞色: {res_reset['statusText']}"
            assert "sub-style-gold" in res_reset["renderedSubClass"]
            assert next(b for b in res_reset["buttons"] if b["style"] == "gold")["active"]
            print("[PASS] 4d: Restore default style resets to gold & updates UI/status")
        finally:
            browser.close()

    print("\nALL DRY-408 TESTS PASSED")


if __name__ == "__main__":
    main()
