"""Offline tests for Personal Notes Wiki save-to-raw-only, editable drafts, ingest locking, and maintenance."""

from __future__ import annotations

import stat
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from voicenotetaker.audio.clips import save_uploaded_clip
from voicenotetaker.main import create_app
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.wiki.service import (
    NoteAlreadyIngestedError,
    NoteConflictError,
    PersonalWikiService,
    _load_llmwiki,
)
from voicenotetaker.wiki.summaries import (
    compute_content_sha256,
    load_note_summary,
    save_note_summary,
)


@pytest.fixture()
def wiki_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[PersonalWikiService, HybridModelRouter, Path]:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    svc.ensure_initialized()
    return svc, HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1"), data_dir


@pytest.mark.asyncio
async def test_save_note_raw_only_editable_until_ingest_and_audio_preservation_on_failure(
    wiki_env: tuple[PersonalWikiService, HybridModelRouter, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc, router, data_dir = wiki_env

    clip = save_uploaded_clip("draft-abc", b"RIFF0000WAVEfmt ", "take1.wav", duration_hint=1.5)
    clip_path = Path(str(clip["path"]))
    assert clip_path.is_file()

    # Simulate failure mid-save -> temp audio MUST NOT be deleted
    monkeypatch.setattr("voicenotetaker.wiki.service.os.replace", lambda *_a, **_kw: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError, match="disk full"):
        svc.save_note(
            title="Should Fail",
            final_script="Body text",
            language="en",
            draft_id="draft-abc",
        )
    assert clip_path.is_file()

    # Restore os.replace and succeed
    monkeypatch.undo()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))

    res = svc.save_note(
        title="Microphone Setup",
        final_script="Keep the microphone six inches from your mouth.",
        language="en",
        template_used="youtube_tutorial",
        tags=["audio", "mic"],
        summary="Quick microphone placement tips.",
        draft_id="draft-abc",
    )
    note = res["note"]
    assert note["ingestion_status"] == "not_ingested"
    assert note["locked"] is False
    assert note["editable"] is True
    assert note["content_sha256"] == compute_content_sha256(note["final_transcript"])
    assert res["deleted_audio_bytes"] > 0
    assert not clip_path.exists()

    raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note['id']}.md"
    assert raw_file.is_file()
    assert stat.S_IMODE(raw_file.stat().st_mode) == 0o644
    # Zero automatic wiki/references/ writes on save
    assert not (data_dir / "notes_wiki" / "wiki" / "references" / f"{note['id']}.md").exists()

    # Seed a summary sidecar matching the initial transcript
    save_note_summary(
        {
            "note_id": note["id"],
            "content_sha256": note["content_sha256"],
            "tldr": "Old summary",
            "key_topics": ["audio"],
            "summary_markdown": "Old body",
            "model_used": "local",
            "provider": "local",
            "fallback_used": False,
            "generated_at": "2026-12-30T00:00:00Z",
        }
    )
    assert load_note_summary(note["id"]) is not None

    # Edit while un-ingested: updates title/tags/content, clears stale summary
    updated = svc.update_note(
        note["id"],
        title="Studio Mic Setup: Updated",
        tags=["Audio", "studio", "audio"],
        final_transcript="Keep the dynamic microphone four inches from your mouth.",
        expected_sha256=note["content_sha256"],
    )
    assert updated["title"] == "Studio Mic Setup: Updated"
    assert updated["tags"] == ["Audio", "studio"]
    assert "four inches" in updated["final_transcript"]
    assert updated["updated_at"]
    assert updated["editable"] is True
    assert stat.S_IMODE(raw_file.stat().st_mode) == 0o644
    assert load_note_summary(note["id"]) is None

    # Stale SHA-256 rejected
    with pytest.raises(NoteConflictError):
        svc.update_note(note["id"], title="Conflict", expected_sha256=note["content_sha256"])

    # Mock generate_text so ingest_note stays 100% offline even if live llama-server runs on :8080
    async def _fake_ingest_gen(*_a: object, **_kw: object) -> str:
        return "## Overview\n\nMocked offline wiki reference."

    monkeypatch.setattr(router, "generate_text", _fake_ingest_gen)

    # Manual Ingest into Wiki transitions status not_ingested -> ingested and locks 0444
    ingest_res = await svc.ingest_note(note["id"], router)
    assert ingest_res["note"]["ingestion_status"] == "ingested"
    assert ingest_res["note"]["locked"] is True
    assert ingest_res["note"]["editable"] is False
    assert ingest_res["already_ingested"] is False
    assert stat.S_IMODE(raw_file.stat().st_mode) == 0o444
    ref_file = data_dir / "notes_wiki" / "wiki" / "references" / f"{note['id']}.md"
    assert ref_file.is_file()

    # Editing an ingested note MUST fail closed
    with pytest.raises(NoteAlreadyIngestedError):
        svc.update_note(note["id"], title="Should Fail After Ingest")

    # Duplicate manual ingest call is idempotent
    ingest_again = await svc.ingest_note(note["id"], router)
    assert ingest_again["already_ingested"] is True


