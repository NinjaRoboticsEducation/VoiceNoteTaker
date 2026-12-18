# 🎙️ VoiceNoteTaker — Your Private AI Voice Studio, Teleprompter & Personal Wiki
> **Record multi-clip voice notes, polish them into structured scripts, read them on a forgiving voice-tracked teleprompter, and build a private searchable knowledge base — powered by Local AI by default, with optional Google Gemini Cloud BYOK.**

[![Google ADK 2.x](https://img.shields.io/badge/Google_ADK-2.x_Architecture-4285F4?style=flat-square&logo=google)](https://github.com/google/adk-python)
[![Local Inference](https://img.shields.io/badge/Inference-100%25_Offline_Local-00C853?style=flat-square&logo=apple)](https://github.com/ggml-org/llama.cpp)
[![Whisper](https://img.shields.io/badge/ASR-Whisper_Large--v3--Turbo-FF6F00?style=flat-square)](https://github.com/ggml-org/whisper.cpp)
[![UI Languages](https://img.shields.io/badge/UI_Languages-EN_%7C_JA_%7C_繁體_%7C_简体-2d8b8b?style=flat-square)](#4-language-ui--speaking-language-guide)

---

## 📑 Table of Contents

- [1. What is VoiceNoteTaker?](#1-what-is-voicenotetaker)
  - [How the Studio Workflow Works](#how-the-studio-workflow-works)
  - [Why VoiceNoteTaker is Different](#why-voicenotetaker-is-different)
- [2. Hardware & Software Requirements](#2-hardware--software-requirements)
  - [Recommended Computer & Model Tiers](#recommended-computer--model-tiers)
- [3. One-Command Installation & Launch](#3-one-command-installation--launch)
  - [macOS (Intel & Apple Silicon)](#macos-intel--apple-silicon)
  - [Windows PC](#windows-pc)
  - [Stopping VoiceNoteTaker Safely](#stopping-voicenotetaker-safely)
- [4. Running Side-by-Side with EchoLearning vs. Standalone](#4-running-side-by-side-with-echolearning-vs-standalone)
- [5. Google Gemini Cloud (Optional BYOK)](#5-google-gemini-cloud-optional-byok)
  - [How to Get Your Gemini API Key (3 Steps)](#how-to-get-your-gemini-api-key-3-steps)
  - [Per-Task Model Routing](#per-task-model-routing)
- [6. 4-Language UI & Speaking Language Guide](#6-4-language-ui--speaking-language-guide)
- [7. Personal Notes Wiki: Save, Manual Ingest & Maintenance](#7-personal-notes-wiki-save-manual-ingest--maintenance)
- [8. Connecting Obsidian & AI Coding Tools](#8-connecting-obsidian--ai-coding-tools)
- [9. Optional LAN Remote Access & Troubleshooting](#9-optional-lan-remote-access--troubleshooting)

---

## 1. What is VoiceNoteTaker?

**VoiceNoteTaker** is a private, local-first voice studio for creators, engineers, and thinkers. Instead of losing great spoken ideas in scattered voice memos, you can record multiple takes, let AI clean up filler words and structure your script, read it back on a forgiving voice-tracked teleprompter, and save your finished notes into an organized personal wiki.

### How the Studio Workflow Works

```mermaid
flowchart LR
    A["🎙️ Record Multi-Clip\nVoice Takes"] --> B["✨ Stage 1: Refine\n(Clean Filler Words)"]
    B --> C["🧩 Stage 2: Structure\n(6 Script Templates)"]
    C --> D["📺 Read on Forgiving\nTeleprompter"]
    D --> E["🔒 Finalize & Save\n(raw/notes/ + Delete Audio)"]
    E --> F["📚 Manual Ingest\n& Ask Wiki"]
```

1. **Record Multiple Clips** — Capture one or more audio takes in the browser (reorder clips, preview audio, or delete bad takes before processing).
2. **Stage 1: Refine** — AI transcribes your clips and removes stutters, filler words, and false starts while keeping your exact voice and meaning. You can edit the draft freely.
3. **Stage 2: Structure** — Choose from 6 templates (**Default Hook → Middle → Ending**, **YouTube Tutorial**, **Reporting / Asset Overview**, **Short-Form 60s**, **Storytelling**, or **Custom Outline**) to organize your script.
4. **Teleprompter** — Launch the distraction-free **Ocean Depths** teleprompter. It follows your voice using lightweight local speech recognition, highlights the **next** sentence, and never breaks if you improvise off-script.
5. **Finalize & Save** — Saves your final note as a locked, read-only Markdown file in `data/notes_wiki/raw/notes/` and automatically deletes temporary audio recordings to save disk space.
6. **Manual Ingest & Ask Wiki** — Whenever you are ready, click **Ingest into Wiki** on any note to index it into your Personal Notes Wiki, then use **Ask Wiki** to search, remix, and cite your past ideas.

### Why VoiceNoteTaker is Different

| Feature | How VoiceNoteTaker Handles It |
| :--- | :--- |
| **🔒 100% Private by Default** | Runs offline on your Mac or PC using `llama.cpp` and `whisper.cpp`. Audio is deleted as soon as you finalize a note. |
| **☁️ Gemini-Only Optional Cloud** | Want faster cloud transcription or reasoning? Add your own Google Gemini API key (`0600` local vault). No OpenAI keys or subscriptions required. |
| **🧩 You Stay in Control** | Pauses after Stage 1 cleanup and Stage 2 structuring so you can edit every word, and never auto-ingests notes without your click. |
| **🤝 Plays Nice with EchoLearning** | Automatically shares `EchoLearning`'s running `llama-server` (`:8080`) and model folder so you don't waste RAM or disk space. |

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

Your browser opens automatically at **`http://127.0.0.1:8810`**.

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

`stop.sh` and `stop.ps1` stop **only** the child processes started by VoiceNoteTaker (tracked in `.pids/`) and never interrupt `EchoLearning` or other apps.

---

## 4. Running Side-by-Side with EchoLearning vs. Standalone

VoiceNoteTaker is designed to coexist cleanly with **EchoLearning** on the same machine, or run completely standalone on another Mac or Windows PC:

```mermaid
flowchart TD
    Start["./start.sh"] --> CheckLlama{"Is Qwen3.5 llama-server\nrunning on :8080?"}
    CheckLlama -->|"Yes (e.g., EchoLearning)"| ReuseLlama["✓ Reuse :8080 Read-Only\n(Zero extra RAM!)"]
    CheckLlama -->|"No, port :8080 is free"| LaunchLlama["🚀 Start llama-server on :8080"]
    CheckLlama -->|"Occupied by another app"| FallbackLlama["🚀 Start llama-server on :18080"]

    Start --> CheckWhisper{"Is whisper-server\nrunning on :8081?"}
    CheckWhisper -->|"Yes"| ReuseWhisper["✓ Reuse :8081 Read-Only"]
    CheckWhisper -->|"No"| LaunchWhisper["🚀 Start VoiceNoteTaker Whisper on :18081"]
```

| Service | Default Port | Coexistence Behavior |
| :--- | :--- | :--- |
| **VoiceNoteTaker Web App & API** | `127.0.0.1:8810` | Dedicated port (single-port FastAPI + React UI). |
| **Local LLM (`llama-server`)** | `127.0.0.1:8080` | Reuses healthy Qwen3.5 on `:8080` read-only; falls back to `:18080` if `:8080` is used by a non-Qwen app. |
| **Studio Whisper (`whisper-server`)** | `127.0.0.1:18081` | Reuses `:8081` read-only if healthy; otherwise launches on `:18081`. |
| **Teleprompter Whisper** | `127.0.0.1:18082` | Starts on-demand with `ggml-tiny.bin` (~75 MiB) only while teleprompter listening is active. |

---

## 5. Google Gemini Cloud (Optional BYOK)

VoiceNoteTaker works 100% offline with Local AI. If you want faster cloud transcription or Gemini reasoning, you can connect your own **Google Gemini API key** (BYOK — Bring Your Own Key).

### How to Get Your Gemini API Key (3 Steps)

1. Open [Google AI Studio](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key** and copy the key (starts with `AIza...`).
3. In VoiceNoteTaker, open the **Onboarding Wizard** or **Settings → Cloud AI (Google Gemini)**, paste your key, and click **Save & Test Key**.

> [!NOTE]
> Your API key is saved locally with strict `0600` owner-only permissions in `data/.secrets/.gemini_api_key`. It is never written to logs, wiki notes, or browser localStorage.

### Per-Task Model Routing

In **Settings → Per-Task Model Routing**, you can choose **Local** or **Google Gemini** independently for each of the 6 studio tasks:
1. **Transcription** (`whisper-large-v3-turbo` or `gemini-3.5-transcribe` / `gemini-2.5-flash`)
2. **Stage 1 Cleanup** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
3. **Stage 2 Structuring** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
4. **Manual Wiki Ingest** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-3.1-flash-lite`)
5. **Ask Wiki & Remix** (`Qwen3.5-9B` or `gemini-4-hydrogen` / `gemini-2.5-pro`)
6. **Teleprompter Alignment** (`whisper-tiny` or `gemini-3.5-transcribe-live`)

---

## 6. 4-Language UI & Speaking Language Guide

VoiceNoteTaker keeps your **interface language** and **speaking language** completely separate:

- **UI Language (Top Bar & Settings):** Switch instantly between **English**, **日本語**, **繁體中文**, and **简体中文** at any time without losing your draft.
- **Speaking Language (Pre-Recording Selector):** Choose the language you are speaking (`English`, `日本語`, `繁體中文`, or `简体中文`) before recording so Whisper and Chinese script normalization (`OpenCC` Traditional ↔ Simplified) stay accurate.

---

## 7. Personal Notes Wiki: Save, Manual Ingest & Maintenance

Your finished scripts live inside `VoiceNoteTaker/data/notes_wiki/`, structured cleanly with `WikiTemplate`:

- **Finalize & Save (Raw Only):** Clicking **Finalize & Save Note** writes a locked (`0444` read-only) Markdown file to `data/notes_wiki/raw/notes/<id>.md` with YAML metadata (`title`, `date`, `language`, `template_used`, `tags`, `summary`, `ingestion_status: not_ingested`) and deletes temporary audio clips.
- **Manual "Ingest into Wiki":** Open any saved note and click **Ingest into Wiki** whenever you want to synthesize and link it into `wiki/references/` and `wiki/index.md`. Its badge updates from **Not Yet Ingested** to **Ingested**.
- **Manual "Run Wiki Maintenance":** In **Settings**, click **Run Wiki Maintenance** to run health, index, and link checks across your personal wiki and view a plain-English report.
- **Ask Wiki & Remix:** Search across your notes, generate new scripts from past ideas, and click any inline `[Title, YYYY-MM-DD]` citation to inspect the original source note.

---

## 8. Connecting Obsidian & AI Coding Tools

Because `data/notes_wiki/` is plain Markdown, you can open it directly in **Obsidian** or point AI coding tools at it:

| Target | Path | Purpose |
| :--- | :--- | :--- |
| **Your Personal Notes Wiki** | `VoiceNoteTaker/data/notes_wiki/` | Open as an Obsidian vault or read with Antigravity / Codex / Claude Code. |
| **VoiceNoteTaker Developer Wiki** | `ADKWiki_Librarian/wikis/VoiceNoteTaker_wiki/` | Registered in `ADKWiki_Librarian` as `voicenotetaker_adk` for cross-tool developer queries (`wiki_query`). |

---

## 9. Optional LAN Remote Access & Troubleshooting

### Optional LAN / Tailscale Access
By default, VoiceNoteTaker binds strictly to `127.0.0.1:8810` (loopback-only) for security. If you want to open it from an iPad or phone on your private Tailscale or home LAN, use a local reverse proxy (or Tailscale Serve) pointing to `http://127.0.0.1:8810`.

### Common Troubleshooting

| Symptom | Quick Fix |
| :--- | :--- |
| **"Port 8810 is already in use"** | Run `./stop.sh` (or `.\stop.ps1`), or launch with `./start.sh --port 8820`. |
| **Local LLM says "Offline" in Health** | Make sure `Qwen3.5-9B-Q6_K.gguf` is in `models/` (or `VOICENOTE_MODELS_DIR` in `.env` points to `../EchoLearning/models`) and run `./start.sh`. |
| **Microphone permission blocked** | Allow microphone access for `http://127.0.0.1:8810` in your browser site settings. |
| **Teleprompter doesn't advance** | Ensure `ggml-tiny.bin` is downloaded in `models/`, or use the **Up/Down arrow keys** / click any sentence to jump manually. |
| **Wiki health check shows warnings** | Open **Settings → Run Wiki Maintenance** to run safe index and link checks. |
