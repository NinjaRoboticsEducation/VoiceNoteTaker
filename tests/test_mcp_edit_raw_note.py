"""Security & functional tests for MCP voicenotetaker_edit_raw_note tool."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
import yaml

from voicenotetaker import mcp_server
from voicenotetaker.wiki.service import PersonalWikiService
from voicenotetaker.wiki.summaries import load_note_summary, save_note_summary


@pytest.fixture()
def mcp_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[PersonalWikiService, Path]:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("VOICENOTE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("VOICENOTE_WIKI_DIR", str(data_dir / "notes_wiki"))
    monkeypatch.setenv("VOICENOTE_MCP_ALLOW_EDIT", "1")
    svc = PersonalWikiService(wiki_dir=data_dir / "notes_wiki")
    svc.ensure_initialized()
    return svc, data_dir


def _rpc_call(name: str, arguments: dict[str, object]) -> dict[str, object]:
    resp = mcp_server.handle_message(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
    )
    assert resp is not None
    assert "result" in resp
    return resp["result"]  # type: ignore[no-any-return]


def test_mcp_edit_raw_note_positive_dry_run_yaml_safety_and_audit(
    mcp_env: tuple[PersonalWikiService, Path],
) -> None:
    svc, data_dir = mcp_env
    saved = svc.save_note(
        title="Original Draft",
        final_script="First line of script.",
        language="ja",
        tags=["draft", "ja"],
    )
    note_id = saved["note"]["id"]
    old_sha = saved["note"]["content_sha256"]
    raw_file = data_dir / "notes_wiki" / "raw" / "notes" / f"{note_id}.md"

    # Inject unknown frontmatter field to ensure preservation
    text = raw_file.read_text(encoding="utf-8").replace(
        "template_used:", "custom_key: keep-this\ntemplate_used:"
    )
    raw_file.write_text(text, encoding="utf-8")

    save_note_summary(
        {
            "note_id": note_id,
            "content_sha256": old_sha,
            "tldr": "old",
            "key_topics": ["ja"],
            "summary_markdown": "old",
            "model_used": "local",
            "provider": "local",
            "fallback_used": False,
            "generated_at": "2026-12-30T00:00:00Z",
        }
    )

    # voicenotetaker_get_note exposes editable and content_sha256
    got = _rpc_call("voicenotetaker_get_note", {"note_id": note_id})
    assert got["isError"] is False
    sc_got = got["structuredContent"]
    assert sc_got["editable"] is True
    assert sc_got["content_sha256"] == old_sha

    # (a) dry_run previews diff without modifying disk
    dry = _rpc_call(
        "voicenotetaker_edit_raw_note",
        {
            "note_id": note_id,
            "title": "Preview: 新しい「タイトル」 #test",
            "content": "Updated secret-free body text.",
            "dry_run": True,
        },
    )
    assert dry["isError"] is False
    dry_sc = dry["structuredContent"]
    assert dry_sc["dry_run"] is True
    assert "unified_diff" in dry_sc and "-First line" in dry_sc["unified_diff"]
    assert "First line of script." in raw_file.read_text(encoding="utf-8")

    # (b) Positive edit with matching expected_sha256 + special chars YAML + CJK
    edited = _rpc_call(
        "voicenotetaker_edit_raw_note",
        {
            "note_id": note_id,
            "title": "Updated: 日本語「タイトル」 #mcp",
            "tags": ["ja", "MCP:1", "ja"],
            "content": "新しい本文: テスト完了。",
            "expected_sha256": old_sha,
        },
    )
    assert edited["isError"] is False
    ed_sc = edited["structuredContent"]
    assert ed_sc["dry_run"] is False
    assert ed_sc["summary_invalidated"] is True
    assert load_note_summary(note_id) is None

    # YAML parses cleanly with yaml.safe_load and preserves custom_key
    raw_after = raw_file.read_text(encoding="utf-8")
    parsed_meta = yaml.safe_load(raw_after.split("---\n")[1])
    assert parsed_meta["title"] == "Updated: 日本語「タイトル」 #mcp"
    assert parsed_meta["tags"] == ["ja", "MCP:1"]
    assert parsed_meta["custom_key"] == "keep-this"
    assert "updated_at" in parsed_meta

    # Redacted bounded audit log written WITHOUT note body content
    audit_path = data_dir / "mcp_edit_audit.jsonl"
    assert audit_path.is_file()
    audit_lines = [json.loads(ln) for ln in audit_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    assert len(audit_lines) == 2
    audit_text = audit_path.read_text(encoding="utf-8")
    assert "新しい本文" not in audit_text
    assert audit_lines[-1]["changed_fields"] == ["title", "tags", "content"]


def test_mcp_edit_raw_note_security_and_negative_gates(
    mcp_env: tuple[PersonalWikiService, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc, data_dir = mcp_env
    saved = svc.save_note(title="Guard Note", final_script="Initial body.", language="en")
    note_id = saved["note"]["id"]
    old_sha = saved["note"]["content_sha256"]

    # (c) Stale expected_sha256 -> CONFLICT_SHA256
    stale = _rpc_call(
        "voicenotetaker_edit_raw_note",
        {"note_id": note_id, "title": "Oops", "expected_sha256": "0" * 64},
    )
    assert stale["isError"] is True
    assert stale["structuredContent"]["error_code"] == "CONFLICT_SHA256"

    # (d) Reference file alone triggers NOTE_ALREADY_INGESTED even without catalog record
    ref_file = data_dir / "notes_wiki" / "wiki" / "references" / f"{note_id}.md"
    ref_file.parent.mkdir(parents=True, exist_ok=True)
    ref_file.write_text("# Ref\n", encoding="utf-8")
    blocked = _rpc_call("voicenotetaker_edit_raw_note", {"note_id": note_id, "title": "Blocked"})
    assert blocked["isError"] is True
    assert blocked["structuredContent"]["error_code"] == "NOTE_ALREADY_INGESTED"
    ref_file.unlink()

    # (e) Path traversal rejected
    trav = _rpc_call("voicenotetaker_edit_raw_note", {"note_id": "../secret", "title": "Hack"})
    assert trav["isError"] is True

    # Symlink rejected
    outside = data_dir / "outside.md"
    outside.write_text("# Outside\n", encoding="utf-8")
    sym = data_dir / "notes_wiki" / "raw" / "notes" / "symlink-note.md"
    os.symlink(outside, sym)
    sym_res = _rpc_call("voicenotetaker_edit_raw_note", {"note_id": "symlink-note", "title": "Hack"})
    assert sym_res["isError"] is True
    assert sym_res["structuredContent"]["error_code"] == "SYMLINK_REJECTED"

    # (f) Kill switch VOICENOTE_MCP_ALLOW_EDIT=0 hides & disables edit tool
    monkeypatch.setenv("VOICENOTE_MCP_ALLOW_EDIT", "0")
    tools_resp = mcp_server.handle_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert tools_resp is not None
    tool_names = [t["name"] for t in tools_resp["result"]["tools"]]
    assert "voicenotetaker_edit_raw_note" not in tool_names

    disabled = _rpc_call(
        "voicenotetaker_edit_raw_note",
        {"note_id": note_id, "title": "No", "expected_sha256": old_sha},
    )
    assert disabled["isError"] is True
    assert disabled["structuredContent"]["error_code"] == "EDIT_TOOL_DISABLED"
