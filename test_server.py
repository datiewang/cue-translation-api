#!/usr/bin/env python3
"""
Test Suite for Cue Dedicated AI Subtitle Translation API Server
Verifies:
1. /cue-api/v1/health & /v1/health responses and CORS headers (Origin: https://www.netflix.com)
2. /cue-api/v1/models model list & engine status
3. Lightweight Token Authentication & Loopback/External Headers checks
4. Real data asynchronous full-episode job submission (POST /cue-api/v1/jobs) using cue-input-01.json (180 cues),
   polling GET /cue-api/v1/jobs/{jobId} to completion, 100% ID alignment check
5. SQLite cache hit test: second submission of same sourceFingerprint returns instant status == "completed" (100% cached)
6. Job cancellation endpoint: POST /cue-api/v1/jobs/{jobId}/cancel
7. Synchronous single-batch endpoint: POST /cue-api/v1/translate-batch
"""

import os
import sys
import json
import time
import urllib.request
import urllib.error
import urllib.parse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TOKEN_PATH = os.path.join(BASE_DIR, "data", "api_token.txt")
SAMPLE_INPUT = os.path.join(BASE_DIR, "downloads", "unzipped", "inputs", "cue-input-01.json")
BASE_URL = "http://127.0.0.1:18092"

with open(TOKEN_PATH, "r", encoding="utf-8") as f:
    API_TOKEN = f.read().strip()

print(f"=== Testing Cue Translation API with Token: {API_TOKEN[:6]}... ===")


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
    
    # Check default model status
    flash_low = next(m for m in body["models"] if m["id"] == "gemini-3.8-flash-low")
    assert flash_low["status"] == "ok", "Expected gemini-3.8-flash-low engine status ok"
    print("  [PASS] Models registry verified")


def test_full_job_async_flow_and_cache():
    print("\n--- Test 5: Full Job Async Translation Flow & SQLite Cache ---")
    with open(SAMPLE_INPUT, "r", encoding="utf-8") as f:
        input_data = json.load(f)
    
    cues = input_data["cues"] # 180 cues
    source_fingerprint = input_data["sourceFingerprint"]
    print(f"  Loaded {len(cues)} cues from sample input (Fingerprint: {source_fingerprint[:12]}...)")

    # 1. First submission (Async background translation)
    job_payload = {
        "schema": "cue-job-request-v1",
        "videoId": input_data["videoId"],
        "sourceFingerprint": source_fingerprint,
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


def test_job_cancel():
    print("\n--- Test 7: Job Cancellation ---")
    # Create a job with unique fingerprint so it runs
    dummy_cues = [{"id": f"dummy_{i}", "text": f"テスト字幕番号 {i}"} for i in range(100)]
    job_payload = {
        "videoId": "cancel_test",
        "sourceFingerprint": f"test_cancel_{time.time()}",
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "model": "gemini-3.8-flash-low",
        "batchSize": 50,
        "concurrency": 1,
        "cues": dummy_cues
    }
    status, _, body = make_request(
        "/cue-api/v1/jobs",
        method="POST",
        data=job_payload,
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert status == 201, f"Expected 201, got {status}"
    job_id = body["jobId"]
    print(f"  Created job {job_id} for cancel test")

    # Send cancel
    c_status, _, c_body = make_request(
        f"/cue-api/v1/jobs/{job_id}/cancel",
        method="POST",
        headers={"X-Cue-Token": API_TOKEN}
    )
    assert c_status == 200, f"Expected 200, got {c_status}"
    assert c_body["status"] == "cancelled", f"Expected cancelled, got {c_body['status']}"
    print(f"  [PASS] Job {job_id} successfully cancelled")


def test_translate_batch_synchronous():
    print("\n--- Test 8: POST /cue-api/v1/translate-batch ---")
    batch_payload = {
        "schema": "cue-translation-request-v1",
        "videoId": "sync_test",
        "sourceFingerprint": f"sync_test_{time.time()}",
        "sourceLanguage": "ja",
        "targetLanguage": "zh-Hans",
        "batch": {"index": 1, "total": 1},
        "model": "gemini-3.8-flash-low",
        "cues": [
            {"id": "c1", "text": "（プロペラの音）"},
            {"id": "c2", "text": "（荒い息）"},
            {"id": "c3", "text": "異常なしです"}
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
    assert len(body.get("translations", [])) == 3, "Translations length mismatch"
    for item in body["translations"]:
        print(f"    Sync translated: [{item['id']}] -> {item['text']}")
    print("  [PASS] Synchronous single-batch endpoint verified")


def main():
    try:
        test_cors_preflight()
        test_health_endpoints()
        test_token_auth()
        test_models_registry()
        test_full_job_async_flow_and_cache()
        test_job_cancel()
        test_translate_batch_synchronous()
        print("\n==========================================")
        print("🎉 ALL TESTS PASSED SUCCESSFULLY! (8/8)")
        print("==========================================")
        return 0
    except Exception as e:
        print(f"\n❌ TEST FAILED: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
