"""Background model download, SHA-256 verification, and safe archive extraction manager."""

from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import tarfile
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from pathlib import Path, PurePosixPath
from typing import Any

import httpx

from .. import config
from .router import HybridModelRouter
from .server_manager import LocalServerManager

ServerStarter = Callable[[str, Path], Awaitable[dict[str, Any]]]


@dataclass
class DownloadJobStatus:
    job_id: str
    status: str  # "queued" | "running" | "completed" | "failed"
    stage: str = "queued"  # "queued" | "downloading" | "starting_servers" | "completed" | "failed"
    current_file: str | None = None
    selected_model_id: str | None = None
    progress_pct: float = 0.0
    bytes_downloaded: int = 0
    bytes_total: int = 0
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def safe_extract_tar_bz2(
    archive_path: Path,
    dest_dir: Path,
    required_files: tuple[str, ...] = (),
) -> list[Path]:
    """Safely extracts a .tar.bz2 archive into dest_dir atomically.

    Rejects absolute paths, parent traversal (..), symlinks, hardlinks, and special files.
    When ``required_files`` is provided, only those basenames are placed flat into ``dest_dir``
    after verifying every required file is present and non-empty.
    """
    parent = dest_dir.parent
    parent.mkdir(parents=True, exist_ok=True)
    staging_root = parent / f".staging_{dest_dir.name}_{uuid.uuid4().hex[:8]}"
    staging_final = parent / f".final_{dest_dir.name}_{uuid.uuid4().hex[:8]}"
    backup_dir: Path | None = None
    staging_root.mkdir(parents=True, exist_ok=True)
    staging_final.mkdir(parents=True, exist_ok=True)

    try:
        staging_resolved = staging_root.resolve()
        extracted_candidates: dict[str, Path] = {}
        extracted_all: list[Path] = []
        required_set = set(required_files)

        with tarfile.open(archive_path, mode="r:bz2") as tf:
            members = tf.getmembers()
            # Validate all archive members before extracting anything.
            for member in members:
                raw_name = member.name
                if not raw_name:
                    raise ValueError("Archive contains an empty member path.")
                if member.issym() or member.islnk():
                    raise ValueError(f"Refusing to extract link member from archive: {raw_name}")
                if not (member.isfile() or member.isdir()):
                    raise ValueError(f"Refusing to extract unsupported special member: {raw_name}")
                if raw_name.startswith("/") or raw_name.startswith("\\") or Path(raw_name).is_absolute():
                    raise ValueError(f"Refusing to extract absolute path from archive: {raw_name}")
                posix_parts = PurePosixPath(raw_name.replace("\\", "/")).parts
                if ".." in posix_parts:
                    raise ValueError(f"Refusing to extract path traversal member: {raw_name}")
                if any(part.endswith(":") for part in posix_parts):
                    raise ValueError(f"Refusing to extract drive-qualified path: {raw_name}")

                rel_clean = Path(*[p for p in posix_parts if p and p != "."])
                target_path = (staging_root / rel_clean).resolve()
                if target_path != staging_resolved and staging_resolved not in target_path.parents:
                    raise ValueError(f"Archive member escapes staging directory: {raw_name}")

            for member in members:
                if not member.isfile():
                    continue
                posix_parts = PurePosixPath(member.name.replace("\\", "/")).parts
                rel_clean = Path(*[p for p in posix_parts if p and p != "."])
                base_name = rel_clean.name

                if required_set and base_name not in required_set:
                    continue

                target = (staging_final / base_name) if required_set else (staging_final / rel_clean)
                target.parent.mkdir(parents=True, exist_ok=True)
                src = tf.extractfile(member)
                if src is None:
                    raise ValueError(f"Failed to read archive member: {member.name}")
                with src, target.open("wb") as out:
                    shutil.copyfileobj(src, out)
                if required_set:
                    extracted_candidates[base_name] = target
                extracted_all.append(target)

        if required_files:
            missing = [
                fname
                for fname in required_files
                if fname not in extracted_candidates
                or not extracted_candidates[fname].is_file()
                or extracted_candidates[fname].stat().st_size == 0
            ]
            if missing:
                raise ValueError(
                    f"Archive missing required non-empty file(s): {', '.join(missing)}"
                )
        elif not extracted_all:
            raise ValueError("Archive contained no extractable files.")

        # Atomically swap staging_final into dest_dir.
        if dest_dir.exists():
            backup_dir = parent / f".backup_{dest_dir.name}_{uuid.uuid4().hex[:8]}"
            os.replace(dest_dir, backup_dir)
        os.replace(staging_final, dest_dir)
        if backup_dir is not None:
            shutil.rmtree(backup_dir, ignore_errors=True)
            backup_dir = None

        final_names = list(required_files) if required_files else [
            str(p.relative_to(staging_final)) for p in extracted_all
        ]
        return [dest_dir / name for name in final_names]
    except Exception:
        if backup_dir is not None and backup_dir.exists() and not dest_dir.exists():
            try:
                os.replace(backup_dir, dest_dir)
            except OSError:
                pass
        raise
    finally:
        shutil.rmtree(staging_root, ignore_errors=True)
        shutil.rmtree(staging_final, ignore_errors=True)


