# VoiceNoteTaker — Chrome Extension (v1.0 Alpha)

**Turn rough spoken ideas into natural presentation scripts, read them smoothly under your webcam, and build a private local notes wiki that AI coding tools can query.**

VoiceNoteTaker Chrome Extension lives right inside Chrome's side panel—no desktop server, no required accounts, and no cloud upload needed to get started. It supports **English (`en`)**, **Japanese (`ja`)**, **Traditional Chinese (`zh-Hant`)**, and **Simplified Chinese (`zh-Hans`)**.

> **Quick Jargon Decoder (Plain-English Glossary)**
> - **MV3 (Manifest V3):** Chrome's modern extension format with stricter privacy and security rules.
> - **WASM (WebAssembly):** A way for browsers to run fast offline speech software right on your computer without installing extra apps.
> - **OPFS (Origin Private File System):** A private storage locker inside Chrome that holds large offline files (like the speech model) so you only download them once.
> - **BYOK (Bring Your Own Key):** Optionally pasting your own Google Gemini or OpenAI API key so the extension talks directly to them—nothing passes through a middleman server.
> - **PiP (Document Picture-in-Picture):** A tiny floating window that stays on top of other apps so you can place your script right below your webcam.
> - **MCP (Model Context Protocol):** A standard plug that lets AI coding tools (like Claude Code, OpenAI Codex, or Google Antigravity) read your local notes folder safely.

---

## Table of Contents

