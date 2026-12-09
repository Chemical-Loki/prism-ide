import hashlib
import os
import sqlite3
import threading
import time
from typing import Any
import numpy as np

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "prism_cache.db")

_MODEL = None
_MODEL_LOCK = threading.Lock()


_LANG_ALIASES: dict[str, str] = {
    "py": "python",
    "js": "javascript",
    "jsx": "javascript",
    "ts": "typescript",
    "tsx": "tsx",
    "htm": "html",
    "cc": "cpp",
    "rs": "rust",
    "cs": "csharp",
}


def _normalize_language(language: str) -> str:
    clean = (language or "python").strip().lower().lstrip(".")
    return _LANG_ALIASES.get(clean, clean or "python")


def _get_embedder():
    """Lazy-loads all-MiniLM-L6-v2 once so FastAPI startup stays instantaneous."""
    global _MODEL
    if _MODEL is None:
        with _MODEL_LOCK:
            if _MODEL is None:
                from sentence_transformers import SentenceTransformer

                _MODEL = SentenceTransformer("all-MiniLM-L6-v2")
    return _MODEL


def _embed_text(text: str) -> np.ndarray:
    model = _get_embedder()
    vec = model.encode(text, normalize_embeddings=True)
    return np.asarray(vec, dtype=np.float32)


def _compute_exact_key(prompt: str, sliced_code: str, task_type: str) -> str:
    norm_prompt = " ".join(prompt.strip().lower().split())
    payload = f"{task_type}::{norm_prompt}::{sliced_code.strip()}".encode("utf-8")
    return hashlib.blake2b(payload, digest_size=16).hexdigest()


def _compute_code_hash(sliced_code: str) -> str:
    return hashlib.blake2b(sliced_code.strip().encode("utf-8"), digest_size=12).hexdigest()


