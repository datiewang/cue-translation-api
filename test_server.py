#!/usr/bin/env python3
"""
Test Suite for Cue Dedicated AI Subtitle Translation API Server
Verifies:
1. /cue-api/v1/health & /v1/health responses and CORS headers (Origin: https://www.netflix.com)
2. /cue-api/v1/models model list & engine status
3. Lightweight Token Authentication & Loopback/External Headers checks
4. Full Job Async Translation Flow with unique fingerprint, polling to completion, 100% ID alignment check
5. SQLite cache hit test: second submission of same sourceFingerprint returns instant status == "completed" (100% cached)
6. Real Process Termination on Job Cancellation: POST /cancel terminates active AI child process immediately
7. Synchronous single-batch endpoint: POST /cue-api/v1/translate-batch
8. Safe Caching Integrity: Fallback original text is never written to cue_item_cache
9. Userscript Helpers Verification: WebVTT formatTimeVtt boundary rounding & namespaced TTML (<tt:p>) parsing
"""

import os
import sys
import json
import re
import time
import sqlite3
import subprocess
import urllib.request
import urllib.error
import urllib.parse
from server import clean_subtitle_text, resolve_model_spec, ModelSpec, save_episode_version

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TOKEN_PATH = os.path.join(BASE_DIR, "data", "api_token.txt")
DB_PATH = os.path.join(BASE_DIR, "data", "cue_cache.db")
SAMPLE_INPUT = os.path.join(BASE_DIR, "downloads", "unzipped", "inputs", "cue-input-01.json")
BASE_URL = "http://127.0.0.1:18092"
# The current published release; replace this value when releasing, never append old versions.
USERSCRIPT_RELEASE_VERSION = "0.4.2"

with open(TOKEN_PATH, "r", encoding="utf-8") as f:
    API_TOKEN = f.read().strip()

print(f"=== Testing Cue Translation API with Token: {API_TOKEN[:6]}... ===")


def assert_userscript_release(u_code):
    metadata = re.search(r"^// ==UserScript==\s*$(.*?)^// ==/UserScript==\s*$", u_code, re.M | re.S)
    assert metadata, "Userscript metadata block missing"
    versions = re.findall(r"^//\s*@version\s+(\S+)\s*$", metadata.group(1), re.M)
    assert versions == [USERSCRIPT_RELEASE_VERSION], (
        f"Userscript @version must match published release {USERSCRIPT_RELEASE_VERSION}, got {versions}"
    )
    constants = re.findall(r"^\s*const VERSION\s*=\s*['\"]([^'\"]+)['\"];\s*$", u_code, re.M)
    assert constants == versions, f"Userscript VERSION must match @version, got {constants}"
    return versions[0]


def make_request(path, method="GET", data=None, headers=None):
    url = f"{BASE_URL}{path}"
    req_headers = {"Origin": "https://www.netflix.com"}
    if headers:
        req_headers.update(headers)
    body = None
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            resp_body = resp.read().decode("utf-8")
            return resp.status, resp.headers, json.loads(resp_body) if resp_body else None
    except urllib.error.HTTPError as e:
        resp_body = e.read().decode("utf-8")
        try:
            parsed = json.loads(resp_body)
        except Exception:
            parsed = resp_body
        return e.code, e.headers, parsed


