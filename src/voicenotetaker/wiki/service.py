"""Personal Notes Wiki service powered by WikiTemplate (llmwiki 0.2.1)."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import stat
import sys
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml

from .. import config
from ..audio.clips import delete_draft_audio
from ..models.router import HybridModelRouter
from .summaries import compute_content_sha256, delete_note_summary, load_note_summary

logger = logging.getLogger("voicenotetaker.wiki")

ProgressCallback = Callable[[dict[str, Any]], Awaitable[None]]
NoticeCallback = Callable[[dict[str, Any]], Awaitable[None]]


class NoteAlreadyIngestedError(RuntimeError):
    """Raised when attempting to modify a raw note that has already been ingested."""


class NoteConflictError(RuntimeError):
    """Raised when an optimistic concurrency SHA-256 precondition fails."""


def _sanitize_note_id(note_id: str) -> str:
    raw = (note_id or "").strip()
    if not raw or "/" in raw or "\\" in raw or ".." in raw or "\x00" in raw:
        raise ValueError(f"Invalid note ID: '{note_id}'")
    safe = Path(raw).name
    if safe != raw or safe in {".", ".."}:
        raise ValueError(f"Invalid note ID: '{note_id}'")
    return safe


def _load_llmwiki(wiki_root: Path) -> Any:
    """Loads the bundled llmwiki package from data/notes_wiki/src."""
    src_path = str((wiki_root / "src").resolve())
    if src_path not in sys.path:
        sys.path.insert(0, src_path)
    import llmwiki.config as lw_config
    import llmwiki.frontmatter as lw_frontmatter
    import llmwiki.indexes as lw_indexes
    import llmwiki.lint as lw_lint
    import llmwiki.normalize as lw_normalize
    import llmwiki.paths as lw_paths
    import llmwiki.plans as lw_plans
    import llmwiki.search as lw_search
    import llmwiki.sources as lw_sources
    import llmwiki.transactions as lw_transactions

    return {
        "config": lw_config,
        "frontmatter": lw_frontmatter,
        "indexes": lw_indexes,
        "lint": lw_lint,
        "normalize": lw_normalize,
        "paths": lw_paths,
        "plans": lw_plans,
        "search": lw_search,
        "sources": lw_sources,
        "transactions": lw_transactions,
    }


def _slugify(value: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", value.strip().lower()).strip("-")
    return slug[:48] or f"note-{uuid.uuid4().hex[:6]}"


def _extract_final_transcript(body: str) -> str:
    marker = "## Final Transcript"
    if marker in body:
        _, _, rest = body.partition(marker)
        return rest.strip()
    lines = [ln for ln in body.splitlines() if not ln.startswith("# ")]
    return "\n".join(lines).strip()


def _split_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    normalized = text.replace("\r\n", "\n")
    if not normalized.startswith("---\n"):
        return {}, normalized
    end = normalized.find("\n---\n", 4)
    if end < 0:
        return {}, normalized
    meta = yaml.safe_load(normalized[4:end]) or {}
    if not isinstance(meta, dict):
        meta = {}
    return meta, normalized[end + 5 :]


@dataclass
class NoteSummary:
    id: str
    title: str
    date: str
    language: str
    template_used: str
    tags: list[str]
    summary: str
    ingestion_status: str  # "not_ingested" | "ingested"
    locked: bool
    word_count: int

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _parse_iso_sort_key(date_str: str) -> float:
    """Parses ISO date/datetime strings into a UTC epoch float for descending sort."""
    raw = (date_str or "").strip()
    if not raw:
        return 0.0
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.timestamp()
    except ValueError:
        if len(raw) >= 10:
            try:
                return datetime.fromisoformat(raw[:10]).replace(tzinfo=UTC).timestamp()
            except ValueError:
                return 0.0
        return 0.0


class PersonalWikiService:
    """Manages data/notes_wiki/ with immutable raw/notes/, manual ingest, and maintenance."""

    def __init__(self, wiki_dir: Path | None = None) -> None:
        self._explicit_wiki_dir = wiki_dir

    @property
    def wiki_dir(self) -> Path:
        return self._explicit_wiki_dir or config.get_notes_wiki_dir()

    @property
    def raw_notes_dir(self) -> Path:
        return self.wiki_dir / "raw" / "notes"

    def ensure_initialized(self) -> Path:
        """Auto-initializes data/notes_wiki/ from WikiTemplate on first run."""
        root = self.wiki_dir
        first_init = not (root / "llmwiki.yaml").is_file()
        if first_init:
            template_src = config.get_wiki_template_source()
            if template_src is None:
                raise FileNotFoundError(
                    "WikiTemplate not found. Expected DevelopmentDoc/WikiTemplate or templates/WikiTemplate."
                )
            root.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(
                template_src,
                root,
                ignore=shutil.ignore_patterns(".venv", ".git", "__pycache__", "*.pyc", ".pytest_cache"),
                dirs_exist_ok=True,
            )

        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)
        for path in (
            cfg.catalog_root,
            cfg.derived_root,
            root / "raw" / "notes",
            root / ".llmwiki" / "plans",
            root / ".llmwiki" / "staging",
        ):
            if not path.exists():
                first_init = True
                path.mkdir(parents=True, exist_ok=True)
        if first_init:
            lw["indexes"].build_indexes(cfg.bundle_root)
        return root

    def _catalog_records_by_path(self) -> dict[str, dict[str, Any]]:
        root = self.ensure_initialized()
        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)
        records = lw["sources"].list_records(cfg)
        by_path: dict[str, dict[str, Any]] = {}
        for rec in records:
            rel_path = str(rec.get("path") or "")
            status = lw["sources"].record_status(cfg, rec)
            by_path[rel_path] = {**rec, "current_status": status}
        return by_path

    def save_note(
        self,
        *,
        title: str,
        final_script: str,
        language: str,
        template_used: str = "default_hook_middle_end",
        tags: list[str] | None = None,
        summary: str | None = None,
        draft_id: str | None = None,
        note_id: str | None = None,
    ) -> dict[str, Any]:
        """Saves a finalized note ONLY to raw/notes/<id>.md (0644 writable until ingested).

        Never performs automatic wiki ingestion.
        """
        self.ensure_initialized()
        self.raw_notes_dir.mkdir(parents=True, exist_ok=True)

        now_local = datetime.now().astimezone().replace(microsecond=0)
        date_prefix = now_local.date().isoformat()
        clean_title = (title or "").strip() or f"Voice Note {date_prefix}"
        clean_script = (final_script or "").strip()
        if not clean_script:
            raise ValueError("Cannot save an empty script.")

        base_id = note_id or f"{date_prefix}-{_slugify(clean_title)}"
        candidate_id = base_id
        counter = 2
        while (self.raw_notes_dir / f"{candidate_id}.md").exists():
            candidate_id = f"{base_id}-{counter}"
            counter += 1

        clean_tags = [str(t).strip() for t in (tags or []) if str(t).strip()]
        if not clean_tags:
            clean_tags = ["voice-note", language]

        clean_summary = (summary or "").strip()
        if not clean_summary:
            first_line = next(
                (ln.strip() for ln in clean_script.splitlines() if ln.strip() and not ln.startswith("#")),
                clean_title,
            )
            clean_summary = first_line[:180]

        frontmatter = {
            "id": candidate_id,
            "title": clean_title,
            "date": now_local.isoformat(),
            "language": language,
            "template_used": template_used or "raw_cleaned_draft",
            "tags": clean_tags,
            "summary": clean_summary,
        }
        yaml_block = yaml.safe_dump(
            frontmatter,
            sort_keys=False,
            allow_unicode=True,
            default_flow_style=False,
        ).rstrip()
        markdown = f"---\n{yaml_block}\n---\n\n# {clean_title}\n\n## Final Transcript\n\n{clean_script}\n"

        target_path = self.raw_notes_dir / f"{candidate_id}.md"
        tmp_path = self.raw_notes_dir / f".{candidate_id}.{uuid.uuid4().hex[:6]}.tmp"
        try:
            with tmp_path.open("w", encoding="utf-8") as fh:
                fh.write(markdown)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, target_path)
            written = target_path.read_text(encoding="utf-8")
            if written != markdown:
                raise OSError("Written note content failed verification.")
            os.chmod(target_path, 0o644)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

        deleted_bytes = delete_draft_audio(draft_id) if draft_id else 0
        detail = self.get_note(candidate_id)
        return {
            "note": detail,
            "deleted_audio_bytes": deleted_bytes,
            "deleted_audio_mb": round(deleted_bytes / (1024 * 1024), 2),
        }

    def list_notes(
        self,
        *,
        q: str = "",
        language: str = "",
        tag: str = "",
        ingestion_status: str = "all",
    ) -> list[dict[str, Any]]:
        """Lists all saved notes in raw/notes/ with ingestion status badges.

        Isolates YAML/frontmatter parsing errors per file so one corrupt markdown note
        never fails the entire listing response.
        """
        self.ensure_initialized()
        try:
            catalog = self._catalog_records_by_path()
        except Exception as exc:
            logger.warning("Failed to read wiki source catalog (%s); proceeding without ingestion badges.", exc)
            catalog = {}

        query_lower = q.strip().lower()
        tag_lower = tag.strip().lower()
        ranked_items: list[tuple[float, str, dict[str, Any]]] = []

        for path in sorted(self.raw_notes_dir.glob("*.md"), reverse=True):
            if path.name.lower() == "readme.md":
                continue
            try:
                raw_text = path.read_text(encoding="utf-8")
                meta, body = _split_frontmatter(raw_text)
                note_id = str(meta.get("id") or path.stem)
                title = str(meta.get("title") or path.stem)
                date_str = str(meta.get("date") or "")
                lang = str(meta.get("language") or "en")
                tpl = str(meta.get("template_used") or "raw_cleaned_draft")
                raw_tags = meta.get("tags") or []
                tags_list = [str(t) for t in raw_tags] if isinstance(raw_tags, list) else [str(raw_tags)]
                summary = str(meta.get("summary") or "")
            except Exception as exc:
                logger.warning("Skipping corrupt note file %s: %s", path.name, exc)
                continue

            rel = f"raw/notes/{path.name}"
            rec = catalog.get(rel)
            ref_exists = (self.wiki_dir / "wiki" / "references" / f"{note_id}.md").is_file()
            is_ingested = bool((rec and rec.get("current_status") == "ingested") or ref_exists)
            status_str = "ingested" if is_ingested else "not_ingested"

            if language and lang != language:
                continue
            if tag_lower and not any(t.lower() == tag_lower for t in tags_list):
                continue
            if ingestion_status in {"ingested", "not_ingested"} and status_str != ingestion_status:
                continue
            if query_lower:
                haystack = f"{note_id} {title} {summary} {' '.join(tags_list)} {body}".lower()
                if query_lower not in haystack:
                    continue

            transcript = _extract_final_transcript(body)
            content_sha = compute_content_sha256(transcript)
            word_count = len(transcript.split()) if lang == "en" else len(transcript.replace(" ", ""))
            locked = (path.stat().st_mode & 0o222) == 0
            sidecar = load_note_summary(
                note_id,
                expected_sha256=content_sha,
            )

            summary_dict = NoteSummary(
                id=note_id,
                title=title,
                date=date_str,
                language=lang,
                template_used=tpl,
                tags=tags_list,
                summary=summary,
                ingestion_status=status_str,
                locked=locked,
                word_count=word_count,
            ).to_dict()
            summary_dict["editable"] = not is_ingested
            summary_dict["content_sha256"] = content_sha
            if meta.get("updated_at"):
                summary_dict["updated_at"] = str(meta["updated_at"])
            summary_dict["has_summary"] = sidecar is not None
            summary_dict["ai_tldr"] = str(sidecar.get("tldr") or "") if sidecar else ""
            ranked_items.append((_parse_iso_sort_key(date_str), path.name, summary_dict))

        ranked_items.sort(key=lambda entry: (entry[0], entry[1]), reverse=True)
        return [entry[2] for entry in ranked_items]

    def get_note(self, note_id: str) -> dict[str, Any]:
        self.ensure_initialized()
        safe_id = Path(note_id).name
        path = self.raw_notes_dir / f"{safe_id}.md"
        if not path.is_file():
            raise FileNotFoundError(f"Note '{note_id}' not found.")
        raw_text = path.read_text(encoding="utf-8")
        meta, body = _split_frontmatter(raw_text)
        catalog = self._catalog_records_by_path()
        rel = f"raw/notes/{path.name}"
        rec = catalog.get(rel)
        ref_rel = f"wiki/references/{safe_id}.md"
        ref_exists = (self.wiki_dir / ref_rel).is_file()
        is_ingested = bool((rec and rec.get("current_status") == "ingested") or ref_exists)
        transcript = _extract_final_transcript(body)
        content_sha = compute_content_sha256(transcript)
        lang = str(meta.get("language") or "en")
        word_count = len(transcript.split()) if lang == "en" else len(transcript.replace(" ", ""))
        locked = (path.stat().st_mode & 0o222) == 0
        resolved_note_id = str(meta.get("id") or safe_id)
        ai_summary = load_note_summary(
            resolved_note_id,
            expected_sha256=content_sha,
        )

        result: dict[str, Any] = {
            "id": resolved_note_id,
            "title": str(meta.get("title") or safe_id),
            "date": str(meta.get("date") or ""),
            "language": lang,
            "template_used": str(meta.get("template_used") or "raw_cleaned_draft"),
            "tags": [str(t) for t in (meta.get("tags") or [])],
            "summary": str(meta.get("summary") or ""),
            "ingestion_status": "ingested" if is_ingested else "not_ingested",
            "locked": locked,
            "editable": not is_ingested,
            "content_sha256": content_sha,
            "word_count": word_count,
            "raw_markdown": raw_text,
            "final_transcript": transcript,
            "source_id": rec.get("id") if rec else None,
            "wiki_reference_path": ref_rel if ref_exists else None,
            "ai_summary": ai_summary,
        }
        if meta.get("updated_at"):
            result["updated_at"] = str(meta["updated_at"])
        return result

    def update_note(
        self,
        note_id: str,
        *,
        title: str | None = None,
        tags: list[str] | None = None,
        final_transcript: str | None = None,
        expected_sha256: str | None = None,
    ) -> dict[str, Any]:
        """Updates an un-ingested raw note atomically while preserving unknown frontmatter.

        Rejects any note marked ingested in raw/_catalog/ OR having wiki/references/<id>.md.
        """
        safe_id = _sanitize_note_id(note_id)
        if title is None and tags is None and final_transcript is None:
            raise ValueError("Provide at least one field to update: title, tags, or final_transcript.")

        root = self.ensure_initialized()
        raw_notes_resolved = self.raw_notes_dir.resolve()
        raw_path = self.raw_notes_dir / f"{safe_id}.md"
        if raw_path.is_symlink():
            raise ValueError(f"Refusing to modify symlinked note '{safe_id}'.")
        resolved_path = raw_path.resolve()
        if not resolved_path.is_relative_to(raw_notes_resolved):
            raise ValueError(f"Invalid note path for '{safe_id}'.")
        if not resolved_path.is_file():
            raise FileNotFoundError(f"Note '{note_id}' not found.")

        catalog = self._catalog_records_by_path()
        rel = f"raw/notes/{safe_id}.md"
        rec = catalog.get(rel)
        ref_exists = (root / "wiki" / "references" / f"{safe_id}.md").is_file()
        if (rec and rec.get("current_status") == "ingested") or ref_exists:
            raise NoteAlreadyIngestedError(
                f"Note '{safe_id}' is already ingested into the wiki and cannot be edited."
            )

        old_raw = resolved_path.read_text(encoding="utf-8")
        meta, body = _split_frontmatter(old_raw)
        old_transcript = _extract_final_transcript(body)
        old_sha = compute_content_sha256(old_transcript)

        if expected_sha256 is not None and expected_sha256.strip() and expected_sha256.strip() != old_sha:
            raise NoteConflictError(
                f"Note '{safe_id}' was modified concurrently (expected SHA-256 mismatch)."
            )

        new_title = str(meta.get("title") or safe_id)
        if title is not None:
            clean_title = title.strip()
            if not clean_title or len(clean_title) > 200:
                raise ValueError("Title must be between 1 and 200 characters.")
            new_title = clean_title
            meta["title"] = new_title

        if tags is not None:
            if not isinstance(tags, list):
                raise ValueError("Tags must be a list of strings.")
            deduped: list[str] = []
            seen_lower: set[str] = set()
            for item in tags:
                tag_str = str(item).strip()
                if not tag_str:
                    continue
                if len(tag_str) > 60:
                    raise ValueError(f"Tag exceeds 60 characters: '{tag_str[:24]}...'")
                key = tag_str.lower()
                if key not in seen_lower:
                    seen_lower.add(key)
                    deduped.append(tag_str)
            if len(deduped) > 25:
                raise ValueError("A note may have at most 25 tags.")
            meta["tags"] = deduped

        new_transcript = old_transcript
        if final_transcript is not None:
            clean_body = final_transcript.strip()
            if not clean_body or len(clean_body) > 500_000:
                raise ValueError("Note content must be between 1 and 500,000 characters.")
            new_transcript = clean_body

        # Stamp updated_at and preserve all other frontmatter keys
        meta.setdefault("id", safe_id)
        meta["updated_at"] = (
            datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        )

        yaml_block = yaml.safe_dump(
            meta,
            sort_keys=False,
            allow_unicode=True,
            default_flow_style=False,
        ).rstrip()
        markdown = f"---\n{yaml_block}\n---\n\n# {new_title}\n\n## Final Transcript\n\n{new_transcript}\n"

        # Backward compatibility: unlock older un-ingested 0444 notes before atomic replace
        current_mode = stat.S_IMODE(resolved_path.stat().st_mode)
        if (current_mode & 0o200) == 0:
            os.chmod(resolved_path, 0o644)

        tmp_path = self.raw_notes_dir / f".{safe_id}.{uuid.uuid4().hex[:6]}.tmp"
        try:
            with tmp_path.open("w", encoding="utf-8") as fh:
                fh.write(markdown)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp_path, 0o644)
            os.replace(tmp_path, resolved_path)
            if resolved_path.read_text(encoding="utf-8") != markdown:
                raise OSError("Updated note content failed verification.")
            os.chmod(resolved_path, 0o644)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

        # Invalidate stale AI quick-recall summary sidecar when transcript changed
        new_sha = compute_content_sha256(new_transcript)
        if new_sha != old_sha:
            delete_note_summary(safe_id)

        # Refresh pending catalog record hash if one exists (never touching ingested records)
        if rec and rec.get("current_status") != "ingested":
            try:
                lw = _load_llmwiki(root)
                cfg = lw["config"].Config.load(root)
                src_id = str(rec.get("id") or "").strip()
                if src_id:
                    cat_file = cfg.catalog_root / f"{src_id}.yaml"
                    if cat_file.is_file():
                        cat_data = yaml.safe_load(cat_file.read_text(encoding="utf-8")) or {}
                        if isinstance(cat_data, dict):
                            cat_data["content_hash"] = lw["paths"].sha256_file(resolved_path)
                            cat_data["title"] = new_title
                            cat_file.write_text(
                                yaml.safe_dump(
                                    cat_data,
                                    sort_keys=False,
                                    allow_unicode=True,
                                    default_flow_style=False,
                                ),
                                encoding="utf-8",
                            )
                            lw["sources"].rebuild_catalog_index(cfg)
            except Exception as exc:
                logger.warning("Failed to refresh pending catalog hash for %s: %s", safe_id, exc)

        return self.get_note(safe_id)

    async def ingest_note(
        self,
        note_id: str,
        router: HybridModelRouter,
        *,
        progress_cb: ProgressCallback | None = None,
        notice_cb: NoticeCallback | None = None,
    ) -> dict[str, Any]:
        """Manually ingests one saved raw/notes/<id>.md into the OKF Personal Notes Wiki."""

        async def _emit(stage: str, pct: int, message: str) -> None:
            if progress_cb is not None:
                await progress_cb({"stage": stage, "pct": pct, "message": message})

        root = self.ensure_initialized()
        note = self.get_note(note_id)
        if note["ingestion_status"] == "ingested" and note.get("wiki_reference_path"):
            await _emit("complete", 100, "Already ingested")
            return {
                "note": note,
                "source_id": note.get("source_id"),
                "wiki_pages_updated": [note["wiki_reference_path"]],
                "already_ingested": True,
            }

        note_path = self.raw_notes_dir / f"{note['id']}.md"
        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)

        await _emit("registering", 15, "Registering source in catalog...")
        note_uri = f"urn:voicenotetaker:note:{note['id']}"
        record, _created = lw["sources"].add_source(
            cfg, note_path, title=note["title"], original_uri=note_uri
        )
        source_id = str(record["id"])

        await _emit("normalizing", 30, "Normalizing note text...")
        lw["normalize"].normalize_source(cfg, source_id, ocr="off")
        record = lw["sources"].load_record(cfg, source_id)
        content_hash = str(record["content_hash"])

        await _emit("synthesizing", 45, "Synthesizing wiki reference with AI...")
        synthesized_body = await self._synthesize_wiki_reference(
            note,
            source_id,
            router,
            notice_cb=notice_cb,
        )

        await _emit("applying", 92, "Applying wiki plan & rebuilding indexes...")
        now_utc = datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        okf_meta = {
            "type": "Reference",
            "title": note["title"],
            "description": note["summary"] or f"Reference page for voice note {note['title']}.",
            "tags": note["tags"],
            "status": "draft",
            "generated": {
                "by": f"voicenotetaker/{config.load_settings(include_model_status=False).get('local_llm_tier', 'local')}",
                "at": now_utc,
            },
            "sources": [
                {
                    "id": source_id,
                    "resource": note_uri,
                    "title": note["title"],
                    "content_hash": content_hash,
                }
            ],
        }
        yaml_meta = yaml.safe_dump(
            okf_meta,
            sort_keys=False,
            allow_unicode=True,
            default_flow_style=False,
        ).rstrip()
        okf_content = (
            f"---\n{yaml_meta}\n---\n\n"
            f"# {note['title']}\n\n"
            f"{synthesized_body.strip()}\n\n"
            f"[^{source_id}]: Source voice note `{note['id']}` (`raw/notes/{note['id']}.md`, {note['date']}).\n"
        )

        ref_rel = f"wiki/references/{note['id']}.md"
        ref_path = root / ref_rel
        expected_sha = lw["paths"].sha256_file(ref_path) if ref_path.is_file() else None
        plan_id = f"ingest-{_slugify(note['id'])}-{uuid.uuid4().hex[:6]}"
        plan = {
            "version": 2,
            "id": plan_id,
            "created_at": now_utc,
            "actor": "voicenotetaker-wiki-ingest",
            "risk": "low",
            "summary": f"Ingest voice note '{note['title']}' ({note['id']})",
            "sources": [{"id": source_id, "content_hash": content_hash}],
            "operations": [
                {
                    "op": "write",
                    "path": ref_rel,
                    "content": okf_content,
                    "expected_sha256": expected_sha,
                }
            ],
        }
        lw["plans"].validate_plan(cfg, plan, check_hashes=True)
        lw["transactions"].apply_plan(cfg, plan, approved=True)

        # Permanently lock raw note to read-only 0444 upon successful wiki ingestion
        try:
            os.chmod(note_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        except OSError as exc:
            logger.warning("Could not lock ingested note %s to 0444: %s", note_path.name, exc)

        updated_note = self.get_note(note["id"])
        return {
            "note": updated_note,
            "source_id": source_id,
            "wiki_pages_updated": [ref_rel, "wiki/references/index.md", "wiki/index.md"],
            "already_ingested": False,
        }

    def delete_note(self, note_id: str) -> dict[str, Any]:
        """Deletes a saved raw note and cleans up any synced wiki reference, derived, and catalog files."""
        raw_id = (note_id or "").strip()
        if not raw_id or "/" in raw_id or "\\" in raw_id or ".." in raw_id:
            raise ValueError(f"Invalid note ID: '{note_id}'")
        safe_id = Path(raw_id).name
        if safe_id != raw_id or safe_id in {".", ".."}:
            raise ValueError(f"Invalid note ID: '{note_id}'")

        root = self.ensure_initialized()
        raw_rel = f"raw/notes/{safe_id}.md"
        raw_path = self.raw_notes_dir / f"{safe_id}.md"
        if not raw_path.is_file():
            raise FileNotFoundError(f"Note '{note_id}' not found.")

        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)
        matching_records = [
            rec for rec in lw["sources"].list_records(cfg) if str(rec.get("path") or "") == raw_rel
        ]

        cleaned: list[str] = []

        # Unlock read-only 0444 note file and remove it
        try:
            os.chmod(raw_path, 0o644)
        except OSError:
            pass
        raw_path.unlink()
        cleaned.append(raw_rel)

        # Remove synced OKF reference page if present
        ref_rel = f"wiki/references/{safe_id}.md"
        ref_path = root / ref_rel
        if ref_path.is_file():
            ref_path.unlink()
            cleaned.append(ref_rel)

        # Remove derived directory and catalog record(s)
        for rec in matching_records:
            source_id = str(rec.get("id") or "").strip()
            if not source_id:
                continue
            derived_dir = cfg.derived_root / source_id
            if derived_dir.exists():
                shutil.rmtree(derived_dir)
                cleaned.append(f"raw/_derived/{source_id}")
            catalog_file = cfg.catalog_root / f"{source_id}.yaml"
            if catalog_file.is_file():
                catalog_file.unlink()
                cleaned.append(f"raw/_catalog/{source_id}.yaml")

        # Remove quick-recall summary sidecar if present
        if delete_note_summary(safe_id):
            cleaned.append(f"note_summaries/{safe_id}.json")

        # Rebuild catalog index and wiki directory indexes so run_maintenance() stays clean
        lw["sources"].rebuild_catalog_index(cfg)
        lw["indexes"].build_indexes(cfg.bundle_root, check=False)

        return {
            "deleted": True,
            "note_id": safe_id,
            "cleaned_wiki_files": cleaned,
        }

    async def _synthesize_wiki_reference(
        self,
        note: dict[str, Any],
        source_id: str,
        router: HybridModelRouter,
        *,
        notice_cb: NoticeCallback | None = None,
    ) -> str:
        """Uses active Local or Gemini LLM to synthesize a clean OKF reference page with citations."""
        system_prompt = (
            "You are a knowledge organizer turning a creator's voice script into a concise OKF Markdown reference page. "
            "Preserve facts accurately, output clean Markdown sections (Overview, Key Takeaways, Script Highlights), "
            f"and cite every paragraph with [^{source_id}]."
        )
        user_prompt = (
            f"Title: {note['title']}\n"
            f"Language: {note['language']}\n"
            f"Date: {note['date']}\n"
            f"Tags: {', '.join(note['tags'])}\n\n"
            f"Transcript:\n{note['final_transcript']}"
        )
        try:
            generated = await router.generate_text(
                "wiki_ingest",
                system_prompt,
                user_prompt,
                temperature=0.2,
                notice_cb=notice_cb,
            )
            if generated:
                if f"[^{source_id}]" not in generated:
                    generated = f"{generated.rstrip()} [^{source_id}]"
                return generated
        except Exception:
            pass

        # Deterministic offline fallback when no live LLM server is running
        excerpt = note["final_transcript"].strip()
        return (
            f"## Overview\n\n"
            f"{note['summary'] or note['title']} [^{source_id}]\n\n"
            f"## Script Content\n\n"
            f"{excerpt} [^{source_id}]"
        )

    def get_wiki_stats(self) -> dict[str, Any]:
        root = self.ensure_initialized()
        notes = self.list_notes()
        total_notes = len(notes)
        ingested_count = sum(1 for n in notes if n["ingestion_status"] == "ingested")
        un_ingested_count = total_notes - ingested_count

        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)
        wiki_pages_count = len(list(lw["paths"].iter_markdown(cfg.bundle_root)))

        state_file = config.get_data_dir() / "wiki_maintenance_state.json"
        last_maintenance_at = None
        health_status = "healthy"
        if state_file.is_file():
            try:
                state = json.loads(state_file.read_text(encoding="utf-8"))
                last_maintenance_at = state.get("checked_at")
                health_status = state.get("health_status", "healthy")
            except Exception:
                pass

        return {
            "total_notes": total_notes,
            "ingested_count": ingested_count,
            "un_ingested_count": un_ingested_count,
            "wiki_pages_count": wiki_pages_count,
            "last_maintenance_at": last_maintenance_at,
            "health_status": health_status,
        }

    def run_maintenance(self) -> dict[str, Any]:
        """Runs llmwiki doctor/lint/link/index checks and safe repair without touching raw/notes/."""
        root = self.ensure_initialized()
        lw = _load_llmwiki(root)
        cfg = lw["config"].Config.load(root)

        repairs_made: list[str] = []
        checks: list[dict[str, str]] = []

        layout_ok = cfg.bundle_root.is_dir() and cfg.raw_root.is_dir() and (root / "schemas/change-plan.schema.json").is_file()
        checks.append(
            {
                "name": "doctor_layout",
                "status": "passed" if layout_ok else "error",
                "detail": "Wiki bundle, raw/ vault, and OKF schemas present." if layout_ok else "Missing wiki template directories.",
            }
        )

        stale_indexes = lw["indexes"].build_indexes(cfg.bundle_root, check=True)
        if stale_indexes:
            changed = lw["indexes"].build_indexes(cfg.bundle_root, check=False)
            for p in changed:
                repairs_made.append(f"Rebuilt stale index: {p.relative_to(root).as_posix()}")
            checks.append(
                {
                    "name": "index_check",
                    "status": "repaired",
                    "detail": f"Rebuilt {len(changed)} stale index file(s).",
                }
            )
        else:
            checks.append(
                {
                    "name": "index_check",
                    "status": "passed",
                    "detail": "All wiki directory indexes are up to date.",
                }
            )

        issues_before = lw["lint"].lint_project(cfg)
        link_codes = {"broken-link", "broken-anchor", "unsafe-link", "wikilink"}
        link_issues = [i for i in issues_before if i.code in link_codes]
        checks.append(
            {
                "name": "link_check",
                "status": "passed" if not link_issues else "warning",
                "detail": "No broken or unsafe internal links." if not link_issues else f"Detected {len(link_issues)} link issue(s).",
            }
        )

        error_count = sum(1 for i in issues_before if i.severity == "error")
        warning_count = sum(1 for i in issues_before if i.severity == "warning")
        checks.append(
            {
                "name": "lint_check",
                "status": "passed" if error_count == 0 else "error",
                "detail": f"{error_count} error(s), {warning_count} warning(s) across wiki bundle.",
            }
        )

        checked_at = datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        health_status = "errors" if error_count > 0 else ("warnings" if warning_count > 0 else "healthy")
        report_status = (
            "issues_remaining"
            if error_count > 0
            else ("repaired" if repairs_made else "healthy")
        )

        state_file = config.get_data_dir() / "wiki_maintenance_state.json"
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(
            json.dumps({"checked_at": checked_at, "health_status": health_status}, indent=2) + "\n",
            encoding="utf-8",
        )

        stats = self.get_wiki_stats()
        summary = (
            f"Wiki is healthy ({stats['ingested_count']}/{stats['total_notes']} notes ingested, {stats['wiki_pages_count']} wiki pages)."
            if report_status == "healthy"
            else (
                f"Repaired {len(repairs_made)} item(s); wiki is now healthy."
                if report_status == "repaired"
                else f"Found {error_count} error(s) and {warning_count} warning(s)."
            )
        )

        return {
            "status": report_status,
            "checked_at": checked_at,
            "stats": stats,
            "checks": checks,
            "repairs_made": repairs_made,
            "issues": [i.to_dict() for i in issues_before],
            "summary": summary,
        }