@pytest.mark.asyncio
async def test_patch_note_endpoint_and_legacy_0444_uningested_compat(
    wiki_env: tuple[PersonalWikiService, HybridModelRouter, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc, router, data_dir = wiki_env

    async def _fake_ingest_gen(*_a: object, **_kw: object) -> str:
        return "## Overview\n\nMocked offline wiki reference."

    monkeypatch.setattr(router, "generate_text", _fake_ingest_gen)
    saved = svc.save_note(
        title="Legacy Draft",
        final_script="Original draft body.",
        language="en",
    )
    note_id = saved["note"]["id"]
    raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note_id}.md"
    # Inject unknown frontmatter key & simulate legacy 0444 un-ingested file
    text = raw_file.read_text(encoding="utf-8").replace(
        "template_used:", "custom_meta: keep-me\ntemplate_used:"
    )
    raw_file.write_text(text, encoding="utf-8")
    raw_file.chmod(0o444)

    app = create_app(router=router, wiki_service=svc)
    with TestClient(app) as client:
        # 200 OK unlocks legacy un-ingested note and preserves custom_meta
        resp = client.patch(
            f"/api/notes/{note_id}",
            json={
                "title": "Edited Legacy Draft",
                "tags": ["edited", "voice"],
                "final_transcript": "Updated draft body text.",
                "expected_sha256": saved["note"]["content_sha256"],
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["title"] == "Edited Legacy Draft"
        assert body["editable"] is True
        raw_after = raw_file.read_text(encoding="utf-8")
        meta_after = yaml.safe_load(raw_after.split("---\n")[1])
        assert meta_after["custom_meta"] == "keep-me"

        # 412 Conflict on stale SHA-256
        stale = client.patch(
            f"/api/notes/{note_id}",
            json={
                "title": "Stale Edit",
                "expected_sha256": saved["note"]["content_sha256"],
            },
        )
        assert stale.status_code == 412
        assert stale.json()["error_code"] == "conflict_sha256"

        # 422 Validation error on empty update payload
        empty = client.patch(f"/api/notes/{note_id}", json={})
        assert empty.status_code == 422

        # 404 Not Found
        missing = client.patch("/api/notes/does-not-exist", json={"title": "X"})
        assert missing.status_code == 404

        # Ingest -> PATCH returns 409
        await svc.ingest_note(note_id, router)
        blocked = client.patch(f"/api/notes/{note_id}", json={"title": "Blocked"})
        assert blocked.status_code == 409
        assert blocked.json()["error_code"] == "note_already_ingested"


@pytest.mark.asyncio
async def test_manual_wiki_maintenance_repairs_stale_index_and_protects_raw(
    wiki_env: tuple[PersonalWikiService, HybridModelRouter, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc, router, data_dir = wiki_env

    async def _fake_ingest_gen(*_a: object, **_kw: object) -> str:
        return "## Overview\n\nMocked offline wiki reference."

    monkeypatch.setattr(router, "generate_text", _fake_ingest_gen)
    saved = svc.save_note(
        title="Desk Lighting",
        final_script="Use a soft key light at 45 degrees.",
        language="en",
    )
    note_id = saved["note"]["id"]
    await svc.ingest_note(note_id, router)

    raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note_id}.md"
    raw_before = raw_file.read_text(encoding="utf-8")

    # Corrupt a directory index to simulate stale index drift
    ref_index = data_dir / "notes_wiki" / "wiki" / "references" / "index.md"
    ref_index.write_text("# References\n\nStale index\n", encoding="utf-8")

    report = svc.run_maintenance()
    assert report["status"] == "repaired"
    assert any("references/index.md" in r for r in report["repairs_made"])
    assert raw_file.read_text(encoding="utf-8") == raw_before

    # Verify llmwiki lint passes with 0 errors
    lw = _load_llmwiki(data_dir / "notes_wiki")
    cfg = lw["config"].Config.load(data_dir / "notes_wiki")
    errors = [i for i in lw["lint"].lint_project(cfg) if i.severity == "error"]
    assert errors == []
