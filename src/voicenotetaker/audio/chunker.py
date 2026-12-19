"""Silence-aware audio chunking and Cloud STT compression helpers."""

from __future__ import annotations

import logging
import mimetypes
import re
import shutil
import subprocess
import tempfile
import wave
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from .clips import probe_audio_duration

logger = logging.getLogger("voicenotetaker.audio.chunker")

MAX_CHUNK_SECONDS = 180.0
SILENCE_NOISE_DB = "-30dB"
SILENCE_MIN_DURATION = 0.6

_SILENCE_START_RE = re.compile(r"silence_start:\s*([0-9]+(?:\.[0-9]+)?)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*([0-9]+(?:\.[0-9]+)?)")


@dataclass(frozen=True)
class AudioChunk:
    """Represents one audio chunk prepared for transcription."""

    path: Path
    index: int
    start_seconds: float
    end_seconds: float
    is_temp: bool = False
    temp_dir: Path | None = None


def _detect_silence_midpoints(audio_path: Path, ffmpeg_bin: str) -> list[float]:
    """Runs ffmpeg silencedetect and returns sorted candidate midpoint timestamps."""
    try:
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-hide_banner",
                "-nostats",
                "-i",
                str(audio_path),
                "-af",
                f"silencedetect=noise={SILENCE_NOISE_DB}:d={SILENCE_MIN_DURATION}",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.debug("Silence detection failed for %s: %s", audio_path.name, exc)
        return []

    output = (proc.stderr or "") + "\n" + (proc.stdout or "")
    midpoints: list[float] = []
    pending_start: float | None = None
    for line in output.splitlines():
        start_match = _SILENCE_START_RE.search(line)
        if start_match:
            try:
                pending_start = float(start_match.group(1))
            except ValueError:
                pending_start = None
            continue
        end_match = _SILENCE_END_RE.search(line)
        if end_match:
            try:
                end_ts = float(end_match.group(1))
                mid = (pending_start + end_ts) / 2.0 if pending_start is not None else end_ts
                midpoints.append(mid)
            except ValueError:
                pass
            pending_start = None
    return sorted(ts for ts in midpoints if ts > 0.0)


def _plan_chunk_boundaries(
    duration_seconds: float,
    silence_midpoints: list[float],
    max_chunk_seconds: float,
) -> list[tuple[float, float]]:
    """Computes (start, end) ranges each <= max_chunk_seconds, preferring silence cuts."""
    if duration_seconds <= max_chunk_seconds:
        return [(0.0, duration_seconds)]

    boundaries: list[tuple[float, float]] = []
    cursor = 0.0
    min_window_ratio = 0.4
    while cursor < duration_seconds - 0.05:
        remaining = duration_seconds - cursor
        if remaining <= max_chunk_seconds:
            boundaries.append((round(cursor, 3), round(duration_seconds, 3)))
            break
        target_max = cursor + max_chunk_seconds
        min_preferred = cursor + max_chunk_seconds * min_window_ratio
        candidates = [ts for ts in silence_midpoints if min_preferred <= ts <= target_max]
        cut = max(candidates) if candidates else target_max
        boundaries.append((round(cursor, 3), round(cut, 3)))
        cursor = cut
    return boundaries


def _split_wav_stdlib(
    audio_path: Path,
    boundaries: list[tuple[float, float]],
    target_dir: Path,
) -> list[AudioChunk]:
    """Splits a PCM WAV file using stdlib wave without requiring ffmpeg."""
    chunks: list[AudioChunk] = []
    with wave.open(str(audio_path), "rb") as src:
        params = src.getparams()
        sample_rate = params.framerate
        total_frames = params.nframes
        if sample_rate <= 0 or total_frames <= 0:
            return [AudioChunk(path=audio_path, index=0, start_seconds=0.0, end_seconds=0.0)]

        for idx, (start_s, end_s) in enumerate(boundaries):
            start_frame = max(0, min(total_frames, int(start_s * sample_rate)))
            end_frame = max(start_frame, min(total_frames, int(end_s * sample_rate)))
            if end_frame <= start_frame:
                continue
            out_path = target_dir / f"{audio_path.stem}_chunk_{idx:03d}.wav"
            src.setpos(start_frame)
            frames = src.readframes(end_frame - start_frame)
            with wave.open(str(out_path), "wb") as dst:
                dst.setnchannels(params.nchannels)
                dst.setsampwidth(params.sampwidth)
                dst.setframerate(sample_rate)
                dst.writeframes(frames)
            chunks.append(
                AudioChunk(
                    path=out_path,
                    index=idx,
                    start_seconds=round(start_frame / float(sample_rate), 3),
                    end_seconds=round(end_frame / float(sample_rate), 3),
                    is_temp=True,
                    temp_dir=target_dir,
                )
            )
    return chunks


