#!/usr/bin/env python3
"""
Cue Dedicated AI Subtitle Translation API Server
Listens on 127.0.0.1:18092
Supports /cue-api/v1/* and /v1/* dual path routing.
Features:
- Dual-path routing & CORS preflight handling (Netflix, Safari/Chrome extensions, Tailscale, Remote)
- Lightweight API token authentication & local loopback bypass
- SQLite persistent cache (WAL mode, batch-level + cue-level)
- Full-episode job queue with controlled concurrency, deduplication & live progress polling
- Real subprocess tracking & SIGKILL on cancellation to immediately prevent orphan process and quota leak
- Memory leak prevention: JobManager trims completed in-memory jobs, falls back to SQLite
- Safe caching: Fallback original text is strictly prevented from poisoning cue_item_cache
- Context-rich self-healing retry prompt for missing/empty IDs
- Model registry (Gemini Hydrogen, Claude Sonnet 5.5, GPT-6 Astra)
- Synchronous single-batch translation endpoint (/v1/translate-batch)
"""

import os
import sys
import json
import time
import re
import secrets
import hashlib
import logging
import sqlite3
import shutil
import subprocess
import tempfile
import threading
from urllib.parse import urlparse, parse_qs
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from concurrent.futures import ThreadPoolExecutor

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [cue-api] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
logger = logging.getLogger("cue-translation-api")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "cue_cache.db")
TOKEN_PATH = os.path.join(DATA_DIR, "api_token.txt")
HOST = os.environ.get("CUE_API_HOST", "127.0.0.1")
PORT = int(os.environ.get("CUE_API_PORT", 18092))

MAX_IN_MEMORY_JOBS = 50

AGY_PATH = os.path.expanduser("~/.local/bin/agy")
CODEX_PATH = os.path.expanduser("~/.local/bin/codex")
# 本地 llama.cpp（OpenAI 兼容接口）。未配置 LOCAL_LLM_URL 时该服务商显示为不可用。
LOCAL_LLM_URL = os.environ.get("LOCAL_LLM_URL", "").strip().rstrip("/")
LOCAL_LLM_API_KEY = os.environ.get("LOCAL_LLM_API_KEY", "")
LOCAL_LLM_MODEL = os.environ.get("LOCAL_LLM_MODEL", "qwen4")
CLAUDE_PATH = os.path.expanduser("~/.local/bin/claude")

if not os.path.exists(AGY_PATH):
    which_agy = shutil.which("agy")
    if which_agy:
        AGY_PATH = which_agy

if not os.path.exists(CODEX_PATH):
    which_codex = shutil.which("codex")
    if which_codex:
        CODEX_PATH = which_codex

if not os.path.exists(CLAUDE_PATH):
    which_claude = shutil.which("claude")
    if which_claude:
        CLAUDE_PATH = which_claude


def get_or_create_token():
    env_token = os.environ.get("CUE_API_TOKEN")
    if env_token and env_token.strip():
        return env_token.strip()
    if os.path.exists(TOKEN_PATH):
        try:
            with open(TOKEN_PATH, "r", encoding="utf-8") as f:
                token = f.read().strip()
                if token:
                    return token
        except Exception as e:
            logger.warning(f"Failed to read existing token file: {e}")
    os.makedirs(DATA_DIR, exist_ok=True)
    token = secrets.token_hex(16)  # 32 characters
    with open(TOKEN_PATH, "w", encoding="utf-8") as f:
        f.write(token + "\n")
    try:
        os.chmod(TOKEN_PATH, 0o600)
    except Exception:
        pass
    logger.info(f"Generated new persistent API token at {TOKEN_PATH}")
    return token

ACTIVE_TOKEN = get_or_create_token()



