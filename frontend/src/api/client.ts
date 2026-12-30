import type {
  AppSettings,
  AskWikiResult,
  DeleteNoteResult,
  DeleteTemplateResult,
  DraftState,
  FinalizeDraftResult,
  HealthStatus,
  IngestionStatus,
  IngestNoteResult,
  ModelDownloadStatus,
  NoteSummaryResult,
  NoteUpdatePayload,
  ProviderOverride,
  SavedNoteDetail,
  SavedNoteSummary,
  ShutdownResponse,
  SpeakingLanguage,
  SystemServicesStatus,
  TeleprompterPrepareResponse,
  TemplateDefinition,
  TemplateId,
  TemplatePayload,
  TranscriptionSource,
  WikiMaintenanceReport,
  WikiStats,
} from '@/types/api';

const API_BASE = '/api';

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!(init?.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const payload = (await response.json()) as { detail?: string; message?: string };
      detail = payload.detail || payload.message || detail;
    } catch {
      // keep HTTP status fallback
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export class SseStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseStreamError';
  }
}

export interface SseNoticePayload {
  event?: string;
  code?: string;
  task?: string;
  reason?: string;
  message?: string;
}

export interface SseEventHandlers {
  onProgress?: (payload: Record<string, unknown>) => void;
  onNotice?: (payload: SseNoticePayload) => void;
  onToken?: (text: string) => void;
  onPaused?: (draft: DraftState) => void;
  onDone?: (payload: Record<string, unknown>) => void;
  onError?: (message: string) => void;
}

