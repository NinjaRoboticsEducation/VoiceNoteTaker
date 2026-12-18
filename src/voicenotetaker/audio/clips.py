"""Temporary clip file storage, ffmpeg WAV conversion, and safe audio deletion."""

from __future__ import annotations

import shutil
import subprocess
import uuid
import wave
from pathlib import Path

from .. import config


def get_draft_audio_dir(draft_id: str) -> Path:
    safe_id = "".join(ch for ch in draft_id if ch.isalnum() or ch in "-_")
    if not safe_id:
        raise ValueError("Invalid draft_id")
    return config.get_temp_audio_dir() / safe_id


def convert_to_wav_16k(src_path: Path, dest_path: Path) -> Path:
    """Converts browser WebM/Opus/MP4/WAV audio into 16 kHz mono PCM WAV via ffmpeg."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-i",
                str(src_path),
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                str(dest_path),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        if proc.returncode == 0 and dest_path.is_file() and dest_path.stat().st_size > 0:
            return dest_path

    if src_path.suffix.lower() == ".wav" and src_path.is_file():
        if src_path != dest_path:
            shutil.copy2(src_path, dest_path)
        return dest_path

    raise RuntimeError(
        "Unable to convert audio clip to 16 kHz WAV (ffmpeg missing or invalid audio payload)."
    )


def probe_audio_duration(path: Path) -> float:
    """Estimates audio duration in seconds from WAV headers or ffprobe."""
    if path.suffix.lower() == ".wav" and path.is_file():
        try:
            with wave.open(str(path), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                if rate > 0:
                    return round(frames / float(rate), 2)
        except Exception:
            pass
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin and path.is_file():
        proc = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        if proc.returncode == 0:
            try:
                return round(float(proc.stdout.strip()), 2)
            except ValueError:
                pass
    return 0.0


def save_uploaded_clip(
    draft_id: str,
    raw_bytes: bytes,
    original_filename: str,
    duration_hint: float | None = None,
) -> dict[str, object]:
    """Stores an uploaded clip under data/.tmp_audio/<draft_id>/ and normalizes to WAV."""
    if not raw_bytes:
        raise ValueError("Uploaded audio clip is empty.")
    draft_dir = get_draft_audio_dir(draft_id)
    draft_dir.mkdir(parents=True, exist_ok=True)

    clip_id = f"clip-{uuid.uuid4().hex[:8]}"
    ext = Path(original_filename or "clip.webm").suffix.lower() or ".webm"
    if ext not in {".wav", ".webm", ".ogg", ".opus", ".mp3", ".m4a", ".mp4"}:
        ext = ".webm"

    raw_path = draft_dir / f"{clip_id}{ext}"
    raw_path.write_bytes(raw_bytes)

    wav_path = draft_dir / f"{clip_id}.wav"
    if ext == ".wav":
        audio_path = raw_path
    else:
        try:
            audio_path = convert_to_wav_16k(raw_path, wav_path)
            if audio_path == wav_path and raw_path.exists():
                raw_path.unlink(missing_ok=True)
        except RuntimeError:
            # Preserve raw upload if ffmpeg is unavailable in non-WAV browser capture tests
            audio_path = raw_path

    duration = duration_hint if (duration_hint and duration_hint > 0) else probe_audio_duration(audio_path)
    return {
        "clip_id": clip_id,
        "filename": audio_path.name,
        "path": str(audio_path),
        "duration_seconds": round(float(duration or 0.0), 2),
        "size_bytes": audio_path.stat().st_size,
    }


def delete_clip_file(draft_id: str, filename: str) -> None:
    draft_dir = get_draft_audio_dir(draft_id)
    target = (draft_dir / filename).resolve()
    if draft_dir.resolve() in target.parents:
        target.unlink(missing_ok=True)


def compute_draft_audio_bytes(draft_id: str) -> int:
    draft_dir = get_draft_audio_dir(draft_id)
    if not draft_dir.is_dir():
        return 0
    return sum(p.stat().st_size for p in draft_dir.rglob("*") if p.is_file())


def delete_draft_audio(draft_id: str) -> int:
    """Permanently deletes all temporary audio files for a draft and returns freed bytes."""
    draft_dir = get_draft_audio_dir(draft_id)
    freed = compute_draft_audio_bytes(draft_id)
    if draft_dir.is_dir():
        shutil.rmtree(draft_dir)
    return freed