def compute_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_cues_sha256(cues) -> str:
    simplified = [{"id": c.get("id", ""), "text": c.get("text", "")} for c in cues]
    serialized = json.dumps(simplified, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def clean_subtitle_text(text: str) -> str:
    """
    Cleans subtitle text to ensure it is a clean, single-line string with NO real or escaped newlines.
    Removes \r\n, \r, \n, \\r\\n, \\r, \\n.
    Replaces newlines with single space, compresses whitespace, and strips.
    """
    if not text:
        return ""
    s = str(text)
    # Remove literal escaped newlines like \r\n, \n, \r with any number of backslashes
    s = re.sub(r'\\+[rn]', ' ', s)
    # Remove real newlines
    s = re.sub(r'[\r\n]+', ' ', s)
    # Compress multiple whitespace characters
    s = re.sub(r'\s+', ' ', s).strip()
    return s


def get_db_connection():
    conn = sqlite3.connect(DB_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute("PRAGMA journal_mode=WAL;")
        cur.execute("PRAGMA synchronous=NORMAL;")
        
        # Batch-level cache
        cur.execute("""
        CREATE TABLE IF NOT EXISTS batch_cache (
            source_fingerprint TEXT,
            target_lang TEXT,
            model TEXT,
            batch_index INTEGER,
            batch_cues_sha256 TEXT,
            cue_count INTEGER,
            translations_json TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (source_fingerprint, target_lang, model, batch_index, batch_cues_sha256)
        );
        """)
        
        # Single cue item cache
        cur.execute("""
        CREATE TABLE IF NOT EXISTS cue_item_cache (
            text_hash TEXT,
            source_lang TEXT,
            target_lang TEXT,
            model TEXT,
            translated_text TEXT,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (text_hash, source_lang, target_lang, model)
        );
        """)
        
        # Clean up any potential poisoned fallback entries where translated_text is empty
        cur.execute("DELETE FROM cue_item_cache WHERE translated_text IS NULL OR TRIM(translated_text) = '';")
        
        # Persistent jobs table
        cur.execute("""
        CREATE TABLE IF NOT EXISTS jobs (
            job_id TEXT PRIMARY KEY,
            video_id TEXT,
            source_fingerprint TEXT,
            source_lang TEXT,
            target_lang TEXT,
            model TEXT,
            status TEXT,
            batch_size INTEGER,
            concurrency INTEGER,
            total_cues INTEGER,
            completed_cues INTEGER,
            total_batches INTEGER,
            completed_batches INTEGER,
            cached_batches INTEGER,
            percent REAL,
            elapsed_ms INTEGER,
            message TEXT,
            error TEXT,
            translations_json TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        """)

        # Episode version library table
        cur.execute("""
        CREATE TABLE IF NOT EXISTS episode_library (
            version_id TEXT PRIMARY KEY,
            video_id TEXT NOT NULL,
            source_fingerprint TEXT,
            source_lang TEXT,
            target_lang TEXT NOT NULL,
            model_key TEXT NOT NULL,
            provider TEXT,
            model_base TEXT,
            effort TEXT,
            display_model TEXT,
            cue_count INTEGER DEFAULT 0,
            cues_json TEXT NOT NULL,
            series_title TEXT,
            episode_title TEXT,
            season_number INTEGER,
            episode_number INTEGER,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(video_id, target_lang, model_key)
        );
        """)

        # Ensure Stage 17 metadata columns in episode_library
        cur.execute("PRAGMA table_info(episode_library);")
        existing_cols = {col[1] for col in cur.fetchall()}
        for col_name, col_type in [
            ("series_title", "TEXT"),
            ("episode_title", "TEXT"),
            ("season_number", "INTEGER"),
            ("episode_number", "INTEGER"),
        ]:
            if col_name not in existing_cols:
                cur.execute(f"ALTER TABLE episode_library ADD COLUMN {col_name} {col_type};")

        # Backfill historical episode_library metadata
        cur.execute("""
            SELECT version_id, video_id, series_title, episode_title, season_number, episode_number
            FROM episode_library
            WHERE series_title IS NULL OR series_title = '' OR series_title LIKE '未分类单集%';
        """)
        need_backfill = cur.fetchall()
        for row in need_backfill:
            vid = str(row["video_id"] or "").strip()
            v_id = row["version_id"]
            stitle = None
            etitle = None
            snum = None
            enum = None
            if vid.isdigit() and 81649812 <= int(vid) <= 81649818:
                stitle = "我家的故事"
                ep_idx = int(vid) - 81649812 + 1
                etitle = f"第 {ep_idx} 集"
                snum = 1
                enum = ep_idx
            elif vid == "81767635":
                stitle = "哥斯拉 -1.0"
                etitle = "正片"
                snum = 1
                enum = 1
            elif vid.startswith("test") or "_vid_" in vid:
                stitle = "测试与开发样本"
                etitle = vid
                snum = None
                enum = None
            else:
                stitle = f"未分类单集 (ID: {vid})"
                etitle = "正片"
                snum = 1
                enum = 1

            cur.execute("""
                UPDATE episode_library
                SET series_title = ?, episode_title = ?, season_number = ?, episode_number = ?
                WHERE version_id = ?;
            """, (stitle, etitle, snum, enum, v_id))

        # Clean existing rows in cue_item_cache
        cur.execute("SELECT text_hash, source_lang, target_lang, model, translated_text FROM cue_item_cache WHERE translated_text LIKE '%\n%' OR translated_text LIKE '%\r%' OR translated_text LIKE '%\\n%' OR translated_text LIKE '%\\r%';")
        dirty_items = cur.fetchall()
        for row in dirty_items:
            new_text = clean_subtitle_text(row["translated_text"])
            cur.execute(
                "UPDATE cue_item_cache SET translated_text=? WHERE text_hash=? AND source_lang=? AND target_lang=? AND model=?",
                (new_text, row["text_hash"], row["source_lang"], row["target_lang"], row["model"])
            )

        # Seed cleaned hashes into cue_item_cache for known inputs so cleaned cues hit cache 100%
        inputs_dir = os.path.join(BASE_DIR, "downloads", "unzipped", "inputs")
        if os.path.isdir(inputs_dir):
            for fname in os.listdir(inputs_dir):
                if fname.endswith(".json"):
                    try:
                        fpath = os.path.join(inputs_dir, fname)
                        with open(fpath, "r", encoding="utf-8") as f:
                            idata = json.load(f)
                        for c in idata.get("cues", []):
                            raw_t = c.get("text", "")
                            clean_t = clean_subtitle_text(raw_t)
                            if clean_t != raw_t:
                                raw_h = compute_sha256(raw_t)
                                clean_h = compute_sha256(clean_t)
                                cur.execute("SELECT source_lang, target_lang, model, translated_text FROM cue_item_cache WHERE text_hash=?", (raw_h,))
                                for r in cur.fetchall():
                                    cleaned_trans = clean_subtitle_text(r["translated_text"])
                                    cur.execute("""
                                        INSERT OR REPLACE INTO cue_item_cache (text_hash, source_lang, target_lang, model, translated_text)
                                        VALUES (?, ?, ?, ?, ?)
                                    """, (clean_h, r["source_lang"], r["target_lang"], r["model"], cleaned_trans))
                    except Exception as e:
                        logger.warning(f"Failed to seed clean hash for {fname}: {e}")

        # Clean existing rows in batch_cache
        cur.execute("SELECT source_fingerprint, target_lang, model, batch_index, batch_cues_sha256, translations_json FROM batch_cache WHERE translations_json LIKE '%\n%' OR translations_json LIKE '%\r%' OR translations_json LIKE '%\\n%' OR translations_json LIKE '%\\r%';")
        dirty_batches = cur.fetchall()
        for row in dirty_batches:
            try:
                trans = json.loads(row["translations_json"])
                if isinstance(trans, list):
                    for item in trans:
                        if isinstance(item, dict) and "text" in item:
                            item["text"] = clean_subtitle_text(item["text"])
                    new_json = json.dumps(trans, ensure_ascii=False)
                    cur.execute("""
                        UPDATE batch_cache SET translations_json=?
                        WHERE source_fingerprint=? AND target_lang=? AND model=? AND batch_index=? AND batch_cues_sha256=?
                    """, (new_json, row["source_fingerprint"], row["target_lang"], row["model"], row["batch_index"], row["batch_cues_sha256"]))
            except Exception as e:
                logger.warning(f"Error cleaning batch_cache row: {e}")

        # Clean existing rows in jobs
        cur.execute("SELECT job_id, translations_json FROM jobs WHERE translations_json LIKE '%\n%' OR translations_json LIKE '%\r%' OR translations_json LIKE '%\\n%' OR translations_json LIKE '%\\r%';")
        dirty_jobs = cur.fetchall()
        for row in dirty_jobs:
            try:
                trans = json.loads(row["translations_json"])
                if isinstance(trans, list):
                    for item in trans:
                        if isinstance(item, dict) and "text" in item:
                            item["text"] = clean_subtitle_text(item["text"])
                    new_json = json.dumps(trans, ensure_ascii=False)
                    cur.execute("UPDATE jobs SET translations_json=? WHERE job_id=?", (new_json, row["job_id"]))
            except Exception as e:
                logger.warning(f"Error cleaning jobs row: {e}")

        # Seed historical version for videoId = "81767635" in episode_library if missing or partial
        cur.execute("SELECT cue_count FROM episode_library WHERE video_id = '81767635' LIMIT 1;")
        row_seed = cur.fetchone()
        if not row_seed or row_seed["cue_count"] < 1700:
            inputs_dir = os.path.join(BASE_DIR, "downloads", "unzipped", "inputs")
            if os.path.isdir(inputs_dir):
                input_files = sorted([f for f in os.listdir(inputs_dir) if f.startswith("cue-input-") and f.endswith(".json")])
                if input_files:
                    all_raw_cues = []
                    for f in input_files:
                        with open(os.path.join(inputs_dir, f), "r", encoding="utf-8") as fp:
                            all_raw_cues.extend(json.load(fp).get("cues", []))

                    trans_map = {}
                    cur.execute("SELECT translations_json FROM batch_cache WHERE model='gemini-3.8-flash-low';")
                    for (t_json,) in cur.fetchall():
                        try:
                            for item in json.loads(t_json):
                                if isinstance(item, dict) and "id" in item and "text" in item:
                                    trans_map[item["id"]] = clean_subtitle_text(item["text"])
                        except Exception:
                            pass

                    assembled = []
                    for c in all_raw_cues:
                        cid = c["id"]
                        clean_orig = clean_subtitle_text(c.get("text", ""))
                        if cid in trans_map:
                            t_text = trans_map[cid]
                        else:
                            h = compute_sha256(clean_orig)
                            cur.execute("SELECT translated_text FROM cue_item_cache WHERE text_hash=? AND model='gemini-3.8-flash-low'", (h,))
                            r = cur.fetchone()
                            t_text = clean_subtitle_text(r["translated_text"]) if r and r["translated_text"] else clean_orig
                        assembled.append({
                            "id": cid,
                            "start": c.get("start", ""),
                            "end": c.get("end", ""),
                            "text": t_text,
                            "origText": clean_orig
                        })

                    if assembled:
                        cur.execute("""
                            INSERT OR REPLACE INTO episode_library (
                                version_id, video_id, source_fingerprint, source_lang, target_lang,
                                model_key, provider, model_base, effort, display_model,
                                cue_count, cues_json, series_title, episode_title, season_number, episode_number,
                                created_at, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                        """, (
                            f"ver_{secrets.token_hex(8)}", "81767635", compute_cues_sha256(all_raw_cues),
                            "ja", "zh-Hans", "gemini-3.8-flash-low", "agy", "gemini-3.8-flash", "low",
                            "agy/gemini-3.8-flash(low)", len(assembled), json.dumps(assembled, ensure_ascii=False),
                            "哥斯拉 -1.0", "正片", 1, 1
                        ))

        conn.commit()
    finally:
        conn.close()


init_db()


class ProcTracker:
    """Manages real-time process registration and unregistration for cancellation tracking."""
    def __init__(self, on_register=None, on_unregister=None):
        self.proc = None
        self.on_register = on_register
        self.on_unregister = on_unregister

    def register(self, proc):
        self.proc = proc
        if self.on_register:
            self.on_register(proc)

    def unregister(self, proc=None):
        p = proc or self.proc
        if p and self.on_unregister:
            self.on_unregister(p)
        self.proc = None


class ModelSpec(dict):
    def __init__(self, provider: str, model_base: str, effort: str, cache_model_key: str):
        super().__init__(
            provider=provider,
            model_base=model_base,
            model=model_base,
            modelBase=model_base,
            effort=effort,
            cache_key=cache_model_key,
            cache_model_key=cache_model_key
        )
        self.provider = provider
        self.model_base = model_base
        self.model = model_base
        self.modelBase = model_base
        self.effort = effort
        self.cache_key = cache_model_key
        self.cache_model_key = cache_model_key


# 默认 agy 模型：优先用它；`agy models` 里没有时取第一个支持 low 的 Gemini
PREFERRED_AGY_MODEL = "gemini-4-hydrogen"
# 确认已下线的模型。实时列表读不到时只替换这些，避免把仍可用的模型换掉
RETIRED_AGY_MODELS = {"gemini-3.8-flash"}


def resolve_model_spec(req_data) -> ModelSpec:
    """
    Resolves and normalizes (provider, model_base, effort, cache_model_key).
    Supports dict with provider/model/effort fields or legacy single model string.
    Cache key compatibility:
      - agy: f"{model_base}-{effort}" (e.g. gemini-3.8-flash-low)
      - codex: f"codex:{model_base}:{effort}"
      - claude: f"claude:{model_base}:{effort}"
    """
    if isinstance(req_data, ModelSpec):
        return req_data

    provider = None
    raw_model = None
    raw_effort = None

    if isinstance(req_data, dict):
        provider = req_data.get("provider")
        raw_model = req_data.get("model") or req_data.get("modelBase")
        raw_effort = req_data.get("effort")
    elif isinstance(req_data, str):
        raw_model = req_data
    elif req_data is None:
        raw_model = f"{get_default_agy_model()}-low"
    else:
        raw_model = str(req_data)

    if provider:
        provider = str(provider).strip().lower()
    if raw_model:
        raw_model = str(raw_model).strip()
    if raw_effort:
        raw_effort = str(raw_effort).strip().lower()

    # Determine provider if not explicitly given
    if not provider:
        if not raw_model:
            provider = "agy"
            raw_model = get_default_agy_model()
            raw_effort = "low"
        elif raw_model.startswith("codex:"):
            provider = "codex"
            parts = raw_model.split(":")
            raw_model = parts[1] if len(parts) > 1 else "gpt-6.1-sol"
            if not raw_effort and len(parts) > 2:
                raw_effort = parts[2]
        elif raw_model.startswith("local:"):
            provider = "local"
            raw_model = raw_model.split(":")[1] if len(raw_model.split(":")) > 1 and raw_model.split(":")[1] else LOCAL_LLM_MODEL
        elif raw_model.startswith("claude:"):
            provider = "claude"
            parts = raw_model.split(":")
            raw_model = parts[1] if len(parts) > 1 else "claude-sonnet-5"
            if not raw_effort and len(parts) > 2:
                raw_effort = parts[2]
        elif (raw_model.startswith("gpt-6") or raw_model.startswith("gpt-5.6")):
            provider = "codex"
        elif raw_model in ("claude-sonnet-5", "claude-opus-5", "claude-fable-5-1", "claude-haiku-4-5") or (
            raw_model.startswith("claude-") and not raw_model.startswith("claude-sonnet-5-5") and not raw_model.startswith("claude-opus-5-5")
        ):
            provider = "claude"
        else:
            provider = "agy"

    # Normalize per provider
    if provider == "agy":
        model_base = raw_model or get_default_agy_model()
        effort = raw_effort
        # Check if model_base has suffix -low / -medium / -high
        m = re.match(r"^(.*?)-(low|medium|high|xhigh)$", model_base, re.IGNORECASE)
        if m:
            model_base = m.group(1)
            if not effort:
                effort = m.group(2).lower()
        if not effort:
            effort = "medium" if model_base == "gpt-oss-120b" else "low"
        cache_model_key = f"{model_base}-{effort}"

    elif provider == "codex":
        model_base = raw_model or "gpt-6.1-sol"
        effort = raw_effort
        if ":" in model_base:
            parts = model_base.split(":")
            if parts[0] == "codex":
                model_base = parts[1] if len(parts) > 1 else "gpt-6.1-sol"
                if not effort and len(parts) > 2:
                    effort = parts[2]
            else:
                model_base = parts[0]
                if not effort and len(parts) > 1:
                    effort = parts[1]
        if not effort:
            effort = "low"
        cache_model_key = f"codex:{model_base}:{effort}"

    elif provider == "claude":
        model_base = raw_model or "claude-sonnet-5"
        effort = raw_effort
        if ":" in model_base:
            parts = model_base.split(":")
            if parts[0] == "claude":
                model_base = parts[1] if len(parts) > 1 else "claude-sonnet-5"
                if not effort and len(parts) > 2:
                    effort = parts[2]
            else:
                model_base = parts[0]
                if not effort and len(parts) > 1:
                    effort = parts[1]
        if not effort:
            effort = "low"
        cache_model_key = f"claude:{model_base}:{effort}"

    elif provider == "local":
        model_base = raw_model or LOCAL_LLM_MODEL
        effort = "off"
        cache_model_key = f"local:{model_base}:{effort}"

    else:
        provider = "agy"
        model_base = raw_model or get_default_agy_model()
        effort = raw_effort or "low"
        cache_model_key = f"{model_base}-{effort}"

    return ModelSpec(provider=provider, model_base=model_base, effort=effort, cache_model_key=cache_model_key)


AGY_MODELS_CACHE_TTL = 600
_agy_models_cache = {"ts": 0.0, "path": None, "models": None}
_agy_models_lock = threading.Lock()
_AGY_EFFORT_ORDER = ["low", "medium", "high", "xhigh"]


def parse_agy_models_output(text: str):
    """把 `agy models` 的输出（每行 <id>\\t<显示名>）按 effort 后缀归并成模型列表。
    没有 effort 后缀的条目（如 orchestrator）不列出。"""
    groups = {}
    for line in (text or "").splitlines():
        if "\t" not in line:
            continue
        mid, _, disp = line.partition("\t")
        mid, disp = mid.strip(), disp.strip()
        m = re.match(r"^(.+)-(low|medium|high|xhigh)$", mid)
        if not m:
            continue
        base, eff = m.group(1), m.group(2)
        g = groups.setdefault(base, {"name": None, "efforts": set()})
        g["efforts"].add(eff)
        if not g["name"]:
            g["name"] = re.sub(r"\s*\([^()]*\)\s*$", "", disp) or base
    models = []
    for base, g in groups.items():
        efforts = [e for e in _AGY_EFFORT_ORDER if e in g["efforts"]]
        models.append({
            "id": base,
            "name": g["name"],
            "efforts": efforts,
            "default_effort": "low" if "low" in efforts else efforts[0],
            "description": "",
        })
    return models


def fetch_agy_models(fallback):
    """读取 agy 当前模型列表，缓存 10 分钟；失败或超时退回 fallback（写死列表）。"""
    now = time.time()
    with _agy_models_lock:
        c = _agy_models_cache
        if c["models"] is not None and c["path"] == AGY_PATH and now - c["ts"] < AGY_MODELS_CACHE_TTL:
            return c["models"]
        try:
            r = subprocess.run([AGY_PATH, "models"], capture_output=True, text=True, timeout=15)
            parsed = parse_agy_models_output(r.stdout) if r.returncode == 0 else []
            if not parsed:
                raise RuntimeError(f"agy models 无可用输出 (rc={r.returncode})")
            desc = {m["id"]: m["description"] for m in fallback}
            for m in parsed:
                m["description"] = desc.get(m["id"]) or m["name"]
            result = parsed
        except Exception as e:
            logger.warning(f"agy models 读取失败，使用写死列表: {e}")
            result = fallback
        # 失败结果也缓存（较短），避免 agy 异常时每次请求都重跑
        c["models"], c["path"] = result, AGY_PATH
        c["ts"] = now if result is not fallback else now - AGY_MODELS_CACHE_TTL + 60
        return result


# `agy models` 读取失败时使用的写死列表
AGY_FALLBACK_MODELS = [
    {
        "id": "gemini-4-hydrogen",
        "name": "Gemini Hydrogen",
        "efforts": ["low", "medium", "high", "xhigh"],
        "default_effort": "low",
        "description": "默认翻译模型"
    },
    {
        "id": "claude-sonnet-5-5",
        "name": "Claude Sonnet 5.5",
        "efforts": ["low", "medium", "high"],
        "default_effort": "low",
        "description": "通过 agy 调用 Claude Sonnet 5.5，语言质感细腻"
    },
    {
        "id": "claude-opus-5-5",
        "name": "Claude Opus 5.5",
        "efforts": ["low", "medium", "high"],
        "default_effort": "low",
        "description": "通过 agy 调用 Claude Opus 5.5 深度推理"
    }
]


def load_agy_models():
    """返回 (agy 模型列表, 是否为实时读到的列表)。"""
    if os.path.exists(AGY_PATH) and os.access(AGY_PATH, os.X_OK):
        models = fetch_agy_models(AGY_FALLBACK_MODELS)
        return models, models is not AGY_FALLBACK_MODELS
    return AGY_FALLBACK_MODELS, False


def pick_default_agy_model(models) -> str:
    low = [m["id"] for m in models if "low" in m["efforts"]]
    if PREFERRED_AGY_MODEL in low:
        return PREFERRED_AGY_MODEL
    gemini = [i for i in low if i.startswith("gemini")]
    return (gemini or low or [PREFERRED_AGY_MODEL])[0]


def get_default_agy_model() -> str:
    return pick_default_agy_model(load_agy_models()[0])


def substitute_retired_model(spec: ModelSpec) -> ModelSpec:
    """新请求里带着已下线的 agy 模型时换成当前默认模型。
    只用于新请求；历史任务记录和缓存键保持原样。"""
    if spec.provider != "agy":
        return spec
    models, live = load_agy_models()
    known = next((m for m in models if m["id"] == spec.model_base), None)
    if known or (not live and spec.model_base not in RETIRED_AGY_MODELS):
        return spec
    base = pick_default_agy_model(models)
    efforts = next((m["efforts"] for m in models if m["id"] == base), ["low"])
    effort = spec.effort if spec.effort in efforts else "low"
    logger.warning(f"模型 {spec.cache_model_key} 已下线，改用 {base}-{effort}")
    return ModelSpec(provider="agy", model_base=base, effort=effort, cache_model_key=f"{base}-{effort}")


_agy_refresh_thread = None


def peek_default_agy_model():
    """健康检查用：不等待 `agy models`。缓存过期时在后台刷新，本次返回上一次的结果（可能为 None）。"""
    global _agy_refresh_thread
    models = _agy_models_cache["models"]
    fresh = models is not None and time.time() - _agy_models_cache["ts"] < AGY_MODELS_CACHE_TTL
    if not fresh and not (_agy_refresh_thread and _agy_refresh_thread.is_alive()):
        _agy_refresh_thread = threading.Thread(target=load_agy_models, daemon=True)
        _agy_refresh_thread.start()
    return pick_default_agy_model(models) if models is not None else None


def _local_llm_status():
    """快速探测本地 llama.cpp 是否在线（1 秒超时，避免拖慢 /v1/models）。未配置时直接返回 unavailable。"""
    if not LOCAL_LLM_URL:
        return "unavailable"
    import urllib.request
    try:
        base = LOCAL_LLM_URL[:-3] if LOCAL_LLM_URL.endswith("/v1") else LOCAL_LLM_URL
        with urllib.request.urlopen(base + "/health", timeout=1) as r:
            return "ok" if r.status == 200 else "unavailable"
    except Exception:
        return "unavailable"


def get_model_registry():
    agy_ok = os.path.exists(AGY_PATH) and os.access(AGY_PATH, os.X_OK)
    codex_ok = os.path.exists(CODEX_PATH) and os.access(CODEX_PATH, os.X_OK)
    claude_ok = os.path.exists(CLAUDE_PATH) and os.access(CLAUDE_PATH, os.X_OK)
    
    agy_status = "ok" if agy_ok else "not_installed"
    codex_status = "ok" if codex_ok else "not_installed"
    claude_status = "ok" if claude_ok else "not_installed"
    local_status = _local_llm_status()

    # Provider 1: agy - Antigravity (Google AI)
    agy_models, agy_live = load_agy_models()
    default_agy = pick_default_agy_model(agy_models)

    # Provider 2: codex - OpenAI Codex (merge ~/.codex/models_cache.json with visibility == "list")
    codex_fallback_models = [
        {
            "id": "gpt-6.1-sol",
            "name": "GPT-6.1 Sol",
            "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "default_effort": "low",
            "description": "OpenAI 最新主力大模型"
        },
        {
            "id": "gpt-6-astra",
            "name": "GPT-6 Astra",
            "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "default_effort": "low",
            "description": "旗舰高智力模型，适合复杂剧情翻译"
        },
        {
            "id": "gpt-6.1-terra",
            "name": "GPT-6.1 Terra",
            "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "default_effort": "low",
            "description": "高吞吐能效比模型"
        },
        {
            "id": "gpt-6-sol",
            "name": "GPT-6 Sol",
            "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "default_effort": "low",
            "description": "均衡型日常翻译模型"
        },
        {
            "id": "gpt-6-luna",
            "name": "GPT-6 Luna",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "low",
            "description": "快速响应低延迟模型"
        },
        {
            "id": "gpt-5.6-sol",
            "name": "GPT-5.6 Sol",
            "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "default_effort": "low",
            "description": "前代成熟稳定主力模型"
        }
    ]

    codex_models = []
    codex_cache_file = os.path.expanduser("~/.codex/models_cache.json")
    if os.path.exists(codex_cache_file):
        try:
            with open(codex_cache_file, "r", encoding="utf-8") as f:
                cdata = json.load(f)
            cached_models = cdata.get("models", [])
            seen_ids = set()
            for m in cached_models:
                if m.get("visibility") == "list":
                    m_slug = m.get("slug")
                    efforts = [
                        e.get("effort") for e in m.get("supported_reasoning_levels", [])
                        if isinstance(e, dict) and e.get("effort")
                    ]
                    if not efforts:
                        efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]
                    codex_models.append({
                        "id": m_slug,
                        "name": m.get("display_name", m_slug),
                        "efforts": efforts,
                        "default_effort": "low",
                        "description": m.get("description", "")
                    })
                    seen_ids.add(m_slug)
            for fb in codex_fallback_models:
                if fb["id"] not in seen_ids:
                    codex_models.append(fb)
                    seen_ids.add(fb["id"])
        except Exception as e:
            logger.warning(f"Failed to read codex models cache: {e}")
            codex_models = codex_fallback_models
    else:
        codex_models = codex_fallback_models

    # Provider 3: claude - Claude Code (Anthropic)
    claude_models = [
        {
            "id": "claude-sonnet-5",
            "name": "Claude Sonnet 5",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "low",
            "description": "Anthropic 旗舰 Sonnet 5，语言细腻信达雅"
        },
        {
            "id": "claude-opus-5",
            "name": "Claude Opus 5",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "low",
            "description": "Anthropic 至臻 Opus 5 深度推理"
        },
        {
            "id": "claude-fable-5-1",
            "name": "Claude Fable 5.1",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "low",
            "description": "创作者文学翻译优化模型"
        },
        {
            "id": "claude-haiku-4-5",
            "name": "Claude Haiku 4.5",
            "efforts": ["low", "medium", "high"],
            "default_effort": "low",
            "description": "轻量高速极速模型"
        }
    ]

    providers = [
        {
            "id": "agy",
            "name": "Antigravity (Google AI)",
            "status": agy_status,
            "default_model": default_agy,
            # fallback 表示 `agy models` 没读到，列表可能不全
            "models_source": "live" if agy_live else "fallback",
            "models": agy_models
        },
        {
            "id": "codex",
            "name": "OpenAI Codex",
            "status": codex_status,
            "default_model": "gpt-6.1-sol",
            "models": codex_models
        },
        {
            "id": "claude",
            "name": "Claude Code (Anthropic)",
            "status": claude_status,
            "default_model": "claude-sonnet-5",
            "models": claude_models
        },
        {
            "id": "local",
            "name": "本地模型 (llama.cpp)",
            "status": local_status,
            "default_model": LOCAL_LLM_MODEL,
            "models": [
                {
                    "id": LOCAL_LLM_MODEL,
                    "name": "本地 Qwen4-35B-A3B",
                    "efforts": ["off"],
                    "default_effort": "off",
                    "description": "宿主机本地模型，不占云端额度；单批约 30 秒，批次串行，适合不赶时间的整集翻译"
                }
            ]
        }
    ]

    # 旧格式的扁平列表（旧版脚本用），同样来自当前 agy 列表
    legacy_models = []
    for m in sorted(agy_models, key=lambda x: x["id"] != default_agy):
        wanted = ("low", "medium", "high") if m["id"] == default_agy else ("low", "high")
        for eff in wanted:
            if eff in m["efforts"]:
                legacy_models.append({
                    "id": f"{m['id']}-{eff}",
                    "name": f"{m['name']} ({eff.capitalize()})",
                    "engine": "agy",
                    "status": agy_status,
                    "description": m["description"]
                })
    legacy_models.append({
        "id": "gpt-6-astra",
        "name": "GPT-6 Astra (OpenAI Codex)",
        "engine": "codex",
        "status": codex_status,
        "description": "通过 Codex CLI 调用，走独立 OpenAI 配额池"
    })

    return {
        "default": f"{default_agy}-low",
        "default_provider": "agy",
        "default_model": default_agy,
        "default_effort": "low",
        "providers": providers,
        "models": legacy_models
    }



def call_agy_translation(prompt: str, model_base: str = None, effort: str = None, timeout: int = 180, proc_tracker: ProcTracker = None, model: str = None):
    target = model or model_base or get_default_agy_model()
    if effort is None:
        spec = resolve_model_spec(target)
        m_base = spec.model_base
        m_effort = spec.effort
    else:
        m_base = target
        m_effort = effort

    # 组合模型名 agy_model = f"{model_base}-{effort}"（若 model_base 已含后缀则不重复拼接）
    valid_efforts = ("low", "medium", "high", "xhigh", "max")
    if m_effort not in valid_efforts:
        m_effort = "high" if m_effort == "ultra" else "low"

    if any(m_base.endswith(f"-{e}") for e in ("low", "medium", "high", "xhigh")):
        agy_model = m_base
        for e in ("low", "medium", "high", "xhigh"):
            if m_base.endswith(f"-{e}"):
                m_effort = m_effort or e
                break
    else:
        agy_model = f"{m_base}-{m_effort}"

    schema = {
        "type": "object",
        "properties": {
            "translations": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "text": {"type": "string"}
                    },
                    "required": ["id", "text"],
                    "additionalProperties": False
                }
            }
        },
        "required": ["translations"],
        "additionalProperties": False
    }
    cmd = [
        AGY_PATH,
        "-p", prompt,
        "--model", agy_model,
        "--effort", m_effort,
        "--output-format", "json",
        "--json-schema", json.dumps(schema),
        "--sandbox",
        "--disable-slash-commands",
    ]
    with tempfile.TemporaryDirectory(prefix="cue-agy-") as empty_dir:
        proc = subprocess.Popen(
            cmd,
            cwd=empty_dir,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        if proc_tracker is not None:
            proc_tracker.register(proc)
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise TimeoutError(f"agy translation timed out after {timeout}s")
        except Exception as e:
            proc.kill()
            raise e
        finally:
            if proc_tracker is not None:
                proc_tracker.unregister(proc)

    if proc.returncode != 0:
        raise RuntimeError(f"agy exited with code {proc.returncode}: {stderr}")
    
    try:
        data = json.loads(stdout)
    except Exception as e:
        raise ValueError(f"Failed to parse agy stdout JSON: {e}\nRaw output: {stdout[:500]}")
    
    if "structured_output" in data and isinstance(data["structured_output"], dict):
        return data["structured_output"].get("translations", [])
    if "response" in data and isinstance(data["response"], str):
        try:
            resp_obj = json.loads(data["response"])
            if isinstance(resp_obj, dict) and "translations" in resp_obj:
                return resp_obj["translations"]
        except Exception:
            pass
    if "translations" in data and isinstance(data["translations"], list):
        return data["translations"]
    raise ValueError(f"Unable to extract translations from agy response: {stdout[:500]}")


def call_codex_translation(prompt: str, model_base: str = "gpt-6.1-sol", effort: str = "low", timeout: int = 240, proc_tracker: ProcTracker = None, model: str = None):
    import tempfile
    m_base = model or model_base
    m_effort = effort or "low"
    if ":" in m_base:
        parts = m_base.split(":")
        if parts[0] == "codex":
            m_base = parts[1] if len(parts) > 1 else "gpt-6.1-sol"
            if len(parts) > 2:
                m_effort = parts[2]
        else:
            m_base = parts[0]
            if len(parts) > 1:
                m_effort = parts[1]

    schema = {
        "type": "object",
        "properties": {
            "translations": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "text": {"type": "string"}
                    },
                    "required": ["id", "text"],
                    "additionalProperties": False
                }
            }
        },
        "required": ["translations"],
        "additionalProperties": False
    }
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as sf:
        sf.write(json.dumps(schema))
        schema_file = sf.name
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as of:
        out_file = of.name
    
    with tempfile.TemporaryDirectory(prefix="cue-codex-") as empty_dir:
        cmd = [
            CODEX_PATH,
            "exec",
            "-m", m_base,
            "-c", f'model_reasoning_effort="{m_effort}"',
            "-s", "read-only",
            "-C", empty_dir,
            "--skip-git-repo-check",
            "--ephemeral",
            "--output-schema", schema_file,
            "-o", out_file,
            prompt
        ]
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=empty_dir,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True
            )
            if proc_tracker is not None:
                proc_tracker.register(proc)
            try:
                stdout, stderr = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                raise TimeoutError(f"codex translation timed out after {timeout}s")
            except Exception as e:
                proc.kill()
                raise e
            finally:
                if proc_tracker is not None:
                    proc_tracker.unregister(proc)

            if proc.returncode != 0:
                raise RuntimeError(f"codex exited with code {proc.returncode}: {stderr}")

            with open(out_file, "r", encoding="utf-8") as f:
                content = f.read()
            data = json.loads(content)
            if isinstance(data, dict) and "translations" in data:
                return data["translations"]
            raise ValueError(f"Unexpected codex output format: {content[:300]}")
        finally:
            for fpath in (schema_file, out_file):
                if os.path.exists(fpath):
                    try:
                        os.remove(fpath)
                    except Exception:
                        pass