1. [How It Works (Visual Overview)](#how-it-works-visual-overview)
2. [Feature Tiers at a Glance](#feature-tiers-at-a-glance)
3. [Local Build & Chrome Setup](#local-build--chrome-setup)
4. [Offline Voice Setup (SenseVoice-Small WASM)](#offline-voice-setup-sensevoice-small-wasm)
5. [AI Polishing Modes & Presentation Templates](#ai-polishing-modes--presentation-templates)
6. [Forgiving Teleprompter & Under-Camera PiP](#forgiving-teleprompter--under-camera-pip)
7. [Personal Notes Library & Optional Local Notes Wiki](#personal-notes-library--optional-local-notes-wiki)
8. [AI Coding Tool Integration (MCP Bridge)](#ai-coding-tool-integration-mcp-bridge)
9. [Testing, Security & Privacy Guarantees](#testing-security--privacy-guarantees)
10. [Troubleshooting & FAQ](#troubleshooting--faq)

---

## How It Works (Visual Overview)

The extension is organized around **three simple tabs**: **Studio** (record & polish), **Teleprompter** (present naturally), and **Wiki & Settings** (library, Ask My Notes, AI/voice settings, and optional local folder sync).

```mermaid
flowchart LR
    subgraph Capture["1. Studio (Prep & Polish)"]
        A["Speak or Upload Audio\n(15-min auto-split cap)"] --> B["Speech-to-Text\nSenseVoice WASM (offline)\nor Web Speech fallback"]
        B --> C["Stage 1: Cleanup Draft\n(Free Local / Gemini / OpenAI)"]
        C --> D["Stage 2: Spoken Script\n(6 built-in templates)"]
    end

    subgraph Present["2. Teleprompter"]
        D --> E["Forgiving Voice Tracker\nPresentation or Strict Lock"]
        E --> F["Under-Camera PiP Window\nFloats above Zoom / Meet"]
    end

    subgraph Library["3. Wiki & Settings"]
        D --> G["Saved Notes Library\n(Private IndexedDB)"]
        G -->|"Optional folder link"| H["Local Notes Wiki\nraw/notes/ + wiki/references/"]
        H -->|"Zero-dependency mcp_server.py"| I["Claude Code · Codex · Antigravity\n(via MCP)"]
    end
```

---

## Feature Tiers at a Glance

Start completely free and offline—upgrade only the parts you want.

| Tier | What You Need | Voice Transcription | AI Script Polishing & Ask My Notes | Where Notes Live |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Free Local** *(default)* | Nothing—zero API keys, zero accounts | Offline SenseVoice-Small (WASM, one-time ~228 MB download) or built-in Web Speech fallback | Chrome Built-in AI (`LanguageModel`, when available) or 0 MB instant local cleanup rules | Inside Chrome's private IndexedDB storage |
| **Tier 2: BYOK Cloud** | Your own Gemini or OpenAI API key | Direct compressed audio upload to Gemini, or `gpt-4o-transcribe` → `whisper-1` fallback on OpenAI | Direct HTTPS to Gemini (`gemini-2.5-flash` default) or OpenAI (`gpt-4o-mini` default) | Still stored locally inside Chrome |
| **Tier 3: Local Notes Wiki** | Picking a folder on your computer | Same as Tier 1 or 2 | Same as Tier 1 or 2, plus manual **"Ingest to Wiki"** reference synthesis | Plain Markdown files in `raw/notes/`, `wiki/references/`, and `wiki/index.md` |
| **Tier 4: AI Developer MCP** | Python 3 + downloaded `mcp_server.py` | Same as Tier 1 or 2 | Your AI coding assistant queries your notes directly | Read-only MCP bridge over your Tier 3 local wiki folder |

---

## Local Build & Chrome Setup

> **Note:** This build is a local v1.0 Alpha unpacked extension (`dist/` is **~15 MB**, including the bundled `sherpa-onnx` WASM runtime).

### Step 1 — Build the extension locally

Open a terminal inside `VoiceNoteTaker/ChromeExtension/` and run:

```bash
npm install
npm run build
```

Running `npm run build` automatically copies the zero-dependency [`mcp_server.py`](../src/voicenotetaker/mcp_server.py) helper into `public/assets/mcp_server.py` (via `scripts/copy_mcp_asset.mjs`) and outputs the ready-to-load extension to `VoiceNoteTaker/ChromeExtension/dist/`.

### Step 2 — Load it into Google Chrome

1. Open Chrome and navigate to `chrome://extensions`.
2. Turn **on** **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the `VoiceNoteTaker/ChromeExtension/dist/` folder.
5. Click the **Extensions** puzzle icon in Chrome's toolbar and **pin** *VoiceNoteTaker — AI Teleprompter & Script Studio* for one-click access.
6. Click the VoiceNoteTaker icon to open the **Side Panel**.

### Step 3 — First-time microphone permission

Because Chrome side panels cannot always show the microphone permission popup directly, VoiceNoteTaker includes a dedicated helper page (`permission.html`):

1. The first time you click **Record** in the **Studio** tab (or press **Allow Microphone**), a small helper tab opens automatically.
2. Click **Allow** when Chrome asks for microphone access.
3. Close that tab and return to the Side Panel—your microphone is now remembered.

---

## Offline Voice Setup (SenseVoice-Small WASM)

VoiceNoteTaker can transcribe English, Japanese, Cantonese, Mandarin, and Korean completely offline inside a dedicated background worker using **SenseVoice-Small (INT8)** via the bundled `sherpa-onnx` WASM runtime (`public/wasm/`).

Open **Wiki & Settings → Settings → Offline Voice Model** and pick whichever option suits you:

### Option A — One-time online download (~228 MB)

1. Click **Download Offline Model**.
2. The extension streams `model.int8.onnx` (~228 MB) and `tokens.txt` (~308 KB) directly from the pinned Hugging Face repository (`csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`) into Chrome's private **OPFS** cache.
3. A progress bar shows download progress, and you can cancel at any time.
4. Once downloaded, both files are automatically checked against their **SHA-256 checksums** to confirm they arrived intact.

### Option B — Reuse files from a desktop VoiceNoteTaker install (No download!)

Already have VoiceNoteTaker desktop? Save bandwidth by importing your existing files:

1. In the **Offline Voice Model** card, choose **Import Local Model Files**.
2. Select your existing **`model.int8.onnx`** and **`tokens.txt`**.
3. The extension copies them into Chrome's OPFS cache and verifies their checksums locally.

### Automatic Web Speech API fallback

If you haven't downloaded the offline model yet (or prefer zero extra disk usage), keep **Speech Engine** set to **`auto`**. VoiceNoteTaker automatically falls back to Chrome's built-in **Web Speech API** so you can start dictating right away. You can also force `sensevoice_wasm` or `web_speech` manually in Settings, or click **Clear Cache** anytime to free up the ~228 MB.

> **15-minute clip safety cap:** When recording in the **Studio** tab, a gentle reminder appears at **14:30** and the recorder automatically splits and restarts at **15:00** so long talks stay reliable and easy to reorder or replay.

---

## AI Polishing Modes & Presentation Templates

VoiceNoteTaker turns messy spoken notes into **natural, breathable spoken scripts**—no stiff bullet lists, dash definitions, or robotic phrasing.

### Choose your AI mode in **Wiki & Settings → Settings**

| Mode | Setup Steps | Privacy Guarantee |
| :--- | :--- | :--- |
| **Free Local (`local_free`)** | Default—no setup needed. If your Chrome supports **Chrome Built-in AI** (`LanguageModel`), click the download/enable button in Settings to trigger the browser's one-time on-device model download. Otherwise, instant 0 MB local cleanup rules run automatically. | **100% on-device.** Nothing leaves your browser. |
| **Gemini BYOK (`gemini`)** | Paste your Google Gemini API key, pick a model (`gemini-2.5-flash` default, `gemini-2.5-pro`, `gemini-2.5-flash-lite`, or a custom model ID), and click **Test Connection**. | Sent **only** to `https://generativelanguage.googleapis.com` using the `x-goog-api-key` header (never in the URL). Keys are stored only in `chrome.storage.local` (never synced) and redacted in error messages. |
| **OpenAI BYOK (`openai`)** | Paste your OpenAI API key, pick a model (`gpt-4o-mini` default, `gpt-4o`, `gpt-4.1-mini`, `gpt-4.1`, or a custom model ID), and click **Test Connection**. | Sent **only** to `https://api.openai.com` using `Authorization: Bearer`. Audio uses `gpt-4o-transcribe` with automatic fallback to `whisper-1`. Keys stay in `chrome.storage.local` only. |

### The 6 built-in presentation templates

In **Studio**, polish happens in two quick steps: **Stage 1 (Cleanup Draft)** gives you an editable transcript with filler words removed, and **Stage 2 (Structuring)** shapes it into one of six spoken-script templates:

| Template | ID | Best For | Structure |
| :--- | :--- | :--- | :--- |
| **Default (Hook → Middle → Ending)** | `default_hook_middle_end` | Everyday talks and updates | Opening Hook → Main Story & Key Points → Closing Takeaway |
| **YouTube Tutorial** | `youtube_tutorial` | How-to videos and demos | Opening Hook & Why It Matters → Quick Setup Overview → Walkthrough → Practical Tips & Pitfalls to Avoid → Wrap-Up & Next Step |
| **Reporting / Asset Overview** | `reporting_asset_overview` | Team readouts & briefings | Bottom Line Up Front → Key Wins & Numbers → Closer Look at the Details → What Comes Next |
| **Short-Form Video (60s)** | `short_form_60s` | Reels, Shorts, and quick pitches | Opening Hook → Core Insight → Punchline & Call to Action |
| **Storytelling** | `storytelling` | Keynotes & personal stories | Setting the Scene → The Challenge → The Turning Point → What I Learned |
| **Custom Outline** | `custom` | Your own custom structure | Provide any outline sections you like |

Click **Manage Templates** in Studio to customize built-in templates, create your own reusable templates, or reset defaults anytime.

---

## Forgiving Teleprompter & Under-Camera PiP

Click **Open in Teleprompter** from any polished script (or paste your own script directly into the **Teleprompter** tab).

- **Speaks like a human, tracks like a pro:** Headings (`## ...`) and stage cues (`[Cue: ...]` or `> Hint: ...`) are displayed visually for context while the voice tracker **automatically skips them** and tracks only speakable lines.
- **Handles ad-libs gracefully:** A rolling speech buffer, multilingual matching (`en`, `ja`, `zh-Hant`, `zh-Hans`), and Japanese filler stripping keep your place even if you pause, rephrase, or skip a sentence.
- **Presentation vs. Strict Lock:**
  - **Presentation mode** *(default)*: Smoothly follows you nearby (`[-2..+3]` lines) and jumps cleanly when you intentionally skip ahead (confirmed over 2 chunks, with an **Undo Jump** button).
  - **Strict Lock mode**: Holds your current line firmly unless you say the next expected words or manually move—great for exact legal or scripted reads.
- **Comfortable reading controls:** Pick from **4 themes** (`navy`, `contrast`, `warm`, `seafoam`), adjust font size and scroll offset, or flip **Mirror Mode** for physical teleprompter glass.

### Floating your script under your webcam (Document PiP)

1. Click **Pop Out Under Camera** in the **Teleprompter** tab.
2. Chrome opens a compact floating **520 × 220** Picture-in-Picture window synced live with your main teleprompter.
3. Drag it straight to the top center of your screen right under your webcam so you keep natural eye contact during Zoom, Google Meet, or recorded videos.

*(If your browser version does not support Document Picture-in-Picture, the extension gracefully keeps everything working smoothly inside the Side Panel.)*

---

## Personal Notes Library & Optional Local Notes Wiki

All saved notes live privately in Chrome's **IndexedDB** inside **Wiki & Settings → Saved Notes**. You can search/filter notes, export any note as Markdown (`.md`), and use **Ask My Notes** to synthesize answers across your library with **clickable verified citations**.

### Turning on the Optional Local Notes Wiki

If you want plain Markdown copies of your notes on your computer (or want AI coding tools to read them), turn on **Local Notes Wiki** in **Wiki & Settings → Settings**:

1. Toggle **Enable Local Notes Wiki** on.
2. Click **Choose Local Folder** and pick (or create) an empty folder—for example, `~/Documents/VoiceNotesWiki`.
3. VoiceNoteTaker creates the exact folder layout shared with the desktop app and `mcp_server.py`:
   ```text
   VoiceNotesWiki/
   ├── raw/
   │   └── notes/
   │       └── <note-id>.md          # Immutable raw transcript + YAML frontmatter
   └── wiki/
       ├── index.md                  # Generated catalog of ingested wiki pages
       └── references/
           └── <note-id>.md          # Synthesized reference page after "Ingest to Wiki"
   ```
4. **Immutable raw notes:** Once a note is written to `raw/notes/`, it is never silently overwritten. After you click **Ingest to Wiki** on a note, it is locked from edits so your original transcript stays trustworthy.

### Reconnecting permissions after restarting Chrome

For security, Chrome forgets folder write access whenever you restart the browser. When you reopen VoiceNoteTaker:

1. A **Reconnect Local Wiki** banner appears automatically in **Wiki & Settings**.
2. Click **Reconnect**, then click **Allow** in Chrome's permission prompt.
3. Your saved folder handle is reused immediately—you do not need to hunt for the folder again.

---

## AI Coding Tool Integration (MCP Bridge)

Once **Local Notes Wiki** is enabled, the **MCP Bridge** panel appears automatically in **Wiki & Settings → Settings**.

### Step 1 — Save the zero-dependency `mcp_server.py`

Click **Download `mcp_server.py`** inside the MCP Bridge panel and save it somewhere easy to find (for example, `~/Downloads/mcp_server.py`). It uses only Python 3's standard library—**no `pip install` required**—and exposes:

- `voicenotetaker_list_notes` — List your saved Markdown notes and ingestion status.
- `voicenotetaker_get_note` — Read a specific note's title, tags, language, template, and final transcript.
- `voicenotetaker_list_wiki_pages` — List synthesized wiki reference pages.
- `voicenotetaker_read_wiki_page` — Read a specific wiki page with its citations and source mapping.

### Step 2 — Paste the config for your AI coding tool

Replace `/Users/YOU/Documents/VoiceNotesWiki` with your chosen Local Wiki folder and `/Users/YOU/Downloads/mcp_server.py` with where you saved `mcp_server.py`.

> **Important:** Both `VOICENOTE_DATA_DIR` and `VOICENOTE_WIKI_DIR` must point to your chosen Local Wiki folder so `mcp_server.py` finds both `raw/notes/` and `wiki/`.

#### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "voicenotetaker": {
      "command": "python3",
      "args": ["/Users/YOU/Downloads/mcp_server.py"],
      "env": {
        "VOICENOTE_DATA_DIR": "/Users/YOU/Documents/VoiceNotesWiki",
        "VOICENOTE_WIKI_DIR": "/Users/YOU/Documents/VoiceNotesWiki"
      }
    }
  }
}
```

#### OpenAI Codex (`.codex/config.toml`)

```toml
[mcp_servers.voicenotetaker]
command = "python3"
args = ["/Users/YOU/Downloads/mcp_server.py"]

[mcp_servers.voicenotetaker.env]
VOICENOTE_DATA_DIR = "/Users/YOU/Documents/VoiceNotesWiki"
VOICENOTE_WIKI_DIR = "/Users/YOU/Documents/VoiceNotesWiki"
```

#### Google Antigravity (`~/.gemini/antigravity/mcp_config.json`)

```json
{
  "mcpServers": {
    "voicenotetaker": {
      "command": "python3",
      "args": ["/Users/YOU/Downloads/mcp_server.py"],
      "env": {
        "VOICENOTE_DATA_DIR": "/Users/YOU/Documents/VoiceNotesWiki",
        "VOICENOTE_WIKI_DIR": "/Users/YOU/Documents/VoiceNotesWiki"
      }
    }
  }
}
```

---

## Testing, Security & Privacy Guarantees

### Developer verification commands

Run all commands from inside `VoiceNoteTaker/ChromeExtension/`:

| Command | What It Checks |
| :--- | :--- |
| `npm run lint` | TypeScript type checking (`tsc --noEmit`) — verifies 0 errors |
| `npm run test:i18n` | Ensures 100% non-empty key parity across `en`, `ja`, `zh-Hant`, and `zh-Hans` (328 keys each) |
| `npm test` | Runs the Vitest suite (28 unit tests across teleprompter matching, SenseVoice cleaning, live audio capture, AI router, citation verification, and Markdown/MCP compatibility) |
| `npm run build` | Copies `mcp_server.py` into `public/assets/` and produces the production MV3 bundle in `dist/` |

### Minimal Manifest V3 permissions

Inspect [`public/manifest.json`](public/manifest.json)—VoiceNoteTaker intentionally asks for the bare minimum:

- **`permissions`:** ONLY `["sidePanel", "storage"]` (no `activeTab`, no `tabCapture`, no `offscreen`).
- **`host_permissions`:** ONLY:
  - `https://generativelanguage.googleapis.com/*` (optional Gemini BYOK)
  - `https://api.openai.com/*` (optional OpenAI BYOK)
  - `https://huggingface.co/*` and `https://*.hf.co/*` (optional one-time SenseVoice model download)
  - Never `<all_urls>`.
- **Content Security Policy:** `script-src 'self' 'wasm-unsafe-eval'; object-src 'self';` (no remote scripts, no `eval()`, no `new Function()`, no `dangerouslySetInnerHTML`, no `innerHTML`, and no `window.confirm()`).
- **API keys:** Stored only in `chrome.storage.local` (never Chrome Sync) and sent only via request headers (`x-goog-api-key` for Gemini, `Authorization: Bearer` for OpenAI).

---

## Troubleshooting & FAQ

### The Side Panel won't record audio
Click the **Allow Microphone** prompt in Studio (which opens `permission.html` in a normal browser tab), click **Allow**, close that tab, and try recording again. Also verify Chrome itself has microphone access in your operating system's Privacy settings.

### Offline SenseVoice download fails or says "insufficient quota"
The one-time download needs roughly **250 MB of free browser storage** (plus an active connection to Hugging Face). You can either free up disk space and retry, **import local `model.int8.onnx` + `tokens.txt` files** from a desktop install, or leave the speech engine on **`auto`** to use Chrome's built-in Web Speech API.

### My Local Notes Wiki shows "Reconnect Local Wiki" every time I open Chrome
That is normal Chrome security behavior for local folder handles. Click **Reconnect → Allow** once per browser session and your saved folder reconnects right away.

### Can I use my notes without setting up MCP or API keys?
Yes. **Tier 1 (Free Local)** gives you recording, offline speech-to-text, script polishing, all 6 templates, the forgiving voice-tracked teleprompter, under-camera PiP, and a private searchable notes library with zero keys and zero extra setup.

### "Pop Out Under Camera" says Picture-in-Picture is unavailable
Update to a current desktop version of Google Chrome (which supports the Document Picture-in-Picture API). You can still use every teleprompter feature right inside the Side Panel.

### Build shows a chunk-size warning (`> 500 kB`)
This is an informational Vite warning about the bundled side panel (`~1.40 MB`) and worker (`~1.20 MB`) scripts. It does **not** affect Manifest V3 loading or runtime behavior; total `dist/` size stays around **15 MB**.

---

*Built as a local-first companion to VoiceNoteTaker Desktop. Your desktop app files remain completely untouched.*
