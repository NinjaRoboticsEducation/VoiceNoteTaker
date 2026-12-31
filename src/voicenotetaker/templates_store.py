"""Persistent reusable script template store (built-in overrides + custom templates)."""

from __future__ import annotations

import json
import os
import re
import uuid
from pathlib import Path
from typing import Any

from . import config

BUILTIN_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "default_hook_middle_end",
        "name": "Default (Hook -> Middle -> Ending)",
        "description": "Balanced spoken presentation script with a warm opening hook, clear main points, and a memorable closing takeaway.",
        "sections": [
            "Opening Hook",
            "Main Story & Key Points",
            "Closing Takeaway",
        ],
        "speaking_style": "Warm, clear, direct-to-audience talk with smooth spoken transitions between ideas.",
    },
    {
        "id": "youtube_tutorial",
        "name": "YouTube Tutorial",
        "description": "Friendly spoken walkthrough guiding viewers from setup through practical tips and a clear next step.",
        "sections": [
            "Opening Hook & Why It Matters",
            "Quick Setup Overview",
            "Walkthrough",
            "Practical Tips & Pitfalls to Avoid",
            "Wrap-Up & Next Step",
        ],
        "speaking_style": "Friendly creator teaching a viewer step-by-step in conversational sentences ('First, let's...', 'Watch out for...').",
    },
    {
        "id": "reporting_asset_overview",
        "name": "Reporting / Asset Overview",
        "description": "Plain-English spoken briefing that narrates results, numbers, and next steps naturally instead of reading slide bullets.",
        "sections": [
            "Bottom Line Up Front",
            "Key Wins & Numbers",
            "Closer Look at the Details",
            "What Comes Next",
        ],
        "speaking_style": "Confident, plain-English spoken briefing — narrating numbers and takeaways naturally instead of reading slide bullets.",
    },
    {
        "id": "short_form_60s",
        "name": "Short-Form Video (60s)",
        "description": "Tight, punchy spoken script built to deliver smoothly in under 60 seconds.",
        "sections": [
            "Opening Hook",
            "Core Insight",
            "Punchline & Call to Action",
        ],
        "speaking_style": "Tight, punchy, high-energy spoken sentences built to be delivered smoothly in under 60 seconds.",
    },
    {
        "id": "storytelling",
        "name": "Storytelling",
        "description": "Natural spoken story arc with vivid pacing, a clear turning point, and an authentic reflection.",
        "sections": [
            "Setting the Scene",
            "The Challenge",
            "The Turning Point",
            "What I Learned",
        ],
        "speaking_style": "Natural narrative cadence with clear pacing, vivid spoken imagery, and an authentic closing reflection.",
    },
    {
        "id": "custom",
        "name": "Custom Outline",
        "description": "Provide your own presentation sections or outline structure.",
        "sections": [],
        "speaking_style": "Natural, conversational spoken presentation script written to be read aloud smoothly to an audience.",
    },
]

_BUILTIN_IDS: frozenset[str] = frozenset(t["id"] for t in BUILTIN_TEMPLATES)


def get_templates_path() -> Path:
    return config.get_data_dir() / "templates.json"


