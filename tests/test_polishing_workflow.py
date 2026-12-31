"""Offline tests for multi-clip management, OpenCC Chinese normalization, and ADK 2.x pause/resume."""

from __future__ import annotations

import io
import stat
import wave
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any

import pytest
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from voicenotetaker.agents.polishing_workflow import PolishingWorkflowService
from voicenotetaker.audio.chinese import normalize_chinese_script
from voicenotetaker.audio.clips import save_uploaded_clip
from voicenotetaker.models.router import HybridModelRouter
from voicenotetaker.wiki.service import PersonalWikiService


class FakeAdkLlm(BaseLlm):
    """Deterministic offline BaseLlm stub for ADK 2.x Workflow tests."""

    model: str = "fake-qwen3.5-9b-q6_k"
    canned_prefix: str = ""

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        user_text = ""
        for content in llm_request.contents or []:
            for part in content.parts or []:
                if part.text:
                    user_text += part.text + "\n"
        output = f"{self.canned_prefix}{user_text.splitlines()[-1].strip()}"
        yield LlmResponse(
            content=types.Content(
                role="model",
                parts=[types.Part(text=output)],
            )
        )


def _make_wav_bytes(duration_sec: float = 0.2, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    n_frames = int(duration_sec * sample_rate)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * n_frames)
    return buf.getvalue()


@pytest.fixture()
def workflow_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[PolishingWorkflowService, PersonalWikiService, Path]:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    router = HybridModelRouter()
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    cleanup_llm = FakeAdkLlm(canned_prefix="[CLEANED] ")
    structure_llm = FakeAdkLlm(canned_prefix="## Opening (Hook)\n[STRUCTURED] ")
    polishing = PolishingWorkflowService(
        router,
        wiki_svc,
        db_path=data_dir / "sessions.db",
        cleanup_model=cleanup_llm,
        structure_model=structure_llm,
    )
    return polishing, wiki_svc, data_dir


def test_chinese_script_normalization() -> None:
    hant = normalize_chinese_script("简体中文视频录制测试", "zh-Hant")
    assert "簡體" in hant
    assert "錄製" in hant

    hans = normalize_chinese_script("繁體中文影片錄製測試", "zh-Hans")
    assert "繁体" in hans
    assert "录制" in hans

    assert normalize_chinese_script("Hello world", "en") == "Hello world"