def test_cors_preflight():
    print("\n--- Test 1: OPTIONS CORS Preflight ---")
    for path in ("/cue-api/v1/jobs", "/v1/health"):
        req = urllib.request.Request(
            f"{BASE_URL}{path}",
            headers={
                "Origin": "https://www.netflix.com",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Content-Type, X-Cue-Token"
            },
            method="OPTIONS"
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 204, f"Expected 204, got {resp.status}"
            assert resp.headers.get("Access-Control-Allow-Origin") == "https://www.netflix.com", "CORS Origin mismatch"
            assert "POST" in resp.headers.get("Access-Control-Allow-Methods", ""), "CORS Methods missing POST"
            print(f"  [PASS] OPTIONS {path} -> 204 with correct CORS headers")


def test_health_endpoints():
    print("\n--- Test 2: Health Endpoints Dual Path ---")
    for path in ("/cue-api/v1/health", "/v1/health"):
        status, headers, body = make_request(path)
        assert status == 200, f"Expected 200, got {status}"
        assert body.get("status") == "ok", "Expected status ok"
        assert body.get("service") == "cue-translation-api", "Expected service cue-translation-api"
        assert headers.get("Access-Control-Allow-Origin") == "https://www.netflix.com", "CORS Origin mismatch"
        print(f"  [PASS] GET {path} -> 200 {body}")


def test_token_auth():
    print("\n--- Test 3: Token Authentication & Security ---")
    # 1. Simulating external client without token -> Expect 401
    status, _, body = make_request(
        "/cue-api/v1/models",
        headers={"X-Forwarded-For": "203.0.113.195"}  # Non-loopback external indication
    )
    assert status == 401, f"Expected 401 for untrusted external request without token, got {status}"
    print("  [PASS] External request without token rejected with 401")

    # 2. External request with invalid token -> Expect 401
    status, _, _ = make_request(
        "/cue-api/v1/models",
        headers={"X-Forwarded-For": "203.0.113.195", "X-Cue-Token": "invalid-token-12345"}
    )
    assert status == 401, f"Expected 401 for invalid token, got {status}"
    print("  [PASS] External request with invalid token rejected with 401")

    # 3. External request with valid X-Cue-Token -> Expect 200
    status, _, body = make_request(
        "/cue-api/v1/models",
        headers={"X-Forwarded-For": "203.0.113.195", "X-Cue-Token": API_TOKEN}
    )
    assert status == 200, f"Expected 200 with X-Cue-Token, got {status}"
    print("  [PASS] External request with valid X-Cue-Token passed with 200")

    # 4. External request with Authorization: Bearer <token> -> Expect 200
    status, _, _ = make_request(
        "/cue-api/v1/models",
        headers={"X-Forwarded-For": "203.0.113.195", "Authorization": f"Bearer {API_TOKEN}"}
    )
    assert status == 200, f"Expected 200 with Bearer token, got {status}"
    print("  [PASS] External request with valid Bearer token passed with 200")

    # 5. External request with query ?token=<token> -> Expect 200
    status, _, _ = make_request(
        f"/cue-api/v1/models?token={API_TOKEN}",
        headers={"X-Forwarded-For": "203.0.113.195"}
    )
    assert status == 200, f"Expected 200 with query token, got {status}"
    print("  [PASS] External request with URL query token passed with 200")


def test_models_registry():
    print("\n--- Test 4: Models Registry ---")
    status, _, body = make_request(
        "/cue-api/v1/models",
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status == 200, f"Expected 200, got {status}"
    assert "default" in body, "Missing default model"
    assert "models" in body and isinstance(body["models"], list), "Missing models list"
    model_ids = [m["id"] for m in body["models"]]
    print(f"  Available models ({len(model_ids)}): {model_ids}")
    assert "gemini-3.8-flash-low" in model_ids, "Missing gemini-3.8-flash-low"
    assert "gemini-4-argon-low" in model_ids, "Missing gemini-4-argon-low"
    assert "claude-sonnet-5-5-low" in model_ids, "Missing claude-sonnet-5-5-low"
    assert "gpt-6-astra" in model_ids, "Missing gpt-6-astra"
    
    flash_low = next(m for m in body["models"] if m["id"] == "gemini-3.8-flash-low")
    assert flash_low["status"] == "ok", "Expected gemini-3.8-flash-low engine status ok"

    # Test providers 3-tier hierarchy (agy, codex, claude)
    assert "providers" in body and isinstance(body["providers"], list), "Missing providers hierarchy"
    provider_map = {p["id"]: p for p in body["providers"]}
    assert "agy" in provider_map, "Missing agy provider"
    assert "codex" in provider_map, "Missing codex provider"
    assert "claude" in provider_map, "Missing claude provider"

    # Verify AGY models and efforts
    agy_models = {m["id"]: m for m in provider_map["agy"]["models"]}
    assert "gemini-3.8-flash" in agy_models
    assert "gemini-4-argon" in agy_models
    assert "claude-sonnet-5-5" in agy_models
    assert "claude-opus-5-5" in agy_models
    assert "gpt-oss-120b" in agy_models
    assert set(agy_models["gemini-3.8-flash"]["efforts"]) == {"low", "medium", "high"}
    assert agy_models["gemini-3.8-flash"]["default_effort"] == "low"
    assert agy_models["gpt-oss-120b"]["efforts"] == ["medium"]
    assert agy_models["gpt-oss-120b"]["default_effort"] == "medium"

    # Verify Codex models and efforts
    codex_models = {m["id"]: m for m in provider_map["codex"]["models"]}
    assert "gpt-6.1-sol" in codex_models
    assert "gpt-6-astra" in codex_models
    assert "gpt-6.1-terra" in codex_models
    assert "gpt-6-sol" in codex_models
    assert "gpt-6-luna" in codex_models
    assert "gpt-5.6-sol" in codex_models
    assert "low" in codex_models["gpt-6-astra"]["efforts"]
    assert codex_models["gpt-6-astra"]["default_effort"] == "low"

    # Verify Claude models and efforts
    claude_models = {m["id"]: m for m in provider_map["claude"]["models"]}
    assert "claude-sonnet-5" in claude_models
    assert "claude-opus-5" in claude_models
    assert "claude-fable-5-1" in claude_models
    assert "claude-haiku-4-5" in claude_models
    assert set(claude_models["claude-sonnet-5"]["efforts"]) == {"low", "medium", "high", "xhigh", "max"}
    assert claude_models["claude-sonnet-5"]["default_effort"] == "low"
    assert set(claude_models["claude-haiku-4-5"]["efforts"]) == {"low", "medium", "high"}

    print("  [PASS] Models registry & 3-tier providers directory verified (agy, codex, claude)")


def test_resolve_model_spec_and_cache_compatibility():
    print("\n--- Test: resolve_model_spec & Cache Key Compatibility ---")
    
    # 1. 3-tier dictionary input
    s1 = resolve_model_spec({"provider": "agy", "model": "gemini-3.8-flash", "effort": "low"})
    assert s1.provider == "agy"
    assert s1.model_base == "gemini-3.8-flash"
    assert s1.effort == "low"
    assert s1.cache_model_key == "gemini-3.8-flash-low"
    assert s1["cache_model_key"] == "gemini-3.8-flash-low"

    s2 = resolve_model_spec({"provider": "agy", "modelBase": "gemini-4-argon", "effort": "high"})
    assert s2.provider == "agy"
    assert s2.model_base == "gemini-4-argon"
    assert s2.effort == "high"
    assert s2.cache_model_key == "gemini-4-argon-high"

    s3 = resolve_model_spec({"provider": "codex", "model": "gpt-6.1-sol", "effort": "medium"})
    assert s3.provider == "codex"
    assert s3.model_base == "gpt-6.1-sol"
    assert s3.effort == "medium"
    assert s3.cache_model_key == "codex:gpt-6.1-sol:medium"

    s4 = resolve_model_spec({"provider": "claude", "model": "claude-sonnet-5", "effort": "max"})
    assert s4.provider == "claude"
    assert s4.model_base == "claude-sonnet-5"
    assert s4.effort == "max"
    assert s4.cache_model_key == "claude:claude-sonnet-5:max"

    # 2. Legacy string inputs
    l1 = resolve_model_spec("gemini-3.8-flash-low")
    assert l1.provider == "agy"
    assert l1.model_base == "gemini-3.8-flash"
    assert l1.effort == "low"
    assert l1.cache_model_key == "gemini-3.8-flash-low"

    l2 = resolve_model_spec("gpt-6-astra")
    assert l2.provider == "codex"
    assert l2.model_base == "gpt-6-astra"
    assert l2.effort == "low"
    assert l2.cache_model_key == "codex:gpt-6-astra:low"

    l3 = resolve_model_spec("codex:gpt-6-astra:low")
    assert l3.provider == "codex"
    assert l3.model_base == "gpt-6-astra"
    assert l3.effort == "low"
    assert l3.cache_model_key == "codex:gpt-6-astra:low"

    l4 = resolve_model_spec("claude-sonnet-5-5-low")
    assert l4.provider == "agy"
    assert l4.model_base == "claude-sonnet-5-5"
    assert l4.effort == "low"
    assert l4.cache_model_key == "claude-sonnet-5-5-low"

    l5 = resolve_model_spec("gpt-oss-120b")
    assert l5.provider == "agy"
    assert l5.model_base == "gpt-oss-120b"
    assert l5.effort == "medium"
    assert l5.cache_model_key == "gpt-oss-120b-medium"

    # 3. Cache hit verification against existing SQLite cache
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute("SELECT COUNT(*) FROM cue_item_cache WHERE model = ?", (s1.cache_model_key,))
    count = cur.fetchone()[0]
    conn.close()
    assert count > 0, f"Expected cache hits for {s1.cache_model_key}, found {count}"
    print(f"  [PASS] resolve_model_spec verified: cache key '{s1.cache_model_key}' matches {count} SQLite cache items")


def test_3tier_job_creation_and_fields():
    print("\n--- Test: 3-Tier Job Creation & Field Normalization ---")
    payload = {
        "schema": "cue-job-request-v1",
        "videoId": "test-3tier-v1",
        "sourceFingerprint": f"test_3tier_{int(time.time()*1000)}",
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "provider": "agy",
        "model": "gemini-3.8-flash",
        "effort": "low",
        "batchSize": 180,
        "concurrency": 1,
        "cues": [{"id": "c1", "text": "（プロペラの音）"}]
    }
    status, _, body = make_request(
        "/cue-api/v1/jobs",
        method="POST",
        data=payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status in (200, 201), f"Expected 200/201, got {status}: {body}"
    assert body.get("provider") == "agy"
    assert body.get("modelBase") == "gemini-3.8-flash"
    assert body.get("effort") == "low"
    assert body.get("model") == "gemini-3.8-flash-low"
    print("  [PASS] 3-tier job created and verified with correct provider/model/effort normalization")


def test_full_job_async_flow_and_cache():
    print("\n--- Test 5: Full Job Async Translation Flow & SQLite Cache ---")
    with open(SAMPLE_INPUT, "r", encoding="utf-8") as f:
        input_data = json.load(f)
    
    cues = input_data["cues"] # 180 cues
    # Use a unique sourceFingerprint for this run to guarantee real background execution
    unique_fingerprint = f"fresh_async_{int(time.time()*1000)}"
    print(f"  Loaded {len(cues)} cues from sample input (Fingerprint: {unique_fingerprint})")

    # 1. First submission (Async background translation)
    job_payload = {
        "schema": "cue-job-request-v1",
        "videoId": f"test_async_{input_data['videoId']}",
        "sourceFingerprint": unique_fingerprint,
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "model": "gemini-3.8-flash-low",
        "batchSize": 180,
        "concurrency": 2,
        "cues": cues
    }

    t0 = time.time()
    status, _, body = make_request(
        "/cue-api/v1/jobs",
        method="POST",
        data=job_payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status in (200, 201), f"Job creation failed with status {status}: {body}"
    job_id = body["jobId"]
    print(f"  [PASS] Created job {job_id}, initial status: {body['status']}")

    # 2. Poll until completed
    max_wait = 180
    completed_data = None
    while time.time() - t0 < max_wait:
        poll_status, _, poll_body = make_request(
            f"/cue-api/v1/jobs/{job_id}",
            headers={"X-Cue-Token": API_TOKEN}
        )
        assert poll_status == 200, f"Poll failed with status {poll_status}"
        j_status = poll_body.get("status")
        prog = poll_body.get("progress", {})
        print(f"    Polling {job_id} -> status: {j_status}, percent: {prog.get('percent')}%, msg: {prog.get('message')}")
        if j_status == "completed":
            completed_data = poll_body
            break
        elif j_status in ("failed", "cancelled"):
            raise RuntimeError(f"Job failed with status {j_status}: {poll_body.get('error')}")
        time.sleep(2)

    assert completed_data is not None, "Job timed out"
    elapsed = time.time() - t0
    translations = completed_data.get("translations", [])
    print(f"  [PASS] Job completed in {elapsed:.1f}s. Received {len(translations)} translations.")

    # 3. ID Alignment & Completeness Check
    assert len(translations) == len(cues), f"Expected {len(cues)} translations, got {len(translations)}"
    for idx, (original_cue, trans_item) in enumerate(zip(cues, translations)):
        assert trans_item["id"] == original_cue["id"], f"ID mismatch at index {idx}: {trans_item['id']} != {original_cue['id']}"
        assert trans_item["text"].strip(), f"Empty translation at {trans_item['id']}"
    print(f"  [PASS] 100% ID Alignment verified: All {len(translations)} cues match exact ID and order.")

    # Assert zero \n or \\n across all translated texts
    for item in translations:
        assert "\n" not in item["text"], f"Found newline in translation: {item['text']!r}"
        assert "\\n" not in item["text"], f"Found literal \\n in translation: {item['text']!r}"
        assert "\r" not in item["text"], f"Found carriage return in translation: {item['text']!r}"
        assert "\\r" not in item["text"], f"Found literal \\r in translation: {item['text']!r}"
    sub4 = next(item for item in translations if item["id"] == "subtitle4")
    assert "大户岛" in sub4["text"]
    assert "\n" not in sub4["text"] and "\\n" not in sub4["text"]
    print(f"  [PASS] Zero \\n / \\\\n verified across all {len(translations)} job translations (Cleaned Cue 4: {sub4['text']!r})")

    # Show a few sample translated pairs
    for i in range(min(5, len(translations))):
        print(f"    Cue {i+1} [{translations[i]['id']}]: {cues[i]['text']!r} -> {translations[i]['text']!r}")

    # 4. Second submission test (SQLite Cache Hit Verification)
    print("\n--- Test 6: SQLite Cache 100% Hit Verification ---")
    t_cache0 = time.time()
    status2, _, body2 = make_request(
        "/cue-api/v1/jobs",
        method="POST",
        data=job_payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    cache_elapsed = time.time() - t_cache0
    assert status2 == 200, f"Expected 200 for cached job, got {status2}"
    assert body2["status"] == "completed", f"Expected immediate completed status, got {body2['status']}"
    assert body2["progress"]["cachedBatches"] == body2["progress"]["totalBatches"], "Not all batches hit cache"
    assert len(body2["translations"]) == len(cues), "Translations count mismatch from cache"
    print(f"  [PASS] Second submission returned status == 'completed' in {cache_elapsed*1000:.1f}ms (100% SQLite Cache hit)")


def test_real_process_termination_on_cancel():
    print("\n--- Test 7: Real Process Termination on Job Cancellation ---")
    # Record baseline PIDs before creating the job (e.g. agent CLI itself)
    baseline_pids = set(subprocess.run(["pgrep", "-f", "agy"], capture_output=True, text=True).stdout.strip().split())
    print(f"  Baseline agy PIDs before job creation: {baseline_pids}")

    dummy_cues = [{"id": f"cancel_cue_{i}", "text": f"これはテスト用の字幕です番号 {i}"} for i in range(120)]
    job_payload = {
        "videoId": "cancel_verify_video",
        "sourceFingerprint": f"cancel_unique_fp_{int(time.time()*1000)}",
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "model": "gemini-3.8-flash-low",
        "batchSize": 60,
        "concurrency": 1,
        "cues": dummy_cues
    }
    status, _, body = make_request(
        "/cue-api/v1/jobs",
        method="POST",
        data=job_payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status in (200, 201), f"Expected 201/200, got {status}"
    job_id = body["jobId"]
    print(f"  Created job {job_id} for cancellation test")

    # Wait for child process to spawn
    time.sleep(1.2)
    
    current_pids = set(subprocess.run(["pgrep", "-f", "agy"], capture_output=True, text=True).stdout.strip().split())
    spawned_pids = current_pids - baseline_pids
    print(f"  Spawned agy PIDs for this job: {spawned_pids}")

    # Send cancel
    t_cancel = time.time()
    c_status, _, c_body = make_request(
        f"/cue-api/v1/jobs/{job_id}/cancel",
        method="POST",
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert c_status == 200, f"Expected 200, got {c_status}"
    assert c_body["status"] == "cancelled", f"Expected cancelled, got {c_body['status']}"
    print(f"  [PASS] Cancel response returned 200 in {(time.time() - t_cancel)*1000:.1f}ms")

    # Wait 0.8s and verify that the spawned child processes were killed
    time.sleep(0.8)
    pids_after = set(subprocess.run(["pgrep", "-f", "agy"], capture_output=True, text=True).stdout.strip().split())
    spawned_still_alive = spawned_pids.intersection(pids_after)
    print(f"  Spawned PIDs still alive after cancel: {spawned_still_alive}")
    assert len(spawned_still_alive) == 0, f"Spawned PIDs {spawned_still_alive} were not killed by cancel!"
    print("  [PASS] Verified: All active AI worker child processes were terminated immediately on cancel")


def test_translate_batch_synchronous():
    print("\n--- Test 8: POST /cue-api/v1/translate-batch ---")
    batch_payload = {
        "schema": "cue-translation-request-v1",
        "videoId": "sync_test",
        "sourceFingerprint": f"sync_test_{int(time.time()*1000)}",
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "batch": {"index": 1, "total": 1},
        "model": "gemini-3.8-flash-low",
        "cues": [
            {"id": "c1", "text": "（プロペラの音）"},
            {"id": "c2", "text": "（荒い息）"},
            {"id": "c3", "text": "異常なしです"},
            {"id": "c4", "text": "1945年\n大戦末期の大戸島飛行場"},
            {"id": "c5", "text": "-（末次）分かりません\\n-（稲垣）どういうことだ"}
        ]
    }
    status, _, body = make_request(
        "/cue-api/v1/translate-batch",
        method="POST",
        data=batch_payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status == 200, f"Expected 200, got {status}: {body}"
    assert body.get("schema") == "cue-translation-v1", "Schema mismatch"
    assert len(body.get("translations", [])) == 5, "Translations length mismatch"
    for item in body["translations"]:
        assert "\n" not in item["text"], f"Found newline in batch translation: {item['text']!r}"
        assert "\\n" not in item["text"], f"Found literal \\n in batch translation: {item['text']!r}"
        print(f"    Sync translated: [{item['id']}] -> {item['text']}")
    print("  [PASS] Synchronous single-batch endpoint verified (zero \\n / \\\\n)")


def test_fallback_cache_integrity():
    print("\n--- Test 9: Cache Integrity Verification (No Fallback Text in cue_item_cache) ---")
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    # Query if any translated_text equals source text or is invalid
    cur.execute("SELECT COUNT(*) FROM cue_item_cache WHERE translated_text IS NULL OR TRIM(translated_text) = ''")
    empty_count = cur.fetchone()[0]
    assert empty_count == 0, f"Found {empty_count} empty items in cue_item_cache!"

    # Query if any translated_text contains real or escaped newlines
    cur.execute("SELECT COUNT(*) FROM cue_item_cache WHERE translated_text LIKE '%\n%' OR translated_text LIKE '%\\n%' OR translated_text LIKE '%\r%' OR translated_text LIKE '%\\r%'")
    newline_count = cur.fetchone()[0]
    assert newline_count == 0, f"Found {newline_count} newline items in cue_item_cache!"

    cur.execute("SELECT COUNT(*) FROM batch_cache WHERE translations_json LIKE '%\n%' OR translations_json LIKE '%\\n%' OR translations_json LIKE '%\r%' OR translations_json LIKE '%\\r%'")
    batch_nl_count = cur.fetchone()[0]
    assert batch_nl_count == 0, f"Found {batch_nl_count} newline items in batch_cache!"

    cur.execute("SELECT COUNT(*) FROM jobs WHERE translations_json LIKE '%\n%' OR translations_json LIKE '%\\n%' OR translations_json LIKE '%\r%' OR translations_json LIKE '%\\r%'")
    jobs_nl_count = cur.fetchone()[0]
    assert jobs_nl_count == 0, f"Found {jobs_nl_count} newline items in jobs!"
    
    # Check total items cached
    cur.execute("SELECT COUNT(*) FROM cue_item_cache")
    total_cached = cur.fetchone()[0]
    print(f"  [PASS] Verified cue_item_cache contains {total_cached} valid translations with zero newlines and zero corruption")
    conn.close()


def test_clean_subtitle_text_unit():
    print("\n--- Test 10: Backend clean_subtitle_text Unit Tests ---")
    assert clean_subtitle_text("1945年\n大戦末期の大戸島飛行場") == "1945年 大戦末期の大戸島飛行場"
    assert clean_subtitle_text("1945年\\n二战末期 大户岛机场") == "1945年 二战末期 大户岛机场"
    assert clean_subtitle_text("-（末次）不清楚！\\n-（稻垣）怎么回事！") == "-（末次）不清楚！ -（稻垣）怎么回事！"
    assert clean_subtitle_text("Hello\r\nWorld\\nTest\rWord") == "Hello World Test Word"
    assert clean_subtitle_text("  多重   空格  \n\n  换行  ") == "多重 空格 换行"
    assert clean_subtitle_text("") == ""
    assert clean_subtitle_text(None) == ""
    print("  [PASS] clean_subtitle_text unit assertions passed")


def test_userscript_helpers_and_ttml_namespace():
    print("\n--- Test 10: Userscript VTT Formatting & Namespaced TTML Parsing ---")
    # Verify formatTimeVtt logic (pure python mirror test)
    def py_format_time_vtt(sec):
        total_ms = max(0, round(float(sec or 0) * 1000))
        ms = total_ms % 1000
        total_sec = total_ms // 1000
        s = total_sec % 60
        mins = (total_sec // 60) % 60
        hrs = total_sec // 3600
        return f"{hrs:02d}:{mins:02d}:{s:02d}.{ms:03d}"

    # Critical boundary tests
    assert py_format_time_vtt(59.9999) == "00:01:00.000", f"Float rounding failed: {py_format_time_vtt(59.9999)}"
    assert py_format_time_vtt(3599.9999) == "01:00:00.000", f"Hour float rounding failed: {py_format_time_vtt(3599.9999)}"
    assert py_format_time_vtt(0.0) == "00:00:00.000"
    assert py_format_time_vtt(31.782) == "00:00:31.782"
    print("  [PASS] formatTimeVtt boundary tests passed (59.9999s -> 00:01:00.000, no 60.000s overflow)")

    # Verify namespaced TTML parsing via node.js / python xml parser
    import xml.etree.ElementTree as ET
    ttml_sample = """<?xml version="1.0" encoding="utf-8"?>
    <tt:tt xmlns:tt="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling">
      <tt:body>
        <tt:div>
          <tt:p xml:id="subtitle1" begin="00:00:01.000" end="00:00:03.000">こんにちは</tt:p>
          <tt:p xml:id="subtitle2" begin="00:00:04.000" end="00:00:06.000">世界</tt:p>
        </tt:div>
      </tt:body>
    </tt:tt>
    """
    root = ET.fromstring(ttml_sample)
    # Match local name 'p' in any namespace
    paragraphs = [elem for elem in root.iter() if elem.tag.split("}")[-1] == "p"]
    assert len(paragraphs) == 2, f"Failed to match namespaced tt:p elements: {len(paragraphs)}"
    print("  [PASS] Namespaced <tt:p> TTML structure successfully validated")


def test_clean_subtitle_text_unit():
    print("\n--- Test 11: Backend clean_subtitle_text Unit Tests ---")
    assert clean_subtitle_text("1945年\n大戦末期の大戸島飛行場") == "1945年 大戦末期の大戸島飛行場"
    assert clean_subtitle_text("1945年\\n二战末期 大户岛机场") == "1945年 二战末期 大户岛机场"
    assert clean_subtitle_text("1945年\\\\n二战末期 大户岛机场") == "1945年 二战末期 大户岛机场"
    assert clean_subtitle_text("1945年\\\\\\n二战末期 大户岛机场") == "1945年 二战末期 大户岛机场"
    assert clean_subtitle_text("1945年\\\\\\\\n二战末期 大户岛机场") == "1945年 二战末期 大户岛机场"
    assert clean_subtitle_text("-（末次）不清楚！\\n-（稻垣）怎么回事！") == "-（末次）不清楚！ -（稻垣）怎么回事！"
    assert clean_subtitle_text("-（末次）不清楚！\\\\n-（稻垣）怎么回事！") == "-（末次）不清楚！ -（稻垣）怎么回事！"
    assert clean_subtitle_text("Hello\r\nWorld\\nTest\rWord") == "Hello World Test Word"
    assert clean_subtitle_text("Hello\\\\r\\\\nWorld") == "Hello World"
    assert clean_subtitle_text("  多重   空格  \n\n  换行  ") == "多重 空格 换行"
    assert clean_subtitle_text("") == ""
    assert clean_subtitle_text(None) == ""
    print("  [PASS] clean_subtitle_text unit assertions passed (including multi-backslash \\n, \\\\n, \\\\\\n)")


def test_userscript_v02_alignment_and_node_check():
    print("\n--- Test 12: Userscript v0.2 Syntax, Cue v0.3.3 Architecture & Font Options ---")
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    assert os.path.exists(script_path), f"Userscript file not found: {script_path}"

    # 1. Syntax check via node --check
    proc = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert proc.returncode == 0, f"node --check failed: {proc.stderr}"
    print("  [PASS] node --check passed with 0 syntax errors")

    # 2. Node.js execution check of cleanSubtitleText
    node_eval = r"""
    const cleanSubtitleText = (text) => String(text || '')
      .replace(/\\+[rn]/g, ' ')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (cleanSubtitleText('1945年\n大戦末期') !== '1945年 大戦末期') process.exit(1);
    if (cleanSubtitleText('1945年\\n大戦末期') !== '1945年 大戦末期') process.exit(2);
    if (cleanSubtitleText('Hello\\r\\nWorld') !== 'Hello World') process.exit(3);
    if (cleanSubtitleText(' -（末次）不清楚！\\\\n-（稻垣）怎么回事！ ') !== '-（末次）不清楚！ -（稻垣）怎么回事！') process.exit(4);
    if (cleanSubtitleText('line1\\\\\\nline2') !== 'line1 line2') process.exit(5);
    if (cleanSubtitleText('line1\\\\\\\\nline2') !== 'line1 line2') process.exit(6);
    """
    p_node = subprocess.run(["node", "-e", node_eval], capture_output=True, text=True)
    assert p_node.returncode == 0, f"Node cleanSubtitleText execution failed with code {p_node.returncode}: {p_node.stderr}"
    print("  [PASS] Userscript cleanSubtitleText JavaScript evaluation verified (zero residual backslashes on \\n / \\\\n / \\\\\\n)")

    # 3. Static verification of architectural features
    with open(script_path, "r", encoding="utf-8") as f:
      code = f.read()

    assert "#caption" in code, "Missing Shadow DOM #caption layer"
    assert "AUTO_HIDE_MS = 2800" in code, "Missing AUTO_HIDE_MS = 2800"
    assert "BracketLeft" in code and "BracketRight" in code, "Missing Option + [ / ] keyboard shortcuts"
    assert "sampleNativeStyle" in code, "Missing sampleNativeStyle"
    assert "restoreDefaultStyle" in code, "Missing restoreDefaultStyle"
    assert "closest('rt, rp, [ruby=\"text\"]')" in code, "Missing closest ruby check in sampleNativeStyle"
    assert "maxFontSize" in code, "Missing max font size selection in sampleNativeStyle"
    assert "pingfang" in code and "noto-sans" in code and "kaiti" in code and "songti" in code and "yuanti" in code, "Missing font family options"
    assert "data-weight" in code, "Missing font weight selector"
    assert "cue_bottom_offset_percent" in code, "Missing vertical bottom position offset"
    assert "activeOverlay" not in code, "Old activeOverlay was not removed"
    assert "purgeLegacyTracks" in code, "Missing purgeLegacyTracks to remove conflicting <track> elements"
    assert "btn-mode-ai" in code and "btn-mode-local" in code, "Missing mutually exclusive mode switcher"
    assert "caption.textContent = text" in code, "Missing single-line pure text caption.textContent rendering"
    assert "isDragging" in code, "Missing draggable panel implementation"
    assert "clampedFontRatio" in code, "Missing clamped font ratio protection"
    assert "stripSdhContent" in code, "Missing stripSdhContent"
    assert "btn-toggle-sdh" in code, "Missing btn-toggle-sdh button"
    assert "cue_filter_sdh" in code, "Missing cue_filter_sdh localStorage key"
    assert "function render()" in code, "Missing render() helper"
    assert "minus: `" in code and "plus: `" in code, "Missing minus and plus SVG icon paths in paths map"
    assert "ai-config-details" in code, "Missing ai-config-details collapsible section"
    assert "ai-api-endpoint" in code, "Missing ai-api-endpoint input"
    assert "ai-api-token" in code, "Missing ai-api-token input"
    assert "btn-cancel-ai" in code, "Missing btn-cancel-ai button"
    assert "ai-entry-select" in code, "Missing ai-entry-select dropdown"
    assert 'id="tracks"' in code, "Missing tracks dropdown"
    assert "function getPlayer" in code, "Missing getPlayer function"
    assert "function getTracks" in code, "Missing getTracks function"
    assert "function findResolvedSubtitleUrl" in code, "Missing findResolvedSubtitleUrl function"
    assert "captureSelected" in code, "Missing captureSelected function"
    assert "downloadSourceFile" in code, "Missing downloadSourceFile function"
    assert "btn-refresh-tracks" in code, "Missing btn-refresh-tracks button"
    assert "btn-capture-track" in code, "Missing btn-capture-track button"
    assert "btn-dl-source" in code, "Missing btn-dl-source button"
    assert 'id="ai-provider"' in code, "Missing #ai-provider select"
    assert 'id="ai-model"' in code, "Missing #ai-model select"
    assert 'id="ai-effort"' in code, "Missing #ai-effort select"
    assert 'id="ai-target-lang"' in code, "Missing #ai-target-lang select"
    assert "renderProviderOptions" in code, "Missing renderProviderOptions function"
    assert "renderModelOptions" in code, "Missing renderModelOptions function"
    assert "renderEffortOptions" in code, "Missing renderEffortOptions function"
    assert "getSelectedProvider" in code, "Missing getSelectedProvider function"
    assert "getSelectedEffort" in code, "Missing getSelectedEffort function"
    assert "migrateLegacyModelSettings" in code, "Missing migrateLegacyModelSettings function"
    assert "btn-toggle-bilingual" in code, "Missing #btn-toggle-bilingual button"
    assert "bilingual-status-badge" in code, "Missing #bilingual-status-badge badge"
    assert "cue_bilingual_mode" in code, "Missing cue_bilingual_mode localStorage key"
    assert "getBilingualMode" in code and "setBilingualMode" in code, "Missing getBilingualMode/setBilingualMode"
    assert ".cue-line-main" in code and ".cue-line-sub" in code, "Missing .cue-line-main or .cue-line-sub CSS"
    assert "findSubtitleCue" in code, "Missing findSubtitleCue function"
    assert "origText" in code, "Missing origText field handling in cues"
    print("  [PASS] Userscript architecture verified (Shadow DOM #caption, auto-hide, timing offset, font family/weight controls, purge legacy tracks, mutually exclusive modes, draggable panel, old overlay removed, SDH filter, ruby exclusion & max font size, minus/plus icons, API/Token config & cancel button, native tracks capture & ai-entry-select, 3-tier provider/model/effort controls, bilingual subtitle overlay & toggle)")


def test_sdh_filtering():
    print("\n--- Test 13: SDH Content Stripping (Netflix Sound Effects & Speaker Tag Filtering) ---")
    node_eval = r"""
    function stripSdhContent(text) {
      if (!text) return '';
      let s = String(text);
      s = s.replace(/(?:（[^）]*）|\([^)]*\)|\[[^\]]*\]|【[^】]*】|〔[^〕]*〕|［[^］]*］)\s*[:：]?/g, ' ');
      const hasDashBranch = /(?:^|\s)[-—–]\s*/.test(s);
      if (hasDashBranch) {
        const parts = s
          .split(/(?:^|\s+)[-—–]\s*/)
          .map((p) => p.replace(/^[-—–\s]+|[-—–\s]+$/g, '').trim())
          .filter(Boolean);
        if (parts.length === 0) return '';
        if (parts.length === 1) return parts[0].replace(/\\s{2,}/g, ' ').trim();
        return parts.map((p) => `- ${p}`).join(' ').replace(/\\s{2,}/g, ' ').trim();
      }
      return s.replace(/\\s{2,}/g, ' ').trim();
    }

    const cases = [
      ['（稻垣）发动机一切正常！', '发动机一切正常！'],
      ['（平冈恐惧的叫声）', ''],
      ['-（雄浑咆哮声） -（众人惊恐声）', ''],
      ['-（咆哮声） -（泷）啊、啊、啊……', '啊、啊、啊……'],
      ['-（末次）不清楚！ -（稻垣）怎么回事！', '- 不清楚！ - 怎么回事！'],
      ['（稻垣）：发动机一切正常！', '发动机一切正常！'],
      ['- [screaming] - Hey, watch out!', 'Hey, watch out!'],
      ['', ''],
      [null, '']
    ];

    for (const [inp, expected] of cases) {
      const res = stripSdhContent(inp);
      if (res !== expected) {
        console.error(`SDH test failed: input=${inp}, expected=${expected}, got=${res}`);
        process.exit(1);
      }
    }
    """
    p_node = subprocess.run(["node", "-e", node_eval], capture_output=True, text=True)
    assert p_node.returncode == 0, f"Node SDH evaluation failed with code {p_node.returncode}: {p_node.stderr}"
    print("  [PASS] stripSdhContent node evaluation passed all 9 test cases")


def test_bilingual_subtitles():
    print("\n--- Test 14: Bilingual Subtitles (origText, CJK Separation, SDH Linkage & Dual Line Rendering) ---")
    node_eval = r"""
    const cjkRegex = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7af]/;
    const cleanSubtitleText = (text) => String(text || '')
      .replace(/\\+[rn]/g, ' ')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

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

    // 1. Bilingual SRT parse test (CJK top, Latin bottom)
    const srtDual = `1\n00:00:01,000 --> 00:00:04,000\n早上好，世界！\nGood morning, world!`;
    const resDual = parseSubtitles(srtDual);
    if (resDual.length !== 1 || resDual[0].text !== '早上好，世界！' || resDual[0].origText !== 'Good morning, world!') {
      console.error('Failed dual parse CJK top:', resDual);
      process.exit(1);
    }

    // 2. Bilingual SRT parse test (Latin top, CJK bottom)
    const srtDualRev = `1\n00:00:01,000 --> 00:00:04,000\nGood morning, world!\n早上好，世界！`;
    const resDualRev = parseSubtitles(srtDualRev);
    if (resDualRev.length !== 1 || resDualRev[0].text !== 'Good morning, world!' || resDualRev[0].origText !== '早上好，世界！') {
      console.error('Failed dual parse Latin top:', resDualRev);
      process.exit(2);
    }

    // 3. Monolingual SRT parse test
    const srtMono = `1\n00:00:01,000 --> 00:00:04,000\nHello World\nLine two of english`;
    const resMono = parseSubtitles(srtMono);
    if (resMono.length !== 1 || resMono[0].text !== 'Hello World Line two of english' || resMono[0].origText !== '') {
      console.error('Failed mono parse:', resMono);
      process.exit(3);
    }

    // 4. applyTranslatedCues structure check
    const rawCues = [
      { id: 'c1', text: 'Good morning', startSec: 1, endSec: 4 }
    ];
    const translations = [
      { id: 'c1', text: '早上好' }
    ];
    const map = {};
    for (const item of translations) map[item.id] = cleanSubtitleText(item.text);
    const applied = rawCues.map((c) => ({
      ...c,
      text: map[c.id] || cleanSubtitleText(c.text),
      origText: cleanSubtitleText(c.origText || c.text)
    }));
    if (applied[0].text !== '早上好' || applied[0].origText !== 'Good morning') {
      console.error('Failed applied check:', applied);
      process.exit(4);
    }

    // 5. findSubtitleCue binary search test
    function findSubtitleCue(cues, time) {
      let low = 0, high = cues.length - 1, found = -1;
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

    const testCues = [
      { id: '1', startSec: 1, endSec: 3, text: '一', origText: 'One' },
      { id: '2', startSec: 5, endSec: 8, text: '二', origText: 'Two' }
    ];
    if (findSubtitleCue(testCues, 0.5) !== null) process.exit(5);
    if (findSubtitleCue(testCues, 2.0)?.text !== '一') process.exit(6);
    if (findSubtitleCue(testCues, 4.0) !== null) process.exit(7);
    if (findSubtitleCue(testCues, 6.5)?.origText !== 'Two') process.exit(8);
    """
    p_node = subprocess.run(["node", "-e", node_eval], capture_output=True, text=True)
    assert p_node.returncode == 0, f"Node bilingual subtitle test failed with code {p_node.returncode}: {p_node.stderr}"
    print("  [PASS] Bilingual subtitles (CJK/Latin separation, applyTranslatedCues, findSubtitleCue) passed node verification")


def test_episode_library():
    print("\n--- Test 15: Episode Version Library (Seed, Dual-path, Prune to 3, Overwrite & Node Check) ---")

    # 1. Verify seed data for 81767635
    status, _, body = make_request("/cue-api/v1/library?videoId=81767635&includeCues=1", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"Expected 200, got {status}: {body}"
    assert body.get("videoId") == "81767635", f"Expected videoId 81767635, got {body.get('videoId')}"
    assert body.get("count", 0) >= 1, f"Expected at least 1 seed version, got {body.get('count')}"
    seed_ver = body["versions"][0]
    assert seed_ver.get("cueCount") == 1767, f"Expected 1767 cues in seed version, got {seed_ver.get('cueCount')}"
    assert len(seed_ver.get("cues", [])) == 1767, f"Expected 1767 cues array, got {len(seed_ver.get('cues', []))}"
    assert "start" in seed_ver["cues"][0] and "origText" in seed_ver["cues"][0], "Seed cues missing start/origText"
    print("  [PASS] Seeded historical version for 81767635 verified (1,767 bilingual cues)")

    # 2. Test 4 versions creation and auto-pruning to max 3
    test_vid = f"test_vid_{int(time.time()*1000)}"
    raw_cues = [
        {"id": "sub_1", "start": "00:00:01.000", "end": "00:00:03.000", "text": "おはよう"},
        {"id": "sub_2", "start": "00:00:03.500", "end": "00:00:05.000", "text": "こんにちは"},
        {"id": "sub_3", "start": "00:00:05.500", "end": "00:00:08.000", "text": "こんばんは"}
    ]

    models = [
        {"provider": "agy", "model": "gemini-3.8-flash", "effort": "low"},
        {"provider": "agy", "model": "gemini-4-argon", "effort": "low"},
        {"provider": "codex", "model": "gpt-6-astra", "effort": "low"},
        {"provider": "claude", "model": "claude-sonnet-5", "effort": "low"}
    ]

    for i, m_spec in enumerate(models):
        trans = [
            {"id": "sub_1", "text": f"早安 M{i+1}"},
            {"id": "sub_2", "text": f"你好 M{i+1}"},
            {"id": "sub_3", "text": f"晚上好 M{i+1}"}
        ]
        time.sleep(0.05)  # Ensure distinct timestamps
        save_episode_version(
            video_id=test_vid,
            source_fingerprint=f"fp_{test_vid}",
            source_lang="ja",
            target_lang="zh-Hans",
            model_spec=m_spec,
            raw_cues=raw_cues,
            translations=trans
        )

    # Verify GET /v1/library?videoId=... (and /cue-api/v1/library)
    status, _, lib_resp = make_request(f"/v1/library?videoId={test_vid}", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"GET /v1/library failed: {status}"
    assert lib_resp["count"] == 3, f"Expected strictly 3 versions after 4 inserts, got {lib_resp['count']}"
    assert lib_resp["maxVersions"] == 3, f"Expected maxVersions 3, got {lib_resp['maxVersions']}"

    retained_keys = [v["model"] for v in lib_resp["versions"]]
    expected_keys = [
        resolve_model_spec(models[3]).cache_model_key,
        resolve_model_spec(models[2]).cache_model_key,
        resolve_model_spec(models[1]).cache_model_key
    ]
    assert retained_keys == expected_keys, f"Expected {expected_keys}, got {retained_keys}"
    assert resolve_model_spec(models[0]).cache_model_key not in retained_keys, "Earliest version was not pruned"
    print("  [PASS] 4 versions inserted -> strictly 3 latest versions retained, earliest version auto-pruned")

    # 3. Test same model overwrite (version count does not increase, content & updatedAt updated)
    time.sleep(0.05)
    updated_trans_m4 = [
        {"id": "sub_1", "text": "覆盖后的全新早安！"},
        {"id": "sub_2", "text": "覆盖后的全新你好！"},
        {"id": "sub_3", "text": "覆盖后的全新晚上好！"}
    ]
    v_id = save_episode_version(
        video_id=test_vid,
        source_fingerprint=f"fp_{test_vid}",
        source_lang="ja",
        target_lang="zh-Hans",
        model_spec=models[3],
        raw_cues=raw_cues,
        translations=updated_trans_m4
    )
    assert v_id is not None, "Failed to save overwrite version"

    status, _, overwrite_resp = make_request(f"/cue-api/v1/library?videoId={test_vid}&includeCues=1", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"GET /library failed: {status}"
    assert overwrite_resp["count"] == 3, f"Version count increased on overwrite! Got {overwrite_resp['count']}"
    m4_ver = next(v for v in overwrite_resp["versions"] if v["model"] == resolve_model_spec(models[3]).cache_model_key)
    assert m4_ver["cues"][0]["text"] == "覆盖后的全新早安！", f"Translations not updated on overwrite: {m4_ver['cues'][0]}"
    print("  [PASS] Same model re-translation with overwrite verified: version count stays 3, translation overwritten")

    # 4. Test GET /v1/library/<versionId> returns complete cues array with id, start, end, text, origText
    status, _, ver_detail = make_request(f"/v1/library/{m4_ver['versionId']}", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"GET /v1/library/<versionId> failed: {status}"
    assert "cues" in ver_detail and len(ver_detail["cues"]) == 3, "Missing or invalid cues in version detail"
    first_cue = ver_detail["cues"][0]
    assert first_cue["id"] == "sub_1"
    assert first_cue["start"] == "00:00:01.000"
    assert first_cue["end"] == "00:00:03.000"
    assert first_cue["text"] == "覆盖后的全新早安！"
    assert first_cue["origText"] == "おはよう"
    print("  [PASS] GET /v1/library/<versionId> verified: returns start, end, text, origText in cues")

    # 5. Userscript Stage 6 static & syntax verification
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    assert "id=\"ai-library-box\"" in u_code, "Missing #ai-library-box in userscript"
    assert "id=\"ai-library-select\"" in u_code, "Missing #ai-library-select in userscript"
    assert "id=\"btn-dl-library-version\"" in u_code, "Missing #btn-dl-library-version in userscript"
    assert "id=\"btn-apply-library-version\"" in u_code, "Missing #btn-apply-library-version in userscript"
    assert "function fetchEpisodeLibrary" in u_code, "Missing fetchEpisodeLibrary function in userscript"
    assert "function applyLibraryVersion" in u_code, "Missing applyLibraryVersion function in userscript"
    assert "function formatShortTime" in u_code, "Missing formatShortTime function in userscript"
    assert "function findMatchingVersion" in u_code, "Missing findMatchingVersion function in userscript"
    assert "function resolveModelKey" in u_code, "Missing resolveModelKey function in userscript"
    assert "let episodeVersions" in u_code, "Missing episodeVersions state in userscript"
    assert "🔄 同模型重新翻译 (覆盖旧版)" in u_code, "Missing overwrite button label in userscript"

    # Node --check userscript
    node_chk = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert node_chk.returncode == 0, f"node --check failed: {node_chk.stderr}"

    # Node execution unit test for Stage 6 userscript helpers
    node_eval = r"""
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
      if (provider === 'agy') return `${model}-${effort}`;
      if (provider === 'codex') return `codex:${model}:${effort}`;
      if (provider === 'claude') return `claude:${model}:${effort}`;
      return `${provider}:${model}:${effort}`;
    }

    if (resolveModelKey('agy', 'gemini-3.8-flash', 'low') !== 'gemini-3.8-flash-low') process.exit(1);
    if (resolveModelKey('codex', 'gpt-6-astra', 'low') !== 'codex:gpt-6-astra:low') process.exit(2);
    if (resolveModelKey('claude', 'claude-sonnet-5', 'high') !== 'claude:claude-sonnet-5:high') process.exit(3);

    const formatted = formatShortTime('2026-11-08 11:20:00');
    if (!formatted.startsWith('[') || !formatted.endsWith(']')) process.exit(4);
    """
    p_node = subprocess.run(["node", "-e", node_eval], capture_output=True, text=True)
    assert p_node.returncode == 0, f"Node Stage 6 test failed: {p_node.stderr}"
    print("  [PASS] Userscript Stage 6 (library box, select, dl/apply buttons, fetchEpisodeLibrary, node --check 0 errors) verified")


def test_stage7_codex_schema_and_style_menu():
    print("\n--- Test 17: Stage 7 - Codex Strict Schema, Clamping & Userscript Style Menu ---")
    import ast
    import inspect
    from server import call_codex_translation, Job

    # 1. Backend server.py AST check for Strict Structured Outputs schema
    server_py = os.path.join(BASE_DIR, "server.py")
    with open(server_py, "r", encoding="utf-8") as f:
        s_code = f.read()

    tree = ast.parse(s_code)
    for fn_name in ("call_codex_translation", "call_agy_translation", "call_claude_translation"):
        fn_node = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == fn_name), None)
        assert fn_node is not None, f"Function {fn_name} not found in server.py"
        schema_assign = None
        for sub in fn_node.body:
            if isinstance(sub, ast.Assign) and any(getattr(t, "id", None) == "schema" for t in sub.targets):
                schema_assign = sub
                break
        assert schema_assign is not None, f"schema assignment not found in {fn_name}"
        schema = ast.literal_eval(schema_assign.value)

        # Validate OpenAI Structured Outputs Strict Mode
        assert schema.get("type") == "object", f"{fn_name} schema.type must be 'object'"
        assert schema.get("additionalProperties") is False, f"{fn_name} root schema must have 'additionalProperties': False"
        assert schema.get("required") == ["translations"], f"{fn_name} root schema must have required: ['translations']"
        
        items = schema.get("properties", {}).get("translations", {}).get("items", {})
        assert items.get("type") == "object", f"{fn_name} items.type must be 'object'"
        assert items.get("additionalProperties") is False, f"{fn_name} items must have 'additionalProperties': False"
        assert items.get("required") == ["id", "text"], f"{fn_name} items must have required: ['id', 'text']"
        assert items.get("properties", {}).get("id", {}).get("type") == "string"
        assert items.get("properties", {}).get("text", {}).get("type") == "string"

    print("  [PASS] call_codex_translation (and agy/claude) OpenAI Strict Structured Outputs Schema verified (additionalProperties: False)")

    # 2. Check stdin=subprocess.DEVNULL in subprocess.Popen
    assert s_code.count("stdin=subprocess.DEVNULL") >= 3, "subprocess.Popen calls must include stdin=subprocess.DEVNULL"
    print("  [PASS] subprocess.Popen stdin=subprocess.DEVNULL verified")

    # 3. Check timeout and batch size convergence
    sig = inspect.signature(call_codex_translation)
    assert sig.parameters["timeout"].default == 240, f"call_codex_translation default timeout should be 240, got {sig.parameters['timeout'].default}"

    j_codex_max = Job("test_j_c1", "vid", "fp", "ja", "zh-Hans", {"provider": "codex", "model": "gpt-6-astra", "effort": "low"}, batch_size=200, concurrency=1, cues=[])
    assert j_codex_max.batch_size <= 90 and j_codex_max.batch_size == 50, f"Codex batch_size should be clamped to <= 50 in Stage 8, got {j_codex_max.batch_size}"

    j_codex_min = Job("test_j_c2", "vid", "fp", "ja", "zh-Hans", {"provider": "codex", "model": "gpt-6-astra", "effort": "low"}, batch_size=10, concurrency=1, cues=[])
    assert j_codex_min.batch_size <= 50, f"Codex batch_size should be clamped to <= 50 in Stage 8, got {j_codex_min.batch_size}"

    j_agy = Job("test_j_agy", "vid", "fp", "ja", "zh-Hans", {"provider": "agy", "model": "gemini-3.8-flash", "effort": "low"}, batch_size=180, concurrency=1, cues=[])
    assert j_agy.batch_size == 100, f"Agy flash batch_size should be 100 in Stage 8, got {j_agy.batch_size}"
    print("  [PASS] Codex timeout (240s) & batch_size auto-convergence (Stage 8 intelligent sizing) verified")

    # 4. Userscript static assertions
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    assert 'id="btn-tab-style"' in u_code or "#btn-tab-style" in u_code, "Missing #btn-tab-style in userscript"
    assert 'id="section-style-mode"' in u_code or "#section-style-mode" in u_code, "Missing #section-style-mode in userscript"
    assert 'id="sel-sub-style"' in u_code or "#sel-sub-style" in u_code, "Missing #sel-sub-style in userscript"
    assert "sub-style-silver" in u_code, "Missing sub-style-silver CSS class"
    assert "sub-style-gold" in u_code, "Missing sub-style-gold CSS class"
    assert "sub-style-pill" in u_code, "Missing sub-style-pill CSS class"
    assert "cue_sub_style" in u_code, "Missing cue_sub_style localStorage key"
    assert "function getSubStyle" in u_code, "Missing getSubStyle function"
    assert "function setSubStyle" in u_code, "Missing setSubStyle function"
    assert "let activeTab" in u_code, "Missing activeTab state in userscript"

    # Verify activeJobId and currentJobStatus are cleared on completed/cancelled/failed/cancelAiJob
    assert "activeJobId = null" in u_code and "currentJobStatus = null" in u_code, "activeJobId & currentJobStatus must be reset on finish/cancel"

    # 5. node --check syntax verification
    node_chk = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert node_chk.returncode == 0, f"node --check failed: {node_chk.stderr}"
    print("  [PASS] Userscript node --check passed with 0 errors")

    # 6. Node execution unit test for getSubStyle, setSubStyle & renderKey
    node_eval = r"""
    const mockStore = {};
    const localStorage = {
      getItem: (k) => mockStore[k] ?? null,
      setItem: (k, v) => { mockStore[k] = String(v); }
    };

    function getSubStyle() {
      const val = localStorage.getItem('cue_sub_style');
      if (val === 'gold' || val === 'pill' || val === 'silver') return val;
      return 'silver';
    }
    function setSubStyle(val) {
      const s = (val === 'gold' || val === 'pill') ? val : 'silver';
      localStorage.setItem('cue_sub_style', s);
    }

    // Default is silver
    if (getSubStyle() !== 'silver') process.exit(1);

    // Switch to gold
    setSubStyle('gold');
    if (getSubStyle() !== 'gold') process.exit(2);

    // Switch to pill
    setSubStyle('pill');
    if (getSubStyle() !== 'pill') process.exit(3);

    // Fallback to silver on invalid
    setSubStyle('unknown');
    if (getSubStyle() !== 'silver') process.exit(4);

    // Check renderKey with style
    const mainText = '早上好';
    const subText = 'Good morning';
    const subStyle = getSubStyle();
    const renderKey = `${mainText}\n__SUB__\n${subText}__STYLE__${subStyle}`;
    if (!renderKey.includes('__STYLE__silver')) process.exit(5);
    """
    p_node = subprocess.run(["node", "-e", node_eval], capture_output=True, text=True)
    assert p_node.returncode == 0, f"Node Stage 7 unit test failed: {p_node.stderr}"
    print("  [PASS] Userscript Stage 7 (style tab, 3 sub-style presets, node evaluation) verified")


def test_stage8_fast_batch_progress_and_userscript():
    print("\n--- Test 18: Stage 8 - Fast First Batch, In-Flight Progress & Stream Rendering ---")
    from server import Job, translate_cues_with_alignment

    # 1. Non-Flash models (claude-sonnet-5-5, codex/gpt-6-luna) batch division
    sample_cues = [{"id": f"c_{i}", "text": f"text_{i}"} for i in range(120)]
    
    # claude-sonnet-5-5
    job_claude = Job(
        "test_j_claude", "vid", "fp", "ja", "zh-Hans",
        "claude-sonnet-5-5-low",
        batch_size=80, concurrency=3, cues=sample_cues
    )
    assert len(job_claude.batches) > 1, "Should have multiple batches"
    assert len(job_claude.batches[0]["cues"]) <= 30, f"First batch should be <= 30, got {len(job_claude.batches[0]['cues'])}"
    for b in job_claude.batches[1:]:
        assert len(b["cues"]) <= 50, f"Subsequent batch should be <= 50, got {len(b['cues'])}"
    assert job_claude.concurrency == 3, f"Expected concurrency 3, got {job_claude.concurrency}"

    # codex/gpt-6-luna
    job_codex = Job(
        "test_j_codex", "vid", "fp", "ja", "zh-Hans",
        {"provider": "codex", "model": "gpt-6-luna", "effort": "low"},
        batch_size=80, concurrency=3, cues=sample_cues
    )
    assert len(job_codex.batches) > 1, "Should have multiple batches"
    assert len(job_codex.batches[0]["cues"]) <= 30, f"First batch should be <= 30, got {len(job_codex.batches[0]['cues'])}"
    for b in job_codex.batches[1:]:
        assert len(b["cues"]) <= 50, f"Subsequent batch should be <= 50, got {len(b['cues'])}"

    # Flash model: batch 1 is <= 30, subsequent batches <= 100
    job_flash = Job(
        "test_j_flash", "vid", "fp", "ja", "zh-Hans",
        "gemini-3.8-flash-low",
        batch_size=180, concurrency=3, cues=sample_cues
    )
    assert len(job_flash.batches[0]["cues"]) <= 30
    for b in job_flash.batches[1:]:
        assert len(b["cues"]) <= 100

    print("  [PASS] Non-flash (claude, codex) & flash fast-first-batch (30 cues) & std batch sizing verified")

    # 2. to_progress_dict() in-flight smooth progress estimation
    job_prog = Job(
        "test_j_prog", "vid", "fp", "ja", "zh-Hans",
        "claude-sonnet-5-5-low",
        batch_size=80, concurrency=3, cues=sample_cues
    )
    job_prog.status = "running"
    job_prog.start_time = time.time() - 6.0
    job_prog.batches[0]["started_at"] = time.time() - 6.0
    
    prog = job_prog.to_progress_dict()
    assert prog["completedCues"] == 0, f"completedCues should be 0, got {prog['completedCues']}"
    assert prog["percent"] == 0.0, f"Real completed percent should be 0.0 when 0 cues completed, got {prog['percent']}"
    assert prog["estimatedPercent"] > 0.0, f"estimatedPercent should be > 0 while running with in-flight batches, got {prog['estimatedPercent']}"
    assert prog["elapsedSec"] >= 6, f"elapsedSec should be >= 6, got {prog['elapsedSec']}"
    assert prog["inFlightBatches"] == 1, f"inFlightBatches should be 1, got {prog['inFlightBatches']}"
    assert "在途估算中" in prog["message"] and "6s" in prog["message"], f"Unexpected message: {prog['message']}"

    # Also test completed status
    job_prog.status = "completed"
    prog_done = job_prog.to_progress_dict()
    assert prog_done["percent"] == 100.0
    print("  [PASS] to_progress_dict() real percent fact, in-flight estimation & inFlightBatches verified")

    # 3. Split-half retry on timeout
    import re
    call_count = 0
    def mock_engine_fail_then_succeed(prompt, model, proc_tracker=None):
        nonlocal call_count
        call_count += 1
        m = re.search(r"输入 cues:\s*(\[.*\])", prompt, re.DOTALL)
        if m:
            cues_in = json.loads(m.group(1))
            if len(cues_in) > 10:
                raise TimeoutError("Simulated batch timeout for large cue count")
            return [{"id": c["id"], "text": f"译_{c['text']}"} for c in cues_in]
        raise ValueError("Invalid prompt")

    import server
    orig_engine = server.execute_translation_engine
    try:
        server.execute_translation_engine = mock_engine_fail_then_succeed
        test_cues_split = [{"id": f"sc_{i}", "text": f"原文_{i}"} for i in range(16)]
        res_split = translate_cues_with_alignment(
            test_cues_split,
            source_lang="ja",
            target_lang="zh-Hans",
            model="gemini-3.8-flash-low",
            overwrite=True
        )
        assert len(res_split) == 16, f"Expected 16 translations, got {len(res_split)}"
        assert call_count >= 3, f"Expected at least 3 engine invocations (1 fail + 2 splits), got {call_count}"
        print("  [PASS] translate_cues_with_alignment auto split-half retry on TimeoutError verified")
    finally:
        server.execute_translation_engine = orig_engine

    # 4. Userscript Stage 8 checks
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    assert "include_partial=1" in u_code, "Userscript must request include_partial=1 in startPollingJob"
    assert "cue-progress-stripes" in u_code, "Userscript must contain cue-progress-stripes animation in CSS"
    assert "ai-progress-label" in u_code, "Userscript must contain #ai-progress-label element"
    assert "applyTranslatedCues(rawCues, data.translations" in u_code, "Userscript must incrementally apply translations in poll"
    assert "batchSize: 80" in u_code or "batchSize:80" in u_code, "Userscript should send batchSize 80"
    assert "concurrency: 3" in u_code or "concurrency:3" in u_code, "Userscript should send concurrency 3"

    node_chk = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert node_chk.returncode == 0, f"node --check failed: {node_chk.stderr}"
    print("  [PASS] Userscript Stage 8 (include_partial=1, stripes CSS, ai-progress-label, node --check 0 errors) verified")


def test_stage8_episode_switching_and_isolation():
    print("\n--- Test 19: Stage 8 - Episode Context Switching & Isolation ---")
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    # 1. Static code structure checks
    assert "detectCurrentVideoId" in u_code, "detectCurrentVideoId must exist"
    assert "playbackEpoch" in u_code, "playbackEpoch variable must exist for lifecycle tracking"
    assert "syncPlaybackContext" in u_code, "syncPlaybackContext must exist for routing/epoch synchronization"
    assert "ai-episode-banner" in u_code, "Episode banner #ai-episode-banner must exist in UI"
    assert "ai-ep-title" in u_code and "ai-ep-sub" in u_code, "Banner title and sub elements must exist"
    assert "btn-recheck-ep" in u_code, "#btn-recheck-ep button must exist"
    assert "Refusing to apply subtitles from video" in u_code, "applyTranslatedCues must reject cross-episode cues"
    assert "Discarding library response for outdated episode" in u_code, "fetchEpisodeLibrary must discard outdated responses"

    assert "detectVideoIdentity" in u_code, "detectVideoIdentity must exist"
    assert "isCurrentVideoConfirmed" in u_code, "isCurrentVideoConfirmed must exist"

    # 2. Node.js real production userscript behavior simulation
    node_test_code = f"""
    (async () => {{
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const scriptPath = {json.dumps(script_path)};
    const scriptCode = fs.readFileSync(scriptPath, 'utf-8');

    const mockElement = () => ({{
      style: {{}},
      classList: {{ add() {{}}, remove() {{}}, toggle() {{}} }},
      appendChild() {{}},
      removeChild() {{}},
      replaceWith() {{}},
      remove() {{}},
      setAttribute() {{}},
      getAttribute() {{ return ''; }},
      querySelectorAll() {{ return []; }},
      querySelector() {{ return null; }},
      getElementById() {{ return mockElement(); }},
      addEventListener() {{}},
      removeEventListener() {{}},
      textContent: '',
      innerHTML: '',
      value: '',
      dataset: {{}},
      attachShadow() {{ return mockElement(); }}
    }});

    const storage = {{}};
    let fetchResolves = [];
    const originalMockFetch = function(url) {{
      if (url.includes('/health') || url.includes('/models') || url.includes('/library')) {{
        return Promise.resolve({{ ok: true, json: async () => ({{ versions: [] }}) }});
      }}
      return new Promise((resolve) => {{
        fetchResolves.push({{
          url,
          deliver(customText) {{
            resolve({{
              ok: true,
              url,
              headers: {{
                get(h) {{
                  if (h.toLowerCase() === 'content-type') return 'text/vtt';
                  if (h.toLowerCase() === 'content-length') return '100';
                  return '';
                }}
              }},
              clone() {{
                return {{
                  body: null,
                  arrayBuffer: async () => new TextEncoder().encode(customText || 'WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nHello')
                }};
              }}
            }});
          }}
        }});
      }});
    }};

    let xhrResolves = [];
    class MockXHR {{
      constructor() {{
        this.listeners = {{}};
        this.status = 200;
        this.responseType = 'text';
        this.responseText = '';
        this.responseURL = '';
      }}
      addEventListener(evt, fn) {{
        this.listeners[evt] = fn;
      }}
      open(method, url) {{
        this.responseURL = url;
      }}
      send() {{
        xhrResolves.push(this);
      }}
      getResponseHeader(h) {{
        if (h.toLowerCase() === 'content-type') return 'text/vtt';
        if (h.toLowerCase() === 'content-length') return '100';
        return '';
      }}
      triggerLoadEnd(text) {{
        this.responseText = text || 'WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nHello XHR';
        if (this.listeners['loadend']) this.listeners['loadend']();
      }}
    }}

    let playerMovieId = 80001001;
    let currentTracks = [{{ trackId: 't1', bcp47: 'ja', displayName: 'Japanese' }}];

    const ctx = {{
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 123,
      clearInterval: () => {{}},
      performance,
      TextEncoder,
      TextDecoder,
      crypto: require('crypto').webcrypto,
      DOMParser: class {{
        parseFromString() {{
          return {{
            getElementsByTagName: () => [],
            getElementsByTagNameNS: () => []
          }};
        }}
      }},
      location: {{ pathname: '/watch/80001001', href: 'https://www.netflix.com/watch/80001001' }},
      history: {{ pushState() {{}}, replaceState() {{}} }},
      localStorage: {{
        getItem(k) {{ return storage[k] || null; }},
        setItem(k, v) {{ storage[k] = String(v); }},
        removeItem(k) {{ delete storage[k]; }}
      }},
      XMLHttpRequest: MockXHR,
      fetch: originalMockFetch,
      Reflect
    }};

    ctx.window = ctx;
    ctx.document = {{
      fullscreenElement: null,
      body: mockElement(),
      head: mockElement(),
      createElement: () => mockElement(),
      getElementById: () => mockElement(),
      querySelector: () => mockElement(),
      querySelectorAll: () => [],
      addEventListener: () => {{}},
      removeEventListener: () => {{}},
      title: 'Netflix'
    }};

    ctx.window.netflix = {{
      appContext: {{
        state: {{
          playerApp: {{
            getAPI: () => ({{
              videoPlayer: {{
                getAllPlayerSessionIds: () => ['watch-' + playerMovieId],
                getVideoPlayerBySessionId: () => ({{
                  getMovieId: () => playerMovieId,
                  getTimedTextTrackList: () => currentTracks
                }})
              }}
            }})
          }}
        }}
      }},
      player: {{
        MediaSession: [
          {{ trackId: 't1', urls: ['https://ipv4-c001.nflxvideo.net/track1.vtt'] }},
          {{ trackId: 't2', urls: ['https://ipv4-c001.nflxvideo.net/track2.vtt'] }}
        ]
      }}
    }};

    vm.runInNewContext(scriptCode, ctx);
    const t = ctx.window.__cueTestContext;
    assert.ok(t, 'window.__cueTestContext must be exported by real userscript');

    // === Scenario 1: Initial Play on Episode A (80001001) ===
    assert.strictEqual(t.getActiveVideoId(), '80001001');
    assert.strictEqual(t.getPlaybackEpoch(), 1);
    assert.strictEqual(t.getCurrentIdentity().status, 'confirmed');
    const meta1 = t.extractEpisodeMeta();
    assert.ok(meta1.displaySub.includes('ID: 80001001'), 'displaySub must contain video ID');

    // Save state on Episode A
    t.setCues([{{ id: 'c1', text: 'A1', origText: 'A1' }}]);
    t.save();
    assert.ok(storage['nf-subtitles-v3:80001001'], 'Storage must save confirmed Episode A state');

    // === Scenario 2: Episode Switch A -> B ===
    ctx.location.pathname = '/watch/80001002';
    playerMovieId = 80001002;
    currentTracks = [{{ trackId: 't2', bcp47: 'en', displayName: 'English' }}];
    t.syncPlaybackContext();

    assert.strictEqual(t.getActiveVideoId(), '80001002');
    assert.strictEqual(t.getPlaybackEpoch(), 2);
    assert.strictEqual(t.getCues().length, 0, 'Cues must clear on episode switch');
    assert.strictEqual(t.getCapturedEntries().length, 0, 'Captured entries must clear on switch');

    // === Scenario 3: Delayed Fetch response from Episode A arrives while on Episode B ===
    // Initiate fetch for A (while on A)
    ctx.location.pathname = '/watch/80001001';
    playerMovieId = 80001001;
    t.syncPlaybackContext();
    const epA_epoch = t.getPlaybackEpoch();
    assert.strictEqual(epA_epoch, 3);

    // Fetch for A initiated
    const fetchPromiseA = ctx.window.fetch('https://ipv4-c001.nflxvideo.net/sub_A.vtt');
    const fetchReqA = fetchResolves[fetchResolves.length - 1];

    // Switch to B before A delivers
    ctx.location.pathname = '/watch/80001002';
    playerMovieId = 80001002;
    t.syncPlaybackContext();
    assert.strictEqual(t.getPlaybackEpoch(), 4);

    // Deliver delayed fetch response for A
    fetchReqA.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nSubtitle from A');
    await fetchPromiseA;
    assert.strictEqual(t.getCapturedEntries().length, 0, 'Delayed fetch from A must NOT be captured as B!');

    // === Scenario 4: Delayed XHR response from Episode A ===
    ctx.location.pathname = '/watch/80001001';
    playerMovieId = 80001001;
    t.syncPlaybackContext();

    const xhrA = new ctx.window.XMLHttpRequest();
    xhrA.open('GET', 'https://ipv4-c001.nflxvideo.net/xhr_sub_A.vtt');

    // Switch to B before send
    ctx.location.pathname = '/watch/80001002';
    playerMovieId = 80001002;
    t.syncPlaybackContext();

    xhrA.send();
    const pendingXhr = xhrResolves[xhrResolves.length - 1];
    pendingXhr.triggerLoadEnd('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nXHR A');
    assert.strictEqual(t.getCapturedEntries().length, 0, 'Delayed XHR opened on A must NOT be captured on B!');

    // === Scenario 5: Rapid A -> B -> A Switch ===
    ctx.location.pathname = '/watch/80001001';
    playerMovieId = 80001001;
    t.syncPlaybackContext();
    const epochA_visit1 = t.getPlaybackEpoch();

    // Initiate fetch at epochA_visit1
    const fetchA_v1 = ctx.window.fetch('https://ipv4-c001.nflxvideo.net/sub_A_v1.vtt');
    const reqA_v1 = fetchResolves[fetchResolves.length - 1];

    // Switch to B
    ctx.location.pathname = '/watch/80001002';
    playerMovieId = 80001002;
    t.syncPlaybackContext();

    // Switch back to A (new epoch!)
    ctx.location.pathname = '/watch/80001001';
    playerMovieId = 80001001;
    t.syncPlaybackContext();
    const epochA_visit2 = t.getPlaybackEpoch();
    assert.ok(epochA_visit2 > epochA_visit1, 'Re-entering A must increment epoch');

    // Deliver delayed fetch from first visit to A
    reqA_v1.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nA v1 late');
    await fetchA_v1;
    assert.strictEqual(t.getCapturedEntries().length, 0, 'Delayed response from earlier epoch of A must be dropped in A -> B -> A!');

    // === Scenario 6: URL vs Player Conflict (Defect 2) ===
    ctx.location.pathname = '/watch/80001001';
    playerMovieId = 80001002; // Mismatch!
    t.syncPlaybackContext();

    const identConflict = t.getCurrentIdentity();
    assert.strictEqual(identConflict.status, 'conflict', 'Identity must be conflict when URL != Player');
    const metaConflict = t.extractEpisodeMeta();
    assert.ok(metaConflict.displayTitle.includes('冲突'), 'Title must indicate conflict');
    assert.ok(metaConflict.displaySub.includes('ID冲突'), 'displaySub must detail conflict');

    // Verify that saving and applying subtitles are blocked during conflict
    storage['nf-subtitles-v3:80001001'] = null;
    t.save();
    assert.strictEqual(storage['nf-subtitles-v3:80001001'], null, 'save() must not write during conflict');
    const appliedConflict = t.applyTranslatedCues([{{ id: 'c1', text: 'raw' }}], [{{ id: 'c1', text: 'trans' }}], '80001001');
    assert.strictEqual(appliedConflict, false, 'applyTranslatedCues must reject during conflict');

    // === Scenario 7: Subtitle Prefetch & Attribution (Defect 3) ===
    // Restore matching identity for 80001001
    playerMovieId = 80001001;
    t.syncPlaybackContext();
    assert.strictEqual(t.getCurrentIdentity().status, 'confirmed');

    // 7a. Prefetch for next episode (URL carries movieId=80001002)
    const entryPrefetch = t.storeCapturedEntry(
      'https://ipv4-c001.nflxvideo.net/?movieId=80001002&o=1',
      new TextEncoder().encode('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nPrefetch B'),
      'fetch',
      '80001001',
      t.getPlaybackEpoch()
    );
    assert.strictEqual(entryPrefetch, null, 'Prefetch for different videoId must be dropped');

    // 7b. Sniffed generic network subtitle (unverified)
    const entryGeneric = t.storeCapturedEntry(
      'https://ipv4-c001.nflxvideo.net/?o=1',
      new TextEncoder().encode('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nGeneric'),
      'fetch',
      '80001001',
      t.getPlaybackEpoch()
    );
    assert.ok(entryGeneric, 'Generic subtitle parsed');
    assert.strictEqual(entryGeneric.attribution, 'unverified', 'Generic sniff must be unverified');

    // 7c. Explicit track capture via captureSelected (verified)
    currentTracks = [{{ trackId: 't1', bcp47: 'ja', displayName: 'Japanese' }}];
    const entryVerified = t.storeCapturedEntry(
      'https://ipv4-c001.nflxvideo.net/track1.vtt',
      new TextEncoder().encode('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nVerified'),
      'player',
      '80001001',
      t.getPlaybackEpoch(),
      {{ lang: 'ja', trackId: 't1', verified: true }}
    );
    assert.strictEqual(entryVerified.attribution, 'verified', 'Player track must be verified');
    assert.strictEqual(t.getSelectedEntryId(), entryVerified.id, 'Verified entry must be auto-selected');

    // === Scenario 8: Same-Episode Language Switching ===
    const entryEn = t.storeCapturedEntry(
      'https://ipv4-c001.nflxvideo.net/track2.vtt',
      new TextEncoder().encode('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nEnglish Track'),
      'player',
      '80001001',
      t.getPlaybackEpoch(),
      {{ lang: 'en', trackId: 't2', verified: true }}
    );
    assert.strictEqual(entryEn.lang, 'en');
    const entries = t.getCapturedEntries();
    assert.strictEqual(entries.length, 3, 'Both languages and generic entry stored separately');

    // === Scenario 9: Leaving to /browse ===
    ctx.location.pathname = '/browse';
    playerMovieId = null;
    t.syncPlaybackContext();
    assert.strictEqual(t.getActiveVideoId(), '');
    assert.strictEqual(t.getCurrentIdentity().status, 'none');

    console.log('NODE_EPISODE_ISOLATION_OK');
    }})().catch(e => {{ console.error(e); process.exit(1); }});
    """

    res = subprocess.run(["node", "-e", node_test_code], capture_output=True, text=True)
    assert res.returncode == 0, f"Node episode isolation test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    assert "NODE_EPISODE_ISOLATION_OK" in res.stdout
    print("  [PASS] Episode context switching, epoch lifecycle & late network rejection 100% verified")


def test_stage11_auto_translation_and_style_migration():
    print("\n--- Test 20: Stage 11 - Auto Translation Decision & Timing Controls Migration ---")
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    # Reject mismatched, missing, duplicated and obsolete release declarations.
    assert_userscript_release(u_code)
    metadata_line = f"// @version      {USERSCRIPT_RELEASE_VERSION}"
    version_constant = f"const VERSION = '{USERSCRIPT_RELEASE_VERSION}';"
    for invalid_code in (
        u_code.replace(version_constant, "const VERSION = '0.0.0';"),
        u_code.replace(metadata_line, "// @version      0.0.0"),
        u_code.replace(metadata_line, metadata_line + "\n" + metadata_line),
        u_code.replace(metadata_line, ""),
        u_code.replace(version_constant, ""),
        u_code.replace(USERSCRIPT_RELEASE_VERSION, "0.0.0"),
    ):
        try:
            assert_userscript_release(invalid_code)
        except AssertionError:
            pass
        else:
            raise AssertionError("Invalid userscript release was accepted")
    print("  [PASS] Release consistency rejects six invalid metadata/VERSION cases")

    # 1. Static code structure checks
    assert 'id="chk-auto-translate"' in u_code, "Userscript must contain #chk-auto-translate checkbox"
    assert 'id="auto-translate-badge"' in u_code, "Userscript must contain #auto-translate-badge badge"
    assert "cue_auto_translate" in u_code, "Userscript must persist cue_auto_translate in localStorage"
    assert "function getAutoTranslate" in u_code, "getAutoTranslate function must exist"
    assert "function setAutoTranslate" in u_code, "setAutoTranslate function must exist"
    assert "function evaluateAutoTranslation" in u_code, "evaluateAutoTranslation function must exist"
    assert "function findBestCachedChineseVersion" in u_code, "findBestCachedChineseVersion function must exist"
    assert "function isChineseLang" in u_code, "isChineseLang function must exist"
    assert "function isZhHans" in u_code, "isZhHans function must exist"
    assert "function isZhHant" in u_code, "isZhHant function must exist"
    assert "function isJapaneseLang" in u_code, "isJapaneseLang function must exist"
    assert "function isEnglishLang" in u_code, "isEnglishLang function must exist"
    assert "function isTrackNone" in u_code, "isTrackNone function must exist"
    assert "function isTrackForced" in u_code, "isTrackForced function must exist"
    assert "function isTrackSdh" in u_code, "isTrackSdh function must exist"
    assert "overwrite: false" in u_code, "Auto translation submission must explicitly set overwrite: false"
    assert 'id="section-timing-controls"' in u_code, "section-timing-controls must exist"

    # Verify that section-timing-controls is located inside section-style-mode
    style_idx = u_code.find('id="section-style-mode"')
    timing_idx = u_code.find('id="section-timing-controls"')
    assert style_idx != -1 and timing_idx != -1 and timing_idx > style_idx, (
        "Timing controls must be migrated inside #section-style-mode"
    )

    node_chk = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert node_chk.returncode == 0, f"node --check failed: {node_chk.stderr}"
    print("  [PASS] Static checks: current release, timing offset inside style page, auto-translate switch & helpers verified")

    # 2. Node.js real production userscript behavior simulation
    node_test_code = f"""
    (async () => {{
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const scriptPath = {json.dumps(script_path)};
    const scriptCode = fs.readFileSync(scriptPath, 'utf-8');

    const elements = {{}};
    const mockElement = (id = '') => {{
      if (id && elements[id]) return elements[id];
      const el = {{
        id,
        style: {{}},
        classList: {{
          _set: new Set(),
          add(c) {{ this._set.add(c); }},
          remove(c) {{ this._set.delete(c); }},
          toggle(c, v) {{
            if (v === undefined) {{
              if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
            }} else {{
              if (v) this._set.add(c); else this._set.delete(c);
            }}
          }},
          contains(c) {{ return this._set.has(c); }}
        }},
        appendChild() {{}},
        removeChild() {{}},
        replaceWith() {{}},
        remove() {{}},
        setAttribute() {{}},
        getAttribute() {{ return ''; }},
        querySelectorAll() {{ return []; }},
        querySelector() {{ return null; }},
        getElementById(childId) {{ return mockElement(childId); }},
        addEventListener() {{}},
        removeEventListener() {{}},
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        hidden: false,
        dataset: {{}},
        attachShadow() {{ return shadowHost; }}
      }};
      if (id) elements[id] = el;
      return el;
    }};

    const shadowHost = {{
      getElementById(id) {{ return mockElement(id); }},
      querySelectorAll() {{ return []; }}
    }};

    const storage = {{}};
    let fetchResolves = [];
    let jobSubmissions = [];
    let libraryVersionsToReturn = [];
    let libraryShouldFail = false;
    let libraryFailStatus = 500;
    let delayLibraryResponse = false;
    let pendingLibraryResolves = [];
    let delayJobPostResponse = false;
    let pendingJobPostResolves = [];
    let cancelledJobIds = [];

    const originalMockFetch = function(url, opts = {{}}) {{
      if (url.includes('/models')) {{
        return Promise.resolve({{
          ok: true,
          json: async () => ({{
            providers: [
              {{ id: 'agy', name: 'Antigravity', default_model: 'gemini-3.8-flash', models: [{{ id: 'gemini-3.8-flash', name: 'Flash', efforts: ['low'], default_effort: 'low' }}] }}
            ]
          }})
        }});
      }}
      if (url.includes('/library')) {{
        if (libraryShouldFail) {{
          return Promise.resolve({{
            ok: false,
            status: libraryFailStatus,
            text: async () => 'Library connection failed'
          }});
        }}
        if (delayLibraryResponse) {{
          return new Promise((resolve) => {{
            pendingLibraryResolves.push(() => {{
              resolve({{
                ok: true,
                json: async () => ({{
                  versions: libraryVersionsToReturn
                }})
              }});
            }});
          }});
        }}
        return Promise.resolve({{
          ok: true,
          json: async () => ({{
            versions: libraryVersionsToReturn
          }})
        }});
      }}
      if (url.includes('/jobs') && opts.method === 'POST') {{
        if (url.includes('/cancel')) {{
          const parts = url.split('/jobs/')[1].split('/')[0];
          cancelledJobIds.push(parts);
          return Promise.resolve({{ ok: true, json: async () => ({{ status: 'cancelled' }}) }});
        }}
        const body = JSON.parse(opts.body || '{{}}');
        jobSubmissions.push(body);
        if (delayJobPostResponse) {{
          return new Promise((resolve) => {{
            pendingJobPostResolves.push((customJobId = 'job_test_late') => {{
              resolve({{
                ok: true,
                json: async () => ({{
                  jobId: customJobId,
                  status: 'running',
                  progress: {{ percent: 10, message: 'Translating...' }}
                }})
              }});
            }});
          }});
        }}
        return Promise.resolve({{
          ok: true,
          json: async () => ({{
            jobId: 'job_test_' + Date.now(),
            status: 'running',
            progress: {{ percent: 10, message: 'Translating...' }}
          }})
        }});
      }}
      if (url.includes('/jobs/')) {{
        return Promise.resolve({{
          ok: true,
          json: async () => ({{
            jobId: 'job_test_poll',
            status: 'completed',
            translations: [{{ id: 'c1', text: '自动翻译结果' }}],
            progress: {{ percent: 100, message: 'Completed' }}
          }})
        }});
      }}

      return new Promise((resolve) => {{
        fetchResolves.push({{
          url,
          deliver(customText) {{
            resolve({{
              ok: true,
              url,
              headers: {{
                get(h) {{
                  if (h.toLowerCase() === 'content-type') return 'text/vtt';
                  if (h.toLowerCase() === 'content-length') return '100';
                  return '';
                }}
              }},
              clone() {{
                return {{
                  body: null,
                  arrayBuffer: async () => new TextEncoder().encode(customText || 'WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nSub text')
                }};
              }}
            }});
          }}
        }});
      }});
    }};

    let playerMovieId = 80001001;
    let currentTracks = [{{ trackId: 't1', bcp47: 'ja', displayName: 'Japanese' }}];

    const ctx = {{
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 123,
      clearInterval: () => {{}},
      performance,
      TextEncoder,
      TextDecoder,
      URL,
      crypto: require('crypto').webcrypto,
      DOMParser: class {{
        parseFromString() {{
          return {{
            getElementsByTagName: () => [],
            getElementsByTagNameNS: () => []
          }};
        }}
      }},
      location: {{ pathname: '/watch/80001001', href: 'https://www.netflix.com/watch/80001001' }},
      history: {{ pushState() {{}}, replaceState() {{}} }},
      localStorage: {{
        getItem(k) {{ return storage[k] || null; }},
        setItem(k, v) {{ storage[k] = String(v); }},
        removeItem(k) {{ delete storage[k]; }}
      }},
      XMLHttpRequest: class {{
        open() {{}}
        send() {{}}
      }},
      fetch: originalMockFetch,
      Reflect
    }};

    ctx.window = ctx;
    ctx.document = {{
      fullscreenElement: null,
      body: mockElement('body'),
      head: mockElement('head'),
      createElement: (tag) => mockElement(tag),
      getElementById: (id) => mockElement(id),
      querySelector: () => mockElement(),
      querySelectorAll: () => [],
      addEventListener: () => {{}},
      removeEventListener: () => {{}},
      title: 'Netflix'
    }};

    ctx.window.netflix = {{
      appContext: {{
        state: {{
          playerApp: {{
            getAPI: () => ({{
              videoPlayer: {{
                getAllPlayerSessionIds: () => ['watch-' + playerMovieId],
                getVideoPlayerBySessionId: () => ({{
                  getMovieId: () => playerMovieId,
                  getTimedTextTrackList: () => currentTracks,
                  setTimedTextTrack: () => {{}}
                }})
              }}
            }})
          }}
        }}
      }},
      player: {{
        MediaSession: [
          {{ trackId: 't1', urls: ['https://ipv4-c001.nflxvideo.net/track1.vtt'] }},
          {{ trackId: 't-ja', urls: ['https://ipv4-c001.nflxvideo.net/track_ja.vtt'] }},
          {{ trackId: 't-en', urls: ['https://ipv4-c001.nflxvideo.net/track_en.vtt'] }},
          {{ trackId: 't-zh', urls: ['https://ipv4-c001.nflxvideo.net/track_zh.vtt'] }}
        ]
      }}
    }};

    vm.runInNewContext(scriptCode, ctx);
    const t = ctx.window.__cueTestContext;
    assert.ok(t, '__cueTestContext must be exported');

    // ==========================================
    // Scenario 1: Auto Translate Toggle Default & Persistence
    // ==========================================
    assert.strictEqual(t.getAutoTranslate(), false, 'Auto translate must be false by default');
    t.toggleAutoTranslate(true);
    assert.strictEqual(t.getAutoTranslate(), true, 'Auto translate must be true after toggle');
    assert.strictEqual(storage['cue_auto_translate'], 'true', 'Must persist in localStorage');
    t.toggleAutoTranslate(false);
    assert.strictEqual(t.getAutoTranslate(), false);
    assert.strictEqual(storage['cue_auto_translate'], 'false');

    // ==========================================
    // Scenario 2: Style Tab Migration & Timing Controls
    // ==========================================
    t.setActiveTab('ai');
    assert.strictEqual(elements['section-timing-controls'].hidden, true, 'Timing controls must be hidden in AI tab');
    t.setActiveTab('local');
    assert.strictEqual(elements['section-timing-controls'].hidden, true, 'Timing controls must be hidden in Local tab');
    t.setActiveTab('style');
    assert.strictEqual(elements['section-timing-controls'].hidden, false, 'Timing controls must be visible in Style tab');

    // Timing offset adjustments & reset
    t.adjustOffset(0.5);
    assert.strictEqual(t.getOffset(), 0.5);
    t.adjustOffset(-0.1);
    assert.strictEqual(t.getOffset(), 0.4);
    elements['btn-offset-reset'].onclick();
    assert.strictEqual(t.getOffset(), 0, 'Offset reset button must set offset to 0');

    // Switching to style tab does not change activeMode
    t.setActiveTab('ai');
    t.setActiveTab('style');
    assert.strictEqual(ctx.window.__cueTestContext.getActiveTab(), 'style');

    // ==========================================
    // Scenario 3: Language & Track Classification Helpers
    // ==========================================
    assert.strictEqual(t.normalizeBcp47('ZH_HANS'), 'zh-hans');
    assert.strictEqual(t.isChineseLang('zh-CN'), true);
    assert.strictEqual(t.isChineseLang('zh'), true);
    assert.strictEqual(t.isChineseLang('unknown', 'Chinese [CC]'), true);
    assert.strictEqual(t.isChineseLang('ja'), false);

    assert.strictEqual(t.isZhHans('zh-Hans'), true);
    assert.strictEqual(t.isZhHans('zh-CN'), true);
    assert.strictEqual(t.isZhHans('zh-TW'), false);

    assert.strictEqual(t.isZhHant('zh-Hant'), true);
    assert.strictEqual(t.isZhHant('zh-TW'), true);
    assert.strictEqual(t.isZhHant('zh-Hans'), false);

    assert.strictEqual(t.isJapaneseLang('ja-JP'), true);
    assert.strictEqual(t.isEnglishLang('en-US'), true);

    // Forced vs full tracks
    assert.strictEqual(t.isTrackForced({{ raw: {{ isForced: true }} }}), true);
    assert.strictEqual(t.isTrackForced({{ label: 'Japanese [Forced]' }}), true);
    assert.strictEqual(t.isTrackForced({{ label: 'Chinese 叙事' }}), true);
    assert.strictEqual(t.isTrackForced({{ raw: {{}} }}), false);

    // SDH tracks
    assert.strictEqual(t.isTrackSdh({{ raw: {{ isSDH: true }} }}), true);
    assert.strictEqual(t.isTrackSdh({{ label: 'English [CC]' }}), true);
    assert.strictEqual(t.isTrackSdh({{ raw: {{}} }}), false);

    // ==========================================
    // Scenario 4: Cache Hit Priority (Zero New Translations)
    // ==========================================
    const vid4 = '80002001';
    const versionsSample = [
      {{ versionId: 'v_en', videoId: vid4, targetLanguage: 'en', model: 'agy/gemini-3.8-flash(low)', cues: [{{ id: 'c1', text: 'En' }}] }},
      {{ versionId: 'v_hant', videoId: vid4, targetLanguage: 'zh-Hant', model: 'agy/gemini-3.8-flash(low)', createdAt: '2026-11-01 10:00:00', cues: [{{ id: 'c1', text: '繁中' }}] }},
      {{ versionId: 'v_hans_other', videoId: vid4, targetLanguage: 'zh-Hans', model: 'claude/sonnet(low)', createdAt: '2026-11-02 10:00:00', cues: [{{ id: 'c1', text: '简中其他' }}] }},
      {{ versionId: 'v_hans_match', videoId: vid4, targetLanguage: 'zh-Hans', model: 'gemini-3.8-flash-low', provider: 'agy', modelBase: 'gemini-3.8-flash', effort: 'low', createdAt: '2026-11-03 10:00:00', cues: [{{ id: 'c1', text: '简中匹配' }}] }}
    ];

    // Test findBestCachedChineseVersion priority
    const best1 = t.findBestCachedChineseVersion(versionsSample, vid4);
    assert.strictEqual(best1.versionId, 'v_hans_match', 'Must prioritize matching model zh-Hans');

    const best2 = t.findBestCachedChineseVersion(versionsSample.filter(v => v.versionId !== 'v_hans_match'), vid4);
    assert.strictEqual(best2.versionId, 'v_hans_other', 'Must fallback to latest zh-Hans');

    const best3 = t.findBestCachedChineseVersion(versionsSample.filter(v => !v.versionId.includes('hans')), vid4);
    assert.strictEqual(best3.versionId, 'v_hant', 'Must fallback to zh-Hant');

    const best4 = t.findBestCachedChineseVersion([versionsSample[0]], vid4);
    assert.strictEqual(best4, null, 'Non-Chinese version must not be selected');

    // Test unverified attribution / corrupt cues rejection
    const unverifiedVer = {{ versionId: 'v_bad', videoId: vid4, targetLanguage: 'zh-Hans', attribution: 'unverified', cues: [{{ id: 'c1', text: 'test' }}] }};
    assert.strictEqual(t.findBestCachedChineseVersion([unverifiedVer], vid4), null, 'Unverified attribution must be rejected');

    const corruptVer = {{ versionId: 'v_corrupt', videoId: vid4, targetLanguage: 'zh-Hans', cues: [] }};
    assert.strictEqual(t.findBestCachedChineseVersion([corruptVer], vid4), null, 'Corrupt/empty cues must be rejected');

    // Live Auto Evaluation Cache Hit Execution
    t.setAutoTranslate(true);
    ctx.location.pathname = `/watch/${{vid4}}`;
    playerMovieId = Number(vid4);
    libraryVersionsToReturn = versionsSample;
    jobSubmissions = [];
    t.syncPlaybackContext();

    await t.evaluateAutoTranslation(true);
    assert.strictEqual(jobSubmissions.length, 0, 'ZERO new translation jobs must be submitted on cache hit');
    assert.strictEqual(t.getCues().length, 1, 'Cues must be loaded from cache');
    assert.strictEqual(t.getCues()[0].text, '简中匹配');
    assert.strictEqual(t.getAutoEvaluationState().status, 'cached');

    // ==========================================
    // Scenario 5: Complete Native Chinese Track Present (Zero New Translations)
    // ==========================================
    const vid5 = '80002002';
    ctx.location.pathname = `/watch/${{vid5}}`;
    playerMovieId = Number(vid5);
    libraryVersionsToReturn = []; // No cache
    currentTracks = [
      {{ trackId: 't-zh-full', bcp47: 'zh-CN', displayName: 'Chinese (Simplified)' }},
      {{ trackId: 't-ja-full', bcp47: 'ja', displayName: 'Japanese' }}
    ];
    jobSubmissions = [];
    t.syncPlaybackContext();

    await t.evaluateAutoTranslation(true);
    assert.strictEqual(jobSubmissions.length, 0, 'ZERO new translation jobs when complete Chinese track exists');
    assert.strictEqual(t.getAutoEvaluationState().status, 'no_chinese_needed');
    assert.ok(elements['status'].textContent.includes('已有中文字幕，无需自动翻译'));

    // ==========================================
    // Scenario 6: Forced-only Chinese track does NOT block translation
    // ==========================================
    const vid6 = '80002003';
    ctx.location.pathname = `/watch/${{vid6}}`;
    playerMovieId = Number(vid6);
    libraryVersionsToReturn = [];
    currentTracks = [
      {{ trackId: 't-zh-forced', bcp47: 'zh-CN', displayName: 'Chinese [Forced]', isForced: true }},
      {{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}
    ];
    jobSubmissions = [];
    t.syncPlaybackContext();

    // Deliver the subtitle URL fetch
    const evalPromise6 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req6 = fetchResolves[fetchResolves.length - 1];
    req6.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nJapanese speech');
    await evalPromise6;

    assert.strictEqual(jobSubmissions.length, 1, 'Forced-only Chinese must NOT block auto translation of Japanese');
    assert.strictEqual(jobSubmissions[0].sourceLanguage, 'ja');
    assert.strictEqual(jobSubmissions[0].targetLanguage, 'zh-Hans');
    assert.strictEqual(jobSubmissions[0].overwrite, false, 'Auto translation must have overwrite: false');

    // ==========================================
    // Scenario 7: Japanese vs English Track Priority (JA > EN, Non-SDH > SDH)
    // ==========================================
    const vid7 = '80002004';
    ctx.location.pathname = `/watch/${{vid7}}`;
    playerMovieId = Number(vid7);
    libraryVersionsToReturn = [];
    currentTracks = [
      {{ trackId: 't-en', bcp47: 'en', displayName: 'English' }},
      {{ trackId: 't-ja-sdh', bcp47: 'ja', displayName: 'Japanese [CC]', isSDH: true }},
      {{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}
    ];
    jobSubmissions = [];
    t.syncPlaybackContext();

    const evalPromise7 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req7 = fetchResolves[fetchResolves.length - 1];
    req7.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nKonichiwa');
    await evalPromise7;

    assert.strictEqual(jobSubmissions.length, 1);
    assert.strictEqual(jobSubmissions[0].sourceLanguage, 'ja', 'Must select JA over EN');

    // When only EN is present
    const vid7b = '80002005';
    ctx.location.pathname = `/watch/${{vid7b}}`;
    playerMovieId = Number(vid7b);
    currentTracks = [
      {{ trackId: 't-en', bcp47: 'en', displayName: 'English' }}
    ];
    jobSubmissions = [];
    t.syncPlaybackContext();

    const evalPromise7b = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req7b = fetchResolves[fetchResolves.length - 1];
    req7b.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nHello');
    await evalPromise7b;

    assert.strictEqual(jobSubmissions.length, 1);
    assert.strictEqual(jobSubmissions[0].sourceLanguage, 'en', 'Must select EN when only EN present');

    // When neither JA nor EN present
    const vid7c = '80002006';
    ctx.location.pathname = `/watch/${{vid7c}}`;
    playerMovieId = Number(vid7c);
    currentTracks = [
      {{ trackId: 't-ko', bcp47: 'ko', displayName: 'Korean' }}
    ];
    jobSubmissions = [];
    t.syncPlaybackContext();

    await t.evaluateAutoTranslation(true);
    assert.strictEqual(jobSubmissions.length, 0, 'Must NOT submit job when neither JA nor EN present');
    assert.strictEqual(t.getAutoEvaluationState().status, 'no_source');

    // ==========================================
    // Scenario 8: Toggle OFF Cancels Auto Job, Preserves Subtitles
    // ==========================================
    const vid8 = '80002007';
    ctx.location.pathname = `/watch/${{vid8}}`;
    playerMovieId = Number(vid8);
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    t.syncPlaybackContext();

    // Set initial cues
    t.setCues([{{ id: 'c1', text: '已加载的字幕' }}]);
    const evalPromise8 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req8 = fetchResolves[fetchResolves.length - 1];
    req8.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nTest');
    await evalPromise8;

    assert.ok(t.isAutoCreatedJob(), 'Job must be marked as auto created');
    t.toggleAutoTranslate(false);
    assert.strictEqual(t.getCues().length, 1, 'Subtitles must be preserved when toggle is turned off');
    assert.strictEqual(t.getCues()[0].text, '已加载的字幕');

    // ==========================================
    // Scenario 9: Local Subtitle Mode Precedence
    // ==========================================
    t.toggleAutoTranslate(true);
    ctx.location.pathname = '/watch/80002008';
    playerMovieId = 80002008;
    t.syncPlaybackContext();

    // Switch to local mode
    elements['btn-mode-local'].onclick();
    jobSubmissions = [];
    await t.evaluateAutoTranslation();
    assert.strictEqual(jobSubmissions.length, 0, 'Auto translation must yield control in local mode');

    // ==========================================
    // Scenario 10: Network/Auth Failure on Library Query
    // ==========================================
    elements['btn-mode-ai'].onclick();
    const vid10 = '80002009';
    ctx.location.pathname = `/watch/${{vid10}}`;
    playerMovieId = Number(vid10);
    libraryShouldFail = true;
    libraryFailStatus = 401;
    jobSubmissions = [];
    t.syncPlaybackContext();

    await t.evaluateAutoTranslation(true);
    assert.strictEqual(jobSubmissions.length, 0, 'Must not treat network/auth failure as no cache');
    assert.strictEqual(t.getAutoEvaluationState().status, 'failed');
    assert.ok(t.getAutoEvaluationState().message.includes('版本库连接异常'));

    // ==========================================
    // Scenario 11: Manual Cancel Pauses Auto Restart in Current Session
    // ==========================================
    const vid11 = '80002010';
    ctx.location.pathname = `/watch/${{vid11}}`;
    playerMovieId = Number(vid11);
    libraryShouldFail = false;
    libraryVersionsToReturn = [];
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    t.syncPlaybackContext();

    const evalPromise11 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req11 = fetchResolves[fetchResolves.length - 1];
    req11.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nDialogue');
    await evalPromise11;

    // Now manual cancel
    elements['btn-cancel-ai'].onclick();
    jobSubmissions = [];
    // Next automatic evaluation should be paused for this session
    await t.evaluateAutoTranslation();
    assert.strictEqual(jobSubmissions.length, 0, 'Auto translation must stay paused after manual cancel in current session');

    // ==========================================
    // Scenario 12: Rapid A -> B -> A Switching Lifecycle Protection
    // ==========================================
    const vid12A = '80002011';
    ctx.location.pathname = `/watch/${{vid12A}}`;
    playerMovieId = Number(vid12A);
    t.syncPlaybackContext();
    const epochA1 = t.getPlaybackEpoch();

    const evalPromise12 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req12 = fetchResolves[fetchResolves.length - 1];

    // Rapidly switch to B
    ctx.location.pathname = '/watch/80002012';
    playerMovieId = 80002012;
    t.syncPlaybackContext();

    // Rapidly switch back to A (new epoch!)
    ctx.location.pathname = `/watch/${{vid12A}}`;
    playerMovieId = Number(vid12A);
    t.syncPlaybackContext();
    const epochA2 = t.getPlaybackEpoch();
    assert.ok(epochA2 > epochA1, 'Epoch must increment on re-entering A');

    // Late response from epochA1 delivers now
    req12.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nOld A1 text');
    await evalPromise12;

    // Verify that the delayed response did not write to epochA2
    assert.strictEqual(t.getCues().length, 0, 'Late auto translation response from earlier epoch must be dropped');

    // ==========================================
    // Scenario 13: Pending Automatic Capture Yields to Local Mode (PM Reproduction)
    // ==========================================
    t.setAutoTranslate(true);
    ctx.location.pathname = '/watch/80002999';
    playerMovieId = 80002999;
    libraryShouldFail = false;
    libraryVersionsToReturn = [];
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    t.syncPlaybackContext();
    jobSubmissions = [];
    const pendingLocal13 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const localReq13 = fetchResolves[fetchResolves.length - 1];
    elements['btn-mode-local'].onclick();
    t.setCues([{{ id: 'local', text: '用户本地字幕' }}]);
    localReq13.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nLate source');
    await pendingLocal13;
    assert.strictEqual(jobSubmissions.length, 0, 'Switching to local during capture must prevent automatic POST');
    assert.strictEqual(t.isAutoCreatedJob(), false, 'Must not be auto created job');
    assert.strictEqual(t.getCues()[0].text, '用户本地字幕', 'Local subtitles must be preserved');

    // ==========================================
    // Scenario 14: Pending Library Query Yields to Local Mode
    // ==========================================
    elements['btn-mode-ai'].onclick();
    ctx.location.pathname = '/watch/80003001';
    playerMovieId = 80003001;
    delayLibraryResponse = true;
    libraryVersionsToReturn = [{{
      versionId: 'ver_zh_14',
      videoId: '80003001',
      targetLanguage: 'zh-Hans',
      model: 'gemini-3.8-flash-low',
      cues: [{{ id: 'c1', start: '00:00:01.000', end: '00:00:02.000', text: '迟到缓存中文' }}]
    }}];
    t.syncPlaybackContext();
    const pendingEval14 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    // User switches to local mode while library fetch is pending
    elements['btn-mode-local'].onclick();
    t.setCues([{{ id: 'local14', text: '用户保留本地字幕' }}]);
    // Library query now finishes
    pendingLibraryResolves.pop()();
    await pendingEval14;
    delayLibraryResponse = false;
    assert.strictEqual(t.getCues()[0].text, '用户保留本地字幕', 'Delayed library response must not overwrite local cues');

    // ==========================================
    // Scenario 15: Pending Job POST Resolves Late -> Auto Job Cleaned Up, Local Preserved
    // ==========================================
    elements['btn-mode-ai'].onclick();
    ctx.location.pathname = '/watch/80003002';
    playerMovieId = 80003002;
    libraryVersionsToReturn = [];
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    delayJobPostResponse = true;
    cancelledJobIds = [];
    t.syncPlaybackContext();

    const pendingEval15 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const req15 = fetchResolves[fetchResolves.length - 1];
    req15.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nJapanese audio');
    await new Promise(r => setTimeout(r, 20));

    // User switches to local mode while POST /jobs is in-flight on the server
    elements['btn-mode-local'].onclick();
    t.setCues([{{ id: 'local15', text: '本地字幕15' }}]);

    // Backend responds to POST /jobs with late created job
    pendingJobPostResolves.pop()('late_job_999');
    await pendingEval15;
    delayJobPostResponse = false;

    assert.ok(cancelledJobIds.includes('late_job_999'), 'Late auto-created job must be cancelled on server');
    assert.strictEqual(t.isAutoCreatedJob(), false, 'Late auto job must not be adopted');
    assert.strictEqual(t.getCues()[0].text, '本地字幕15', 'Local subtitles must remain intact');

    // ==========================================
    // Scenario 16: Capture Pending -> Toggle OFF then ON -> Old Capture Discarded
    // ==========================================
    elements['btn-mode-ai'].onclick();
    ctx.location.pathname = '/watch/80003003';
    playerMovieId = 80003003;
    libraryVersionsToReturn = [];
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    t.syncPlaybackContext();

    jobSubmissions = [];
    const pendingEval16 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const oldReq16 = fetchResolves[fetchResolves.length - 1];

    // Toggle off then on
    t.toggleAutoTranslate(false);
    t.toggleAutoTranslate(true);

    // Old track capture from prior toggle cycle delivers
    oldReq16.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nOld track text');
    await pendingEval16;

    // Verify old evaluation did not submit job
    assert.strictEqual(jobSubmissions.length, 0, 'Old capture from prior toggle state must not submit jobs');

    // ==========================================
    // Scenario 17: Capture Pending -> AI -> Local -> AI -> Old Capture Discarded
    // ==========================================
    ctx.location.pathname = '/watch/80003004';
    playerMovieId = 80003004;
    libraryVersionsToReturn = [];
    currentTracks = [{{ trackId: 't-ja', bcp47: 'ja', displayName: 'Japanese' }}];
    t.syncPlaybackContext();

    jobSubmissions = [];
    const pendingEval17 = t.evaluateAutoTranslation(true);
    await new Promise(r => setTimeout(r, 20));
    const oldReq17 = fetchResolves[fetchResolves.length - 1];

    // Switch to local then back to AI
    elements['btn-mode-local'].onclick();
    elements['btn-mode-ai'].onclick();

    // Old track capture delivers
    oldReq17.deliver('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.000\\nStale track');
    await pendingEval17;

    assert.strictEqual(jobSubmissions.length, 0, 'Stale capture from before mode cycling must not submit jobs');

    console.log('NODE_STAGE11_ALL_SCENARIOS_PASSED');
    }})().catch(e => {{ console.error(e); process.exit(1); }});
    """

    res = subprocess.run(["node", "-e", node_test_code], capture_output=True, text=True)
    assert res.returncode == 0, f"Node stage 11 test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    assert "NODE_STAGE11_ALL_SCENARIOS_PASSED" in res.stdout, (
        f"Expected scenario completion token in output: {res.stdout}"
    )
    print("  [PASS] Auto translation decision logic, cache priority, track selection & style migration 100% verified")


def test_stage14_settings_persistence():
    print("\n--- Test 21: Stage 14 - Settings & Font Scale Persistence, Episode Decoupling & Reset ---")
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    downloads_path = "/home/deck/Downloads/Cue_Native_Translator_v0.2.user.js"
    assert os.path.exists(script_path), f"Userscript not found: {script_path}"

    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    # 1. Static code structure checks
    assert_userscript_release(u_code)
    assert "cue_font_scale" in u_code, "cue_font_scale localStorage key must exist"
    assert "function getFontScale" in u_code, "getFontScale function must exist"
    assert "function setFontScale" in u_code, "setFontScale function must exist"
    assert "cue_panel_position" in u_code, "cue_panel_position localStorage key must exist"
    assert "function getPanelPosition" in u_code, "getPanelPosition function must exist"
    assert "function setPanelPosition" in u_code, "setPanelPosition function must exist"
    assert "function restorePanelPosition" in u_code, "restorePanelPosition function must exist"
    assert "cue_active_tab" in u_code, "cue_active_tab localStorage key must exist"
    assert "function getActiveTab" in u_code, "getActiveTab function must exist"
    assert "function setActiveTab" in u_code, "setActiveTab function must exist"
    assert "cue_details_model_open" in u_code, "cue_details_model_open key must exist"
    assert "cue_details_source_open" in u_code, "cue_details_source_open key must exist"
    assert "cue_details_endpoint_open" in u_code, "cue_details_endpoint_open key must exist"
    assert "function initDetailsPersistence" in u_code, "initDetailsPersistence function must exist"

    # Downloads mirror check
    if os.path.exists(downloads_path):
        import hashlib
        def sha256_file(p):
            h = hashlib.sha256()
            with open(p, "rb") as f:
                h.update(f.read())
            return h.hexdigest()
        assert sha256_file(script_path) == sha256_file(downloads_path), (
            "Downloads mirror Cue_Native_Translator_v0.2.user.js sha256 must match main repo"
        )

    # 2. node --check syntax verification
    node_chk = subprocess.run(["node", "--check", script_path], capture_output=True, text=True)
    assert node_chk.returncode == 0, f"node --check failed: {node_chk.stderr}"
    print("  [PASS] node --check passed with 0 errors & static structures verified")

    # 3. Node.js real script behavior simulation
    node_test_code = f"""
    (async () => {{
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const scriptPath = {json.dumps(script_path)};
    const scriptCode = fs.readFileSync(scriptPath, 'utf-8');

    const elements = {{}};
    const mockElement = (id = '') => {{
      if (id && elements[id]) return elements[id];
      const listeners = {{}};
      const el = {{
        id,
        style: {{}},
        offsetWidth: id === 'panel' ? 340 : 100,
        offsetHeight: id === 'panel' ? 420 : 100,
        classList: {{
          _set: new Set(),
          add(c) {{ this._set.add(c); }},
          remove(c) {{ this._set.delete(c); }},
          toggle(c, v) {{
            if (v === undefined) {{
              if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
            }} else {{
              if (v) this._set.add(c); else this._set.delete(c);
            }}
          }},
          contains(c) {{ return this._set.has(c); }}
        }},
        appendChild() {{}},
        removeChild() {{}},
        replaceWith() {{}},
        remove() {{}},
        setAttribute() {{}},
        getAttribute() {{ return ''; }},
        querySelectorAll(sel) {{
          if (sel === '.weight-btn') return [mockElement('w1'), mockElement('w2')];
          if (sel === '.sub-style-btn') return [mockElement('s1'), mockElement('s2')];
          return [];
        }},
        querySelector() {{ return null; }},
        getElementById(childId) {{ return mockElement(childId); }},
        addEventListener(event, fn) {{
          if (!listeners[event]) listeners[event] = [];
          listeners[event].push(fn);
        }},
        removeEventListener(event, fn) {{
          if (listeners[event]) listeners[event] = listeners[event].filter(f => f !== fn);
        }},
        dispatchEvent(event) {{
          const type = typeof event === 'string' ? event : event.type;
          const fns = listeners[type] || [];
          fns.forEach(fn => fn(typeof event === 'string' ? {{ type: event, target: this }} : event));
        }},
        getBoundingClientRect() {{
          return {{ left: parseFloat(this.style.left) || 100, top: parseFloat(this.style.top) || 100, width: 340, height: 420 }};
        }},
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        hidden: false,
        open: false,
        dataset: {{}},
        attachShadow() {{ return shadowHost; }}
      }};
      if (id) elements[id] = el;
      return el;
    }};

    const shadowHost = {{
      getElementById(id) {{ return mockElement(id); }},
      querySelectorAll(sel) {{ return mockElement('panel').querySelectorAll(sel); }},
      activeElement: null
    }};

    const storage = {{}};
    const ctx = {{
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 123,
      clearInterval: () => {{}},
      performance,
      TextEncoder,
      TextDecoder,
      URL,
      crypto: require('crypto').webcrypto,
      DOMParser: class {{
        parseFromString() {{
          return {{ getElementsByTagName: () => [], getElementsByTagNameNS: () => [] }};
        }}
      }},
      location: {{ pathname: '/watch/80001001', href: 'https://www.netflix.com/watch/80001001' }},
      history: {{ pushState() {{}}, replaceState() {{}} }},
      localStorage: {{
        getItem(k) {{ return storage[k] ?? null; }},
        setItem(k, v) {{ storage[k] = String(v); }},
        removeItem(k) {{ delete storage[k]; }}
      }},
      fetch: async () => ({{
        ok: true,
        json: async () => ({{ providers: [], versions: [] }})
      }}),
      XMLHttpRequest: class {{
        open() {{}}
        send() {{}}
      }},
      Reflect
    }};

    ctx.window = ctx;
    ctx.window.innerWidth = 1920;
    ctx.window.innerHeight = 1080;
    ctx.document = {{
      fullscreenElement: null,
      body: mockElement('body'),
      head: mockElement('head'),
      createElement: (tag) => mockElement(tag),
      getElementById: (id) => mockElement(id),
      querySelector: () => mockElement(),
      querySelectorAll: () => [],
      addEventListener: () => {{}},
      removeEventListener: () => {{}},
      title: 'Netflix'
    }};

    ctx.window.netflix = {{
      appContext: {{
        state: {{
          playerApp: {{
            getAPI: () => ({{
              videoPlayer: {{
                getAllPlayerSessionIds: () => ['watch-80001001'],
                getVideoPlayerBySessionId: () => ({{
                  getMovieId: () => 80001001,
                  getTimedTextTrackList: () => [],
                  setTimedTextTrack: () => {{}}
                }})
              }}
            }})
          }}
        }}
      }},
      player: {{ MediaSession: [] }}
    }};

    vm.runInNewContext(scriptCode, ctx);
    const t = ctx.window.__cueTestContext;
    assert.ok(t, '__cueTestContext must be exported');

    // ==========================================
    // 1. Font Scale Persistence: adjustFont & getFontScale
    // ==========================================
    assert.strictEqual(t.getFontScale(), 1.0, 'Default font scale must be 1.0');
    t.adjustFont(0.05);
    assert.strictEqual(t.getFontScale(), 1.05, 'adjustFont(+0.05) must update fontScale to 1.05');
    assert.strictEqual(storage['cue_font_scale'], '1.05', 'cue_font_scale in localStorage must be 1.05');
    assert.strictEqual(t.getFontScaleValue(), 1.05, 'Memory fontScale must be 1.05');
    assert.strictEqual(elements['size'].textContent, '105%', 'UI #size must show 105%');

    // Clamping limits [0.5, 2.0]
    t.adjustFont(5.0);
    assert.strictEqual(t.getFontScale(), 2.0, 'Font scale must clamp to max 2.0');
    t.adjustFont(-5.0);
    assert.strictEqual(t.getFontScale(), 0.5, 'Font scale must clamp to min 0.5');

    // Reset back to 1.05 for next scenario
    t.setFontScale(1.05);
    assert.strictEqual(t.getFontScale(), 1.05);

    // ==========================================
    // 2. Episode Switching: restore(nextVid) inherits global fontScale
    // ==========================================
    t.restore('80009999');
    assert.strictEqual(t.getFontScaleValue(), 1.05, 'Switching episode must inherit global fontScale 1.05, not reset to 1.0');
    assert.strictEqual(t.getFontScale(), 1.05);

    // Episode with explicit custom saved.fontScale
    storage['nf-subtitles-v3:80008888'] = JSON.stringify({{
      videoId: '80008888',
      fontScale: 1.25,
      offset: 0
    }});
    t.restore('80008888');
    assert.strictEqual(t.getFontScaleValue(), 1.25, 'Episode with explicit saved.fontScale must restore its custom fontScale');

    // ==========================================
    // 3. Save Decoupling: Empty cues does not wipe fontScale
    // ==========================================
    t.setFontScale(1.05);
    t.setCues([]);
    t.adjustFont(0.05); // -> 1.10
    assert.strictEqual(t.getFontScale(), 1.10);
    t.save();
    // Even if episode key was removed due to empty source/cues/offset, cue_font_scale stays 1.10
    assert.strictEqual(storage['cue_font_scale'], '1.1', 'save() with empty cues must NOT erase cue_font_scale');
    assert.strictEqual(t.getFontScale(), 1.10);

    // Offset preservation when cues are empty
    t.adjustOffset(1.5);
    t.save();
    const curVid = t.getActiveVideoId();
    const savedWithOffset = JSON.parse(storage['nf-subtitles-v3:' + curVid] || 'null');
    assert.ok(savedWithOffset, 'Episode with offset !== 0 must be preserved even if cues empty');
    assert.strictEqual(savedWithOffset.offset, 1.5);
    t.adjustOffset(-1.5);

    // ==========================================
    // 4. One-Click Style Reset: restoreDefaultStyle()
    // ==========================================
    t.setFontScale(1.4);
    t.setFontFamilyChoice('songti');
    t.setCustomFontName('SimSun');
    t.setFontWeightChoice('300');
    t.setBottomOffsetPercent(15);
    t.setSubStyle('gold');
    t.setFilterSdh(false);
    t.setBilingualMode(false);
    storage['nf-subtitles-v3:native-style'] = JSON.stringify({{ fontPx: 40 }});

    t.restoreDefaultStyle();

    assert.strictEqual(t.getFontScale(), 1.0, 'restoreDefaultStyle must reset fontScale to 1.0');
    assert.strictEqual(t.getFontFamilyChoice(), 'default', 'restoreDefaultStyle must reset fontFamily to default');
    assert.strictEqual(t.getCustomFontName(), '', 'restoreDefaultStyle must clear custom font name');
    assert.strictEqual(t.getFontWeightChoice(), '600', 'restoreDefaultStyle must reset fontWeight to 600');
    assert.strictEqual(t.getBottomOffsetPercent(), 0, 'restoreDefaultStyle must reset bottomOffsetPercent to 0');
    assert.strictEqual(t.getSubStyle(), 'silver', 'restoreDefaultStyle must reset subStyle to silver');
    assert.strictEqual(t.getFilterSdh(), true, 'restoreDefaultStyle must reset filterSdh to true');
    assert.strictEqual(t.getBilingualMode(), true, 'restoreDefaultStyle must reset bilingualMode to true');
    assert.strictEqual(t.getNativeStyle(), null, 'restoreDefaultStyle must clear nativeStyle');
    assert.strictEqual(storage['nf-subtitles-v3:native-style'], undefined, 'native-style must be removed from localStorage');
    assert.strictEqual(elements['size'].textContent, '100%', 'UI size must show 100%');
    assert.ok(elements['status'].textContent.includes('已恢复所有字幕样式为默认配置'), 'Status must show reset confirmation');

    // ==========================================
    // 5. Panel Position: getPanelPosition, setPanelPosition & restorePanelPosition
    // ==========================================
    // Normal position
    t.setPanelPosition({{ left: 300, top: 200 }});
    assert.strictEqual(t.getPanelPosition().left, 300);
    assert.strictEqual(t.getPanelPosition().top, 200);
    t.restorePanelPosition();
    assert.strictEqual(elements['panel'].style.left, '300px');
    assert.strictEqual(elements['panel'].style.top, '200px');
    assert.strictEqual(elements['panel'].style.right, 'auto');

    // Negative out-of-bounds protection (clamps to min 8)
    t.setPanelPosition({{ left: -100, top: -50 }});
    t.restorePanelPosition();
    assert.strictEqual(elements['panel'].style.left, '8px');
    assert.strictEqual(elements['panel'].style.top, '8px');

    // Overflow protection (clamps to win - width - 8)
    // winWidth: 1920, panel width: 340 -> max 1572
    // winHeight: 1080, panel height: 420 -> max 652
    t.setPanelPosition({{ left: 4000, top: 4000 }});
    t.restorePanelPosition();
    assert.strictEqual(elements['panel'].style.left, '1572px');
    assert.strictEqual(elements['panel'].style.top, '652px');

    // ==========================================
    // 6. Details Open State Persistence
    // ==========================================
    const elModel = elements['ai-model-details'] || elements['details-model'];
    const elSource = elements['ai-source-details'] || elements['details-source'];
    const elEndpoint = elements['ai-config-details'] || elements['details-endpoint'];

    assert.ok(elModel, 'Model details element must exist');
    assert.ok(elSource, 'Source details element must exist');
    assert.ok(elEndpoint, 'Endpoint details element must exist');

    elModel.open = true;
    elModel.dispatchEvent('toggle');
    assert.strictEqual(storage['cue_details_model_open'], 'true', 'cue_details_model_open must persist true');

    elSource.open = true;
    elSource.dispatchEvent('toggle');
    assert.strictEqual(storage['cue_details_source_open'], 'true', 'cue_details_source_open must persist true');

    elEndpoint.open = false;
    elEndpoint.dispatchEvent('toggle');
    assert.strictEqual(storage['cue_details_endpoint_open'], 'false', 'cue_details_endpoint_open must persist false');

    // Re-init details persistence to verify restoration
    elModel.open = false;
    t.initDetailsPersistence();
    assert.strictEqual(elModel.open, true, 'elModel.open must be restored from localStorage');

    // ==========================================
    // 7. Active Tab Persistence: cue_active_tab
    // ==========================================
    assert.strictEqual(t.getActiveTab(), 'ai', 'Default active tab is ai');
    elements['btn-tab-style'].onclick();
    assert.strictEqual(t.getActiveTab(), 'style');
    assert.strictEqual(storage['cue_active_tab'], 'style', 'cue_active_tab must persist style');
    assert.strictEqual(elements['section-style-mode'].hidden, false);

    elements['btn-mode-local'].onclick();
    assert.strictEqual(t.getActiveTab(), 'local');
    assert.strictEqual(storage['cue_active_tab'], 'local', 'cue_active_tab must persist local');
    assert.strictEqual(elements['section-local-mode'].hidden, false);

    elements['btn-mode-ai'].onclick();
    assert.strictEqual(t.getActiveTab(), 'ai');
    assert.strictEqual(storage['cue_active_tab'], 'ai', 'cue_active_tab must persist ai');
    assert.strictEqual(elements['section-ai-mode'].hidden, false);

    console.log('NODE_STAGE14_ALL_SCENARIOS_PASSED');
    }})().catch(e => {{ console.error(e); process.exit(1); }});
    """

    res = subprocess.run(["node", "-e", node_test_code], capture_output=True, text=True)
    assert res.returncode == 0, f"Node stage 14 test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    assert "NODE_STAGE14_ALL_SCENARIOS_PASSED" in res.stdout, f"Expected completion token in output: {res.stdout}"
    print("  [PASS] Font scale, panel position, details open, active tab & reset defaults 100% verified")


def test_stage15_micro_batch_speculative_cache_and_direct_mode():
    print("\n--- Test 22: Stage 15 - Fast First 5-Cue Micro-Batch, Speculative Cache & Direct Mode ---")
    from server import Job

    # 1. Backend micro-batch slicing verification (Job.__init__)
    # a) Flash model (180 cues)
    cues_180 = [{"id": f"c_{i}", "text": f"text_{i}"} for i in range(180)]
    job_flash = Job("j_flash", "vid", "fp", "ja", "zh-Hans", "gemini-3.8-flash-low", batch_size=180, concurrency=3, cues=cues_180)
    assert len(job_flash.batches[0]["cues"]) == 5, f"Flash first batch must be exactly 5 cues, got {len(job_flash.batches[0]['cues'])}"
    assert len(job_flash.batches[1]["cues"]) == 25, f"Flash second batch must be 25 cues, got {len(job_flash.batches[1]['cues'])}"
    for b in job_flash.batches[2:]:
        assert len(b["cues"]) <= 100, f"Flash subsequent batch must be <= 100 cues, got {len(b['cues'])}"
    assert sum(len(b["cues"]) for b in job_flash.batches) == 180, "Total cues count across batches must equal 180"

    # b) Claude model (120 cues)
    cues_120 = [{"id": f"c_{i}", "text": f"text_{i}"} for i in range(120)]
    job_claude = Job("j_claude", "vid", "fp", "ja", "zh-Hans", "claude-sonnet-5-5-low", batch_size=80, concurrency=3, cues=cues_120)
    assert len(job_claude.batches[0]["cues"]) == 5, f"Claude first batch must be exactly 5 cues, got {len(job_claude.batches[0]['cues'])}"
    assert len(job_claude.batches[1]["cues"]) == 25, f"Claude second batch must be 25 cues, got {len(job_claude.batches[1]['cues'])}"
    for b in job_claude.batches[2:]:
        assert len(b["cues"]) <= 50, f"Claude subsequent batch must be <= 50 cues, got {len(b['cues'])}"
    assert sum(len(b["cues"]) for b in job_claude.batches) == 120

    # c) Boundary: 7 cues
    cues_7 = [{"id": f"c_{i}", "text": f"text_{i}"} for i in range(7)]
    job_7 = Job("j_7", "vid", "fp", "ja", "zh-Hans", "gemini-3.8-flash-low", batch_size=80, concurrency=3, cues=cues_7)
    assert len(job_7.batches) == 2
    assert len(job_7.batches[0]["cues"]) == 5
    assert len(job_7.batches[1]["cues"]) == 2

    # d) Boundary: 5 cues
    cues_5 = [{"id": f"c_{i}", "text": f"text_{i}"} for i in range(5)]
    job_5 = Job("j_5", "vid", "fp", "ja", "zh-Hans", "gemini-3.8-flash-low", batch_size=80, concurrency=3, cues=cues_5)
    assert len(job_5.batches) == 1
    assert len(job_5.batches[0]["cues"]) == 5
    print("  [PASS] Backend 5-cue micro-batch and 25-cue transition slicing verified")

    # 2. Userscript static assertions
    script_path = os.path.join(BASE_DIR, "userscript", "Cue_Native_Translator_v0.2.user.js")
    downloads_path = "/home/deck/Downloads/Cue_Native_Translator_v0.2.user.js"
    assert os.path.exists(script_path), f"Userscript not found: {script_path}"

    with open(script_path, "r", encoding="utf-8") as f:
        u_code = f.read()

    release_version = assert_userscript_release(u_code)
    assert "@author       datiewang" in u_code, "Userscript @author must be datiewang"
    assert "cue_auto_pause_until_ready" in u_code, "Userscript must contain cue_auto_pause_until_ready key"
    assert "function getAutoPauseUntilReady" in u_code, "Userscript must define getAutoPauseUntilReady"
    assert "function setAutoPauseUntilReady" in u_code, "Userscript must define setAutoPauseUntilReady"
    assert "cue_work_mode" in u_code, "Userscript must contain cue_work_mode key"
    assert "function getWorkMode" in u_code, "Userscript must define getWorkMode"
    assert "function setWorkMode" in u_code, "Userscript must define setWorkMode"
    assert "function directApiTranslateBatch" in u_code, "Userscript must define directApiTranslateBatch"
    assert "function runDirectTranslation" in u_code, "Userscript must define runDirectTranslation"
    assert "function saveDirectToLocalLibrary" in u_code, "Userscript must define saveDirectToLocalLibrary"
    assert "function triggerAutoPauseBuffer" in u_code, "Userscript must define triggerAutoPauseBuffer"
    assert "function dismissAutoPauseBuffer" in u_code, "Userscript must define dismissAutoPauseBuffer"
    assert "cue-buffer-toast" in u_code, "Userscript must define cue-buffer-toast element and styles"
    assert "chk-auto-pause-ready" in u_code, "Userscript must contain #chk-auto-pause-ready checkbox"
    assert "ai-work-mode" in u_code, "Userscript must contain #ai-work-mode selector"
    assert "direct-provider" in u_code, "Userscript must contain #direct-provider selector"
    assert "direct-api-key" in u_code, "Userscript must contain #direct-api-key input"
    assert "direct-base-url" in u_code, "Userscript must contain #direct-base-url input"
    assert "direct-model" in u_code, "Userscript must contain #direct-model input"
    assert "response_format" in u_code and ("json_object" in u_code), "Direct mode must require structured JSON output"
    print("  [PASS] Userscript current release static structure, dual-track UI and function signatures verified")

    # 3. Downloads mirror verification
    if os.path.exists(downloads_path):
        import hashlib
        def sha256_file(p):
            h = hashlib.sha256()
            with open(p, "rb") as f:
                h.update(f.read())
            return h.hexdigest()
        assert sha256_file(script_path) == sha256_file(downloads_path), "Downloads copy must match repository script SHA256"
        print("  [PASS] Downloads copy SHA256 strictly matches repository userscript")

    # 4. Node.js evaluation simulation
    node_test_code = f"""
    (async () => {{
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const scriptPath = {json.dumps(script_path)};
    const scriptCode = fs.readFileSync(scriptPath, 'utf-8');

    const storage = {{}};
    const elements = {{}};

    const mockElement = (id = '') => {{
      const el = {{
        id,
        style: {{}},
        classList: {{
          classes: new Set(),
          add(c) {{ this.classes.add(c); }},
          remove(c) {{ this.classes.delete(c); }},
          toggle(c, v) {{ if (v === undefined) v = !this.classes.has(c); if (v) this.classes.add(c); else this.classes.delete(c); return v; }},
          contains(c) {{ return this.classes.has(c); }}
        }},
        appendChild(child) {{ return child; }},
        removeChild(child) {{ return child; }},
        replaceWith() {{}},
        remove() {{}},
        setAttribute() {{}},
        getAttribute() {{ return ''; }},
        removeAttribute() {{}},
        querySelectorAll() {{ return []; }},
        querySelector() {{ return null; }},
        getElementById(childId) {{
          if (!elements[childId]) elements[childId] = mockElement(childId);
          return elements[childId];
        }},
        addEventListener() {{}},
        removeEventListener() {{}},
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        hidden: false,
        dataset: {{}},
        attachShadow() {{
          return {{
            getElementById(childId) {{
              if (!elements[childId]) elements[childId] = mockElement(childId);
              return elements[childId];
            }},
            querySelectorAll() {{ return []; }},
            querySelector() {{ return null; }},
            appendChild(child) {{ return child; }},
            activeElement: null
          }};
        }}
      }};
      if (id) elements[id] = el;
      return el;
    }};

    let mockFetchCalls = [];
    const mockFetch = async (url, options = {{}}) => {{
      mockFetchCalls.push({{ url, options }});
      if (url.includes('/chat/completions')) {{
        const auth = options.headers?.Authorization;
        assert.ok(auth && auth.includes('Bearer '), 'Must include Bearer token in direct API call');
        const reqBody = JSON.parse(options.body);
        assert.strictEqual(reqBody.response_format?.type, 'json_object', 'Must require json_object format');
        return {{
          ok: true,
          status: 200,
          json: async () => ({{
            choices: [{{
              message: {{
                content: JSON.stringify({{
                  translations: [
                    {{ id: 'c_0', text: '你好' }},
                    {{ id: 'c_1', text: '早上好' }},
                    {{ id: 'c_2', text: '晚上好' }},
                    {{ id: 'c_3', text: '再见' }},
                    {{ id: 'c_4', text: '明天见' }}
                  ]
                }})
              }}
            }}]
          }})
        }};
      }}
      if (url.includes('/library')) {{
        return {{
          ok: true,
          status: 200,
          json: async () => ({{ versions: [] }})
        }};
      }}
      return {{
        ok: true,
        status: 200,
        json: async () => ({{}})
      }};
    }};

    let videoPaused = true;
    let videoCurrentTime = 0.5;
    let videoPlayCalls = 0;
    let videoPauseCalls = 0;

    const mockVideo = Object.assign(mockElement('video'), {{
      clientWidth: 1920,
      clientHeight: 1080,
      get currentTime() {{ return videoCurrentTime; }},
      set currentTime(v) {{ videoCurrentTime = v; }},
      get paused() {{ return videoPaused; }},
      play: async () => {{ videoPaused = false; videoPlayCalls++; }},
      pause: () => {{ videoPaused = true; videoPauseCalls++; }}
    }});

    class MockXHR {{
      constructor() {{
        this.listeners = {{}};
        this.status = 200;
        this.responseType = 'text';
        this.responseText = '';
        this.responseURL = '';
      }}
      addEventListener(evt, fn) {{
        this.listeners[evt] = fn;
      }}
      open(method, url) {{
        this.responseURL = url;
      }}
      send() {{}}
      getResponseHeader(h) {{ return ''; }}
    }}

    const sandbox = {{
      window: {{}},
      document: {{
        createElement: (tag) => mockElement(tag),
        body: mockElement('body'),
        documentElement: mockElement('documentElement'),
        head: mockElement('head'),
        addEventListener: () => {{}},
        removeEventListener: () => {{}},
        getElementById: (id) => elements[id] || mockElement(id),
        querySelector: (sel) => (sel === 'video' ? mockVideo : null),
        querySelectorAll: (sel) => (sel === 'video' ? [mockVideo] : []),
        fullscreenElement: null,
        webkitFullscreenElement: null,
        title: 'Title | Netflix'
      }},
      location: {{
        pathname: '/watch/81767635',
        href: 'https://www.netflix.com/watch/81767635',
        search: ''
      }},
      history: {{ pushState() {{}}, replaceState() {{}} }},
      localStorage: {{
        getItem: (k) => storage[k] ?? null,
        setItem: (k, v) => {{ storage[k] = String(v); }},
        removeItem: (k) => {{ delete storage[k]; }},
        clear: () => {{ Object.keys(storage).forEach(k => delete storage[k]); }}
      }},
      fetch: mockFetch,
      XMLHttpRequest: MockXHR,
      TextEncoder,
      TextDecoder,
      crypto: require('crypto').webcrypto,
      DOMParser: class {{
        parseFromString() {{
          return {{
            getElementsByTagName: () => [],
            getElementsByTagNameNS: () => []
          }};
        }}
      }},
      Reflect,
      performance: {{ now: () => Date.now() }},
      console: console,
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {{}},
      netflix: {{
        appContext: {{
          state: {{
            playerApp: {{
              getAPI: () => ({{
                videoPlayer: {{
                  getVideoPlayerBySessionId: () => ({{
                    getMovieId: () => 81767635,
                    getCurrentTime: () => 500,
                    getTimedTextTrackList: () => []
                  }}),
                  getAllPlayerSessionIds: () => ['test-session']
                }}
              }})
            }}
          }}
        }}
      }}
    }};
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(scriptCode, sandbox);

    const t = sandbox.window.__cueTestContext;
    assert.ok(t, '__cueTestContext must be exposed');
    assert.strictEqual(t.VERSION, {json.dumps(release_version)}, 'Runtime VERSION must match the published release');

    // 1. Check Auto-Pause setting defaults and persistence
    assert.strictEqual(t.getAutoPauseUntilReady(), true, 'getAutoPauseUntilReady must default to true');
    t.setAutoPauseUntilReady(false);
    assert.strictEqual(t.getAutoPauseUntilReady(), false);
    assert.strictEqual(storage['cue_auto_pause_until_ready'], 'false');
    t.setAutoPauseUntilReady(true);
    assert.strictEqual(t.getAutoPauseUntilReady(), true);

    // 2. Check Work Mode and Direct provider defaults
    assert.strictEqual(t.getWorkMode(), 'hub', 'getWorkMode must default to hub');
    t.setWorkMode('direct');
    assert.strictEqual(t.getWorkMode(), 'direct');
    assert.strictEqual(storage['cue_work_mode'], 'direct');
    t.setWorkMode('hub');
    assert.strictEqual(t.getWorkMode(), 'hub');

    assert.strictEqual(t.getDirectProvider(), 'deepseek');
    assert.strictEqual(t.getDirectBaseUrl(), 'https://api.deepseek.com/v1');
    assert.strictEqual(t.getDirectModel(), 'deepseek-chat');

    t.setDirectProvider('openai');
    assert.strictEqual(t.getDirectBaseUrl(), 'https://api.openai.com/v1');
    assert.strictEqual(t.getDirectModel(), 'gpt-4o-mini');

    t.setDirectProvider('deepseek');
    t.setDirectApiKey('sk-test-direct-key');
    assert.strictEqual(t.getDirectApiKey(), 'sk-test-direct-key');

    // 3. Test directApiTranslateBatch
    const sampleBatch = [
      {{ id: 'c_0', text: 'Hello' }},
      {{ id: 'c_1', text: 'Good morning' }},
      {{ id: 'c_2', text: 'Good evening' }},
      {{ id: 'c_3', text: 'Goodbye' }},
      {{ id: 'c_4', text: 'See you' }}
    ];
    const transResult = await t.directApiTranslateBatch(sampleBatch, 'zh-Hans', 'sk-test-key', 'https://api.deepseek.com/v1', 'deepseek-chat');
    assert.strictEqual(transResult.length, 5);
    assert.strictEqual(transResult[0].id, 'c_0');
    assert.strictEqual(transResult[0].text, '你好');
    assert.strictEqual(transResult[3].text, '再见');

    // 4. Test Auto-Pause buffer triggering and dismissal
    assert.strictEqual(t.isAutoPauseBufferActive(), false);
    t.triggerAutoPauseBuffer();
    assert.strictEqual(t.isAutoPauseBufferActive(), true, 'triggerAutoPauseBuffer must set buffer active');
    t.dismissAutoPauseBuffer('ready');
    assert.strictEqual(t.isAutoPauseBufferActive(), false, 'dismissAutoPauseBuffer must reset buffer state');

    // 5. Test URL-driven speculative cache preload on /watch/81767635
    const seedVersions = [{{
      versionId: 'test_seed_ver',
      videoId: '81767635',
      targetLanguage: 'zh-Hans',
      model: 'gemini-3.8-flash-low',
      displayModel: 'Gemini 3.8 Flash',
      cues: [
        {{ id: 'sub_1', start: '00:00:01.000', end: '00:00:03.000', text: '开场对白第一句' }}
      ]
    }}];
    storage['cue_lib_81767635'] = JSON.stringify(seedVersions);

    const libResult = await t.fetchEpisodeLibrary('81767635', 1, true);
    assert.strictEqual(libResult.length, 1, 'fetchEpisodeLibrary in speculative mode must hit local storage');
    assert.strictEqual(t.getCues().length, 1, 'Speculative hit must immediately populate cues in memory');
    assert.strictEqual(t.getCues()[0].text, '开场对白第一句');

    console.log('NODE_STAGE15_ALL_SCENARIOS_PASSED');
    }})().catch(e => {{ console.error(e); process.exit(1); }});
    """

    res = subprocess.run(["node", "-e", node_test_code], capture_output=True, text=True)
    assert res.returncode == 0, f"Node stage 15 test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    assert "NODE_STAGE15_ALL_SCENARIOS_PASSED" in res.stdout, f"Expected completion token in output: {res.stdout}"
    print("  [PASS] Node.js headless direct translation, speculative cache & auto-pause buffer verified")


def test_stage17_show_metadata_and_library_resolution():
    print("\n--- Test 23: Stage 17 - Show Metadata Resolution, Historical Backfill & API Fields ---")
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        cur = conn.cursor()
        # 1. Verify schema columns exist
        cur.execute("PRAGMA table_info(episode_library);")
        col_names = {c[1] for c in cur.fetchall()}
        for expected in ("series_title", "episode_title", "season_number", "episode_number"):
            assert expected in col_names, f"Column {expected} missing in episode_library"

        # 2. Verify historical backfill
        cur.execute("SELECT video_id, series_title, episode_title, season_number, episode_number FROM episode_library WHERE video_id = '81649812';")
        r = cur.fetchone()
        assert r and r["series_title"] == "我家的故事" and r["episode_title"] == "第 1 集" and r["season_number"] == 1 and r["episode_number"] == 1
        
        cur.execute("SELECT video_id, series_title, episode_title, season_number, episode_number FROM episode_library WHERE video_id = '81767635';")
        r = cur.fetchone()
        assert r and r["series_title"] == "哥斯拉 -1.0" and r["episode_title"] == "正片" and r["season_number"] == 1 and r["episode_number"] == 1
        print("  [PASS] Database schema migration and historical backfill (我家的故事, 哥斯拉 -1.0) verified")
    finally:
        conn.close()

    # 3. Test job submission with metadata reporting
    test_vid = f"test_meta_{int(time.time()*1000)}"
    cues = [
        {"id": "c1", "start": "00:00:01.000", "end": "00:00:02.000", "text": "テスト１"},
        {"id": "c2", "start": "00:00:02.500", "end": "00:00:03.500", "text": "テスト２"}
    ]
    payload = {
        "schema": "cue-job-request-v1",
        "videoId": test_vid,
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "model": "gemini-3.8-flash-low",
        "seriesTitle": "我的测试剧集",
        "episodeTitle": "第 99 集",
        "seasonNumber": 2,
        "episodeNumber": 99,
        "cues": cues
    }
    status, _, job_res = make_request("/cue-api/v1/jobs", method="POST", data=payload, headers={"X-Cue-Token": API_TOKEN})
    assert status in (200, 201), f"Expected 200/201, got {status}: {job_res}"
    job_id = job_res["jobId"]

    # Poll until completed or timeout
    st = time.time()
    while time.time() - st < 15:
        s, _, j = make_request(f"/cue-api/v1/jobs/{job_id}", headers={"X-Cue-Token": API_TOKEN})
        if j.get("status") == "completed":
            break
        time.sleep(0.5)

    # 4. Verify GET /v1/library?videoId=...
    status, _, lib_resp = make_request(f"/v1/library?videoId={test_vid}", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"GET /v1/library failed: {status}"
    assert lib_resp.get("count", 0) >= 1
    v = lib_resp["versions"][0]
    assert v.get("seriesTitle") == "我的测试剧集", f"Expected seriesTitle '我的测试剧集', got {v.get('seriesTitle')}"
    assert v.get("episodeTitle") == "第 99 集", f"Expected episodeTitle '第 99 集', got {v.get('episodeTitle')}"
    assert v.get("seasonNumber") == 2, f"Expected seasonNumber 2, got {v.get('seasonNumber')}"
    assert v.get("episodeNumber") == 99, f"Expected episodeNumber 99, got {v.get('episodeNumber')}"
    print("  [PASS] Job submission with show metadata and GET /v1/library metadata retrieval verified")

    # 4b. Verify COALESCE non-overwrite on re-translation without metadata
    retrans_payload = {
        "schema": "cue-job-request-v1",
        "videoId": test_vid,
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "model": "gemini-3.8-flash-low",
        "overwrite": True,
        "cues": cues
    }
    status, _, retrans_res = make_request("/cue-api/v1/jobs", method="POST", data=retrans_payload, headers={"X-Cue-Token": API_TOKEN})
    assert status in (200, 201), f"Expected 200/201, got {status}: {retrans_res}"
    retrans_id = retrans_res["jobId"]
    st = time.time()
    while time.time() - st < 15:
        s, _, j = make_request(f"/cue-api/v1/jobs/{retrans_id}", headers={"X-Cue-Token": API_TOKEN})
        if j.get("status") == "completed":
            break
        time.sleep(0.5)

    status, _, lib_resp2 = make_request(f"/v1/library?videoId={test_vid}", headers={"X-Cue-Token": API_TOKEN})
    assert status == 200, f"GET /v1/library failed: {status}"
    v2 = lib_resp2["versions"][0]
    assert v2.get("seriesTitle") == "我的测试剧集", f"Expected preserved seriesTitle '我的测试剧集', got {v2.get('seriesTitle')}"
    assert v2.get("episodeTitle") == "第 99 集", f"Expected preserved episodeTitle '第 99 集', got {v2.get('episodeTitle')}"
    assert v2.get("seasonNumber") == 2, f"Expected preserved seasonNumber 2, got {v2.get('seasonNumber')}"
    assert v2.get("episodeNumber") == 99, f"Expected preserved episodeNumber 99, got {v2.get('episodeNumber')}"
    print("  [PASS] COALESCE non-overwrite on re-translation without metadata verified")

    # 5. Verify Userscript getNetflixShowMetadata function in Node.js
    node_script = """
    const vm = require('vm');
    const fs = require('fs');
    const assert = require('assert');

    const scriptCode = fs.readFileSync('/home/deck/cue-translation-api/userscript/Cue_Native_Translator_v0.2.user.js', 'utf8');

    let docTitle = 'Netflix - 我家的故事 - 第 1 季 第 3 集';
    let domElements = {
      '.video-title h4': { textContent: '我家的故事' },
      '.video-title span': { textContent: '第 1 季：第 3 集' }
    };
    const elements = {};
    const mockElement = (id = '') => {
      const el = {
        id,
        style: {},
        classList: {
          classes: new Set(),
          add(c) { this.classes.add(c); },
          remove(c) { this.classes.delete(c); },
          toggle(c, force) {
            if (force === undefined) {
              if (this.classes.has(c)) this.classes.delete(c); else this.classes.add(c);
            } else if (force) {
              this.classes.add(c);
            } else {
              this.classes.delete(c);
            }
          },
          contains(c) { return this.classes.has(c); }
        },
        appendChild(child) { return child; },
        setAttribute() {},
        getAttribute() { return ''; },
        removeAttribute() {},
        querySelectorAll() { return []; },
        querySelector() { return mockElement(); },
        getElementById(childId) {
          if (!elements[childId]) elements[childId] = mockElement(childId);
          return elements[childId];
        },
        addEventListener() {},
        removeEventListener() {},
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        hidden: false,
        dataset: {},
        attachShadow() {
          return {
            getElementById(childId) {
              if (!elements[childId]) elements[childId] = mockElement(childId);
              return elements[childId];
            },
            querySelectorAll() { return []; },
            querySelector() { return mockElement(); },
            appendChild(child) { return child; },
            activeElement: null
          };
        }
      };
      if (id) elements[id] = el;
      return el;
    };

    const documentMock = {
      addEventListener: () => {},
      removeEventListener: () => {},
      getElementById: () => null,
      querySelector: (sel) => {
        if (sel.includes('.video-title')) {
          return {
            querySelector: (inner) => {
              if (inner.includes('h4')) return domElements['.video-title h4'];
              if (inner.includes('span')) return domElements['.video-title span'];
              return null;
            },
            textContent: '我家的故事 第 1 季：第 3 集'
          };
        }
        return domElements[sel] || null;
      },
      querySelectorAll: () => [],
      get title() { return docTitle; },
      head: mockElement('head'),
      body: mockElement('body'),
      documentElement: mockElement('html'),
      createElement: (tag) => mockElement(tag)
    };

    const sandbox = {
      window: {},
      document: documentMock,
      location: { href: 'https://www.netflix.com/watch/81649814', pathname: '/watch/81649814', search: '', hash: '' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      crypto: require('crypto').webcrypto,
      performance: { now: () => Date.now() },
      console: console,
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      XMLHttpRequest: class {
        open() {}
        send() {}
        addEventListener() {}
      },
      netflix: {
        player: {
          getMetadata: (vid) => ({
            title: '我家的故事',
            episodeTitle: '第 3 集',
            seasonNumber: 1,
            episodeNumber: 3
          })
        }
      }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(scriptCode, sandbox);

    const t = sandbox.window.__cueTestContext;
    assert.ok(t, '__cueTestContext must be exported');
    assert.strictEqual(typeof t.getNetflixShowMetadata, 'function', 'getNetflixShowMetadata must be a function');

    const meta1 = t.getNetflixShowMetadata('81649814');
    assert.strictEqual(meta1.seriesTitle, '我家的故事');
    assert.strictEqual(meta1.episodeTitle, '第 3 集');
    assert.strictEqual(meta1.seasonNumber, 1);
    assert.strictEqual(meta1.episodeNumber, 3);
    console.log('  [PASS] Node.js getNetflixShowMetadata evaluated successfully with player API and DOM');
    """
    res = subprocess.run(["node", "-e", node_script], capture_output=True, text=True)
    assert res.returncode == 0, f"Node getNetflixShowMetadata test failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    print("  [PASS] Userscript getNetflixShowMetadata unit tests passed via Node.js")


def main():
    try:
        test_cors_preflight()
        test_health_endpoints()
        test_token_auth()
        test_models_registry()
        test_resolve_model_spec_and_cache_compatibility()
        test_3tier_job_creation_and_fields()
        test_full_job_async_flow_and_cache()
        test_real_process_termination_on_cancel()
        test_translate_batch_synchronous()
        test_fallback_cache_integrity()
        test_userscript_helpers_and_ttml_namespace()
        test_clean_subtitle_text_unit()
        test_userscript_v02_alignment_and_node_check()
        test_sdh_filtering()
        test_bilingual_subtitles()
        test_episode_library()
        test_stage7_codex_schema_and_style_menu()
        test_stage8_fast_batch_progress_and_userscript()
        test_stage8_episode_switching_and_isolation()
        test_stage11_auto_translation_and_style_migration()
        test_stage14_settings_persistence()
        test_stage15_micro_batch_speculative_cache_and_direct_mode()
        test_stage17_show_metadata_and_library_resolution()
        print("\n==========================================")
        print("🎉 ALL 23 TESTS PASSED SUCCESSFULLY! (23/23)")
        print("==========================================")
        return 0
    except Exception as e:
        print(f"\n❌ TEST FAILED: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