def _slugify(value: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", value.strip().lower()).strip("-")
    return slug[:32] or "template"


def _clean_sections(raw_sections: list[str] | None) -> list[str]:
    if not isinstance(raw_sections, list):
        return []
    return [str(s).strip() for s in raw_sections if str(s).strip()]


def _load_store() -> dict[str, Any]:
    path = get_templates_path()
    default_store: dict[str, Any] = {
        "builtin_overrides": {},
        "custom_templates": [],
    }
    if not path.is_file():
        return default_store
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default_store
    if not isinstance(loaded, dict):
        return default_store
    overrides = loaded.get("builtin_overrides")
    customs = loaded.get("custom_templates")
    return {
        "builtin_overrides": overrides if isinstance(overrides, dict) else {},
        "custom_templates": customs if isinstance(customs, list) else [],
    }


def _save_store(store: dict[str, Any]) -> None:
    path = get_templates_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(store, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp_path, path)


def _format_builtin(base: dict[str, Any], override: dict[str, Any] | None) -> dict[str, Any]:
    base_style = str(base.get("speaking_style") or "").strip()
    if isinstance(override, dict):
        return {
            "id": str(base["id"]),
            "name": str(override.get("name") or base["name"]).strip(),
            "description": str(
                override["description"] if "description" in override and override["description"] is not None else base["description"]
            ).strip(),
            "sections": _clean_sections(override.get("sections")) if "sections" in override else list(base["sections"]),
            "speaking_style": str(override.get("speaking_style") or base_style).strip(),
            "is_builtin": True,
            "is_customized": True,
        }
    return {
        "id": str(base["id"]),
        "name": str(base["name"]),
        "description": str(base["description"]),
        "sections": list(base["sections"]),
        "speaking_style": base_style,
        "is_builtin": True,
        "is_customized": False,
    }


def _format_custom(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(entry["id"]),
        "name": str(entry.get("name") or "Custom Template").strip(),
        "description": str(entry.get("description") or "").strip(),
        "sections": _clean_sections(entry.get("sections")),
        "speaking_style": str(entry.get("speaking_style") or "").strip(),
        "is_builtin": False,
        "is_customized": False,
    }


def list_templates() -> list[dict[str, Any]]:
    """Returns built-in templates (with user overrides overlaid) followed by custom templates."""
    store = _load_store()
    overrides = store["builtin_overrides"]
    result: list[dict[str, Any]] = [
        _format_builtin(base, overrides.get(base["id"])) for base in BUILTIN_TEMPLATES
    ]
    for entry in store["custom_templates"]:
        if isinstance(entry, dict) and entry.get("id") and entry["id"] not in _BUILTIN_IDS:
            result.append(_format_custom(entry))
    return result


def get_template(template_id: str) -> dict[str, Any] | None:
    """Returns a single merged template by ID, or None if not found."""
    target_id = (template_id or "").strip()
    if not target_id:
        return None
    for tpl in list_templates():
        if tpl["id"] == target_id:
            return tpl
    return None


def create_template(name: str, description: str, sections: list[str]) -> dict[str, Any]:
    """Creates and persists a new custom reusable script template."""
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("Template name cannot be empty.")
    clean_desc = (description or "").strip()
    clean_secs = _clean_sections(sections)
    if not clean_secs:
        raise ValueError("Template must include at least one section.")

    store = _load_store()
    existing_ids = _BUILTIN_IDS | {
        str(e.get("id")) for e in store["custom_templates"] if isinstance(e, dict)
    }
    tpl_id = f"custom-{_slugify(clean_name)}-{uuid.uuid4().hex[:6]}"
    while tpl_id in existing_ids:
        tpl_id = f"custom-{_slugify(clean_name)}-{uuid.uuid4().hex[:6]}"

    entry = {
        "id": tpl_id,
        "name": clean_name,
        "description": clean_desc,
        "sections": clean_secs,
    }
    store["custom_templates"].append(entry)
    _save_store(store)
    return _format_custom(entry)


def update_template(
    template_id: str,
    *,
    name: str,
    description: str,
    sections: list[str],
) -> dict[str, Any]:
    """Updates a built-in template (stored as an override) or an existing custom template."""
    target_id = (template_id or "").strip()
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("Template name cannot be empty.")
    clean_desc = (description or "").strip()
    clean_secs = _clean_sections(sections)
    if target_id != "custom" and not clean_secs:
        raise ValueError("Template must include at least one section.")

    store = _load_store()
    if target_id in _BUILTIN_IDS:
        override = {
            "name": clean_name,
            "description": clean_desc,
            "sections": clean_secs,
        }
        store["builtin_overrides"][target_id] = override
        _save_store(store)
        base = next(t for t in BUILTIN_TEMPLATES if t["id"] == target_id)
        return _format_builtin(base, override)

    for entry in store["custom_templates"]:
        if isinstance(entry, dict) and entry.get("id") == target_id:
            entry["name"] = clean_name
            entry["description"] = clean_desc
            entry["sections"] = clean_secs
            _save_store(store)
            return _format_custom(entry)

    raise FileNotFoundError(f"Template '{template_id}' not found.")


def delete_template(template_id: str) -> dict[str, Any]:
    """Deletes a custom template or resets an overridden built-in template back to defaults."""
    target_id = (template_id or "").strip()
    store = _load_store()
    if target_id in _BUILTIN_IDS:
        store["builtin_overrides"].pop(target_id, None)
        _save_store(store)
        return {
            "deleted": True,
            "reset_builtin": True,
            "templates": list_templates(),
        }

    kept = [
        entry
        for entry in store["custom_templates"]
        if not (isinstance(entry, dict) and entry.get("id") == target_id)
    ]
    if len(kept) == len(store["custom_templates"]):
        raise FileNotFoundError(f"Template '{template_id}' not found.")
    store["custom_templates"] = kept
    _save_store(store)
    return {
        "deleted": True,
        "reset_builtin": False,
        "templates": list_templates(),
    }
