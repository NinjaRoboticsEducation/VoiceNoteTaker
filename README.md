# 🎙️ VoiceNoteTaker — Your Private AI Voice Studio, Teleprompter & Personal Wiki
> **Record multi-clip voice notes, polish them into structured scripts, read them on a forgiving voice-tracked teleprompter, and build a private searchable knowledge base — powered by Local AI by default, with Smart Hybrid routing and optional Google Gemini Cloud BYOK.**

[![Google ADK 2.x](https://img.shields.io/badge/Google_ADK-2.x_Architecture-4285F4?style=flat-square&logo=google)](https://github.com/google/adk-python)
[![Local Inference](https://img.shields.io/badge/Inference-100%25_Offline_Local-00C853?style=flat-square&logo=apple)](https://github.com/ggml-org/llama.cpp)
[![Whisper](https://img.shields.io/badge/ASR-Whisper_Large--v3--Turbo-FF6F00?style=flat-square)](https://github.com/ggml-org/whisper.cpp)
[![UI Languages](https://img.shields.io/badge/UI_Languages-EN_%7C_JA_%7C_繁體_%7C_简体-2d8b8b?style=flat-square)](#8-4-language-ui--speaking-language-guide)

---

## 📑 Table of Contents

- [1. What is VoiceNoteTaker?](#1-what-is-voicenotetaker)
  - [How the Studio Workflow Works](#how-the-studio-workflow-works)
  - [Why VoiceNoteTaker is Different](#why-voicenotetaker-is-different)
- [2. Hardware & Software Requirements](#2-hardware--software-requirements)
  - [Recommended Computer & Model Tiers](#recommended-computer--model-tiers)
  - [CPU-Tuned Defaults for Intel Macs & PCs](#cpu-tuned-defaults-for-intel-macs--pcs)
- [3. One-Command Installation & Launch](#3-one-command-installation--launch)
  - [macOS (Intel & Apple Silicon)](#macos-intel--apple-silicon)
  - [Windows PC](#windows-pc)
  - [Stopping VoiceNoteTaker Safely](#stopping-voicenotetaker-safely)
- [4. Running Standalone vs. Side-by-Side with EchoLearning](#4-running-standalone-vs-side-by-side-with-echolearning)
  - [Smart Startup & Port Detection](#smart-startup--port-detection)
  - [Model Folder Isolation (`use_shared_echolearning_models`)](#model-folder-isolation-use_shared_echolearning_models)
- [5. Local, Cloud & Smart Hybrid Mode Switching](#5-local-cloud--smart-hybrid-mode-switching)
  - [Why "Smart Hybrid" Is Recommended](#why-smart-hybrid-is-recommended)
  - [Inline Per-Stage Switching in Studio](#inline-per-stage-switching-in-studio)
  - [Per-Task Model Routing (6 Tasks)](#per-task-model-routing-6-tasks)
- [6. Google Gemini Cloud, 05:00 Free-Tier Limit & Automatic Fallback](#6-google-gemini-cloud-0500-free-tier-limit--automatic-fallback)
  - [How to Get Your Gemini API Key (3 Steps)](#how-to-get-your-gemini-api-key-3-steps)
  - [The 05:00 Free-Tier Recording Limit & Live Countdown](#the-0500-free-tier-recording-limit--live-countdown)
  - [Reactive Quota Auto-Calibration](#reactive-quota-auto-calibration)
  - [One-Way Cloud → Local Fallback (Strict Privacy Guarantee)](#one-way-cloud--local-fallback-strict-privacy-guarantee)
- [7. Long Recordings, Chunking, Caching & Reliable Sync](#7-long-recordings-chunking-caching--reliable-sync)
  - [Silence-Aware Chunking & Durable Checkpointing](#silence-aware-chunking--durable-checkpointing)
  - [Activity-Based Timeouts (No More 600s Cutoffs)](#activity-based-timeouts-no-more-600s-cutoffs)
  - [Resilient Recent Saved Notes Sync](#resilient-recent-saved-notes-sync)
- [8. 4-Language UI & Speaking Language Guide](#8-4-language-ui--speaking-language-guide)
- [9. Personal Notes Wiki: Save, Manual Ingest, Delete & Maintenance](#9-personal-notes-wiki-save-manual-ingest-delete--maintenance)
- [10. Connecting Obsidian & AI Coding Tools](#10-connecting-obsidian--ai-coding-tools)
- [11. Optional LAN Remote Access & Troubleshooting](#11-optional-lan-remote-access--troubleshooting)

---

## 1. What is VoiceNoteTaker?

**VoiceNoteTaker** is a private, local-first voice studio for creators, engineers, and thinkers. Instead of losing great spoken ideas in scattered voice memos, you can record multiple takes, let AI clean up filler words and structure your script, read it back on a forgiving voice-tracked teleprompter, and save your finished notes into an organized personal wiki.

### How the Studio Workflow Works

```mermaid
flowchart LR
    A["🎙️ Record Multi-Clip\nVoice Takes"] --> B["✂️ Silence-Aware\nChunking & Cache"]
    B --> C["✨ Stage 1: Refine\n(Clean Filler Words)"]
    C --> D["🧩 Stage 2: Structure\n(6 Script Templates)"]
    D --> E["📺 Read on Forgiving\nTeleprompter"]
    E --> F["🔒 Finalize & Save\n(raw/notes/ + Delete Audio)"]
    F --> G["📚 Manual Ingest\n& Ask Wiki"]
```

1. **Record Multiple Clips** — Capture one or more audio takes in the browser (reorder clips, preview audio, import existing files, or delete bad takes before processing).
2. **Silence-Aware Chunking & Caching** — Long takes are automatically split at natural pauses (`<= 180s` per chunk) and each transcript is saved immediately so interrupted jobs pick up right where they left off.
3. **Stage 1: Refine** — AI transcribes your clips and removes stutters, filler words, and false starts in streaming segments while keeping your exact voice and meaning. You can edit the draft freely — even if you jump to Settings and back.
4. **Stage 2: Structure** — Choose from 6 built-in templates (**Default Hook → Middle → Ending**, **YouTube Tutorial**, **Reporting / Asset Overview**, **Short-Form 60s**, **Storytelling**, or **Custom Outline**) or click **Manage Templates** to edit, add, and reset reusable templates stored locally in `data/templates.json`. When choosing **Custom Outline**, use the built-in format guide and **Insert Example** button to get started quickly.
5. **Teleprompter** — Launch the distraction-free **Ocean Depths** teleprompter. Its **word-level sliding cursor** follows long sentences smoothly word-by-word, shows a live **`"Heard: ..."`** bar and active engine badge in the top bar, and never jumps onto unrelated tangents. In **Local Mode**, it prefers instant **Browser Web Speech API** with automatic fallback to local **`whisper-tiny` PCM** (plus a manual `Speech API` / `Whisper PCM` toggle). In **Cloud Mode**, it streams live 16 kHz audio over the **Gemini Live API WebSocket** (`gemini-transcribe-live-1`, with `gemini-3.5-transcribe-live` fallback), and automatically latches to local tracking if Cloud disconnects mid-session.
6. **Finalize & Save** — Saves your final note as a locked, read-only Markdown file in `data/notes_wiki/raw/notes/` and automatically deletes temporary audio recordings to save disk space. Saved notes open in a built-in, XSS-safe **Markdown Reader** with a **Formatted / Raw** toggle while **Copy Script** keeps raw Markdown intact.
7. **Manual Ingest, Delete & Ask Wiki** — Click **Ingest into Wiki** on any saved note to watch a **live streaming progress bar** as it indexes into your Personal Notes Wiki. Use **Ask Wiki** to search, remix, and click `[Title, YYYY-MM-DD]` citation pills with live retrieval/thinking progress updates, or click the trash-can icon in the left **Archive Sidebar** to delete a saved note and clean up its synced wiki files.

### Why VoiceNoteTaker is Different

| Feature | How VoiceNoteTaker Handles It |
| :--- | :--- |
| **🔒 100% Private by Default** | Runs offline on your Mac or PC using `llama.cpp` and `whisper.cpp`. **Local Mode is strictly air-gapped** — it never sends audio or text to the cloud. Audio is deleted as soon as you finalize a note. |
| **⚡ Smart Hybrid & Gemini BYOK** | Want faster cloud text polishing without burning audio quota? Pair free unlimited **Local Whisper** with optional **Google Gemini** (`0600` local key vault). No OpenAI keys or subscriptions required. |
| **🛡️ Automatic Cloud → Local Fallback** | If Gemini hits a quota limit (`429`), temporary outage (`503`), or timeout in Cloud/Hybrid Mode, VoiceNoteTaker seamlessly finishes the step on Local AI and shows a clear notice badge. |
| **🧩 You Stay in Control** | Pauses after Stage 1 cleanup and Stage 2 structuring so you can edit every word, and never auto-ingests notes without your click. |
| **🤝 Clean Standalone or Shared** | Respects `use_shared_echolearning_models`, waits for loading servers instead of spawning duplicates, and only stops its own PIDs. |

---

## 2. Hardware & Software Requirements

VoiceNoteTaker is tuned to run comfortably on a **16 GB Intel Core i5 Mac Mini / PC** or **Apple Silicon Mac** using **`Qwen3.5-9B-Q6_K`** as the default local AI model.

### Recommended Computer & Model Tiers

| Your Computer RAM | Recommended Local LLM | Model File | Disk Size |
| :--- | :--- | :--- | :--- |
| **8 GB** (MacBook Air / Entry PC) | `qwen3.5-4b-q6_k` (Lightweight) | `Qwen3.5-4B-Q6_K.gguf` | ~3.28 GiB |
| **16 GB** (Intel Core i5 Mac Mini / PC / M-series) | **`qwen3.5-9b-q6_k` (Recommended ⭐)** | `Qwen3.5-9B-Q6_K.gguf` | ~6.95 GiB |
| **16 GB** (Tighter memory budget) | `qwen3.5-9b-q4_k_m` | `Qwen3.5-9B-Q4_K_M.gguf` | ~5.29 GiB |
| **32 GB+** (Mac Studio / Pro Workstation) | `qwen3.5-27b-q4_k_m` | `Qwen3.5-27B-Q4_K_M.gguf` | ~15.59 GiB |
| **32 GB+** (High-end MoE) | `qwen3.5-35b-a3b-q4_k_m` | `Qwen3.5-35B-A3B-Q4_K_M.gguf` | ~20.50 GiB |

Plus local Whisper speech models:
- **Studio Transcription:** `ggml-large-v3-turbo.bin` (~1.51 GiB)
- **Live Teleprompter Alignment:** `ggml-tiny.bin` (~75 MiB, launched on-demand only while the teleprompter is active)

### CPU-Tuned Defaults for Intel Macs & PCs

To keep memory usage and cold-start times reasonable on CPU-only machines (such as an Intel Core i5 Mac Mini), `start_llama.sh` and the in-app server manager automatically apply hardware-aware defaults:

| Machine Profile | Default `--ctx-size` | Default `--parallel` | Why |
| :--- | :---: | :---: | :--- |
| **<= 20 GB RAM** | `8192` | `2` (override via `LLAMA_PARALLEL`) | Prevents memory pressure and keeps single-user notes responsive. |
| **x86_64 CPU (> 20 GB RAM)** | `16384` (override via `LLAMA_CTX_SIZE`) | `2` (override via `LLAMA_PARALLEL`) | Slashes KV-cache RAM and cold-start time compared to `65536`. |
| **Apple Silicon (`arm64`, >= 32 GB)** | `65536` | `2` (override via `LLAMA_PARALLEL`) | Takes advantage of unified memory for very long contexts. |

> [!TIP]
> **Using Cloud-Only Mode?**
> If you have an older 8 GB computer and prefer not to download local AI models, run `./install.sh --cloud-only` (or `.\install.ps1 -SkipModels`) and use a Google Gemini API key instead.

---

## 3. One-Command Installation & Launch

### macOS (Intel & Apple Silicon)

Make sure [Homebrew](https://brew.sh/) is installed, then open **Terminal** and run:

```bash
cd VoiceNoteTaker
./install.sh
```

What `./install.sh` does automatically:
1. Installs `ffmpeg`, `node`, `uv`, `llama.cpp`, and `whisper-cpp` via Homebrew if missing.
2. Creates the Python `.venv` and builds the React web interface (`frontend/dist/`).
3. Checks if `../EchoLearning/models/` already has Qwen 3.5 and Whisper models so you can reuse them without re-downloading ~8.5 GB.
4. Otherwise downloads `Qwen3.5-9B-Q6_K.gguf`, `ggml-large-v3-turbo.bin`, and `ggml-tiny.bin` with SHA-256 verification.

To launch VoiceNoteTaker:

```bash
./start.sh
```

Your browser opens automatically at **`http://127.0.0.1:8810`**. While local models finish warming up in the background, the top header shows a pulsing amber **Local AI Loading...** pill until they are ready.

> [!NOTE]
> **Useful startup flags:**
> - `./start.sh --cloud-only` — Start only the web studio without launching local `llama-server` or `whisper-server`.
> - `./start.sh --port 8820` — Run on a custom local port.

### Windows PC

Open **PowerShell** inside the `VoiceNoteTaker` folder and run:

```powershell
.\install.ps1
```

What `.\install.ps1` does automatically:
1. Installs `uv`, `ffmpeg`, and Node.js LTS (via `winget`) if missing.
2. Downloads prebuilt Windows `llama.cpp` and `whisper.cpp` CPU binaries into `bin\` if not already on `PATH`.
3. Syncs Python dependencies, builds `frontend\dist\`, and downloads the default local models (or reuses `..\EchoLearning\models\` if present).

To launch VoiceNoteTaker on Windows:

```powershell
.\start.ps1
```

### Stopping VoiceNoteTaker Safely

- **macOS / Linux:** Press `Ctrl+C` in the terminal running `./start.sh`, or run `./stop.sh`.
- **Windows PC:** Press `Ctrl+C` in PowerShell, or run `.\stop.ps1`.

`stop.sh` and `stop.ps1` stop **only** the child processes started by VoiceNoteTaker (tracked in `.pids/`), escalating cleanly from `SIGTERM` to `SIGKILL` only if a process refuses to exit. Shared servers on `:8080` or `:8081` owned by another app are left untouched.

---

## 4. Running Standalone vs. Side-by-Side with EchoLearning

VoiceNoteTaker can run **100% standalone** using its own `VoiceNoteTaker/models/` folder, or **side-by-side with EchoLearning** sharing a running `llama-server` read-only.

### Smart Startup & Port Detection

`start.sh` probes existing local servers cleanly before launching anything, distinguishing between **ready** (`HTTP 200` with a Qwen model), **loading** (`HTTP 503` while a 7 GB model finishes reading into RAM), **foreign** (another non-Qwen app), and **down**:

```mermaid
flowchart TD
    Start["./start.sh"] --> ReadCfg["Read data/settings.json\n(local_llm_tier & use_shared_echolearning_models)"]
    ReadCfg --> Probe8080{"Probe :8080/v1/models"}
    Probe8080 -->|"200 Compatible Qwen"| Reuse8080["✓ Reuse :8080 Read-Only\n(Zero extra RAM!)"]
    Probe8080 -->|"503 Loading model"| Wait8080["⏳ Wait up to 240s\n(No duplicate server!)"]
    Wait8080 -->|"Becomes 200"| Reuse8080
    Wait8080 -->|"Timeout / Crash"| Probe18080{"Probe :18080"}
    Probe8080 -->|"Foreign non-Qwen app"| Probe18080
    Probe8080 -->|"Not listening"| Launch8080["🚀 Start llama-server on :8080\n(--model local_llm_tier)"]
    Probe18080 -->|"200 / 503 Qwen"| Reuse18080["✓ Reuse :18080 Read-Only"]
    Probe18080 -->|"Down"| Launch18080["🚀 Start llama-server on :18080\n(--model local_llm_tier)"]
```

| Service | Default Port | Coexistence Behavior |
| :--- | :--- | :--- |
| **VoiceNoteTaker Web App & API** | `127.0.0.1:8810` | Dedicated port (single-port FastAPI + React UI). |
| **Local LLM (`llama-server`)** | `127.0.0.1:8080` | Reuses healthy or loading Qwen3.5 on `:8080` read-only (waits up to `240s` for `503`); falls back to probing/launching `:18080` if `:8080` is occupied by a foreign app. |
| **Studio Whisper (`whisper-server`)** | `127.0.0.1:18081` | Reuses `:8081` read-only if healthy; otherwise launches VoiceNoteTaker's own Whisper on `:18081`. |
| **Teleprompter Whisper** | `127.0.0.1:18082` | Starts on-demand with `ggml-tiny.bin` (~75 MiB) only while teleprompter listening is active. |

- **Selected model survives restarts:** `start.sh` reads `local_llm_tier` from `data/settings.json` and passes `--model "$LOCAL_TIER"` directly to `scripts/start_llama.sh`.
- **Automatic alias binding:** The backend inspects `/v1/models` on the active server (`:8080` or `:18080`) so it works seamlessly whether the server exposes `qwen3.5-9b` (EchoLearning) or `qwen3.5-9b-q6_k` (VoiceNoteTaker).

### Model Folder Isolation (`use_shared_echolearning_models`)

In **Settings**, you control whether VoiceNoteTaker uses its own model folder or shares `EchoLearning/models`:
- **`use_shared_echolearning_models: false` (Standalone)** — `start.sh`, `scripts/start_llama.sh`, and `scripts/start_whisper.sh` honor `data/settings.json` **ahead of `.env`**, loading weights strictly from `VoiceNoteTaker/models/`.
- **`use_shared_echolearning_models: true` (Shared)** — Reuses `../EchoLearning/models/` read-only when available so you don't duplicate ~8.5 GB of GGUF and Whisper files.

> [!WARNING]
> If you run both apps together, note that `VoiceNoteTaker/stop.sh` only kills PIDs inside `.pids/` and never touches another app's server. Avoid running broad `pkill` commands or older external stop scripts that sweep port `:8080` while VoiceNoteTaker is active.

---

## 5. Local, Cloud & Smart Hybrid Mode Switching

VoiceNoteTaker supports three AI modes, and you can switch **per stage inside the same draft** without losing your edits.

### Why "Smart Hybrid" Is Recommended

Audio tokens cost dramatically more than text tokens on cloud APIs. Gemini tokenizes audio at **32 tokens per second** (`1,920` tokens/minute), whereas a polished text script uses only **~1,100 tokens** total!

| Strategy | Audio STT | Text Cleanup & Structuring | Estimated Gemini Tokens (30-Min Note) | Privacy |
| :--- | :--- | :--- | ---: | :--- |
| **100% Local** | `whisper-large-v3-turbo` | `Qwen3.5-9B-Q6_K` (CPU/GPU) | **0 tokens** | 100% offline, air-gapped |
| **⭐ Smart Hybrid (Recommended)** | **`whisper-large-v3-turbo` (Local)** | **`gemini-4-hydrogen` (Cloud)** | **~2,200 tokens** (~98% less!) | Audio never leaves your computer |
| **100% Cloud** | `gemini-3.5-transcribe` | `gemini-4-hydrogen` | **~59,000+ tokens** (Free Tier `05:00` cap applies) | Audio & text sent to Google Gemini |

### Inline Per-Stage Switching in Studio

Right next to the **Refine (Stage 1)** and **Structure (Stage 2)** buttons in **Studio**, an inline selector lets you pick the provider for that specific run (`Default`, `Local`, or `Cloud`) without leaving the page:
- Example: Run **Stage 1** locally on your recordings, manually tweak a few sentences, and run **Stage 2** in Cloud Mode for fast structuring.
- **Edits survive navigation:** Even if you do switch from **Studio → Settings → Studio**, your unsaved text edits, title, tags, and custom outline are preserved.
- **Lazy model loading:** Stage 1 only initializes the cleanup model, Stage 2 only initializes the structuring model, and **Finalize & Save** requires no AI model at all — so a missing Gemini key on an unused stage never blocks your work.

### Per-Task Model Routing (6 Tasks)

In **Settings → Per-Task Model Routing**, changing any single task dropdown automatically flips your mode to **Hybrid** and sets the right local default (`whisper-large-v3-turbo` for **Transcription**, `whisper-tiny` for **Teleprompter**, and your selected `local_llm_tier` for the 4 text LLM tasks):

1. **Transcription** (`whisper-large-v3-turbo` or `gemini-3.5-transcribe`)
2. **Stage 1 Cleanup** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
3. **Stage 2 Structuring** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
4. **Manual Wiki Ingest** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
5. **Ask Wiki & Remix** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
6. **Teleprompter Alignment** (`whisper-tiny` / Browser Web Speech API or `gemini-transcribe-live-1` / `gemini-3.5-transcribe-live`)

*(Deprecated `gemini-2.5-flash` / `gemini-2.5-flash-live` models have been removed from the selector.)*

---

## 6. Google Gemini Cloud, 05:00 Free-Tier Limit & Automatic Fallback

### How to Get Your Gemini API Key (3 Steps)

1. Open [Google AI Studio](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key** and copy the key (starts with `AIza...`).
3. In VoiceNoteTaker, open the **Onboarding Wizard** or **Settings → Cloud AI (Google Gemini)**, paste your key, choose your **Gemini Plan Tier** (**Free Tier** by default for safety, or **Paid Tier**), and click **Save & Test Key**.

> [!NOTE]
> Your API key is saved locally with strict `0600` owner-only permissions in `data/.secrets/.gemini_api_key`. It is never written to logs, wiki notes, or browser `localStorage`.

### The 05:00 Free-Tier Recording Limit & Live Countdown

Google's Gemini Free Tier enforces a **10,000 input tokens per minute (TPM)** cap on `gemini-3.5-transcribe` — roughly **5.2 minutes of audio per minute**. Because Google does not expose a pre-flight quota-lookup endpoint for API keys, VoiceNoteTaker protects you automatically whenever a Gemini key is saved:

- **Default `Free Tier` (`05:00` cap):** When your active transcription provider is **Gemini** on the **Free Tier**, Studio shows:
  1. An **idle limit banner** before you hit Record reminding you of the `05:00` per-clip cap.
  2. A **live countdown** (`elapsed / 05:00 · MM:SS remaining`) paired with a progress bar that shifts to **amber** during the final 30 seconds (`04:30–05:00`).
  3. **Graceful auto-stop & save at `05:00`** — recording stops cleanly, your clip is saved intact (zero lost audio), and you can immediately record another clip or switch to Local/Smart Hybrid.
  4. An **import duration warning** if you upload an existing audio file longer than `05:00` (it will still be processed via chunking or Local fallback).
- **Unlimited recording:** Switching to **Local Mode**, **Smart Hybrid (Local Whisper)**, or **Paid Tier** lifts the `05:00` cap immediately (`cloud_recording_limit_seconds: null`).

### Reactive Quota Auto-Calibration

Whenever Gemini returns a `429 RESOURCE_EXHAUSTED` error containing a `FreeTier` quota ID and TPM value, VoiceNoteTaker automatically records a **detected quota profile** (`gemini_quota_profile`) in `data/settings.json` — even if you had manually selected **Paid Tier**. Studio refreshes right away, displays a **detected-tier badge** in Onboarding and Settings, and clamps the safe single-clip duration to match the real TPM limit.

### One-Way Cloud → Local Fallback (Strict Privacy Guarantee)

```mermaid
flowchart TD
    Req["AI Task Request\n(STT / Cleanup / Structure / Ask Wiki)"] --> Mode{"Active Provider"}
    Mode -->|"Local Mode\n(or override = local)"| LocalOnly["Local AI Only\n(Strictly Air-Gapped — Never Calls Cloud)"]
    Mode -->|"Cloud / Hybrid (Gemini)"| CloudCall["Call Gemini API\n(Compressed audio + bounded timeout)"]
    CloudCall --> OK{"Success?"}
    OK -->|"Yes"| Done["Return Result"]
    OK -->|"429 / 503 / Timeout / Network Error"| Calibrate["Auto-Calibrate Quota Profile\n& Respect Short Retry Delay (<= 15s)"]
    Calibrate --> FallbackEnabled{"auto_fallback_to_local\nenabled & Local Ready?"}
    FallbackEnabled -->|"Yes"| SwitchLocal["Emit amber fallback notice\n& finish uncached work Locally"]
    FallbackEnabled -->|"No"| ErrorMsg["Show actionable Retry /\nInstall Local Models message"]
    SwitchLocal --> Done
```

- **Enabled by default:** `auto_fallback_to_local: true` (toggleable in **Settings**).
- **Never loses progress:** Only uncached chunks or remaining segments move to Local AI.
- **Transparent UI notice:** Both **Studio** and **Ask Wiki** display a dismissible amber banner explaining when a step fell back to Local AI.
- **Strict one-way privacy lock:** Local Mode (or an inline **Local** override) **never** falls back to Google Gemini.

---

## 7. Long Recordings, Chunking, Caching & Reliable Sync

### Silence-Aware Chunking & Durable Checkpointing

Long or multi-clip recordings no longer restart from scratch if something interrupts the run:
- **Silence-aware splitting (`<= 180s` chunks):** Clips longer than 3 minutes are split at natural pauses using `ffmpeg` (with fixed-boundary and stdlib `wave` fallbacks).
- **Cloud audio compression:** Before uploading to Gemini STT, chunks are compressed to **40 kbps mono Opus/MP3** (~90% smaller payloads than raw WAV).
- **Durable per-chunk transcript cache:** Every finished chunk is saved immediately (keyed by `clip_id:chunk_idx:size_bytes`) to an atomic `workflow_checkpoint.json` sidecar and synced into `data/sessions.db`. On retry, already-transcribed chunks are reused instantaneously.
- **Segmented streaming cleanup:** Stage 1 cleanup processes ~800-word (or ~1,600 CJK character) segments, streaming live tokens to the UI and checkpointing completed segments as it goes.

### Activity-Based Timeouts (No More 600s Cutoffs)

Previously, a rigid `600s` total wall-clock timer cut off long local CPU jobs even when `whisper-server` or `llama-server` was steadily making progress. Now:
- **Local Whisper per-chunk timeout:** Raised from `180s` to `300s`.
- **Streaming workflow timeout:** Uses an **activity-based idle timeout (`180s` with zero tokens/progress)** plus a generous **`3600s` safety ceiling**. As long as chunks complete or tokens stream in, long recordings finish cleanly.

### Resilient Recent Saved Notes Sync

Your saved notes in `data/notes_wiki/raw/notes/` are locked (`0444`) on disk and protected against transient UI sync races:
- **Automatic startup retry:** On initial load, VoiceNoteTaker retries failed API calls up to 3 times (`1s / 2s / 3s` backoff) and shows a dismissible offline/retry banner instead of silently rendering an empty list.
- **Auto-refresh on navigation & focus:** Returning to **Home**, closing a note detail view, or refocusing the browser tab automatically refreshes your saved notes and health status.
- **Manual Refresh button:** Both **Home → Recent Saved Notes** and the left **Archive Sidebar** include a lightweight Refresh icon button.
- **Fault-isolated note listing:** If a single Markdown file has malformed YAML frontmatter, the backend logs a warning and skips that file instead of failing the entire `/api/notes` response, and sorts valid notes by parsed ISO `date` descending.

---

## 8. 4-Language UI & Speaking Language Guide

VoiceNoteTaker keeps your **interface language** and **speaking language** completely separate:

- **UI Language (Top Bar & Settings):** Switch instantly between **English**, **日本語**, **繁體中文**, and **简体中文** at any time without losing your draft.
- **Speaking Language (Pre-Recording Selector):** Choose the language you are speaking (`English`, `日本語`, `繁體中文`, or `简体中文`) before recording so Whisper and Chinese script normalization (`OpenCC` Traditional ↔ Simplified) stay accurate.

---

## 9. Personal Notes Wiki: Save, Manual Ingest, Delete & Maintenance

Your finished scripts live inside `VoiceNoteTaker/data/notes_wiki/`, structured cleanly with `WikiTemplate`:

- **Reusable Script Templates (`Manage Templates`):** In **Studio → Stage 2**, click **Manage Templates** to open the built-in template manager. You can create new reusable templates, customize built-in templates, delete custom entries, or reset built-in templates back to their defaults — all persisted safely in `data/templates.json`. When using **Custom Outline**, follow the inline format guide (`One section per line: - Section Name: optional guidance`) or click **Insert Example** to populate a ready-to-edit outline.
- **Finalize & Save (Raw Only):** Clicking **Finalize & Save Note** writes a locked (`0444` read-only) Markdown file to `data/notes_wiki/raw/notes/<id>.md` with YAML metadata (`title`, `date`, `language`, `template_used`, `tags`, `summary`, `ingestion_status: not_ingested`) and deletes temporary audio clips.
- **XSS-Safe Markdown Reader (`Formatted / Raw`):** Both **Note Detail** and **Ask Wiki** (including the Source Preview drawer) render notes through a zero-dependency, XSS-safe React Markdown reader supporting headings, fenced code blocks, blockquotes, lists, bold/italic/inline code, and clickable `[Title, YYYY-MM-DD]` citation pills. Toggle freely between **Formatted** and **Raw** views — **Copy Script** and **Copy Output** always copy the untouched raw Markdown.
- **Live Streaming Wiki Ingestion:** Open any saved note and click **Ingest into Wiki**. A live progress bar powered by Server-Sent Events (`POST /api/notes/{id}/ingest/stream`) tracks each step (**Registering → Normalizing → Synthesizing → Applying → Complete**) with elapsed seconds and automatic fallback notices. Its badge updates from **Not Yet Ingested** to **Ingested**.
- **Delete Saved Note (Synced Cleanup):** Hover any note in the left **Archive Sidebar** and click the trash-can button. An inline two-step **Confirm / Cancel** prompt (no browser popup) calls `DELETE /api/notes/{id}`, removes the locked raw note, deletes its synced `wiki/references/`, derived, and catalog files, and rebuilds the wiki indexes cleanly.
- **Manual "Run Wiki Maintenance":** In **Settings**, click **Run Wiki Maintenance** to run health, index, and link checks across your personal wiki and view a plain-English report.
- **Ask Wiki & Remix (Live Progress):** Search across your notes and generate new scripts while watching a live streaming progress bar (`POST /api/wiki/ask/stream`) through **Searching → Context → Thinking → Verifying → Complete**, complete with heartbeat elapsed updates while the AI thinks. Click any inline `[Title, YYYY-MM-DD]` citation pill to preview the original source note.

---

## 10. Connecting Obsidian & AI Coding Tools

Because `data/notes_wiki/` is plain Markdown, you can open it directly in **Obsidian** or point AI coding tools at it:

| Target | Path | Purpose |
| :--- | :--- | :--- |
| **Your Personal Notes Wiki** | `VoiceNoteTaker/data/notes_wiki/` | Open as an Obsidian vault or read with Antigravity / Codex / Claude Code. |
| **VoiceNoteTaker Developer Wiki** | `ADKWiki_Librarian/wikis/VoiceNoteTaker_wiki/` | Registered in `ADKWiki_Librarian` as `voicenotetaker_adk` for cross-tool developer queries (`wiki_query`). |

---

## 11. Optional LAN Remote Access & Troubleshooting

### Optional LAN / Tailscale Access
By default, VoiceNoteTaker binds strictly to `127.0.0.1:8810` (loopback-only) for security. If you want to open it from an iPad or phone on your private Tailscale or home LAN, use a local reverse proxy (or Tailscale Serve) pointing to `http://127.0.0.1:8810`.

### Common Troubleshooting

| Symptom | Quick Fix |
| :--- | :--- |
| **Top bar says "Local AI Loading..."** | Normal on cold start — a 7 GB GGUF model can take 1–5 minutes to load on CPU. Wait for the pill to turn green before clicking Refine. |
| **Gemini hit quota (`429`) or fell back to Local** | You'll see an amber notice banner while Local AI finishes the step. Switch to **Smart Hybrid** (Local Whisper STT + Cloud LLM) to cut Gemini token usage by ~98%. |
| **Recording stopped automatically at `05:00`** | That's the **Gemini Free-Tier guardrail** protecting your clip from failing upload. Click **Record Another Clip** to continue, or switch to Local / Smart Hybrid for unlimited continuous recording. |
| **"Port 8810 is already in use"** | Run `./stop.sh` (or `.\stop.ps1`), or launch with `./start.sh --port 8820`. |
| **Local LLM says "Offline" in Health** | Make sure `Qwen3.5-9B-Q6_K.gguf` is in `models/` (or enable shared EchoLearning models in Settings) and run `./start.sh`. |
| **Recent Saved Notes looks empty after restart** | Wait a moment for the automatic retry banner, or click the **Refresh** button next to **Recent Saved Notes**. |
| **Microphone permission blocked** | Allow microphone access for `http://127.0.0.1:8810` in your browser site settings. |
| **Teleprompter doesn't advance** | Check the top-bar engine badge and live **`"Heard: ..."`** bar. In Local Mode, try switching the **`Speech API` / `Whisper PCM`** toggle (make sure `ggml-tiny.bin` is downloaded for Whisper PCM), or use the **Up/Down arrow keys** / click any sentence to jump manually. |
| **Teleprompter switched from Cloud to Local mid-session** | That's the **session-level fallback latch** keeping your read uninterrupted when Gemini Live disconnects or hits quota. It stays on local tracking for the rest of the session instead of repeatedly retrying Cloud. |
| **Wiki health check shows warnings** | Open **Settings → Run Wiki Maintenance** to run safe index and link checks. |