class ModelDownloadManager:
    """Manages async local GGUF, Whisper, and SenseVoice model downloads with SHA-256 checks."""

    def __init__(
        self,
        *,
        router: HybridModelRouter | None = None,
        server_manager: LocalServerManager | None = None,
        server_starter: ServerStarter | None = None,
    ) -> None:
        self._jobs: dict[str, DownloadJobStatus] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._router = router
        self._server_manager = server_manager or LocalServerManager()
        self._server_starter = server_starter

    def get_job(self, job_id: str) -> DownloadJobStatus | None:
        return self._jobs.get(job_id)

    def start_download(
        self,
        model_ids: list[str],
        *,
        include_whisper_tiny: bool = True,
        include_sensevoice: bool = True,
        reuse_echolearning: bool = False,
    ) -> DownloadJobStatus:
        use_shared = False
        if reuse_echolearning:
            echo_dir = config.get_echolearning_models_dir()
            if echo_dir is not None and echo_dir.is_dir():
                use_shared = True
        config.save_settings({"use_shared_echolearning_models": use_shared})

        llm_ids = {m.id for m in config.LOCAL_LLM_CATALOG}
        primary_llm_id = next((mid for mid in model_ids if mid in llm_ids), config.DEFAULT_LOCAL_LLM_ID)

        job_id = uuid.uuid4().hex[:12]
        status = DownloadJobStatus(
            job_id=job_id,
            status="queued",
            stage="queued",
            selected_model_id=primary_llm_id,
        )
        self._jobs[job_id] = status
        task = asyncio.create_task(
            self._run_download(
                job_id,
                model_ids,
                primary_llm_id=primary_llm_id,
                include_whisper_tiny=include_whisper_tiny,
                include_sensevoice=include_sensevoice,
                reuse_echolearning=use_shared,
            )
        )
        self._tasks[job_id] = task
        return status

    async def _download_to_part(
        self,
        client: httpx.AsyncClient,
        *,
        url: str,
        part: Path,
        job: DownloadJobStatus,
        file_index: int,
        total_files: int,
    ) -> str:
        existing_bytes = part.stat().st_size if part.is_file() else 0
        headers = {"Range": f"bytes={existing_bytes}-"} if existing_bytes > 0 else {}
        hasher = hashlib.sha256()
        if existing_bytes > 0:
            with part.open("rb") as fh:
                while chunk := fh.read(1024 * 1024):
                    hasher.update(chunk)

        async with client.stream("GET", url, headers=headers) as resp:
            if resp.status_code == 416:
                existing_bytes = 0
                part.unlink(missing_ok=True)
                hasher = hashlib.sha256()
                async with client.stream("GET", url) as fresh_resp:
                    fresh_resp.raise_for_status()
                    hasher = await self._write_stream(
                        fresh_resp, part, hasher, job, file_index, total_files, 0
                    )
            else:
                resp.raise_for_status()
                hasher = await self._write_stream(
                    resp, part, hasher, job, file_index, total_files, existing_bytes
                )
        return str(hasher.hexdigest())

    async def _run_download(
        self,
        job_id: str,
        model_ids: list[str],
        *,
        primary_llm_id: str,
        include_whisper_tiny: bool,
        include_sensevoice: bool,
        reuse_echolearning: bool,
    ) -> None:
        job = self._jobs[job_id]
        job.status = "running"
        job.stage = "downloading"

        local_models_dir = config.get_models_dir(use_shared_override=False)
        local_models_dir.mkdir(parents=True, exist_ok=True)
        echo_dir = config.get_echolearning_models_dir() if reuse_echolearning else None

        catalog_by_id = {m.id: m for m in config.LOCAL_LLM_CATALOG}
        targets: list[config.LocalModelSpec] = [config.WHISPER_CATALOG[0]]
        if include_whisper_tiny:
            targets.append(config.WHISPER_CATALOG[1])
        for mid in model_ids or [config.DEFAULT_LOCAL_LLM_ID]:
            spec = catalog_by_id.get(mid)
            if spec and spec not in targets:
                targets.append(spec)

        archive_targets: list[config.LocalArchiveModelSpec] = []
        if include_sensevoice:
            archive_targets.append(config.SENSEVOICE_SPEC)
        total_items = len(targets) + len(archive_targets)

        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=60.0) as client:
                for idx, spec in enumerate(targets):
                    job.current_file = spec.filename

                    # When reusing EchoLearning, check EchoLearning/models read-only first
                    if echo_dir is not None:
                        echo_file = echo_dir / spec.filename
                        if echo_file.is_file() and echo_file.stat().st_size > 0:
                            if not spec.sha256 or _verify_file_sha256(echo_file, spec.sha256):
                                job.progress_pct = round(((idx + 1) / total_items) * 95.0, 1)
                                continue

                    dest = local_models_dir / spec.filename
                    if dest.is_file() and dest.stat().st_size > 0:
                        if not spec.sha256 or _verify_file_sha256(dest, spec.sha256):
                            job.progress_pct = round(((idx + 1) / total_items) * 95.0, 1)
                            continue

                    part = local_models_dir / f".{spec.filename}.part"
                    digest = await self._download_to_part(
                        client,
                        url=spec.url,
                        part=part,
                        job=job,
                        file_index=idx,
                        total_files=total_items,
                    )
                    if spec.sha256 and digest.lower() != spec.sha256.lower():
                        raise ValueError(f"SHA-256 verification failed for {spec.filename}")
                    os.replace(part, dest)

                for offset, arch in enumerate(archive_targets):
                    idx = len(targets) + offset
                    job.current_file = arch.archive_filename

                    if echo_dir is not None and config.is_sensevoice_installed(echo_dir):
                        job.progress_pct = round(((idx + 1) / total_items) * 95.0, 1)
                        continue

                    extract_dest = local_models_dir / arch.extract_dir
                    if all(
                        (extract_dest / fname).is_file()
                        and (extract_dest / fname).stat().st_size > 0
                        for fname in arch.required_files
                    ):
                        job.progress_pct = round(((idx + 1) / total_items) * 95.0, 1)
                        continue

                    part = local_models_dir / f".{arch.archive_filename}.part"
                    digest = await self._download_to_part(
                        client,
                        url=arch.url,
                        part=part,
                        job=job,
                        file_index=idx,
                        total_files=total_items,
                    )
                    if arch.sha256 and digest.lower() != arch.sha256.lower():
                        part.unlink(missing_ok=True)
                        raise ValueError(
                            f"SHA-256 verification failed for {arch.archive_filename}"
                        )
                    await asyncio.to_thread(
                        safe_extract_tar_bz2,
                        part,
                        extract_dest,
                        arch.required_files,
                    )
                    part.unlink(missing_ok=True)
                    job.progress_pct = round(((idx + 1) / total_items) * 95.0, 1)

            # Save downloaded tier as active default and ensure Local Mode is selected
            config.save_settings(
                {
                    "local_llm_tier": primary_llm_id,
                    "ai_mode": "local",
                    "use_shared_echolearning_models": reuse_echolearning,
                }
            )

            # Start local llama.cpp & whisper servers so Local Mode is immediately ready
            job.stage = "starting_servers"
            job.current_file = "Starting local AI servers..."
            job.progress_pct = 96.0
            active_models_dir = echo_dir if (reuse_echolearning and echo_dir is not None) else local_models_dir
            if self._server_starter is not None:
                await self._server_starter(primary_llm_id, active_models_dir)
            elif self._router is not None:
                await self._server_manager.ensure_local_servers(
                    primary_llm_id, active_models_dir, self._router
                )

            job.status = "completed"
            job.stage = "completed"
            job.progress_pct = 100.0
            job.current_file = None
        except Exception as exc:
            job.status = "failed"
            job.stage = "failed"
            job.error = str(exc)

    @staticmethod
    async def _write_stream(
        resp: httpx.Response,
        part: Path,
        hasher: Any,
        job: DownloadJobStatus,
        file_index: int,
        total_files: int,
        existing_bytes: int,
    ) -> Any:
        content_len = int(resp.headers.get("content-length") or 0)
        job.bytes_total = existing_bytes + content_len
        job.bytes_downloaded = existing_bytes
        mode = "ab" if existing_bytes > 0 and resp.status_code == 206 else "wb"
        if mode == "wb":
            job.bytes_downloaded = 0
            hasher = hashlib.sha256()
        with part.open(mode) as fh:
            async for chunk in resp.aiter_bytes(chunk_size=1024 * 256):
                fh.write(chunk)
                hasher.update(chunk)
                job.bytes_downloaded += len(chunk)
                if job.bytes_total > 0:
                    file_frac = job.bytes_downloaded / job.bytes_total
                    job.progress_pct = round(((file_index + file_frac) / total_files) * 95.0, 1)
        return hasher


def _verify_file_sha256(path: Path, expected_sha256: str) -> bool:
    hasher = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            hasher.update(chunk)
    return hasher.hexdigest().lower() == expected_sha256.lower()