def _split_with_ffmpeg(
    audio_path: Path,
    boundaries: list[tuple[float, float]],
    target_dir: Path,
    ffmpeg_bin: str,
) -> list[AudioChunk]:
    """Splits any audio file into <=180s 16kHz mono PCM WAV chunks via ffmpeg."""
    chunks: list[AudioChunk] = []
    for idx, (start_s, end_s) in enumerate(boundaries):
        out_path = target_dir / f"{audio_path.stem}_chunk_{idx:03d}.wav"
        dur_s = max(0.1, round(end_s - start_s, 3))
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{start_s:.3f}",
                "-t",
                f"{dur_s:.3f}",
                "-i",
                str(audio_path),
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                str(out_path),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        if proc.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
            raise RuntimeError(f"ffmpeg chunk export failed on segment {idx}: {proc.stderr.strip()}")
        chunks.append(
            AudioChunk(
                path=out_path,
                index=idx,
                start_seconds=start_s,
                end_seconds=end_s,
                is_temp=True,
                temp_dir=target_dir,
            )
        )
    return chunks


def split_audio_into_chunks(
    audio_path: Path,
    *,
    max_chunk_seconds: float = MAX_CHUNK_SECONDS,
    output_dir: Path | None = None,
) -> list[AudioChunk]:
    """Splits audio files longer than max_chunk_seconds into <=max_chunk_seconds WAV chunks.

    Prefers natural silence boundaries via ffmpeg silencedetect; falls back cleanly to
    fixed boundaries (and stdlib wave splitting for PCM WAV) when silence detection or
    ffmpeg is unavailable.
    """
    if not audio_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {audio_path}")

    limit = max(10.0, float(max_chunk_seconds))
    duration = probe_audio_duration(audio_path)
    if duration <= 0.0 or duration <= limit:
        return [
            AudioChunk(
                path=audio_path,
                index=0,
                start_seconds=0.0,
                end_seconds=round(duration, 3),
                is_temp=False,
            )
        ]

    created_temp_dir: Path | None = None
    target_dir = output_dir
    if target_dir is None:
        created_temp_dir = Path(tempfile.mkdtemp(prefix="vnt_chunks_"))
        target_dir = created_temp_dir
    else:
        target_dir.mkdir(parents=True, exist_ok=True)

    ffmpeg_bin = shutil.which("ffmpeg")
    silences = _detect_silence_midpoints(audio_path, ffmpeg_bin) if ffmpeg_bin else []
    boundaries = _plan_chunk_boundaries(duration, silences, limit)

    try:
        if ffmpeg_bin:
            chunks = _split_with_ffmpeg(audio_path, boundaries, target_dir, ffmpeg_bin)
            if chunks:
                return chunks
    except Exception as exc:
        logger.warning("ffmpeg chunking failed for %s (%s); trying fallback.", audio_path.name, exc)

    if audio_path.suffix.lower() == ".wav":
        try:
            chunks = _split_wav_stdlib(audio_path, boundaries, target_dir)
            if chunks:
                return chunks
        except Exception as exc:
            logger.warning("stdlib WAV chunking failed for %s: %s", audio_path.name, exc)

    if created_temp_dir is not None:
        shutil.rmtree(created_temp_dir, ignore_errors=True)
    return [
        AudioChunk(
            path=audio_path,
            index=0,
            start_seconds=0.0,
            end_seconds=round(duration, 3),
            is_temp=False,
        )
    ]


def compress_audio_for_cloud(
    audio_path: Path,
    *,
    bitrate: str = "40k",
) -> tuple[Path, str, bool]:
    """Compresses an audio chunk to mono 32-48 kbps Opus/MP3 for Cloud STT uploads.

    Returns (upload_path, mime_type, is_temp). Falls back to the raw file if ffmpeg
    is unavailable or encoding fails.
    """
    raw_mime = mimetypes.guess_type(audio_path.name)[0] or "audio/wav"
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin or not audio_path.is_file():
        return audio_path, raw_mime, False

    raw_size = audio_path.stat().st_size
    if audio_path.suffix.lower() in {".ogg", ".opus", ".mp3"} and raw_size <= 2 * 1024 * 1024:
        return audio_path, raw_mime, False

    codecs = (
        ("ogg", "libopus", "audio/ogg"),
        ("mp3", "libmp3lame", "audio/mpeg"),
    )
    for ext, codec, mime in codecs:
        fd, tmp_name = tempfile.mkstemp(prefix="vnt_cloud_", suffix=f".{ext}")
        tmp_path = Path(tmp_name)
        try:
            # Close raw fd before ffmpeg writes to the path.
            import os

            os.close(fd)
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(audio_path),
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    "-c:a",
                    codec,
                    "-b:a",
                    bitrate,
                    str(tmp_path),
                ],
                capture_output=True,
                text=True,
                check=False,
                timeout=60,
            )
            if proc.returncode == 0 and tmp_path.is_file():
                out_size = tmp_path.stat().st_size
                if 0 < out_size < raw_size:
                    return tmp_path, mime, True
            tmp_path.unlink(missing_ok=True)
        except (OSError, subprocess.SubprocessError):
            tmp_path.unlink(missing_ok=True)

    return audio_path, raw_mime, False


def cleanup_chunks(chunks: Iterable[AudioChunk]) -> None:
    """Deletes temporary chunk files and their created temp directories."""
    temp_dirs: set[Path] = set()
    for chunk in chunks:
        if chunk.is_temp:
            chunk.path.unlink(missing_ok=True)
            if chunk.temp_dir is not None:
                temp_dirs.add(chunk.temp_dir)
    for d in temp_dirs:
        if d.is_dir() and d.name.startswith("vnt_chunks_"):
            shutil.rmtree(d, ignore_errors=True)
