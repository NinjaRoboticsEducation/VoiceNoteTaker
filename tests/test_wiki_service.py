"""Offline tests for Personal Notes Wiki save-to-raw-only, manual ingest, and maintenance."""

from __future__ import annotations

import stat
from pathlib import Path

import pytest

from voicenotetaker.audio.clips import save_uploaded_clip
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.wiki.service import PersonalWikiService, _load_llmwiki


@pytest.fixture()
def wiki_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[PersonalWikiService, HybridModelRouter, Path]:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    svc.ensure_initialized()
    return svc, HybridModelRouter(llama_url="http://127.0.0.1:1/v1", whisper_url="http://127.0.0.1:1"), data_dir


@pytest.mark.asyncio
async def test_save_note_raw_only_immutability_and_audio_preservation_on_failure(
    wiki_env: tuple[PersonalWikiService, HybridModelRouter, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc, router, data_dir = wiki_env

    clip = save_uploaded_clip("draft-abc", b"RIFF0000WAVEfmt ", "take1.wav", duration_hint=1.5)
    clip_path = Path(str(clip["path"]))
    assert clip_path.is_file()

    # Simulate failure mid-save -> temp audio MUST NOT be deleted
    monkeypatch.setattr(Path, "write_text", lambda *_args, **_kwargs: (_ for _ in ()).throw(OSError("disk full")))
    # Actually save_note uses Path.open(); patch os.replace to fail mid-way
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
    assert note["locked"] is True
    assert res["deleted_audio_bytes"] > 0
    assert not clip_path.exists()

    raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note['id']}.md"
    assert raw_file.is_file()
    assert stat.S_IMODE(raw_file.stat().st_mode) == 0o444
    # Zero automatic wiki/references/ writes on save
    assert not (data_dir / "notes_wiki" / "wiki" / "references" / f"{note['id']}.md").exists()

    # Manual Ingest into Wiki transitions status not_ingested -> ingested
    ingest_res = await svc.ingest_note(note["id"], router)
    assert ingest_res["note"]["ingestion_status"] == "ingested"
    assert ingest_res["already_ingested"] is False
    ref_file = data_dir / "notes_wiki" / "wiki" / "references" / f"{note['id']}.md"
    assert ref_file.is_file()

    # Duplicate manual ingest call is idempotent
    ingest_again = await svc.ingest_note(note["id"], router)
    assert ingest_again["already_ingested"] is True


@pytest.mark.asyncio
async def test_manual_wiki_maintenance_repairs_stale_index_and_protects_raw(
    wiki_env: tuple[PersonalWikiService, HybridModelRouter, Path],
) -> None:
    svc, router, data_dir = wiki_env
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
