# VoiceNoteTaker Application Agent Workflow

This is the application-level adapter for `VoiceNoteTaker`. It inherits all team workflow policies, tiered approval gates, lifecycle MCP/skill routing rules, browser support standards, and safety boundaries from [../AGENTS.md](../AGENTS.md).

For full cross-tool setup and architecture guidance, see [../DevelopmentDoc/ADKWorkflow/](../DevelopmentDoc/ADKWorkflow/).

---

## 1. Registered Wiki Binding

- **Registered Wiki ID:** `voicenotetaker_adk`
- **Wiki Path:** `ADKWiki_Librarian/wikis/VoiceNoteTaker_wiki/`
- **Querying Knowledge:** Query documentation and verified claims via `wikimanager` MCP (`wiki_query`) or CLI (`python3 -B ../ADKWiki_Librarian/manager.py query voicenotetaker_adk "<terms>"`).
- **Updating Knowledge:** Maintain scoped developer evidence using `adk-wiki-update` under the native schema-v2 reviewable plan lifecycle.

---

## 2. Architecture & Runtime Specifications

- **Declared & Locked ADK Version:** `google-adk==2.17.0` (managed via `pyproject.toml` and `uv.lock`)
- **Key Architecture Patterns:** ADK 2.x `Workflow`, `@node`, `LlmAgent`, `App`, `ResumabilityConfig`, `DatabaseSessionService` (`sqlite:///data/sessions.db`), `RequestInput` HITL pauses, and `ToolContext` read-only Personal Notes Wiki tools
- **Hybrid Model Router:**
  - Local LLM: `LiteLlm` connecting to shared `llama-server` (`http://127.0.0.1:8080/v1`, fallback `18080`) with default `Qwen3.5-9B-Q6_K` (`enable_thinking=False`, `temperature=0.2`)
  - Local STT: Studio `whisper-server` (`ggml-large-v3-turbo.bin`, safe port `18081` or read-only `:8081` reuse) + on-demand teleprompter `whisper-server` (`ggml-tiny.bin`, port `18082`)
  - Cloud BYOK: Google Gemini ONLY via native ADK Gemini / `google-genai` (0600 key in `data/.secrets/.gemini_api_key`; NO OpenAI dependency)
- **Assigned Loopback Ports:**
  - VoiceNoteTaker Web App + FastAPI API (Single Port): `http://127.0.0.1:8810`
  - Frontend Dev Server (dev only): `http://127.0.0.1:8811`
  - Shared Local LLM (`llama-server`): `http://127.0.0.1:8080/v1` (fallback `18080`)
  - Studio Local Whisper (`whisper-server`): `http://127.0.0.1:18081` (or read-only `:8081`)
  - On-Demand Teleprompter Whisper: `http://127.0.0.1:18082`
- **Codebase Indexing:** `.serena` index present at application root

---

## 3. Verified Verification & Quality Commands

Always derive commands from the local environment. Run offline checks from `/Volumes/NINJA_EXT/PersonalApplications/ADKApplications/VoiceNoteTaker`:

```bash
# Linting & Formatting
uv run ruff check .
uv run ruff format --check .

# Static Type Checking
uv run mypy src

# Unit & Contract Tests
uv run pytest

# Dependency Security Audit
uv run pip-audit
```

Frontend checks (from `VoiceNoteTaker/frontend/`):
```bash
npm run lint
npm run test:i18n
npm run build
```

---

## 4. Application Safety & Process Boundaries

1. **Strict Process Ownership:** Track and manage only the server child processes spawned by this app (saved in `.pids/`). Never execute broad process termination commands (`pkill -f llama-server` or `killall whisper-server`). Never kill shared `:8080` or `:8081` listeners owned by `EchoLearning`.
2. **Loopback Only:** Never bind development servers to `0.0.0.0` by default. Bind strictly to `127.0.0.1`. External hosting requires separate user authorization.
3. **Secret Redaction:** Never commit credentials or write Gemini API keys into wiki notes, logs, or frontend bundles.
4. **Personal Notes Wiki Immutability:** `save_note` writes only locked (`0444`) Markdown files into `data/notes_wiki/raw/notes/<id>.md` and deletes temporary audio only after write verification; wiki ingestion and maintenance remain strictly manual user-triggered actions.
