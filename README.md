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
  - [Two-Pass Studio Recording (Live Preview vs. High Accuracy)](#two-pass-studio-recording-live-preview-vs-high-accuracy)
  - [Forgiving Teleprompter Voice Tracking (Adaptive-VAD)](#forgiving-teleprompter-voice-tracking-adaptive-vad)
  - [Why VoiceNoteTaker is Different](#why-voicenotetaker-is-different)
- [2. Hardware & Software Requirements](#2-hardware--software-requirements)
  - [Recommended Computer & Model Tiers](#recommended-computer--model-tiers)
  - [CPU-Tuned Defaults for Intel Macs & PCs](#cpu-tuned-defaults-for-intel-macs--pcs)
- [3. One-Command Installation & Launch](#3-one-command-installation--launch)
  - [macOS (Intel & Apple Silicon)](#macos-intel--apple-silicon)
  - [Windows PC](#windows-pc)
  - [Stopping VoiceNoteTaker Safely](#stopping-voicenotetaker-safely)
  - [Power Off Button in the Top Menu](#power-off-button-in-the-top-menu)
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
  - [Local Mode Long-Script Structuring (Chunked Map-Reduce)](#local-mode-long-script-structuring-chunked-map-reduce)
  - [Resilient Recent Saved Notes Sync](#resilient-recent-saved-notes-sync)
- [8. 4-Language UI & Speaking Language Guide](#8-4-language-ui--speaking-language-guide)
- [9. Personal Notes Wiki: Save, Summary, Manual Ingest, Delete & Maintenance](#9-personal-notes-wiki-save-summary-manual-ingest-delete--maintenance)
- [10. Connecting Obsidian & AI Coding Tools (MCP Bridge)](#10-connecting-obsidian--ai-coding-tools-mcp-bridge)
  - [Available MCP Tools & Resources](#available-mcp-tools--resources)
  - [Step-by-Step Setup: Antigravity, Codex & Claude Code](#step-by-step-setup-antigravity-codex--claude-code)
  - [Security & Offline Guarantees](#security--offline-guarantees)
- [11. Optional LAN Remote Access, API Quick Reference & Troubleshooting](#11-optional-lan-remote-access-api-quick-reference--troubleshooting)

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
4. **Stage 2: Structure** — Choose from 6 built-in templates (**Default Hook → Middle → Ending**, **YouTube Tutorial**, **Reporting / Asset Overview**, **Short-Form 60s**, **Storytelling**, or **Custom Outline**) or click **Manage Templates** to edit, add, and reset reusable templates stored locally in `data/templates.json`. All 5 built-in templates now produce **presentation-ready spoken scripts** in natural, plain, conversational language — avoiding stiff note definitions like `"VoiceNoteTaker – An AI note-taking tool"`, fragmented bullet lists, and inline bold clutter. A gentle automatic cleanup pass strips stray inline `**bold**` markers and bare bullets from spoken lines while keeping `##` section headings and dedicated stage cues (`[Pause]`, `> Tip: ...`) clean on their own lines for reference. When choosing **Custom Outline**, use the built-in format guide and **Insert Example** button to get started quickly.
5. **Teleprompter** — Launch the distraction-free **Ocean Depths** teleprompter with **Bidirectional Presentation-Safe Voice Tracking** (shared across both Local `SenseVoice-Small INT8` / `whisper-tiny` and Cloud `gemini-transcribe-live-1`). Section headings (`## ...`), standalone bold titles, and stage hints (`[Pause]`, `(Show slide)`, `【ヒント】`, `> Tip: ...`, `Slide: ...`) stay preserved in your saved script and appear muted while reading/stopped — while Voice Tracking **automatically skips all non-spoken annotations** and hides them by default while presenting (with an optional **"Show annotations while tracking"** toggle in the Teleprompter toolbar). Keyboard navigation and WPM Auto-Scroll also skip annotations seamlessly. The local SenseVoice worker uses a zero-bloat Python stdlib server for a **~2.8s cold start** even on external USB drives, paired with low-latency overlapping sliding-window audio capture (`650 ms` hop / `1,400 ms` window). It smoothly tracks forward **and** backward (`-1/-2` rewinds and `+2/+3` catch-up), handles both punchy short sentences and long passages, flashes brief direction pills (`Caught up +2` / `Stepped back -1`), holds steady during filler words or ad-libs, confirms far jumps (`4+` lines) in two steps, includes a one-click **Undo Jump** pill (`Z` / `Backspace`), protects manual clicks with a `500 ms` tracking cooldown, and offers a live **Strict Lock** toggle when you want forward-only line-by-line control. In **Local Mode**, it defaults to offline **`SenseVoice-Small (INT8)`** (`:18082`, with automatic fallback to `ggml-tiny.bin` if needed and a visible UI notice if a fallback occurs) for strict privacy and crisp Japanese/English/Chinese tracking (with browser **`Web Speech API`** available only as an explicit opt-in toggle). In **Cloud / Hybrid Mode**, it streams non-overlapping 16 kHz audio over the **Gemini Live API WebSocket** (`gemini-transcribe-live-1`), and automatically latches to local tracking if Cloud disconnects mid-session.
6. **Finalize & Save** — Saves your final note as an **Editable (Not Yet Ingested)** Markdown file (`0644`) in `data/notes_wiki/raw/notes/` and automatically deletes temporary audio recordings to save disk space. You can polish the title, tags, and Markdown body inline (or via MCP) before ingestion; once ingested into your Personal Notes Wiki, the note locks to **Read-Only (Ingested)** (`0444`) to protect wiki citations. Saved notes open in a built-in, XSS-safe **Markdown Reader** with a **Formatted / Raw** toggle while **Copy Script** keeps raw Markdown intact.
7. **Manual Ingest, Delete & Ask Wiki** — Click **Ingest into Wiki** on any saved note to watch a **live streaming progress bar** as it indexes into your Personal Notes Wiki. Use **Ask Wiki** to search compact passages across both compiled wiki references and raw transcripts (supporting EN/JA/ZH), remix ideas, and click `[Title, YYYY-MM-DD]` citation pills with live retrieval/thinking progress updates and automatic context budgeting so local AI never hits `HTTP 500` overflows. Click the trash-can icon in the left **Archive Sidebar** to delete a saved note and clean up its synced wiki files.

### Two-Pass Studio Recording (Live Preview vs. High Accuracy)

Recording in **Studio** now uses a fast, safe **two-pass workflow** so you can see words appear while you talk without risking your full-quality audio file:

```mermaid
flowchart LR
    Mic["🎙️ Microphone"] --> MR["Full Audio Recorder\n(Always Saved Decoupled)"]
    Mic --> Tap["Adaptive-VAD Live Tap\n(Pass 1: Live Speech Preview)"]
    Tap -->|"Local Mode (Air-Gapped)"| Tiny["SenseVoice-Small INT8 (:18082)\n(Fallback: whisper-tiny)"]
    Tap -->|"Cloud / Hybrid Mode"| Gem["Gemini Live WebSocket\n350 ms Non-Overlapping PCM"]
    Gem -.->|"On Error: 1-Way Fallback"| Tiny
    MR --> Choice{"Pass 2: Choose Polish Speed"}
    Choice -->|"Fast Path"| Fast["Polish Live Preview\n(Reuses live_transcript)"]
    Choice -->|"Full Batch STT"| Acc["Re-Transcribe & Polish\n(High Accuracy — large-v3-turbo)"]
```

- **Pass 1 — Live Speech Preview (while recording):** Shows finalized text in crisp dark ink and live tentative guesses (*interim* text) in soft italic, replaced in place as you finish each phrase. Your full audio recording runs on a completely separate track, so even if the preview disconnects, your clip still saves safely. You can also edit any clip's saved preview inline before running Stage 1.
- **Pass 2 — Choose Your Polish Path:**
  - **Polish Live Preview (Fast):** Reuses your saved (and editable) live transcript to skip batch speech-to-text (*STT*) and jump straight into AI cleanup. Any clip that doesn't have a live preview automatically falls back to batch STT.
  - **Re-Transcribe & Polish (High Accuracy):** Runs full batch transcription (`whisper-large-v3-turbo` locally or `gemini-3.5-transcribe` in Cloud) over your full audio clip for maximum accuracy before cleaning filler words.
- **Strict Local Privacy Lock:** In **Local Mode** (or when overriding a stage to Local), Live Preview uses offline **`SenseVoice-Small (INT8)` (`:18082`, with `whisper-tiny` safety fallback)** exclusively — **zero cloud calls** and **no browser Web Speech API** unless you explicitly opt in. It loads on demand when you start recording or listening and exits automatically when you're done, returning **100% of its RAM (`0 MB` idle)** to your computer.
- **One-Way Cloud → Local Fallback:** In **Cloud / Hybrid Mode**, if Gemini Live hits a quota limit, disconnect, or error mid-recording, VoiceNoteTaker switches seamlessly to local `SenseVoice-Small (INT8)` (or `whisper-tiny` if SenseVoice isn't installed) for the rest of that recording and shows a single amber notice badge with the real reason.

### Forgiving Teleprompter Voice Tracking (Adaptive-VAD)

Both **Studio Live Preview** and the **Teleprompter** share the same **Adaptive-VAD** (*Voice Activity Detection* — lightweight volume tracking that tells speech apart from pauses) audio engine:

- **Works on both quiet and hot microphones:** Instead of a fixed loudness cutoff, the microphone floor calibrates automatically so loud headsets and hot laptop mics still detect pauses cleanly instead of flooding the server nonstop.
- **Engine choices:**

| Engine | When Used | How Audio Is Sent | Privacy |
| :--- | :--- | :--- | :--- |
| **`Local SenseVoice-Small INT8` (`:18082`)** *(Default in Local Mode)* | Offline local tracking (auto-falls back to `whisper-tiny` if missing) | Low-latency overlapping sliding window in Teleprompter (**`1,400 ms` window / `650 ms` hop**, flushed on `250 ms` pause) via a fast-boot stdlib worker (`~2.8s` cold start) and `sherpa-onnx` INT8 | 100% offline, air-gapped (`0 MB` RAM when idle) |
| **`Local Whisper Tiny` (`:18082`)** *(Safety Fallback / Rollback)* | Automatic fallback or `VOICENOTE_LIVE_STT_ENGINE=whisper-tiny` | Overlapping sliding window in Teleprompter (`1,800 ms` window / `650 ms` hop) with fast non-looping CPU flags | 100% offline, air-gapped |
| **`Gemini Live` (`gemini-transcribe-live-1`)** | Cloud / Hybrid Mode | Continuous **non-overlapping 350 ms PCM** (*Pulse-Code Modulation* — raw uncompressed 16 kHz audio) frames + pause flush signal | Streams to Google Gemini (falls back one-way to Local on error) |
| **`Browser Web Speech API`** *(Optional Opt-In)* | Manual toggle only | Handled by your browser when you explicitly switch it on | Depends on your browser vendor |

- **Presentation-Safe Voice Tracking (Local & Cloud):** Whether you use **Local Mode** (`SenseVoice-Small INT8` / `whisper-tiny`) or **Cloud Mode** (`gemini-transcribe-live-1`), the Teleprompter focuses on the **meaningful topic words** you actually say instead of filler words or particles (`um`, `the`, `and`, `えーと`, `の`, `です`, `嗯`, `的`, etc.). Tentative (*interim*) guesses in Cloud Mode never move your script until a phrase is finalized.

```mermaid
flowchart LR
    Speak["🎙️ You Speak\n(Local or Cloud STT)"] --> Match{"Matches Script\nTopic Words?"}
    Match -->|"Next Line (+0 / +1)"| Track["✓ Tracking\n(Smooth Advance)"]
    Match -->|"Off-Script / Filler / Ad-Lib"| Hold["⏸ Off-Script — Holding\n(Screen Stays Put)"]
    Match -->|"Far Forward (+3+) or Earlier Line"| Relock["◎ Re-locking...\n(Step 1: Holds Still)"]
    Relock -->|"Next Line Confirms"| Jump["↷ Jump Committed\n(Shows Undo Jump Pill)"]
    Jump -->|"Click Undo / Z / Backspace"| Undo["↩ Back to Previous Line"]
```

| Safety Feature | What You See on Screen | Why It Helps Presenters |
| :--- | :--- | :--- |
| **Calm 3-State Status Pill & Direction Pills** | `Tracking` · `Off-Script — Holding` · `Re-locking...` plus auto-fading `Caught up +2` / `Stepped back -1` pills | Lets you tell at a glance whether the teleprompter is locked on, calmly waiting through an ad-lib (after **4 consecutive misses** so brief pauses don't flicker), catching up, or stepping back when you repeat a sentence. |
| **Language-Pinned SenseVoice** | Automatically pins `SenseVoice-Small INT8` to your script's language (`en` / `ja` / `zh`) instead of `auto` | Eliminates cross-language gibberish during live reads while keeping **strictly 1 model in RAM** (hot-swapping only if you switch script languages). |
| **Smooth Anti-Ping-Pong & Cumulative Buffering** | `2.2s` post-advance backward cooldown + `2-frame` rewind confirmation + `3.0s` rolling buffer | Prevents overlapping-audio echo snap-backs when advancing, stops stalls across sentence boundaries, and keeps closing quote marks attached to their sentences. |
| **Bidirectional Nearby Tracking (`-2` to `+3`)** | Smoothly steps back (`-1`/`-2`) or catches up (`+2`/`+3`) | Overlapping `650 ms` frames let you repeat a previous line or skip ahead briefly and re-lock in ~1.0–1.3s — without waiting for a global resync. |
| **Short-Sentence & Long-Passage Tuning** | Punchy transitions advance on 1 distinctive word; long paragraphs track progress continuously | Short lines (`"Let's begin."` / `"次に進みます。"`) never stall, and long passages keep the currently spoken portion centered. |
| **Ad-Lib Holding** | Stays gently on your current line | Coughs, filler words, jokes, or audience tangents won't yank the script away. After two off-script phrases, old tangent words are cleared so returning to the script snaps back cleanly. |
| **2-Step Propose → Confirm Far Jump** | `Re-locking...` on first match, jumps on second (`4+` lines away) | Protects against accidental jumps from a single random word match — **and** lets you self-recover anywhere across the whole script. |
| **One-Click Undo Jump** | Floating **Undo Jump** pill (auto-hides after 6s) | Made a jump you didn't want? Click **Undo Jump** (or press `Z` / `Backspace` while the pill is visible) to return to where you were. |
| **Presentation Safe vs. Strict Lock** | Live mode toggle inside Teleprompter controls | **Presentation Safe** (default) allows confident `+2/+3` catch-ups, `-1/-2` rewinds, and confirmed far jumps. **Strict Lock** allows only line-by-line `+0`/`+1` progress — ideal for formal speeches where auto-jumping is never desired. |
| **Annotation-Skipping Tracking** | Headings (`## ...`), bold titles & cues (`[Pause]`, `(Show slide)`, `【ヒント】`, `> Tip: ...`, `Slide: ...`) stay muted when stopped, auto-hide while tracking | Keeps your saved script cleanly annotated for reference while Voice Tracking, keyboard stepping, and WPM Auto-Scroll jump straight across non-spoken lines. Toggle **"Show annotations while tracking"** in the toolbar if you want muted headings visible while presenting. |
| **Manual Jump Protection** | Instant jump via click or Up/Down arrows (`500 ms` tracking cooldown) | Clicking a line clears stale audio still waiting in the queue and briefly ignores trailing old words (`500 ms` tracking cooldown; `0.9s` suppression in Cloud Mode) so the cursor never snaps back. |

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

Plus local speech-to-text (*STT*) models:
- **Pass 2 Studio Transcription (High Accuracy):** `ggml-large-v3-turbo.bin` (~1.51 GiB) on `:18081` — used when you click **Re-Transcribe & Polish**.
- **Pass 1 Live Preview & Teleprompter (Primary):** `models/sensevoice-small-int8/` (~228.5 MiB extracted: `model.int8.onnx` + `tokens.txt`) on `:18082` — powered by `sherpa-onnx` (**2×+ faster** than `whisper-tiny` with much cleaner Japanese, English, Chinese, Korean, and Cantonese recognition). Uses **`~600–632 MB` active RAM** during a session and drops back to **`0 MB` idle** as soon as you stop recording or close the Teleprompter.
- **Pass 1 Live Preview & Teleprompter (Fallback):** `ggml-tiny.bin` (~74 MiB) — kept automatically as a safety fallback and instant rollback target.

> [!IMPORTANT]
> **Need to roll back to `whisper-tiny`?**
> Set `VOICENOTE_LIVE_STT_ENGINE=whisper-tiny` before running `./start.sh` to force the legacy `whisper-tiny` engine on `:18082` without deleting any downloaded models.

### CPU-Tuned Defaults for Intel Macs & PCs

To keep memory usage and cold-start times reasonable on CPU-only machines (such as an Intel Core i5 Mac Mini), `start_llama.sh` and the in-app server manager automatically apply hardware-aware defaults:

| Machine Profile | Default `--ctx-size` | Default `--parallel` | Why |
| :--- | :---: | :---: | :--- |
| **<= 20 GB RAM** | `8192` | `1` (override via `LLAMA_PARALLEL`) | Single-slot mode gives you the full `8,192`-token context window instead of halving it to `4,096`. |
| **x86_64 CPU (> 20 GB RAM)** | `16384` (override via `LLAMA_CTX_SIZE`) | `1` (override via `LLAMA_PARALLEL`) | Single-slot mode doubles usable context (`8,192 -> 16,384`) and cuts KV-cache RAM in half. |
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

### Power Off Button in the Top Menu

You don't need to open a terminal just to free RAM after finishing your recording session. Click the **Power Off** icon button on the far right of the top navigation bar (next to the **Settings** gear):

1. **Confirmation Popup:** Shows a live list of **owned VoiceNoteTaker services** that will be stopped (the web app plus any `llama-server` / `whisper-server` started by VoiceNoteTaker). If a download or teleprompter session is active, you'll see a gentle amber warning first.
2. **EchoLearning Safety:** If you are reusing a shared server started by another app (such as **EchoLearning** on `:8080` or `:8081`), it is shown in a calm teal notice as **left running (shared)** and is never stopped.
3. **Clean Shutdown & Powered-Off Screen:** Confirming **Power Off All Services** shuts down every VoiceNoteTaker-owned process cleanly, pauses background health checks so no scary error flashes appear, and displays a calm **Powered Off** screen.
4. **Restart Anytime:** When you're ready to record again, run `./start.sh` (or `.\start.ps1` on Windows) and click **Reconnect**.

> [!TIP]
> **Powered Off Doesn't Cut Off Your Notes:** Your saved notes and Personal Notes Wiki stay 100% readable by **Google Antigravity**, **OpenAI Codex**, and **Claude Code** via the [VoiceNoteTaker MCP Bridge](#10-connecting-obsidian--ai-coding-tools-mcp-bridge) even while the web app and local AI servers are turned off.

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
| **Live STT Worker (`SenseVoice-Small` / `whisper-tiny`)** | `127.0.0.1:18082` | Starts on-demand only while Studio Live Preview or Teleprompter is active (ref-counted leases); exits immediately when idle to return **100% of RAM (`0 MB`)** to the OS. Uses `sensevoice-small-int8/` (~228.5 MiB) by default with `ggml-tiny.bin` (~74 MiB) fallback. |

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

In **Settings → Per-Task Model Routing**, changing any single task dropdown automatically flips your mode to **Hybrid** and sets the right local default (`whisper-large-v3-turbo` for **Transcription**, `sensevoice-small-int8` with `whisper-tiny` fallback for **Teleprompter**, and your selected `local_llm_tier` for the 4 text LLM tasks):

1. **Transcription** (`whisper-large-v3-turbo` or `gemini-3.5-transcribe`)
2. **Stage 1 Cleanup** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
3. **Stage 2 Structuring** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
4. **Manual Wiki Ingest** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
5. **Ask Wiki & Remix** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
6. **Teleprompter Alignment** (`sensevoice-small-int8` / `whisper-tiny` / Browser Web Speech API or `gemini-transcribe-live-1` / `gemini-3.5-transcribe-live`)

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
- **Streaming workflow timeout:** Uses an **activity-based idle timeout (`600s` with zero tokens/progress by default, configurable via `VOICENOTE_STREAM_IDLE_TIMEOUT_SEC`)** plus a generous **`3600s` safety ceiling** and a **`900s` local LLM read timeout**. As long as chunks complete or tokens stream in, long recordings finish cleanly.

### Local Mode Long-Script Structuring (Chunked Map-Reduce)

Long multi-clip recordings used to ask the local LLM to structure the entire script in one single non-streaming call — which could sit quiet for over `180s` on CPU and trip the idle timeout. Now Stage 2 **Structure** automatically adapts to script length:
- **Short / medium scripts:** Stream live tokens directly into the editor as the AI writes.
- **Long scripts:** Switch to **two-pass chunked Map-Reduce** (~650 words or ~1,600 CJK characters per segment):
  1. **Pass 1 (Map + Checkpoint):** Extracts key facts, examples, numbers, and takeaways from each segment into your chosen template sections, sending live progress heartbeats every ~2 seconds and checkpointing each finished segment to `data/sessions.db` so retries pick up where they left off.
  2. **Pass 2 (Reduce + Stream):** Synthesizes the combined section notes into one cohesive presentation script, streaming live tokens to the editor (with automatic OpenCC Traditional/Simplified script normalization for Chinese notes).

### Resilient Recent Saved Notes Sync

Your saved notes in `data/notes_wiki/raw/notes/` stay **editable while un-ingested** (`0644`), lock to **read-only (`0444`) upon ingestion**, and are protected against transient UI sync races:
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

## 9. Personal Notes Wiki: Save, Summary, Manual Ingest, Delete & Maintenance

Your finished scripts live inside `VoiceNoteTaker/data/notes_wiki/`, structured cleanly with `WikiTemplate`:

- **Reusable Script Templates (`Manage Templates`):** In **Studio → Stage 2**, click **Manage Templates** to open the built-in template manager. You can create new reusable templates, customize built-in templates, delete custom entries, or reset built-in templates back to their defaults — all persisted safely in `data/templates.json`. When using **Custom Outline**, follow the inline format guide (`One section per line: - Section Name: optional guidance`) or click **Insert Example** to populate a ready-to-edit outline.
- **Finalize & Save (Editable Draft First):** Clicking **Finalize & Save Note** writes an **Editable (Not Yet Ingested)** Markdown file (`0644`) to `data/notes_wiki/raw/notes/<id>.md` with YAML metadata (`title`, `date`, `language`, `template_used`, `tags`, `summary`, `ingestion_status: not_ingested`) and deletes temporary audio clips.
- **Edit Un-Ingested Saved Notes:** While a note shows **Editable (Not Yet Ingested)**, click **Edit Note** to open an inline editor for **Title**, interactive **Tag chips** (press Enter or comma to add), and **Markdown Content** with **Write / Preview** tabs. Closing or switching notes with unsaved edits opens an in-app confirmation modal. Saving updates the note cleanly via `PATCH /api/notes/{id}`, refreshes the sidebar immediately, and automatically clears any outdated quick-recall summary cache. Once you ingest the note, it becomes **Read-Only (Ingested)** (`0444`) so wiki citations stay intact.
- **Quick-Recall Content Summary:** Open any saved note and click **Generate Summary** (or **Regenerate Summary**) to get a concise **TL;DR**, **Key Topics** pill chips, and **Key Takeaways** rendered with the XSS-safe Markdown Reader — complete with a live progress bar, elapsed seconds, and automatic **Cloud → Local fallback** if Gemini hits a quota limit (`429`) or temporary outage (`503`). Summaries are saved in a separate sidecar cache (`data/note_summaries/<note_id>.json`) with a SHA-256 fingerprint so your original note file stays untouched (and editing an un-ingested note automatically clears the stale summary). Deleting a note automatically removes its cached summary too.
- **XSS-Safe Markdown Reader (`Formatted / Raw`):** Both **Note Detail** and **Ask Wiki** (including the Source Preview drawer) render notes through a zero-dependency, XSS-safe React Markdown reader supporting headings, fenced code blocks, blockquotes, lists, bold/italic/inline code, and clickable `[Title, YYYY-MM-DD]` citation pills. Toggle freely between **Formatted** and **Raw** views — **Copy Script**, **Copy Summary**, and **Copy Output** always copy the untouched raw Markdown.
- **Live Streaming Wiki Ingestion:** Open any saved note and click **Ingest into Wiki**. A live progress bar powered by Server-Sent Events (*SSE* — a lightweight one-way live update stream from the backend to your browser) via `POST /api/notes/{id}/ingest/stream` tracks each step (**Registering → Normalizing → Synthesizing → Applying → Complete**) with elapsed seconds and automatic fallback notices. Its badge updates from **Editable (Not Yet Ingested)** to **Read-Only (Ingested)** (`0444`).
- **Delete Saved Note (Synced Cleanup):** Hover any note in the left **Archive Sidebar** and click the trash-can button. An inline two-step **Confirm / Cancel** prompt (no browser popup) calls `DELETE /api/notes/{id}`, removes the raw note (whether editable or locked), deletes its synced `wiki/references/`, derived, catalog, and `data/note_summaries/` files, and rebuilds the wiki indexes cleanly.
- **Manual "Run Wiki Maintenance":** In **Settings**, click **Run Wiki Maintenance** to run health, index, and link checks across your personal wiki and view a plain-English report.
- **Ask Wiki Passage RAG, Cross-Lingual Translation & Context Reliability:** Instead of stuffing entire raw transcripts into one prompt, Ask Wiki searches **compact passages** across both compiled `wiki/references/` pages and `raw/notes/` transcripts using lightweight multilingual retrieval (supporting **English, Japanese, and Chinese** bigrams/phrases with per-note diversity). When you ask in a different language (for example, asking in **Traditional Chinese** about an **English** note), Ask Wiki automatically expands cross-lingual search keywords and translates the synthesized answer semantically into natural, native-speaker phrasing while keeping inline `[Note Title, YYYY-MM-DD]` citations intact. It automatically sizes context to fit your active AI's context window — using single-slot `llama-server --parallel 1` and a CPU-friendly default budget (**`1,800` tokens** on CPU-only machines, customizable via `VOICENOTE_LOCAL_ASK_BUDGET_TOKENS`). If a prompt ever approaches a limit, Ask Wiki trims lower-ranked passages and retries once cleanly. Any persistent error returns a clear, human-readable message immediately instead of an opaque `HTTP 500` or duplicate retry. Watch the live progress bar (`POST /api/wiki/ask/stream`) through **Searching → Context → Thinking → Verifying → Complete**, and click any inline `[Title, YYYY-MM-DD]` citation pill to preview the original source note.

---

## 10. Connecting Obsidian & AI Coding Tools (MCP Bridge)

Because `data/notes_wiki/` is plain Markdown, you can open it directly in **Obsidian** or connect your AI coding tools using **MCP** (*Model Context Protocol* — the open standard that lets AI assistants call local tools safely over a private `stdin`/`stdout` pipe).

| Target | Path | Purpose |
| :--- | :--- | :--- |
| **Your Personal Notes Wiki** | `VoiceNoteTaker/data/notes_wiki/` | Open as an Obsidian vault or query via the **`voicenotetaker`** MCP server. |
| **VoiceNoteTaker Developer Wiki** | `ADKWiki_Librarian/wikis/VoiceNoteTaker_wiki/` | Registered in `ADKWiki_Librarian` as `voicenotetaker_adk` for cross-tool developer queries (`wiki_query`). |

```mermaid
flowchart LR
    AI["AI Coding Tools\n(Antigravity / Codex / Claude Code)"] -->|"Stdio JSON-RPC 2.0\n(Zero open ports)"| MCP["voicenotetaker MCP Server\n(6 Read-Only + 1 Un-Ingested Edit Tool)"]
    MCP --> Notes["data/notes_wiki/raw/notes/*.md\n(0644 un-ingested / 0444 ingested)"]
    MCP --> Summaries["data/note_summaries/*.json\n(Cached TL;DR & Topics)"]
    MCP --> Wiki["data/notes_wiki/wiki/**/*.md\n(Read-only ingested wiki)"]
```

### Available MCP Tools & Resources

The `voicenotetaker` MCP server exposes **7 tools** (6 read-only + 1 controlled edit tool for un-ingested raw notes) and **3 read-only resources**:

| Tool / Resource | Mode | What It Does |
| :--- | :---: | :--- |
| `voicenotetaker_list_notes` | Read-Only | Browse or filter saved voice notes by keyword, language, tag, or ingestion status (includes cached `tldr` & `key_topics`). |
| `voicenotetaker_get_note` | Read-Only | Read the full structured script, metadata, `editable` flag, `content_sha256`, and cached Quick-Recall Summary for one saved note. |
| `voicenotetaker_search_wiki` | Read-Only | Search across your ingested `notes_wiki` and saved notes with citations and an `un_ingested_count` hint. |
| `voicenotetaker_list_wiki_pages` | Read-Only | List ingested Markdown pages inside `data/notes_wiki/wiki/` by category. |
| `voicenotetaker_read_wiki_page` | Read-Only | Read one synthesized wiki page with frontmatter and cited source note IDs. |
| `voicenotetaker_wiki_status` | Read-Only | Check vault health, note counts, ingested vs. un-ingested totals, and top tags. |
| `voicenotetaker_edit_raw_note` | Un-Ingested Only | Safely edit the `title`, `tags`, or `content` of an **un-ingested** raw note only. Supports `dry_run` unified-diff preview, `expected_sha256` optimistic concurrency, safe YAML serialization, stale summary cleanup, and logs metadata-only audit entries to `data/mcp_edit_audit.jsonl`. Set `VOICENOTE_MCP_ALLOW_EDIT=0` to disable it completely. |
| `voicenotetaker://wiki/status` | Resource | Resource URI returning vault overview and health JSON. |
| `voicenotetaker://notes/{note_id}` | Resource | Resource URI returning the Markdown content of a saved note. |
| `voicenotetaker://wiki/pages/{relative_path}` | Resource | Resource URI returning the Markdown content of an ingested wiki page. |

### Step-by-Step Setup: Antigravity, Codex & Claude Code

You can print ready-to-paste config snippets anytime using the CLI helper (or copy them from **Settings → AI Coding Tool Bridge (MCP)** inside VoiceNoteTaker):

```bash
VoiceNoteTaker/.venv/bin/python -B -m voicenotetaker.mcp_server --print-config
```

1. **Google Antigravity** (`~/.gemini/antigravity/mcp_config.json` — add manually; workspace tools never edit your home folder automatically):
   ```json
   {
     "mcpServers": {
       "voicenotetaker": {
         "command": "/Volumes/NINJA_EXT/PersonalApplications/ADKApplications/VoiceNoteTaker/.venv/bin/python",
         "args": ["-B", "-m", "voicenotetaker.mcp_server"],
         "env": { "PYTHONDONTWRITEBYTECODE": "1" }
       }
     }
   }
   ```
2. **OpenAI Codex** (already registered in workspace root `.codex/config.toml` — open `ADKApplications/` as the root):
   ```toml
   [mcp_servers.voicenotetaker]
   command = "VoiceNoteTaker/.venv/bin/python"
   args = ["-B", "-m", "voicenotetaker.mcp_server"]
   cwd = "."
   startup_timeout_sec = 10
   tool_timeout_sec = 30
   ```
3. **Claude Code** (already registered in workspace root `.mcp.json` — open `ADKApplications/` as the root):
   ```json
   {
     "mcpServers": {
       "voicenotetaker": {
         "command": "${CLAUDE_PROJECT_DIR}/VoiceNoteTaker/.venv/bin/python",
         "args": ["-B", "-m", "voicenotetaker.mcp_server"]
       }
     }
   }
   ```

### Security & Offline Guarantees

- **Works while powered off:** Reads your Markdown vault and summary cache directly from disk — no web server (`:8810`) or `llama-server` needed.
- **Strict edit boundaries & kill switch:** Ingested notes, compiled wiki pages, and deletion/ingestion actions remain strictly protected. `voicenotetaker_edit_raw_note` can only modify **un-ingested** raw notes, writes redacted metadata-only audit records (never note text or secrets) to `data/mcp_edit_audit.jsonl`, and supports `VOICENOTE_MCP_ALLOW_EDIT=0` to make any MCP client strictly read-only.
- **Zero secret exposure & path jail:** Never reads `data/.secrets/.gemini_api_key`, `.env` API keys, or audio files, and blocks any `..` path traversal or escaping symlinks.
- **Zero cloud cost or extra dependencies:** Pure Python standard-library stdio JSON-RPC 2.0; never calls Gemini APIs or opens a network port.

---

## 11. Optional LAN Remote Access, API Quick Reference & Troubleshooting

### Optional LAN / Tailscale Access
By default, VoiceNoteTaker binds strictly to `127.0.0.1:8810` (loopback-only) for security. If you want to open it from an iPad or phone on your private Tailscale or home LAN, use a local reverse proxy (or Tailscale Serve) pointing to `http://127.0.0.1:8810`.

### API Quick Reference

Key endpoints used by the Studio Live Preview, Teleprompter, and Two-Pass Polish workflow:

| Method / Protocol | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Service readiness status (includes `studio_live_ws: true` so the UI detects outdated backends cleanly). |
| `WS` | `/ws/studio/live-transcribe` | Persistent two-way WebSocket (*WS*) for Studio **Pass 1 Live Speech Preview** (`status`, `transcript` with `is_final`, `notice`, `flush`/`flushed`, `error`). |
| `WS` | `/ws/teleprompter` | Persistent two-way WebSocket for **Teleprompter Voice Tracking** (supports `tracking_mode` on `init`, live `set_tracking_mode`, manual `jump` with `epoch`, in-flight stale decode/cue protection, and `"cue"` payloads carrying `tracking_state`, `jumped_from`, `jump_epoch`, and `tracking_mode`). |
| `POST` | `/api/drafts/{draft_id}/clips` | Uploads a recorded audio clip; accepts optional `live_transcript` form field from Pass 1. |
| `PATCH` | `/api/drafts/{draft_id}/clips/{clip_id}` | Updates a clip's saved `live_transcript` inline before running Stage 1 polish. |
| `PATCH` | `/api/notes/{note_id}` | Updates `title`, `tags`, or `final_transcript` of an **un-ingested** saved note (supports `expected_sha256`; returns `409 Conflict` if already ingested, `412` on hash mismatch). |
| `POST` | `/api/drafts/{draft_id}/refine` | Runs Stage 1 **Refine**; accepts `transcription_source: "high_accuracy" \| "live_preview"` (default `"high_accuracy"`). |
| `POST` | `/api/drafts/{draft_id}/refine/stream` | Same Stage 1 **Refine** as Server-Sent Events (*SSE*) with live progress/token streaming and `transcription_source`. |

### Common Troubleshooting

| Symptom | Quick Fix |
| :--- | :--- |
| **"Preview unavailable" / WebSocket `403` after git rollback or update** | Your browser may be loading an outdated `frontend/dist/` bundle that doesn't match the running backend. Rebuild and restart: `cd frontend && npm run build && cd .. && ./stop.sh && ./start.sh`. |
| **Top bar says "Local AI Loading..."** | Normal on cold start — a 7 GB GGUF model can take 1–5 minutes to load on CPU. Wait for the pill to turn green before clicking Refine. |
| **Live Preview or Teleprompter feels slow during Local AI loading** | The on-demand live STT worker on `:18082` (`SenseVoice-Small INT8` via a fast-boot stdlib server) starts in **`~2.8s` cold** even on external USB drives and caps CPU usage to 4 threads on a 6-core CPU so it doesn't starve `llama-server`. Each overlapping sliding-window frame finishes quickly and falls back to `whisper-tiny` only if SenseVoice fails to load (with a visible UI notice). |
| **Ask Wiki returns a context-size error or feels slow on CPU** | Ask Wiki automatically budgets passages to **`1,800` tokens** on CPU-only machines (with single-slot `llama-server --parallel 1`). You can adjust this with `VOICENOTE_LOCAL_ASK_BUDGET_TOKENS` before running `./start.sh`, or switch Ask Wiki to **Cloud Gemini** in Settings. |
| **Want to switch back to `whisper-tiny` for live tracking** | Set `VOICENOTE_LIVE_STT_ENGINE=whisper-tiny` before running `./start.sh`. Your `ggml-tiny.bin` fallback stays intact so rollback is instant and requires no re-download. |
| **Hot or sensitive microphone never seems to pause** | VoiceNoteTaker uses **Adaptive-VAD** to auto-calibrate your room noise floor. Speak normally for a moment after hitting Record and leave a brief pause (`~0.5–0.9s`) between phrases; lowering OS input gain slightly also helps prevent clipping. |
| **Gemini hit quota (`429`) or fell back to Local** | You'll see an amber notice banner while Local AI finishes the step. Switch to **Smart Hybrid** (Local Whisper STT + Cloud LLM) to cut Gemini token usage by ~98%. |
| **Recording stopped automatically at `05:00`** | That's the **Gemini Free-Tier guardrail** protecting your clip from failing upload. Click **Record Another Clip** to continue, or switch to Local / Smart Hybrid for unlimited continuous recording. |
| **"Port 8810 is already in use"** | Run `./stop.sh` (or `.\stop.ps1`), or launch with `./start.sh --port 8820`. |
| **Local LLM says "Offline" in Health** | Make sure `Qwen3.5-9B-Q6_K.gguf` is in `models/` (or enable shared EchoLearning models in Settings) and run `./start.sh`. |
| **Recent Saved Notes looks empty after restart** | Wait a moment for the automatic retry banner, or click the **Refresh** button next to **Recent Saved Notes**. |
| **Microphone permission blocked** | Allow microphone access for `http://127.0.0.1:8810` in your browser site settings. |
| **Teleprompter shows `Off-Script — Holding` or `Re-locking...`** | Normal! It holds steady during filler words or ad-libs (after 4 consecutive misses, avoiding flicker) and waits for a second matching sentence before jumping (`Re-locking...`). Press **`Z` / `Backspace`** (or click **Undo Jump**) to revert an unwanted jump, or switch the controls toggle to **Strict Lock** for forward-only (`+0`/`+1`) speeches. |
| **Need to inspect live Teleprompter tracking diagnostics** | Set `VOICENOTE_TELEPROMPTER_TRACE=1` before running `./start.sh` to record opt-in tracking events (no raw audio or API keys) to `logs/teleprompter_trace.jsonl`. Leave it unset during normal use. |
| **Teleprompter doesn't advance** | Check the top-bar engine badge and live **`"Heard: ..."`** bar. In Local Mode it defaults to offline **`SenseVoice-Small INT8`** (with automatic `whisper-tiny` fallback if `models/sensevoice-small-int8/` isn't installed yet), or opt in to **Browser Web Speech API** / use **Up/Down arrow keys** or click any sentence to jump manually. |
| **Teleprompter switched from Cloud to Local mid-session** | That's the **session-level fallback latch** keeping your read uninterrupted when Gemini Live disconnects or hits quota. It stays on local tracking for the rest of the session instead of repeatedly retrying Cloud. |
| **Wiki health check shows warnings** | Open **Settings → Run Wiki Maintenance** to run safe index and link checks. |