class SemanticPromptCache:
    def __init__(
        self,
        db_path: str = DB_PATH,
        max_entries: int = 2000,
        ttl_seconds: float | None = 30 * 86400,
    ):
        self.db_path = db_path
        self.max_entries = max(1, int(max_entries))
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS prompt_cache (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    exact_key TEXT UNIQUE NOT NULL,
                    code_hash TEXT NOT NULL,
                    task_type TEXT NOT NULL,
                    language TEXT NOT NULL,
                    target_symbol TEXT,
                    user_prompt TEXT NOT NULL,
                    sliced_code TEXT NOT NULL,
                    ai_response TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    tokens_saved INTEGER NOT NULL DEFAULT 0,
                    hit_count INTEGER NOT NULL DEFAULT 0,
                    embedding BLOB NOT NULL,
                    created_at REAL NOT NULL,
                    last_used_at REAL NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_task_lang ON prompt_cache(task_type, language)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_task_code ON prompt_cache(task_type, code_hash)"
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS savings_ledger (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_type TEXT NOT NULL,
                    tokens_saved INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL
                )
                """
            )
            for alias, canonical in _LANG_ALIASES.items():
                conn.execute(
                    "UPDATE prompt_cache SET language = ? WHERE LOWER(language) = ?",
                    (canonical, alias),
                )
            conn.commit()

    def _is_expired(self, row: sqlite3.Row, now: float) -> bool:
        if self.ttl_seconds is None:
            return False
        return (now - float(row["last_used_at"])) > self.ttl_seconds

    def _prune_unlocked(self, conn: sqlite3.Connection, now: float) -> None:
        if self.ttl_seconds is not None:
            cutoff = now - self.ttl_seconds
            conn.execute("DELETE FROM prompt_cache WHERE last_used_at < ?", (cutoff,))

        count_row = conn.execute("SELECT COUNT(*) AS cnt FROM prompt_cache").fetchone()
        total = int(count_row["cnt"]) if count_row else 0
        if total > self.max_entries:
            excess = total - self.max_entries
            conn.execute(
                """
                DELETE FROM prompt_cache
                WHERE id IN (
                    SELECT id FROM prompt_cache
                    ORDER BY last_used_at ASC, hit_count ASC
                    LIMIT ?
                )
                """,
                (excess,),
            )

    def lookup(
        self,
        prompt: str,
        sliced_code: str,
        task_type: str = "general",
        language: str = "python",
        similarity_threshold: float = 0.82,
        require_same_code_for_edits: bool = True,
    ) -> dict[str, Any] | None:
        exact_key = _compute_exact_key(prompt, sliced_code, task_type)
        code_hash = _compute_code_hash(sliced_code)
        norm_lang = _normalize_language(language)
        now = time.time()

        with self._lock, self._connect() as conn:
            # Tier 1: Exact hash match (<1ms, zero embedding overhead)
            row = conn.execute(
                "SELECT * FROM prompt_cache WHERE exact_key = ?",
                (exact_key,),
            ).fetchone()
            if row:
                if self._is_expired(row, now):
                    conn.execute("DELETE FROM prompt_cache WHERE id = ?", (row["id"],))
                    conn.commit()
                else:
                    conn.execute(
                        "UPDATE prompt_cache SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?",
                        (now, row["id"]),
                    )
                    conn.commit()
                    return {
                        "cache_hit": True,
                        "match_type": "exact_hash",
                        "similarity": 1.0,
                        "provider": row["provider"],
                        "ai_response": row["ai_response"],
                        "tokens_saved": row["tokens_saved"],
                        "hit_count": row["hit_count"] + 1,
                    }

            # Tier 2: Semantic vector match scoped to matching code context
            has_code = bool(sliced_code.strip())
            if has_code or (require_same_code_for_edits and task_type in ("fix_error", "refactor")):
                candidates = conn.execute(
                    "SELECT * FROM prompt_cache WHERE task_type = ? AND code_hash = ?",
                    (task_type, code_hash),
                ).fetchall()
            else:
                candidates = conn.execute(
                    "SELECT * FROM prompt_cache WHERE task_type = ? AND language = ? AND code_hash = ?",
                    (task_type, norm_lang, code_hash),
                ).fetchall()

            candidates = [r for r in candidates if not self._is_expired(r, now)]
            if not candidates:
                return None

            query_vec = _embed_text(f"{task_type}: {prompt.strip()}")
            matrix = np.vstack(
                [np.frombuffer(r["embedding"], dtype=np.float32) for r in candidates]
            )
            scores = matrix @ query_vec

            best_idx = int(np.argmax(scores))
            best_score = float(scores[best_idx])

            if best_score >= similarity_threshold:
                best_row = candidates[best_idx]
                conn.execute(
                    "UPDATE prompt_cache SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?",
                    (now, best_row["id"]),
                )
                conn.commit()
                return {
                    "cache_hit": True,
                    "match_type": "semantic_vector",
                    "similarity": round(best_score, 4),
                    "provider": best_row["provider"],
                    "ai_response": best_row["ai_response"],
                    "tokens_saved": best_row["tokens_saved"],
                    "hit_count": best_row["hit_count"] + 1,
                }

        return None

    def store(
        self,
        prompt: str,
        sliced_code: str,
        ai_response: str,
        provider: str = "gemini_web",
        task_type: str = "general",
        language: str = "python",
        target_symbol: str | None = None,
        tokens_saved: int = 0,
    ) -> None:
        exact_key = _compute_exact_key(prompt, sliced_code, task_type)
        code_hash = _compute_code_hash(sliced_code)
        norm_lang = _normalize_language(language)
        vec_bytes = _embed_text(f"{task_type}: {prompt.strip()}").tobytes()
        now = time.time()

        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO prompt_cache (
                    exact_key, code_hash, task_type, language, target_symbol,
                    user_prompt, sliced_code, ai_response, provider,
                    tokens_saved, hit_count, embedding, created_at, last_used_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
                ON CONFLICT(exact_key) DO UPDATE SET
                    language = excluded.language,
                    ai_response = excluded.ai_response,
                    provider = excluded.provider,
                    tokens_saved = excluded.tokens_saved,
                    last_used_at = excluded.last_used_at
                """,
                (
                    exact_key,
                    code_hash,
                    task_type,
                    norm_lang,
                    target_symbol,
                    prompt.strip(),
                    sliced_code,
                    ai_response,
                    provider,
                    tokens_saved,
                    vec_bytes,
                    now,
                    now,
                ),
            )
            self._prune_unlocked(conn, now)
            conn.commit()

    def record_token_savings(self, event_type: str, tokens_saved: int) -> None:
        amount = max(0, int(tokens_saved or 0))
        if amount <= 0:
            return
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO savings_ledger (event_type, tokens_saved, created_at) VALUES (?, ?, ?)",
                (event_type, amount, time.time()),
            )
            conn.commit()

    def recent(self, limit: int = 10) -> list[dict[str, Any]]:
        safe_limit = max(1, min(100, int(limit)))
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, task_type, language, target_symbol, user_prompt,
                       provider, tokens_saved, hit_count, created_at, last_used_at
                FROM prompt_cache
                ORDER BY last_used_at DESC
                LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def invalidate(self, prompt: str, sliced_code: str, task_type: str = "general") -> int:
        exact_key = _compute_exact_key(prompt, sliced_code, task_type)
        with self._lock, self._connect() as conn:
            deleted = conn.execute(
                "DELETE FROM prompt_cache WHERE exact_key = ?",
                (exact_key,),
            ).rowcount
            conn.commit()
            return int(deleted or 0)

    def clear(self, include_ledger: bool = False) -> dict[str, int]:
        with self._lock, self._connect() as conn:
            deleted_entries = conn.execute("DELETE FROM prompt_cache").rowcount
            deleted_ledger = 0
            if include_ledger:
                deleted_ledger = conn.execute("DELETE FROM savings_ledger").rowcount
            conn.commit()
            return {
                "deleted_entries": int(deleted_entries or 0),
                "deleted_ledger": int(deleted_ledger or 0),
            }

    def stats(self) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_entries,
                    COALESCE(SUM(hit_count), 0) AS total_hits,
                    COALESCE(SUM(hit_count * tokens_saved), 0) AS total_tokens_avoided
                FROM prompt_cache
                """
            ).fetchone()
            ledger_rows = conn.execute(
                """
                SELECT event_type, COALESCE(SUM(tokens_saved), 0) AS total
                FROM savings_ledger
                GROUP BY event_type
                """
            ).fetchall()

            breakdown = {r["event_type"]: int(r["total"]) for r in ledger_rows}
            slice_saved = breakdown.get("slice", 0)
            scaffold_saved = breakdown.get("scaffold", 0)
            cache_hit_extra = breakdown.get("cache_hit", 0)
            total_avoided = int(row["total_tokens_avoided"])

            return {
                "total_entries": int(row["total_entries"]),
                "total_hits": int(row["total_hits"]),
                "total_tokens_avoided": total_avoided,
                "cache_hit_tokens_avoided": total_avoided + cache_hit_extra,
                "slice_tokens_saved": slice_saved,
                "scaffold_tokens_saved": scaffold_saved,
                "total_tokens_saved": total_avoided + slice_saved + scaffold_saved + cache_hit_extra,
            }