@pytest.mark.asyncio
async def test_multi_clip_pause_resume_and_reload_recovery(
    workflow_env: tuple[PolishingWorkflowService, PersonalWikiService, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    polishing, wiki_svc, data_dir = workflow_env

    # Mock STT transcription to echo ordered filenames
    async def fake_transcribe(audio_path: Path, language: str, router: Any, prompt_hint: str = "") -> str:
        raw = f"um clip text from {audio_path.stem} 简体繁體"
        return normalize_chinese_script(raw, language)

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", fake_transcribe)

    draft = await polishing.create_draft(speaking_language="zh-Hant", title="Camera Lighting Tips")
    draft_id = draft["draft_id"]

    c1 = save_uploaded_clip(draft_id, _make_wav_bytes(0.2), "take1.wav")
    c2 = save_uploaded_clip(draft_id, _make_wav_bytes(0.3), "take2.wav")
    await polishing.add_clip(draft_id, c1)
    draft = await polishing.add_clip(draft_id, c2)
    assert len(draft["clips"]) == 2
    assert draft["clips"][0]["duration_seconds"] == pytest.approx(0.2, abs=0.05)

    # Reorder c2 before c1
    draft = await polishing.reorder_clips(draft_id, [c2["clip_id"], c1["clip_id"]])
    assert [c["clip_id"] for c in draft["clips"]] == [c2["clip_id"], c1["clip_id"]]

    # Stage 1 Refine -> pauses at RequestInput #1
    draft = await polishing.refine(draft_id)
    assert draft["status"] == "awaiting_stage1_review"
    assert "[CLEANED]" in draft["stage1_cleaned_draft"]
    assert "簡體繁體" in draft["stage1_cleaned_draft"]
    assert c2["clip_id"] in draft["stage1_raw_transcript"].split("\n\n")[0]

    # Simulate browser reload: new PolishingWorkflowService reading same SQLite sessions.db
    reloaded_service = PolishingWorkflowService(
        polishing.router,
        wiki_svc,
        db_path=data_dir / "sessions.db",
        cleanup_model=FakeAdkLlm(canned_prefix="[CLEANED] "),
        structure_model=FakeAdkLlm(canned_prefix="## Opening (Hook)\n[STRUCTURED] "),
    )
    recovered = await reloaded_service.get_draft(draft_id)
    assert recovered["status"] == "awaiting_stage1_review"
    assert recovered["stage1_cleaned_draft"] == draft["stage1_cleaned_draft"]

    # Stage 2 Structure -> pauses at RequestInput #2
    structured = await reloaded_service.structure(
        draft_id,
        cleaned_draft="User edited cleaned draft",
        template_id="youtube_tutorial",
    )
    assert structured["status"] == "awaiting_stage2_review"
    assert "[STRUCTURED]" in structured["stage2_structured_script"]

    # Retry with Custom Outline from Stage 2
    retried = await reloaded_service.structure(
        draft_id,
        cleaned_draft="User edited cleaned draft",
        template_id="custom",
        custom_outline="1. Cold Open\n2. Gear List",
    )
    assert retried["status"] == "awaiting_stage2_review"
    assert retried["template_id"] == "custom"

    # Finalize & Save -> writes ONLY raw/notes/<id>.md (0444) and deletes temp audio
    tmp_audio_dir = data_dir / ".tmp_audio" / draft_id
    assert tmp_audio_dir.is_dir()

    result = await reloaded_service.finalize(
        draft_id,
        title="Camera Lighting Tips",
        final_script="## Cold Open\nHere is my final camera lighting script.",
        template_used="custom",
        tags=["lighting", "youtube"],
    )
    note = result["note"]
    assert note["ingestion_status"] == "not_ingested"
    assert note["locked"] is False
    assert result["deleted_audio_bytes"] > 0
    assert not tmp_audio_dir.exists()

    saved_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note['id']}.md"
    assert saved_file.is_file()
    assert stat.S_IMODE(saved_file.stat().st_mode) == 0o644


def test_spoken_first_templates_and_style_rules_and_hygiene(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    from voicenotetaker.agents.polishing_workflow import (
        SPOKEN_SCRIPT_STYLE_RULES,
        _clean_spoken_script_formatting,
        _template_speaking_style_text,
    )
    from voicenotetaker.templates_store import BUILTIN_TEMPLATES, list_templates

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))

    # All built-in templates have speaking_style and exact legacy IDs
    expected_ids = {
        "default_hook_middle_end",
        "youtube_tutorial",
        "reporting_asset_overview",
        "short_form_60s",
        "storytelling",
        "custom",
    }
    assert {t["id"] for t in BUILTIN_TEMPLATES} == expected_ids
    for tpl in list_templates():
        assert str(tpl.get("speaking_style") or "").strip()

    # Legacy override & custom template missing speaking_style degrade gracefully
    (data_dir / "templates.json").write_text(
        json.dumps(
            {
                "builtin_overrides": {
                    "youtube_tutorial": {
                        "name": "Legacy YT Override",
                        "description": "Old override without speaking_style",
                        "sections": ["Intro", "Demo", "Outro"],
                    }
                },
                "custom_templates": [
                    {
                        "id": "custom-legacy-1",
                        "name": "Legacy Custom",
                        "description": "No speaking_style field",
                        "sections": ["Opening", "Body"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    merged = {t["id"]: t for t in list_templates()}
    assert merged["youtube_tutorial"]["speaking_style"]
    assert merged["custom-legacy-1"]["speaking_style"] == ""
    assert _template_speaking_style_text("custom-legacy-1")

    # Style rules include all 4 languages and explicit anti-note-formatting rewrite examples
    for marker in (
        "English (en)",
        "Japanese (ja)",
        "Traditional Chinese (zh-Hant)",
        "Simplified Chinese (zh-Hans)",
        "VoiceNoteTaker – An AI note-taking tool",
        "VoiceNoteTaker, which is an AI note-taking tool",
        "- **Fast Setup:**",
        "fast/accurate",
        "[Cue: ...]",
        "> Hint: ...",
    ):
        assert marker in SPOKEN_SCRIPT_STYLE_RULES

    # Deterministic gentle cleanup preserves headings, cues, bold-only titles, and facts
    raw_llm_script = (
        "## Opening Hook\n"
        "[Cue: Pause and smile]\n"
        "(Lower shoulders)\n"
        "【ここでスライド切替】\n"
        "> Hint: Speak slowly for the first sentence.\n"
        "**Main Story**\n"
        "- Welcome to our **local-first** note app with __99.5%__ uptime.\n"
        "* It runs **offline** in 3 seconds.\n"
        "---\n"
        "Slide: Architecture Overview\n"
        "提示：停頓兩秒\n"
    )
    cleaned = _clean_spoken_script_formatting(raw_llm_script)
    assert "## Opening Hook" in cleaned
    assert "[Cue: Pause and smile]" in cleaned
    assert "(Lower shoulders)" in cleaned
    assert "【ここでスライド切替】" in cleaned
    assert "> Hint: Speak slowly for the first sentence." in cleaned
    assert "**Main Story**" in cleaned
    assert "Slide: Architecture Overview" in cleaned
    assert "提示：停頓兩秒" in cleaned
    assert "---" in cleaned
    assert "Welcome to our local-first note app with 99.5% uptime." in cleaned
    assert "It runs offline in 3 seconds." in cleaned
    assert "- Welcome" not in cleaned
    assert "* It runs" not in cleaned


@pytest.mark.asyncio
async def test_stage2_prompts_receive_spoken_rules_and_clean_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured_requests: list[tuple[str, str]] = []

    class RecordingStructureLlm(BaseLlm):
        model: str = "recording-llm"

        async def generate_content_async(
            self, llm_request: LlmRequest, stream: bool = False
        ) -> AsyncGenerator[LlmResponse, None]:
            sys_inst = str(getattr(llm_request.config, "system_instruction", "") or "")
            user_text = "".join(
                p.text for c in (llm_request.contents or []) for p in (c.parts or []) if p.text
            )
            captured_requests.append((sys_inst, user_text))
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            text=(
                                "## Opening Hook\n"
                                "[Cue: Smile]\n"
                                "- Today we test **VoiceNoteTaker** locally in 5 minutes.\n"
                            )
                        )
                    ],
                )
            )

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    router = HybridModelRouter()
    wiki_svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    wiki_svc.ensure_initialized()

    async def fake_transcribe(audio_path: Path, language: str, router: Any, prompt_hint: str = "") -> str:
        return "Hello world draft text for testing spoken style prompts."

    monkeypatch.setattr("voicenotetaker.agents.polishing_workflow.transcribe_audio_file", fake_transcribe)

    polishing = PolishingWorkflowService(
        router,
        wiki_svc,
        db_path=data_dir / "sessions.db",
        cleanup_model=FakeAdkLlm(canned_prefix=""),
        structure_model=RecordingStructureLlm(),
    )
    draft = await polishing.create_draft(speaking_language="en", title="Spoken Test")
    draft_id = draft["draft_id"]
    clip = save_uploaded_clip(draft_id, _make_wav_bytes(0.2), "t.wav")
    await polishing.add_clip(draft_id, clip)
    await polishing.refine(draft_id)

    # Single-pass structuring
    res_short = await polishing.structure(
        draft_id,
        cleaned_draft="Short draft for single-pass spoken presentation script.",
        template_id="youtube_tutorial",
    )
    assert "## Opening Hook" in res_short["stage2_structured_script"]
    assert "[Cue: Smile]" in res_short["stage2_structured_script"]
    assert "Today we test VoiceNoteTaker locally in 5 minutes." in res_short["stage2_structured_script"]
    assert "**VoiceNoteTaker**" not in res_short["stage2_structured_script"]
    assert "- Today we test" not in res_short["stage2_structured_script"]
    assert captured_requests
    sys_inst, user_text = captured_requests[0]
    assert "SPOKEN PRESENTATION STYLE RULES" in sys_inst
    assert "SPOKEN PRESENTATION STYLE RULES" in user_text
    assert "Delivery Style:" in user_text
    assert "Friendly creator teaching" in user_text

    # Long draft -> Map-Reduce path: verify reduce prompt also gets SPOKEN rules & delivery style
    captured_requests.clear()
    long_draft = " ".join(["This is a detailed spoken sentence about local AI workflows."] * 90)
    await polishing.structure(
        draft_id,
        cleaned_draft=long_draft,
        template_id="reporting_asset_overview",
    )
    assert len(captured_requests) >= 2
    reduce_sys, reduce_user = captured_requests[-1]
    assert "SPOKEN PRESENTATION STYLE RULES" in reduce_sys
    assert "SPOKEN PRESENTATION STYLE RULES" in reduce_user
    assert "plain-English spoken briefing" in reduce_user
    assert "Convert ALL bulleted or fragmented notes" in reduce_user