def call_local_translation(prompt: str, model_base: str = None, effort: str = "off", timeout: int = 900, proc_tracker: ProcTracker = None, model: str = None):
    """调用本机 llama.cpp 的 /chat/completions。关闭思考；用 json_schema 约束输出，保证返回合法 JSON。
    本地服务只有一个槽，并发批次会在服务端排队，所以超时给得比较长。"""
    if not LOCAL_LLM_URL:
        raise RuntimeError("LOCAL_LLM_URL is not configured")
    import urllib.request
    m_base = model or model_base or LOCAL_LLM_MODEL
    schema = {
        "type": "object",
        "properties": {
            "translations": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}, "text": {"type": "string"}},
                    "required": ["id", "text"],
                    "additionalProperties": False
                }
            }
        },
        "required": ["translations"],
        "additionalProperties": False
    }
    body = json.dumps({
        "model": m_base,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 8000,
        "chat_template_kwargs": {"enable_thinking": False},
        "response_format": {"type": "json_schema", "json_schema": {"name": "translations", "strict": True, "schema": schema}},
    }).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if LOCAL_LLM_API_KEY:
        headers["Authorization"] = "Bearer " + LOCAL_LLM_API_KEY
    req = urllib.request.Request(LOCAL_LLM_URL + "/chat/completions", data=body, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.load(resp)
    except TimeoutError as e:
        raise TimeoutError(f"local llm translation timed out after {timeout}s") from e
    except Exception as e:
        raise RuntimeError(f"local llm request failed: {e}") from e
    content = (data.get("choices") or [{}])[0].get("message", {}).get("content") or ""
    try:
        parsed = json.loads(content)
    except Exception:
        m = re.search(r"\{.*\}", content, re.S)
        if not m:
            raise ValueError(f"Unexpected local llm output: {content[:300]}")
        parsed = json.loads(m.group(0))
    if isinstance(parsed, dict) and "translations" in parsed:
        return parsed["translations"]
    raise ValueError(f"Unexpected local llm output format: {content[:300]}")


def call_claude_translation(prompt: str, model_base: str = "claude-sonnet-5", effort: str = "low", timeout: int = 240, proc_tracker: ProcTracker = None, model: str = None):
    m_base = model or model_base
    m_effort = effort or "low"
    if ":" in m_base:
        parts = m_base.split(":")
        if parts[0] == "claude":
            m_base = parts[1] if len(parts) > 1 else "claude-sonnet-5"
            if len(parts) > 2:
                m_effort = parts[2]
        else:
            m_base = parts[0]
            if len(parts) > 1:
                m_effort = parts[1]

    claude_effort = "max" if m_effort == "ultra" else m_effort

    schema = {
        "type": "object",
        "properties": {
            "translations": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "text": {"type": "string"}
                    },
                    "required": ["id", "text"],
                    "additionalProperties": False
                }
            }
        },
        "required": ["translations"],
        "additionalProperties": False
    }

    cmd = [
        CLAUDE_PATH,
        "-p", prompt,
        "--model", m_base,
        "--effort", claude_effort,
        "--output-format", "json",
        "--json-schema", json.dumps(schema),
        "--no-session-persistence",
        "--tools", ""
    ]

    with tempfile.TemporaryDirectory(prefix="cue-claude-") as empty_dir:
        proc = subprocess.Popen(
            cmd,
            cwd=empty_dir,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
        if proc_tracker is not None:
            proc_tracker.register(proc)
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise TimeoutError(f"claude translation timed out after {timeout}s")
        except Exception as e:
            proc.kill()
            raise e
        finally:
            if proc_tracker is not None:
                proc_tracker.unregister(proc)

    # Check for OAuth session expiration / authentication error
    is_oauth_error = False
    data = None
    try:
        if stdout and stdout.strip():
            data = json.loads(stdout)
            if isinstance(data, dict):
                if data.get("is_error") is True:
                    err_msg = str(data.get("result", "")) + " " + str(data.get("error", ""))
                    if "authenticate" in err_msg.lower() or "oauth" in err_msg.lower():
                        is_oauth_error = True
    except Exception:
        pass

    if not is_oauth_error and (proc.returncode != 0 or not data):
        combined_err = (stderr or "") + " " + (stdout or "")
        if "authenticate" in combined_err.lower() or "oauth" in combined_err.lower():
            is_oauth_error = True

    if is_oauth_error:
        # Graceful degradation protection: map to agy Claude model
        logger.warning(f"Claude CLI OAuth session expired/error. Gracefully degrading to agy Claude model for model={m_base}, effort={m_effort}")
        if "opus" in m_base.lower():
            fallback_base = "claude-opus-5-5"
        else:
            fallback_base = "claude-sonnet-5-5"

        if m_effort in ("xhigh", "max", "ultra"):
            fallback_effort = "high"
        elif m_effort in ("medium", "low"):
            fallback_effort = m_effort
        else:
            fallback_effort = "low"

        return call_agy_translation(
            prompt,
            model_base=fallback_base,
            effort=fallback_effort,
            timeout=timeout,
            proc_tracker=proc_tracker
        )

    if proc.returncode != 0:
        raise RuntimeError(f"claude exited with code {proc.returncode}: {stderr}\nOutput: {stdout[:500]}")

    if not data:
        try:
            data = json.loads(stdout)
        except Exception as e:
            raise ValueError(f"Failed to parse claude stdout JSON: {e}\nRaw output: {stdout[:500]}")

    if "structured_output" in data and isinstance(data["structured_output"], dict):
        if "translations" in data["structured_output"]:
            return data["structured_output"]["translations"]
    if "result" in data:
        if isinstance(data["result"], dict) and "translations" in data["result"]:
            return data["result"]["translations"]
        elif isinstance(data["result"], str):
            try:
                res_obj = json.loads(data["result"])
                if isinstance(res_obj, dict) and "translations" in res_obj:
                    return res_obj["translations"]
            except Exception:
                pass
    if "translations" in data and isinstance(data["translations"], list):
        return data["translations"]

    raise ValueError(f"Unable to extract translations from claude response: {stdout[:500]}")


def execute_translation_engine(prompt: str, model, proc_tracker: ProcTracker = None):
    spec = model if isinstance(model, ModelSpec) else resolve_model_spec(model)
    if spec.provider == "codex":
        return call_codex_translation(prompt, model_base=spec.model_base, effort=spec.effort, proc_tracker=proc_tracker)
    elif spec.provider == "claude":
        return call_claude_translation(prompt, model_base=spec.model_base, effort=spec.effort, proc_tracker=proc_tracker)
    elif spec.provider == "local":
        return call_local_translation(prompt, model_base=spec.model_base, effort=spec.effort, proc_tracker=proc_tracker)
    else:
        return call_agy_translation(prompt, model_base=spec.model_base, effort=spec.effort, proc_tracker=proc_tracker)


def translate_cues_with_alignment(cues, source_lang: str, target_lang: str, model, proc_tracker: ProcTracker = None, cancel_check=None, overwrite: bool = False):
    if not cues:
        return []
    
    model_spec = model if isinstance(model, ModelSpec) else resolve_model_spec(model)
    cache_model_key = model_spec.cache_model_key

    # Ensure every cue text is cleaned
    for cue in cues:
        cue["text"] = clean_subtitle_text(cue.get("text", ""))

    if cancel_check and cancel_check():
        raise InterruptedError("Job cancelled before translation started")

    # Check cue_item_cache for exact hits first (skip if overwrite=True)
    conn = get_db_connection()
    cached_map = {}
    if not overwrite:
        try:
            cur = conn.cursor()
            for cue in cues:
                thash = compute_sha256(cue.get("text", ""))
                cur.execute(
                    "SELECT translated_text FROM cue_item_cache WHERE text_hash=? AND source_lang=? AND target_lang=? AND model=?",
                    (thash, source_lang, target_lang, cache_model_key)
                )
                row = cur.fetchone()
                if (not row or row["translated_text"] is None) and cache_model_key.startswith("codex:gpt-6-astra:"):
                    cur.execute(
                        "SELECT translated_text FROM cue_item_cache WHERE text_hash=? AND source_lang=? AND target_lang=? AND model=?",
                        (thash, source_lang, target_lang, "gpt-6-astra")
                    )
                    row = cur.fetchone()
                if row and row["translated_text"] is not None:
                    cached_map[cue["id"]] = clean_subtitle_text(row["translated_text"])
        finally:
            conn.close()
    else:
        conn.close()

    uncached_cues = [c for c in cues if c["id"] not in cached_map]
    
    if not uncached_cues:
        logger.info(f"All {len(cues)} cues in batch resolved from item cache")
        return [{"id": c["id"], "text": cached_map[c["id"]]} for c in cues]

    input_cues_payload = [{"id": c["id"], "text": c.get("text", "")} for c in uncached_cues]
    
    prompt = f"""请翻译以下 cues 数组，从 {source_lang} 翻译成适合影视字幕的自然、简洁、符合口语习惯的 {target_lang}。

严格遵守规范：
1. 只翻译 cues 的 text 字段，保留所有 id；严禁合并、拆分、删除、调换或新增字幕。
2. 结合前后字幕上下文判断人物、称谓、语气、专业词汇，使译名保持前后一致。
3. 每条字幕译文必须输出为紧凑的单行文本，严禁在译文中输出 \\n 或 \\\\n 换行符。
4. 括号内的声音说明、音乐、画外音提示等 CC 内容一并自然翻译（例如：（プロペラの音）-> （螺旋桨声））。
5. 输出 translations 的项目数量必须与输入的 cues 完全一致（共 {len(uncached_cues)} 条），且保持完全相同的原始 id 与顺序。

输入 cues:
{json.dumps(input_cues_payload, ensure_ascii=False)}
"""

    logger.info(f"Invoking {model_spec.provider}/{model_spec.model_base} ({model_spec.effort}) for {len(uncached_cues)} cues...")
    try:
        raw_translations = execute_translation_engine(prompt, model_spec, proc_tracker=proc_tracker)
    except (TimeoutError, RuntimeError, ValueError) as e:
        if not (cancel_check and cancel_check()) and len(uncached_cues) > 10:
            logger.warning(
                f"Translation engine call failed with {type(e).__name__}: {e}. "
                f"Auto split-half retry: splitting {len(uncached_cues)} cues into two halves..."
            )
            mid = len(uncached_cues) // 2
            left_cues = uncached_cues[:mid]
            right_cues = uncached_cues[mid:]
            left_res = translate_cues_with_alignment(
                left_cues,
                source_lang=source_lang,
                target_lang=target_lang,
                model=model_spec,
                proc_tracker=proc_tracker,
                cancel_check=cancel_check,
                overwrite=overwrite
            )
            right_res = translate_cues_with_alignment(
                right_cues,
                source_lang=source_lang,
                target_lang=target_lang,
                model=model_spec,
                proc_tracker=proc_tracker,
                cancel_check=cancel_check,
                overwrite=overwrite
            )
            raw_translations = left_res + right_res
        else:
            raise e

    result_map = dict(cached_map)
    for item in raw_translations:
        if isinstance(item, dict) and "id" in item and "text" in item:
            result_map[item["id"]] = clean_subtitle_text(str(item["text"]))

    # ID Strict Alignment Check & Self-Healing with Context
    missing_cues = [c for c in uncached_cues if c["id"] not in result_map or not str(result_map[c["id"]]).strip()]
    if missing_cues:
        logger.warning(f"Self-healing triggered: {len(missing_cues)} missing/empty cues in batch output: {[c['id'] for c in missing_cues[:5]]}")
        if not (cancel_check and cancel_check()):
            heal_payload = []
            for mc in missing_cues:
                idx = uncached_cues.index(mc) if mc in uncached_cues else -1
                ctx_before = []
                if idx > 0:
                    for prev_c in uncached_cues[max(0, idx - 2):idx]:
                        ctx_before.append({
                            "id": prev_c["id"],
                            "text": prev_c.get("text", ""),
                            "translated": result_map.get(prev_c["id"], "")
                        })
                ctx_after = []
                if idx >= 0 and idx + 1 < len(uncached_cues):
                    for next_c in uncached_cues[idx + 1:min(len(uncached_cues), idx + 3)]:
                        ctx_after.append({
                            "id": next_c["id"],
                            "text": next_c.get("text", ""),
                            "translated": result_map.get(next_c["id"], "")
                        })
                heal_payload.append({
                    "id": mc["id"],
                    "text": mc.get("text", ""),
                    "context_before": ctx_before,
                    "context_after": ctx_after
                })
            heal_prompt = f"""注意：前次翻译返回缺失了以下几条字幕，请结合给出的前后相邻上下文（包括已翻译的译文），精准补全这 {len(heal_payload)} 条字幕的 {target_lang} 译文，保持人名、称谓、语气连贯一致。
严格遵守：只翻译每个条目的 target text，保留原始 id，不得遗漏任何一条。每条字幕译文必须输出为紧凑的单行文本，严禁在译文中输出 \\n 或 \\\\n 换行符。

缺失的 cues（含前后参考语境）:
{json.dumps(heal_payload, ensure_ascii=False, indent=2)}
"""
            try:
                healed = execute_translation_engine(heal_prompt, model_spec, proc_tracker=proc_tracker)
                for item in healed:
                    if isinstance(item, dict) and "id" in item and "text" in item:
                        result_map[item["id"]] = clean_subtitle_text(str(item["text"]))
            except Exception as e:
                logger.error(f"Self-healing retry failed: {e}")

    # Final guarantee: ensure every cue in input has a translation
    final_translations = []
    items_to_cache = []
    for c in cues:
        cid = c["id"]
        ctext = clean_subtitle_text(c.get("text", ""))
        # ONLY genuinely translated non-empty text that differs from source may be saved to item cache
        if cid in result_map and result_map[cid].strip() and result_map[cid].strip() != ctext.strip():
            trans_text = clean_subtitle_text(result_map[cid])
            items_to_cache.append((compute_sha256(ctext), source_lang, target_lang, cache_model_key, trans_text))
        else:
            # Fallback to original text for assembling response ONLY, NEVER pollute cue_item_cache
            trans_text = clean_subtitle_text(result_map.get(cid) or ctext)
            logger.warning(f"Fallback without caching for cue id {cid}")
        final_translations.append({"id": cid, "text": trans_text})

    # Persist newly translated items into cue_item_cache
    if items_to_cache:
        try:
            conn = get_db_connection()
            cur = conn.cursor()
            cur.executemany("""
                INSERT OR REPLACE INTO cue_item_cache (text_hash, source_lang, target_lang, model, translated_text)
                VALUES (?, ?, ?, ?, ?)
            """, items_to_cache)
            conn.commit()
        except Exception as e:
            logger.warning(f"Failed to update cue_item_cache: {e}")
        finally:
            conn.close()

    return final_translations


def save_episode_version(video_id, source_fingerprint, source_lang, target_lang, model_spec, raw_cues, translations,
                         series_title=None, episode_title=None, season_number=None, episode_number=None):
    """
    Saves or overwrites an episode translation version in episode_library.
    Enforces maximum 3 versions per video_id, auto-pruning older versions.
    """
    if not video_id or str(video_id).strip().lower() in ("", "unknown", "none"):
        video_id = str(source_fingerprint)[:16] if source_fingerprint else "unknown"
    else:
        video_id = str(video_id).strip()

    # Normalize empty strings to None
    if series_title is not None and not str(series_title).strip():
        series_title = None
    if episode_title is not None and not str(episode_title).strip():
        episode_title = None

    # If series_title or episode_title not supplied, check if existing record in DB already has them
    if not series_title or not episode_title:
        conn_pre = get_db_connection()
        try:
            cur_pre = conn_pre.cursor()
            cur_pre.execute("""
                SELECT series_title, episode_title, season_number, episode_number
                FROM episode_library
                WHERE video_id = ? AND series_title IS NOT NULL AND series_title != ''
                ORDER BY updated_at DESC LIMIT 1;
            """, (video_id,))
            row_pre = cur_pre.fetchone()
            if row_pre:
                if not series_title and row_pre["series_title"]:
                    series_title = row_pre["series_title"]
                if not episode_title and row_pre["episode_title"]:
                    episode_title = row_pre["episode_title"]
                if season_number is None and row_pre["season_number"] is not None:
                    season_number = row_pre["season_number"]
                if episode_number is None and row_pre["episode_number"] is not None:
                    episode_number = row_pre["episode_number"]
        except Exception:
            pass
        finally:
            conn_pre.close()

    # If still not found, check known static historical mappings
    if not series_title:
        vid_str = str(video_id).strip()
        if vid_str.isdigit() and 81649812 <= int(vid_str) <= 81649818:
            series_title = "我家的故事"
            ep_idx = int(vid_str) - 81649812 + 1
            if not episode_title:
                episode_title = f"第 {ep_idx} 集"
            if season_number is None:
                season_number = 1
            if episode_number is None:
                episode_number = ep_idx
        elif vid_str == "81767635":
            series_title = "哥斯拉 -1.0"
            if not episode_title:
                episode_title = "正片"
            if season_number is None:
                season_number = 1
            if episode_number is None:
                episode_number = 1
        elif vid_str.startswith("test") or "_vid_" in vid_str:
            series_title = "测试与开发样本"
            if not episode_title:
                episode_title = vid_str
        else:
            # Leave as None so that COALESCE(excluded.series_title, episode_library.series_title)
            # preserves existing metadata on re-translation rather than overwriting with pseudo-title.
            series_title = None

    spec = model_spec if isinstance(model_spec, ModelSpec) else resolve_model_spec(model_spec)
    display_model = f"{spec.provider}/{spec.model_base}({spec.effort})"
    model_key = spec.cache_model_key

    # Build translation lookup map
    trans_map = {}
    if translations and isinstance(translations, list):
        for item in translations:
            if isinstance(item, dict) and "id" in item:
                trans_map[item["id"]] = clean_subtitle_text(str(item.get("text", "")))

    assembled_cues = []
    if raw_cues and isinstance(raw_cues, list):
        for c in raw_cues:
            cid = c.get("id", "")
            orig_text = clean_subtitle_text(c.get("origText") or c.get("text", ""))
            trans_text = trans_map.get(cid) or orig_text
            assembled_cues.append({
                "id": cid,
                "start": c.get("start", ""),
                "end": c.get("end", ""),
                "text": trans_text,
                "origText": orig_text
            })
    cue_count = len(assembled_cues)
    cues_json = json.dumps(assembled_cues, ensure_ascii=False)
    version_id = f"ver_{secrets.token_hex(8)}"

    conn = get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO episode_library (
                version_id, video_id, source_fingerprint, source_lang, target_lang,
                model_key, provider, model_base, effort, display_model,
                cue_count, cues_json, series_title, episode_title, season_number, episode_number,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(video_id, target_lang, model_key) DO UPDATE SET
                source_fingerprint = excluded.source_fingerprint,
                source_lang = excluded.source_lang,
                provider = excluded.provider,
                model_base = excluded.model_base,
                effort = excluded.effort,
                display_model = excluded.display_model,
                cue_count = excluded.cue_count,
                cues_json = excluded.cues_json,
                series_title = COALESCE(excluded.series_title, episode_library.series_title),
                episode_title = COALESCE(excluded.episode_title, episode_library.episode_title),
                season_number = COALESCE(excluded.season_number, episode_library.season_number),
                episode_number = COALESCE(excluded.episode_number, episode_library.episode_number),
                updated_at = CURRENT_TIMESTAMP;
        """, (
            version_id, video_id, source_fingerprint or "", source_lang or "ja", target_lang,
            model_key, spec.provider, spec.model_base, spec.effort, display_model,
            cue_count, cues_json, series_title, episode_title, season_number, episode_number
        ))

        # Enforce maximum 3 versions per video_id
        cur.execute("""
            DELETE FROM episode_library
            WHERE video_id = ? AND version_id NOT IN (
                SELECT version_id FROM episode_library
                WHERE video_id = ?
                ORDER BY updated_at DESC, rowid DESC
                LIMIT 3
            );
        """, (video_id, video_id))

        conn.commit()

        cur.execute("""
            SELECT version_id FROM episode_library
            WHERE video_id = ? AND target_lang = ? AND model_key = ?;
        """, (video_id, target_lang, model_key))
        r = cur.fetchone()
        return r["version_id"] if r else version_id
    except Exception as e:
        logger.error(f"Failed to save episode version for videoId {video_id}: {e}", exc_info=True)
        return None
    finally:
        conn.close()


class Job:
    def __init__(self, job_id, video_id, source_fingerprint, source_lang, target_lang, model, batch_size, concurrency, cues, overwrite=False,
                 series_title=None, episode_title=None, season_number=None, episode_number=None):
        self.id = job_id
        self.video_id = video_id
        self.source_fingerprint = source_fingerprint
        self.source_lang = source_lang
        self.target_lang = target_lang
        self.model_spec = model if isinstance(model, ModelSpec) else resolve_model_spec(model)
        self.model = self.model_spec.cache_model_key
        self.batch_size = max(5, int(batch_size))
        self.concurrency = max(1, min(5, int(concurrency)))
        self.cues = cues or []
        self.overwrite = overwrite
        self.series_title = series_title
        self.episode_title = episode_title
        self.season_number = season_number
        self.episode_number = episode_number
        self.video_id = video_id
        self.source_fingerprint = source_fingerprint
        self.source_lang = source_lang
        self.target_lang = target_lang
        self.model_spec = model if isinstance(model, ModelSpec) else resolve_model_spec(model)
        self.model = self.model_spec.cache_model_key
        self.overwrite = overwrite

        try:
            c_val = int(concurrency) if concurrency is not None else 3
        except (ValueError, TypeError):
            c_val = 3
        self.concurrency = max(1, min(4, c_val))

        try:
            b_val = int(batch_size) if batch_size is not None else 80
        except (ValueError, TypeError):
            b_val = 80

        # Intelligent batch size by model
        m_provider = str(getattr(self.model_spec, "provider", "")).lower()
        m_base = str(getattr(self.model_spec, "model_base", "")).lower()
        if m_provider == "agy" and ("flash" in m_base or "haiku" in m_base):
            std_batch_size = min(b_val, 100)
        else:
            std_batch_size = min(b_val, 50)
        std_batch_size = max(10, std_batch_size)
        self.std_batch_size = std_batch_size
        self.batch_size = std_batch_size

        self.cues = cues
        self.total_cues = len(cues)
        
        # Stage 15: Fast first micro-batch (5 cues) + smooth transition batch (25 cues)
        self.batches = []
        if self.total_cues > 8:
            first_n = 5
            second_n = min(25, self.total_cues - first_n)
            batch_slices = [cues[0:first_n], cues[first_n:first_n + second_n]]
            for i in range(first_n + second_n, self.total_cues, std_batch_size):
                batch_slices.append(cues[i:i + std_batch_size])
        elif self.total_cues > 5:
            batch_slices = [cues[0:5], cues[5:]]
        else:
            batch_slices = []
            for i in range(0, self.total_cues, std_batch_size):
                batch_slices.append(cues[i:i + std_batch_size])

        for idx, b_cues in enumerate(batch_slices, start=1):
            b_sha = compute_cues_sha256(b_cues)
            self.batches.append({
                "index": idx,
                "cues": b_cues,
                "sha256": b_sha,
                "completed": False,
                "cached": False,
                "started_at": None,
                "translations": None
            })
        self.total_batches = len(self.batches)
        self.completed_batches = 0
        self.completed_cues = 0
        self.cached_batches = 0
        self.status = "queued"
        self.percent = 0.0
        self.elapsed_ms = 0
        self.start_time = None
        self.message = "任务已创建"
        self.error = None
        self.cancel_requested = threading.Event()
        self.active_procs = []
        self.lock = threading.Lock()
        self.all_translations = None

    def register_proc(self, proc):
        with self.lock:
            if proc:
                self.active_procs.append(proc)
                if self.cancel_requested.is_set():
                    try:
                        proc.kill()
                    except Exception:
                        pass

    def unregister_proc(self, proc):
        with self.lock:
            if proc in self.active_procs:
                self.active_procs.remove(proc)

    def to_progress_dict(self):
        with self.lock:
            elapsed = self.elapsed_ms
            if self.start_time and self.status in ("running", "queued"):
                elapsed = int((time.time() - self.start_time) * 1000)
            elapsed_sec = int(elapsed / 1000)

            running_batches = [b for b in self.batches if not b["completed"] and b.get("started_at") is not None]
            in_flight_cues = 0.0
            m_str = str(self.model).lower()
            expected_sec = 18.0 if ("flash" in m_str or "haiku" in m_str) else 32.0
            for b in running_batches:
                batch_elapsed = max(0.0, time.time() - b["started_at"])
                est_ratio = min(0.85, batch_elapsed / expected_sec)
                in_flight_cues += len(b["cues"]) * est_ratio

            real_percent = round(min(99.0, (self.completed_cues / self.total_cues * 100.0)), 1) if self.total_cues > 0 else 0.0
            effective_cues = self.completed_cues + in_flight_cues
            est_percent = round(min(99.0, max(real_percent, effective_cues / self.total_cues * 100.0)), 1) if self.total_cues > 0 else 0.0

            if self.status == "completed":
                display_percent = 100.0
                estimated_percent = 100.0
                msg = self.message
            elif self.status == "running" and self.total_cues > 0:
                display_percent = real_percent
                estimated_percent = est_percent
                in_flight_desc = f" · {len(running_batches)} 批在途估算中" if running_batches else ""
                msg = f"正在并发翻译 ({self.completed_batches}/{self.total_batches} 批已完成{in_flight_desc} · 已耗时 {elapsed_sec}s)..."
            else:
                display_percent = real_percent
                estimated_percent = real_percent
                msg = self.message

            return {
                "completedBatches": self.completed_batches,
                "totalBatches": self.total_batches,
                "completedCues": self.completed_cues,
                "totalCues": self.total_cues,
                "cachedBatches": self.cached_batches,
                "percent": display_percent,
                "estimatedPercent": estimated_percent,
                "elapsedMs": elapsed,
                "elapsedSec": elapsed_sec,
                "inFlightBatches": len(running_batches),
                "inFlightCues": int(round(in_flight_cues)),
                "status": self.status,
                "message": msg
            }

    def cancel(self):
        with self.lock:
            self.cancel_requested.set()
            self.status = "cancelled"
            self.message = "任务已由用户取消"
            for p in list(self.active_procs):
                try:
                    p.kill()
                except Exception:
                    pass
            self.active_procs.clear()
        self.persist_to_db()

    def persist_to_db(self):
        try:
            conn = get_db_connection()
            cur = conn.cursor()
            trans_json = json.dumps(self.all_translations, ensure_ascii=False) if self.all_translations else None
            prog = self.to_progress_dict()
            cur.execute("""
                INSERT OR REPLACE INTO jobs (
                    job_id, video_id, source_fingerprint, source_lang, target_lang, model,
                    status, batch_size, concurrency, total_cues, completed_cues,
                    total_batches, completed_batches, cached_batches, percent, elapsed_ms,
                    message, error, translations_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            """, (
                self.id, self.video_id, self.source_fingerprint, self.source_lang, self.target_lang, self.model,
                self.status, self.batch_size, self.concurrency, self.total_cues, prog["completedCues"],
                self.total_batches, prog["completedBatches"], prog["cachedBatches"], prog["percent"], prog["elapsedMs"],
                prog["message"], self.error, trans_json
            ))
            conn.commit()
        except Exception as e:
            logger.error(f"Failed to persist job {self.id} to DB: {e}")
        finally:
            conn.close()


class JobManager:
    def __init__(self):
        self.jobs = {}
        self.lock = threading.Lock()
        self.executor = ThreadPoolExecutor(max_workers=6)

    def _prune_old_jobs(self):
        """Keep memory bounded, dropping finished jobs that are already in SQLite."""
        if len(self.jobs) > MAX_IN_MEMORY_JOBS:
            removable = [
                jid for jid, j in self.jobs.items()
                if j.status in ("completed", "cancelled", "failed")
            ]
            excess = len(self.jobs) - MAX_IN_MEMORY_JOBS
            for jid in removable[:excess]:
                self.jobs.pop(jid, None)

    def find_active_job(self, source_fingerprint: str, target_lang: str, model: str):
        norm_model = resolve_model_spec(model).cache_model_key
        with self.lock:
            for j in self.jobs.values():
                if (j.source_fingerprint == source_fingerprint and 
                    j.target_lang == target_lang and 
                    j.model == norm_model and 
                    j.status in ("queued", "running")):
                    return j
        return None

    def get_job(self, job_id: str):
        with self.lock:
            if job_id in self.jobs:
                return self.jobs[job_id]
        
        # Check SQLite DB
        conn = get_db_connection()
        try:
            cur = conn.cursor()
            cur.execute("SELECT * FROM jobs WHERE job_id=?", (job_id,))
            row = cur.fetchone()
            if row:
                trans = json.loads(row["translations_json"]) if row["translations_json"] else None
                # Create lightweight restored job
                j = Job(
                    row["job_id"], row["video_id"], row["source_fingerprint"],
                    row["source_lang"], row["target_lang"], row["model"],
                    row["batch_size"], row["concurrency"], []
                )
                j.status = row["status"]
                j.total_cues = row["total_cues"]
                j.completed_cues = row["completed_cues"]
                j.total_batches = row["total_batches"]
                j.completed_batches = row["completed_batches"]
                j.cached_batches = row["cached_batches"]
                j.percent = row["percent"]
                j.elapsed_ms = row["elapsed_ms"]
                j.message = row["message"]
                j.error = row["error"]
                j.all_translations = trans
                return j
        finally:
            conn.close()
        return None

    def create_job(self, video_id, source_fingerprint, source_lang, target_lang, model, batch_size, concurrency, cues, overwrite=False,
                   series_title=None, episode_title=None, season_number=None, episode_number=None):
        model_spec = model if isinstance(model, ModelSpec) else resolve_model_spec(model)
        # 1. Deduplication check
        if not overwrite:
            existing = self.find_active_job(source_fingerprint, target_lang, model_spec.cache_model_key)
            if existing:
                logger.info(f"Reusing existing active job {existing.id} for fingerprint {source_fingerprint[:12]}...")
                return existing

        job_id = f"job_{secrets.token_hex(8)}"
        job = Job(job_id, video_id, source_fingerprint, source_lang, target_lang, model_spec, batch_size, concurrency, cues, overwrite=overwrite,
                  series_title=series_title, episode_title=episode_title, season_number=season_number, episode_number=episode_number)

        # 2. Check batch cache
        all_cached = False
        if not overwrite:
            conn = get_db_connection()
            try:
                cur = conn.cursor()
                all_cached = True
                for b in job.batches:
                    cur.execute("""
                        SELECT translations_json FROM batch_cache
                        WHERE source_fingerprint=? AND target_lang=? AND model=? AND batch_index=? AND batch_cues_sha256=?
                    """, (job.source_fingerprint, job.target_lang, job.model, b["index"], b["sha256"]))
                    row = cur.fetchone()
                    if (not row or not row["translations_json"]) and job.model.startswith("codex:gpt-6-astra:"):
                        cur.execute("""
                            SELECT translations_json FROM batch_cache
                            WHERE source_fingerprint=? AND target_lang=? AND model=? AND batch_index=? AND batch_cues_sha256=?
                        """, (job.source_fingerprint, job.target_lang, "gpt-6-astra", b["index"], b["sha256"]))
                        row = cur.fetchone()
                    if row and row["translations_json"]:
                        b["translations"] = json.loads(row["translations_json"])
                        b["completed"] = True
                        b["cached"] = True
                        job.completed_batches += 1
                        job.cached_batches += 1
                        job.completed_cues += len(b["cues"])
                    else:
                        all_cached = False
            finally:
                conn.close()

        with self.lock:
            self._prune_old_jobs()
            self.jobs[job.id] = job

        if all_cached:
            logger.info(f"Job {job.id}: 100% batches hit SQLite cache. Completed instantly!")
            job.status = "completed"
            job.percent = 100.0
            job.message = f"翻译完成（共 {job.total_cues} 条，全部命中缓存）"
            job.all_translations = []
            for b in job.batches:
                job.all_translations.extend(b["translations"])
            job.persist_to_db()
            save_episode_version(
                video_id=job.video_id,
                source_fingerprint=job.source_fingerprint,
                source_lang=job.source_lang,
                target_lang=job.target_lang,
                model_spec=job.model_spec,
                raw_cues=job.cues,
                translations=job.all_translations,
                series_title=job.series_title,
                episode_title=job.episode_title,
                season_number=job.season_number,
                episode_number=job.episode_number
            )
            return job

        job.status = "running"
        job.start_time = time.time()
        job.percent = (job.completed_cues / job.total_cues * 100) if job.total_cues > 0 else 0.0
        job.message = f"正在并发翻译 ({job.completed_batches}/{job.total_batches} 批已完成 · 已耗时 0s)..."
        job.persist_to_db()

        # Dispatch background processor
        self.executor.submit(self._run_job, job)
        return job

    def _run_job(self, job: Job):
        logger.info(f"Starting execution of job {job.id} (total {job.total_batches} batches, concurrency {job.concurrency})")
        uncached_batches = [b for b in job.batches if not b["completed"]]
        
        # Controlled worker pool with job.concurrency
        worker_pool = ThreadPoolExecutor(max_workers=job.concurrency)
        futures = []

        def process_batch(b):
            if job.cancel_requested.is_set():
                return
            
            with job.lock:
                b["started_at"] = time.time()
            
            proc_tracker = ProcTracker(
                on_register=job.register_proc,
                on_unregister=job.unregister_proc
            )

            try:
                trans = translate_cues_with_alignment(
                    b["cues"],
                    source_lang=job.source_lang,
                    target_lang=job.target_lang,
                    model=job.model_spec,
                    proc_tracker=proc_tracker,
                    cancel_check=lambda: job.cancel_requested.is_set(),
                    overwrite=job.overwrite
                )
                if job.cancel_requested.is_set():
                    return
                b["translations"] = trans
                b["completed"] = True

                # Persist batch cache to SQLite
                conn = get_db_connection()
                try:
                    cur = conn.cursor()
                    cur.execute("""
                        INSERT OR REPLACE INTO batch_cache
                        (source_fingerprint, target_lang, model, batch_index, batch_cues_sha256, cue_count, translations_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                    """, (
                        job.source_fingerprint, job.target_lang, job.model,
                        b["index"], b["sha256"], len(b["cues"]),
                        json.dumps(trans, ensure_ascii=False)
                    ))
                    conn.commit()
                except Exception as e:
                    logger.warning(f"Failed to save batch cache for batch {b['index']}: {e}")
                finally:
                    conn.close()

                with job.lock:
                    job.completed_batches += 1
                    job.completed_cues += len(b["cues"])
                    job.percent = (job.completed_cues / job.total_cues * 100) if job.total_cues > 0 else 0.0
                    job.elapsed_ms = int((time.time() - job.start_time) * 1000)
                    elapsed_sec = int(job.elapsed_ms / 1000)
                    job.message = f"正在并发翻译 ({job.completed_batches}/{job.total_batches} 批已完成 · 已耗时 {elapsed_sec}s)..."
                job.persist_to_db()
            except Exception as e:
                if job.cancel_requested.is_set():
                    logger.info(f"Batch {b['index']} cancelled during execution")
                    return
                logger.error(f"Error translating batch {b['index']} for job {job.id}: {e}", exc_info=True)
                with job.lock:
                    job.error = str(e)
                raise e

        try:
            for b in uncached_batches:
                if job.cancel_requested.is_set():
                    break
                f = worker_pool.submit(process_batch, b)
                futures.append(f)

            for f in futures:
                try:
                    f.result()
                except Exception as e:
                    if job.cancel_requested.is_set():
                        break
                    with job.lock:
                        job.status = "failed"
                        job.message = f"翻译发生异常: {e}"
                    job.persist_to_db()
                    worker_pool.shutdown(wait=False, cancel_futures=True)
                    return

            if job.cancel_requested.is_set():
                with job.lock:
                    job.status = "cancelled"
                    job.message = "任务已取消"
                job.persist_to_db()
                return

            # Combine all translations in exact batch order
            with job.lock:
                job.all_translations = []
                for b in job.batches:
                    if b["translations"]:
                        job.all_translations.extend(b["translations"])
                job.status = "completed"
                job.percent = 100.0
                job.elapsed_ms = int((time.time() - job.start_time) * 1000)
                job.message = f"翻译完成（共 {job.total_cues} 条）"
            job.persist_to_db()
            save_episode_version(
                video_id=job.video_id,
                source_fingerprint=job.source_fingerprint,
                source_lang=job.source_lang,
                target_lang=job.target_lang,
                model_spec=job.model_spec,
                raw_cues=job.cues,
                translations=job.all_translations,
                series_title=job.series_title,
                episode_title=job.episode_title,
                season_number=job.season_number,
                episode_number=job.episode_number
            )
            logger.info(f"Job {job.id} completed successfully in {job.elapsed_ms / 1000:.1f}s")
        finally:
            worker_pool.shutdown(wait=False)


JOB_MANAGER = JobManager()


def get_extra_allowed_origins() -> list:
    extra = os.environ.get("CUE_ALLOWED_ORIGINS", "")
    if not extra:
        return []
    return [o.strip().rstrip("/") for o in extra.split(",") if o.strip()]


def is_allowed_origin(origin: str) -> bool:
    if not origin:
        return False
    origin_norm = origin.strip().rstrip("/")
    if origin_norm == "https://www.netflix.com":
        return True
    if origin_norm.startswith("chrome-extension://") or origin_norm.startswith("safari-web-extension://"):
        return True
    if re.match(r"^https?://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$", origin_norm):
        return True
    if origin_norm in get_extra_allowed_origins():
        return True
    return False


def _extract_host_hostname(host_header: str) -> str:
    if not host_header:
        return ""
    raw = host_header.strip()
    if not raw:
        return ""
    try:
        parsed = urlparse(f"http://{raw}")
        return (parsed.hostname or "").lower()
    except Exception:
        return ""


def is_allowed_host(host_header: str) -> bool:
    hostname = _extract_host_hostname(host_header)
    if not hostname:
        return False
    if hostname in ("127.0.0.1", "localhost", "::1"):
        return True
    configured_bind = (os.environ.get("CUE_API_HOST", HOST) or "").strip().lower()
    if configured_bind and configured_bind not in ("0.0.0.0", "::") and hostname == configured_bind:
        return True
    for origin in get_extra_allowed_origins():
        try:
            parsed = urlparse(origin)
            if parsed.hostname and parsed.hostname.lower() == hostname:
                return True
        except Exception:
            continue
    return False


class CueRequestHandler(BaseHTTPRequestHandler):
    server_version = "CueTranslationAPI/1.0.0"

    def _send_cors_headers(self):
        origin = (self.headers.get("Origin") or "").strip()
        if origin and is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Cue-Token, X-Requested-With")
        self.send_header("Access-Control-Allow-Credentials", "true")
        self.send_header("Access-Control-Max-Age", "86400")

    def _send_json(self, status_code: int, data: dict):
        body = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _check_host_and_origin(self) -> bool:
        if not is_allowed_host(self.headers.get("Host", "")):
            self._send_json(403, {"error": "Forbidden: disallowed Host header"})
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin and not is_allowed_origin(origin):
            self._send_json(403, {"error": "Forbidden: disallowed Origin"})
            return False
        return True

    def do_OPTIONS(self):
        if not self._check_host_and_origin():
            return
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def _normalize_path(self, raw_path: str):
        parsed = urlparse(raw_path)
        path = parsed.path
        if path.startswith("/cue-api/"):
            path = path[len("/cue-api"):]
        elif path == "/cue-api":
            path = "/"
        return path, parse_qs(parsed.query)

    def _has_valid_token(self, query_params: dict) -> bool:
        token_hdr = self.headers.get("X-Cue-Token")
        if token_hdr and token_hdr.strip() == ACTIVE_TOKEN:
            return True

        auth_hdr = self.headers.get("Authorization", "")
        if auth_hdr.startswith("Bearer "):
            bearer_tok = auth_hdr[7:].strip()
            if bearer_tok == ACTIVE_TOKEN:
                return True

        token_query = query_params.get("token", [None])[0]
        if token_query and token_query.strip() == ACTIVE_TOKEN:
            return True

        return False

    def _check_auth(self, normalized_path: str, query_params: dict) -> bool:
        if normalized_path in ("/v1/health", "/health"):
            return True

        # Check loopback bypass: client IP is 127.0.0.1 and no external X-Forwarded-For header
        client_ip = self.client_address[0]
        x_forwarded = self.headers.get("X-Forwarded-For")
        if client_ip in ("127.0.0.1", "::1") and not x_forwarded:
            # Local loopback bypass allowed
            return True

        return self._has_valid_token(query_params)

    def _check_mutation_headers(self, query_params: dict, require_json: bool = False) -> bool:
        x_req_with = (self.headers.get("X-Requested-With") or "").strip()
        if x_req_with != "CueNativeTranslator" and not self._has_valid_token(query_params):
            self._send_json(403, {"error": "Forbidden: missing X-Requested-With header or valid API token"})
            return False
        if require_json:
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":
                self._send_json(415, {"error": "Unsupported Media Type: Content-Type must be application/json"})
                return False
        return True

    def do_GET(self):
        if not self._check_host_and_origin():
            return
        normalized_path, query_params = self._normalize_path(self.path)

        if not self._check_auth(normalized_path, query_params):
            self._send_json(401, {"error": "Unauthorized: invalid or missing API token"})
            return

        if normalized_path in ("/v1/health", "/health"):
            self._send_json(200, {
                "status": "ok",
                "service": "cue-translation-api",
                "version": "1.0.0",
                "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "port": PORT,
                "default_model": (f"{peek}-low" if (peek := peek_default_agy_model()) else None)
            })
            return

        if normalized_path == "/v1/models":
            self._send_json(200, get_model_registry())
            return

        # GET /v1/library?videoId=<videoId>[&includeCues=1]
        if normalized_path == "/v1/library":
            video_id = query_params.get("videoId", [None])[0]
            if not video_id:
                self._send_json(400, {"error": "Missing videoId parameter"})
                return

            include_cues = query_params.get("includeCues", ["0"])[0] == "1"

            conn = get_db_connection()
            try:
                cur = conn.cursor()
                cur.execute("""
                    SELECT version_id, video_id, source_fingerprint, source_lang, target_lang,
                           model_key, provider, model_base, effort, display_model,
                           cue_count, cues_json, series_title, episode_title, season_number, episode_number,
                           created_at, updated_at
                    FROM episode_library
                    WHERE video_id = ?
                    ORDER BY updated_at DESC, rowid DESC
                    LIMIT 3;
                """, (video_id,))
                rows = cur.fetchall()
                versions = []
                for r in rows:
                    v_item = {
                        "versionId": r["version_id"],
                        "videoId": r["video_id"],
                        "sourceFingerprint": r["source_fingerprint"] or "",
                        "sourceLanguage": r["source_lang"] or "ja",
                        "targetLanguage": r["target_lang"],
                        "model": r["model_key"],
                        "provider": r["provider"] or "",
                        "modelBase": r["model_base"] or "",
                        "effort": r["effort"] or "",
                        "displayModel": r["display_model"] or r["model_key"],
                        "cueCount": r["cue_count"],
                        "seriesTitle": r["series_title"] or "",
                        "episodeTitle": r["episode_title"] or "",
                        "seasonNumber": r["season_number"],
                        "episodeNumber": r["episode_number"],
                        "createdAt": str(r["created_at"]),
                        "updatedAt": str(r["updated_at"])
                    }
                    if include_cues:
                        try:
                            v_item["cues"] = json.loads(r["cues_json"])
                        except Exception:
                            v_item["cues"] = []
                    versions.append(v_item)

                self._send_json(200, {
                    "videoId": video_id,
                    "maxVersions": 3,
                    "count": len(versions),
                    "versions": versions
                })
            finally:
                conn.close()
            return

        # GET /v1/library/{version_id}
        m_lib = re.match(r"^/v1/library/([^/?#]+)$", normalized_path)
        if m_lib:
            version_id = m_lib.group(1)
            conn = get_db_connection()
            try:
                cur = conn.cursor()
                cur.execute("""
                    SELECT version_id, video_id, source_fingerprint, source_lang, target_lang,
                           model_key, provider, model_base, effort, display_model,
                           cue_count, cues_json, series_title, episode_title, season_number, episode_number,
                           created_at, updated_at
                    FROM episode_library
                    WHERE version_id = ?;
                """, (version_id,))
                r = cur.fetchone()
                if not r:
                    self._send_json(404, {"error": f"Version {version_id} not found"})
                    return
                cues = []
                try:
                    cues = json.loads(r["cues_json"])
                except Exception:
                    pass
                self._send_json(200, {
                    "versionId": r["version_id"],
                    "videoId": r["video_id"],
                    "sourceFingerprint": r["source_fingerprint"] or "",
                    "sourceLanguage": r["source_lang"] or "ja",
                    "targetLanguage": r["target_lang"],
                    "model": r["model_key"],
                    "provider": r["provider"] or "",
                    "modelBase": r["model_base"] or "",
                    "effort": r["effort"] or "",
                    "displayModel": r["display_model"] or r["model_key"],
                    "cueCount": r["cue_count"],
                    "seriesTitle": r["series_title"] or "",
                    "episodeTitle": r["episode_title"] or "",
                    "seasonNumber": r["season_number"],
                    "episodeNumber": r["episode_number"],
                    "cues": cues,
                    "createdAt": str(r["created_at"]),
                    "updatedAt": str(r["updated_at"])
                })
            finally:
                conn.close()
            return

        # GET /v1/jobs/{job_id}
        m = re.match(r"^/v1/jobs/([^/?#]+)$", normalized_path)
        if m:
            job_id = m.group(1)
            job = JOB_MANAGER.get_job(job_id)
            if not job:
                self._send_json(404, {"error": f"Job {job_id} not found"})
                return

            include_partial = query_params.get("include_partial", ["0"])[0] == "1"

            if job.status == "completed":
                resp = {
                    "schema": "cue-translation-v1",
                    "jobId": job.id,
                    "status": "completed",
                    "videoId": job.video_id,
                    "sourceFingerprint": job.source_fingerprint,
                    "sourceLanguage": job.source_lang,
                    "targetLanguage": job.target_lang,
                    "model": job.model,
                    "provider": getattr(job.model_spec, "provider", "agy"),
                    "modelBase": getattr(job.model_spec, "model_base", job.model),
                    "effort": getattr(job.model_spec, "effort", "low"),
                    "progress": job.to_progress_dict(),
                    "translations": job.all_translations or []
                }
                self._send_json(200, resp)
                return
            else:
                resp = {
                    "jobId": job.id,
                    "status": job.status,
                    "videoId": job.video_id,
                    "sourceFingerprint": job.source_fingerprint,
                    "sourceLanguage": job.source_lang,
                    "targetLanguage": job.target_lang,
                    "model": job.model,
                    "provider": getattr(job.model_spec, "provider", "agy"),
                    "modelBase": getattr(job.model_spec, "model_base", job.model),
                    "effort": getattr(job.model_spec, "effort", "low"),
                    "progress": job.to_progress_dict()
                }
                if job.error:
                    resp["error"] = job.error
                if include_partial:
                    partial_trans = []
                    for b in job.batches:
                        if b.get("translations"):
                            partial_trans.extend(b["translations"])
                    resp["translations"] = partial_trans
                self._send_json(200, resp)
                return

        self._send_json(404, {"error": f"Unknown endpoint: {self.path}"})

    def do_DELETE(self):
        if not self._check_host_and_origin():
            return
        normalized_path, query_params = self._normalize_path(self.path)

        if not self._check_auth(normalized_path, query_params):
            self._send_json(401, {"error": "Unauthorized: invalid or missing API token"})
            return

        if not self._check_mutation_headers(query_params, require_json=False):
            return

        m_job = re.match(r"^/v1/jobs/([^/?#]+)$", normalized_path)
        if m_job:
            job_id = m_job.group(1)
            job = JOB_MANAGER.get_job(job_id)
            if not job:
                self._send_json(404, {"error": f"Job {job_id} not found"})
                return
            job.cancel()
            self._send_json(200, {
                "jobId": job.id,
                "status": "cancelled",
                "message": "任务已取消",
                "progress": job.to_progress_dict()
            })
            return

        self._send_json(404, {"error": f"Unknown endpoint: {self.path}"})

    def do_POST(self):
        if not self._check_host_and_origin():
            return
        normalized_path, query_params = self._normalize_path(self.path)

        if not self._check_auth(normalized_path, query_params):
            self._send_json(401, {"error": "Unauthorized: invalid or missing API token"})
            return

        if not self._check_mutation_headers(query_params, require_json=True):
            return

        content_len = int(self.headers.get("Content-Length", 0))
        if content_len == 0:
            req_body = {}
        else:
            try:
                raw_data = self.rfile.read(content_len).decode("utf-8")
                req_body = json.loads(raw_data)
            except Exception as e:
                self._send_json(400, {"error": f"Invalid JSON body: {e}"})
                return

        # POST /v1/jobs
        if normalized_path == "/v1/jobs":
            cues = req_body.get("cues", [])
            if not isinstance(cues, list) or len(cues) == 0:
                self._send_json(400, {"error": "Missing or empty 'cues' array"})
                return

            for c in cues:
                if isinstance(c, dict) and "text" in c:
                    c["text"] = clean_subtitle_text(c["text"])

            video_id = str(req_body.get("videoId", "unknown"))
            source_lang = str(req_body.get("sourceLanguage", "ja"))
            target_lang = str(req_body.get("targetLanguage", "zh-Hans"))
            model_spec = substitute_retired_model(resolve_model_spec(req_body))
            batch_size = int(req_body.get("batchSize", 80))
            concurrency = int(req_body.get("concurrency", 3))
            
            source_fingerprint = req_body.get("sourceFingerprint")
            if not source_fingerprint:
                source_fingerprint = compute_cues_sha256(cues)

            overwrite = bool(req_body.get("overwrite", False))
            series_title = req_body.get("seriesTitle") or req_body.get("series_title")
            episode_title = req_body.get("episodeTitle") or req_body.get("episode_title")
            raw_snum = req_body.get("seasonNumber") if req_body.get("seasonNumber") is not None else req_body.get("season_number")
            raw_enum = req_body.get("episodeNumber") if req_body.get("episodeNumber") is not None else req_body.get("episode_number")
            season_number = None
            episode_number = None
            if raw_snum is not None:
                try:
                    season_number = int(raw_snum)
                except Exception:
                    season_number = None
            if raw_enum is not None:
                try:
                    episode_number = int(raw_enum)
                except Exception:
                    episode_number = None

            job = JOB_MANAGER.create_job(
                video_id=video_id,
                source_fingerprint=source_fingerprint,
                source_lang=source_lang,
                target_lang=target_lang,
                model=model_spec,
                batch_size=batch_size,
                concurrency=concurrency,
                cues=cues,
                overwrite=overwrite,
                series_title=series_title,
                episode_title=episode_title,
                season_number=season_number,
                episode_number=episode_number
            )

            status_code = 200 if job.status == "completed" else 201
            resp = {
                "jobId": job.id,
                "status": job.status,
                "videoId": job.video_id,
                "sourceFingerprint": job.source_fingerprint,
                "sourceLanguage": job.source_lang,
                "targetLanguage": job.target_lang,
                "model": job.model,
                "provider": job.model_spec.provider,
                "modelBase": job.model_spec.model_base,
                "effort": job.model_spec.effort,
                "progress": job.to_progress_dict()
            }
            if job.status == "completed":
                resp["schema"] = "cue-translation-v1"
                resp["translations"] = job.all_translations or []
            self._send_json(status_code, resp)
            return

        # POST /v1/jobs/{job_id}/cancel
        m_cancel = re.match(r"^/v1/jobs/([^/?#]+)/cancel$", normalized_path)
        if m_cancel:
            job_id = m_cancel.group(1)
            job = JOB_MANAGER.get_job(job_id)
            if not job:
                self._send_json(404, {"error": f"Job {job_id} not found"})
                return
            job.cancel()
            self._send_json(200, {
                "jobId": job.id,
                "status": "cancelled",
                "message": "任务已取消",
                "progress": job.to_progress_dict()
            })
            return

        # POST /v1/translate-batch (Synchronous single-batch endpoint)
        if normalized_path == "/v1/translate-batch":
            cues = req_body.get("cues", [])
            if not isinstance(cues, list) or len(cues) == 0:
                self._send_json(400, {"error": "Missing or empty 'cues' array"})
                return

            for c in cues:
                if isinstance(c, dict) and "text" in c:
                    c["text"] = clean_subtitle_text(c["text"])

            video_id = str(req_body.get("videoId", "unknown"))
            source_lang = str(req_body.get("sourceLanguage", "ja"))
            target_lang = str(req_body.get("targetLanguage", "zh-Hans"))
            model_spec = substitute_retired_model(resolve_model_spec(req_body))
            model = model_spec.cache_model_key
            batch_info = req_body.get("batch", {"index": 1, "total": 1})
            
            source_fingerprint = req_body.get("sourceFingerprint")
            if not source_fingerprint:
                source_fingerprint = compute_cues_sha256(cues)

            batch_sha = compute_cues_sha256(cues)
            batch_index = int(batch_info.get("index", 1))

            # Check batch cache
            conn = get_db_connection()
            cached_trans = None
            try:
                cur = conn.cursor()
                cur.execute("""
                    SELECT translations_json FROM batch_cache
                    WHERE source_fingerprint=? AND target_lang=? AND model=? AND batch_index=? AND batch_cues_sha256=?
                """, (source_fingerprint, target_lang, model, batch_index, batch_sha))
                row = cur.fetchone()
                if (not row or not row["translations_json"]) and model.startswith("codex:gpt-6-astra:"):
                    cur.execute("""
                        SELECT translations_json FROM batch_cache
                        WHERE source_fingerprint=? AND target_lang=? AND model=? AND batch_index=? AND batch_cues_sha256=?
                    """, (source_fingerprint, target_lang, "gpt-6-astra", batch_index, batch_sha))
                    row = cur.fetchone()
                if row and row["translations_json"]:
                    cached_trans = json.loads(row["translations_json"])
            finally:
                conn.close()

            if cached_trans:
                translations = cached_trans
            else:
                try:
                    translations = translate_cues_with_alignment(
                        cues,
                        source_lang=source_lang,
                        target_lang=target_lang,
                        model=model_spec
                    )
                    # Save batch cache
                    conn = get_db_connection()
                    try:
                        cur = conn.cursor()
                        cur.execute("""
                            INSERT OR REPLACE INTO batch_cache
                            (source_fingerprint, target_lang, model, batch_index, batch_cues_sha256, cue_count, translations_json)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                        """, (
                            source_fingerprint, target_lang, model,
                            batch_index, batch_sha, len(cues),
                            json.dumps(translations, ensure_ascii=False)
                        ))
                        conn.commit()
                    finally:
                        conn.close()
                except Exception as e:
                    logger.error(f"Failed in translate-batch: {e}", exc_info=True)
                    self._send_json(500, {"error": f"Translation failed: {e}"})
                    return

            resp = {
                "schema": "cue-translation-v1",
                "videoId": video_id,
                "sourceFingerprint": source_fingerprint,
                "sourceLanguage": source_lang,
                "targetLanguage": target_lang,
                "model": model_spec.cache_model_key,
                "provider": model_spec.provider,
                "modelBase": model_spec.model_base,
                "effort": model_spec.effort,
                "cached": bool(cached_trans),
                "batch": batch_info,
                "translations": translations
            }
            self._send_json(200, resp)
            return

        self._send_json(404, {"error": f"Unknown endpoint: {self.path}"})

    def log_message(self, format, *args):
        logger.debug("%s - - [%s] %s" % (self.client_address[0], self.log_date_time_string(), format % args))


def main():
    logger.info(f"Starting Cue Dedicated AI Translation API on {HOST}:{PORT}")
    logger.info(f"Active Token: {ACTIVE_TOKEN[:6]}...{ACTIVE_TOKEN[-4:]}")
    logger.info(f"SQLite DB: {DB_PATH}")
    server = ThreadingHTTPServer((HOST, PORT), CueRequestHandler)
    peek_default_agy_model()  # 启动时预读模型列表
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logger.info("Server interrupted, shutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