async function consumeSse(
  url: string,
  body: unknown,
  handlers: SseEventHandlers,
): Promise<void> {
  const response = await fetch(`${API_BASE}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const err = (await response.json()) as { detail?: string };
      if (err.detail) detail = err.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';

    for (const frame of frames) {
      let eventType = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) continue;
      const rawData = dataLines.join('\n');
      let parsed: unknown = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // plain text data
      }

      let parsedObj: Record<string, unknown> | null = null;
      if (parsed && typeof parsed === 'object') {
        parsedObj = parsed as Record<string, unknown>;
      }
      const effectiveEvent =
        eventType !== 'message'
          ? eventType
          : typeof parsedObj?.event === 'string'
            ? parsedObj.event
            : 'message';

      if (effectiveEvent === 'progress' && parsedObj) {
        handlers.onProgress?.(parsedObj);
      } else if (effectiveEvent === 'notice' && parsedObj) {
        handlers.onNotice?.(parsedObj as SseNoticePayload);
      } else if (effectiveEvent === 'token') {
        if (typeof parsed === 'string') {
          handlers.onToken?.(parsed);
        } else if (parsedObj) {
          const obj = parsedObj as { text?: string; token?: string; delta?: string };
          handlers.onToken?.(obj.text ?? obj.token ?? obj.delta ?? '');
        }
      } else if (effectiveEvent === 'paused' && parsedObj) {
        const obj = parsedObj as { draft?: DraftState };
        handlers.onPaused?.(obj.draft ?? (parsedObj as unknown as DraftState));
      } else if (effectiveEvent === 'done' && parsedObj) {
        handlers.onDone?.(parsedObj);
      } else if (effectiveEvent === 'error') {
        const msg =
          typeof parsed === 'string'
            ? parsed
            : ((parsedObj as { message?: string; detail?: string })?.detail ??
              (parsedObj as { message?: string })?.message ??
              'Stream error');
        handlers.onError?.(msg);
        throw new SseStreamError(msg);
      }
    }
  }
}

export const apiClient = {
  // 1. Health & Hardware
  getHealth(): Promise<HealthStatus> {
    return requestJson<HealthStatus>('/health');
  },

  // 2. Settings, Gemini BYOK Vault, Model Downloads
  getSettings(): Promise<AppSettings> {
    return requestJson<AppSettings>('/settings');
  },

  patchSettings(patch: Record<string, unknown>): Promise<AppSettings> {
    return requestJson<AppSettings>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  saveGeminiKey(apiKey: string): Promise<{ configured: boolean; mask: string | null; source: string | null }> {
    return requestJson('/secrets/gemini', {
      method: 'POST',
      body: JSON.stringify({ api_key: apiKey }),
    });
  },

  testGeminiKey(apiKey?: string): Promise<{ ok: boolean; message: string; models_count: number }> {
    return requestJson('/secrets/gemini/test', {
      method: 'POST',
      body: JSON.stringify(apiKey ? { api_key: apiKey } : {}),
    });
  },

  clearGeminiKey(): Promise<{ configured: boolean; mask: string | null; source: string | null }> {
    return requestJson('/secrets/gemini', {
      method: 'DELETE',
    });
  },

  startModelDownload(payload: {
    model_ids: string[];
    include_whisper_tiny?: boolean;
    include_sensevoice?: boolean;
    reuse_echolearning?: boolean;
  }): Promise<{ job_id: string; status: string }> {
    return requestJson('/models/download', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getModelDownloadStatus(jobId: string): Promise<ModelDownloadStatus> {
    return requestJson<ModelDownloadStatus>(`/models/download/${encodeURIComponent(jobId)}`);
  },

  startLocalServers(payload?: {
    model_id?: string;
    reuse_echolearning?: boolean;
  }): Promise<Record<string, unknown>> {
    return requestJson('/models/start-servers', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },

  // 3. Multi-Clip Drafts & ADK Resumable Polishing
  getTemplates(): Promise<TemplateDefinition[]> {
    return requestJson<TemplateDefinition[]>('/templates');
  },

  createTemplate(payload: TemplatePayload): Promise<TemplateDefinition> {
    return requestJson<TemplateDefinition>('/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateTemplate(id: string, payload: TemplatePayload): Promise<TemplateDefinition> {
    return requestJson<TemplateDefinition>(`/templates/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  deleteTemplate(id: string): Promise<DeleteTemplateResult> {
    return requestJson<DeleteTemplateResult>(`/templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  createDraft(speakingLanguage: SpeakingLanguage, title?: string): Promise<DraftState> {
    return requestJson<DraftState>('/drafts', {
      method: 'POST',
      body: JSON.stringify({ speaking_language: speakingLanguage, title }),
    });
  },

  listDrafts(): Promise<DraftState[]> {
    return requestJson<DraftState[]>('/drafts');
  },

  getDraft(draftId: string): Promise<DraftState> {
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}`);
  },

  patchDraft(draftId: string, patch: Partial<DraftState>): Promise<DraftState> {
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteDraft(draftId: string): Promise<{ deleted: boolean }> {
    return requestJson<{ deleted: boolean }>(`/drafts/${encodeURIComponent(draftId)}`, {
      method: 'DELETE',
    });
  },

  uploadClip(
    draftId: string,
    file: Blob,
    filename: string,
    durationSeconds?: number,
    liveTranscript?: string,
  ): Promise<DraftState> {
    const formData = new FormData();
    formData.append('file', file, filename);
    if (durationSeconds !== undefined) {
      formData.append('duration_seconds', String(durationSeconds));
    }
    if (liveTranscript && liveTranscript.trim()) {
      formData.append('live_transcript', liveTranscript.trim());
    }
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}/clips`, {
      method: 'POST',
      body: formData,
    });
  },

  updateClipTranscript(
    draftId: string,
    clipId: string,
    liveTranscript: string,
  ): Promise<DraftState> {
    return requestJson<DraftState>(
      `/drafts/${encodeURIComponent(draftId)}/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ live_transcript: liveTranscript }),
      },
    );
  },

  getClipAudioUrl(draftId: string, clipId: string): string {
    return `${API_BASE}/drafts/${encodeURIComponent(draftId)}/clips/${encodeURIComponent(clipId)}/audio`;
  },

  reorderClips(draftId: string, clipIds: string[]): Promise<DraftState> {
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}/clips/reorder`, {
      method: 'PUT',
      body: JSON.stringify({ clip_ids: clipIds }),
    });
  },

  deleteClip(draftId: string, clipId: string): Promise<DraftState> {
    return requestJson<DraftState>(
      `/drafts/${encodeURIComponent(draftId)}/clips/${encodeURIComponent(clipId)}`,
      { method: 'DELETE' },
    );
  },

  refineDraft(
    draftId: string,
    speakingLanguage?: SpeakingLanguage,
    providerOverride?: ProviderOverride | null,
    transcriptionSource?: TranscriptionSource,
  ): Promise<DraftState> {
    const body: Record<string, unknown> = {};
    if (speakingLanguage) body.speaking_language = speakingLanguage;
    if (providerOverride) body.provider_override = providerOverride;
    if (transcriptionSource) body.transcription_source = transcriptionSource;
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}/refine`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  refineDraftStream(
    draftId: string,
    speakingLanguage: SpeakingLanguage,
    handlers: SseEventHandlers,
    providerOverride?: ProviderOverride | null,
    transcriptionSource?: TranscriptionSource,
  ): Promise<void> {
    const body: Record<string, unknown> = { speaking_language: speakingLanguage };
    if (providerOverride) body.provider_override = providerOverride;
    if (transcriptionSource) body.transcription_source = transcriptionSource;
    return consumeSse(`/drafts/${encodeURIComponent(draftId)}/refine/stream`, body, handlers);
  },

  structureDraft(
    draftId: string,
    payload: {
      cleaned_draft: string;
      template_id: TemplateId;
      custom_outline?: string;
      provider_override?: ProviderOverride | null;
    },
  ): Promise<DraftState> {
    return requestJson<DraftState>(`/drafts/${encodeURIComponent(draftId)}/structure`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  structureDraftStream(
    draftId: string,
    payload: {
      cleaned_draft: string;
      template_id: TemplateId;
      custom_outline?: string;
      provider_override?: ProviderOverride | null;
    },
    handlers: SseEventHandlers,
  ): Promise<void> {
    return consumeSse(`/drafts/${encodeURIComponent(draftId)}/structure/stream`, payload, handlers);
  },

  finalizeDraft(
    draftId: string,
    payload: {
      title: string;
      final_script: string;
      template_used?: string;
      tags?: string[];
      summary?: string;
    },
  ): Promise<FinalizeDraftResult> {
    return requestJson<FinalizeDraftResult>(`/drafts/${encodeURIComponent(draftId)}/finalize`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // 4. Personal Notes Wiki & Manual Ingest / Maintenance
  listNotes(params?: {
    q?: string;
    language?: string;
    tag?: string;
    ingestion_status?: 'all' | IngestionStatus;
  }): Promise<SavedNoteSummary[]> {
    const search = new URLSearchParams();
    if (params?.q) search.set('q', params.q);
    if (params?.language) search.set('language', params.language);
    if (params?.tag) search.set('tag', params.tag);
    if (params?.ingestion_status) search.set('ingestion_status', params.ingestion_status);
    const qs = search.toString();
    return requestJson<SavedNoteSummary[]>(`/notes${qs ? `?${qs}` : ''}`);
  },

  getNote(noteId: string): Promise<SavedNoteDetail> {
    return requestJson<SavedNoteDetail>(`/notes/${encodeURIComponent(noteId)}`);
  },

  updateNote(noteId: string, payload: NoteUpdatePayload): Promise<SavedNoteDetail> {
    return requestJson<SavedNoteDetail>(`/notes/${encodeURIComponent(noteId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  ingestNote(noteId: string): Promise<IngestNoteResult> {
    return requestJson<IngestNoteResult>(`/notes/${encodeURIComponent(noteId)}/ingest`, {
      method: 'POST',
    });
  },

  ingestNoteStream(noteId: string, handlers: SseEventHandlers): Promise<void> {
    return consumeSse(`/notes/${encodeURIComponent(noteId)}/ingest/stream`, {}, handlers);
  },

  generateNoteSummary(noteId: string): Promise<NoteSummaryResult> {
    return requestJson<NoteSummaryResult>(`/notes/${encodeURIComponent(noteId)}/summary`, {
      method: 'POST',
    });
  },

  generateNoteSummaryStream(noteId: string, handlers: SseEventHandlers): Promise<void> {
    return consumeSse(`/notes/${encodeURIComponent(noteId)}/summary/stream`, {}, handlers);
  },

  deleteNote(noteId: string): Promise<DeleteNoteResult> {
    return requestJson<DeleteNoteResult>(`/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
    });
  },

  getWikiStats(): Promise<WikiStats> {
    return requestJson<WikiStats>('/wiki/stats');
  },

  runWikiMaintenance(): Promise<WikiMaintenanceReport> {
    return requestJson<WikiMaintenanceReport>('/wiki/maintenance', {
      method: 'POST',
    });
  },

  // 5. Ask Wiki & Remix
  askWiki(payload: {
    prompt: string;
    mode?: 'qa' | 'remix';
    note_ids?: string[];
  }): Promise<AskWikiResult> {
    return requestJson<AskWikiResult>('/wiki/ask', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  askWikiStream(
    payload: {
      prompt: string;
      mode?: 'qa' | 'remix';
      note_ids?: string[];
    },
    handlers: SseEventHandlers,
  ): Promise<void> {
    return consumeSse('/wiki/ask/stream', payload, handlers);
  },

  saveNoteFromRemix(payload: {
    title: string;
    content: string;
    language: SpeakingLanguage;
    tags?: string[];
    source_note_ids?: string[];
  }): Promise<{ note: SavedNoteDetail }> {
    return requestJson<{ note: SavedNoteDetail }>('/notes/from-remix', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // 6. Teleprompter
  prepareTeleprompter(payload: {
    text: string;
    language: SpeakingLanguage;
    source_id?: string;
  }): Promise<TeleprompterPrepareResponse> {
    return requestJson<TeleprompterPrepareResponse>('/teleprompter/prepare', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  stopTeleprompter(): Promise<{ stopped: boolean }> {
    return requestJson<{ stopped: boolean }>('/teleprompter/stop', {
      method: 'POST',
    });
  },

  getTeleprompterWsUrl(): string {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws/teleprompter`;
  },

  getStudioLiveWsUrl(): string {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws/studio/live-transcribe`;
  },

  // 7. System Services & Safe Power Off
  getSystemServices(): Promise<SystemServicesStatus> {
    return requestJson<SystemServicesStatus>('/system/services');
  },

  shutdownSystem(payload: { confirm: true } = { confirm: true }): Promise<ShutdownResponse> {
    return requestJson<ShutdownResponse>('/system/shutdown', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
