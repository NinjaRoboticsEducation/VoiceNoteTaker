import type { UILocale } from '@/i18n';

export type SpeakingLanguage = 'en' | 'ja' | 'zh-Hant' | 'zh-Hans';
export type AIMode = 'local' | 'cloud' | 'hybrid';
export type IngestionStatus = 'not_ingested' | 'ingested';

export type TemplateId =
  | 'default_hook_middle_end'
  | 'youtube_tutorial'
  | 'reporting_asset_overview'
  | 'short_form_60s'
  | 'storytelling'
  | 'custom';

export type AppView =
  | 'home'
  | 'studio'
  | 'note'
  | 'teleprompter'
  | 'ask-wiki'
  | 'settings';

export type TaskRouteKey =
  | 'transcription'
  | 'cleanup'
  | 'structuring'
  | 'wiki_ingest'
  | 'ask_wiki'
  | 'teleprompter';

export interface HardwareProfile {
  arch: string;
  os: string;
  cpu_brand: string;
  physical_cores: number;
  ram_gb: number;
  free_disk_gb: number;
  recommended_model: string;
  recommended_ctx_size: number;
  echolearning_models_found: boolean;
  echolearning_models_dir: string | null;
}

export interface HealthStatus {
  ready: boolean;
  app: string;
  version: string;
  port: number;
  llm: {
    status: string;
    url: string;
    shared: boolean;
    active_model: string | null;
    models: string[];
  };
  whisper: {
    status: string;
    url: string;
    shared: boolean;
  };
  teleprompter_whisper: {
    status: string;
    url: string;
  };
  cloud: {
    configured: boolean;
    mask: string | null;
    source: string | null;
  };
  hardware: HardwareProfile;
}

export interface TaskRouteConfig {
  provider: 'local' | 'gemini';
  model: string;
}

export interface LocalModelOption {
  id: string;
  filename: string;
  size_gib: number;
  ram_gb: number;
  min_ram_gb: number;
  installed: boolean;
  recommended: boolean;
}

export interface AppSettings {
  onboarding_completed: boolean;
  ui_language: UILocale;
  speaking_language: SpeakingLanguage;
  ai_mode: AIMode;
  low_memory_saver: boolean;
  use_shared_echolearning_models: boolean;
  local_llm_tier: string;
  task_routing: Record<TaskRouteKey, TaskRouteConfig>;
  gemini_key: {
    configured: boolean;
    mask: string | null;
    source: string | null;
  };
  available_local_models: LocalModelOption[];
  available_gemini_models: Record<TaskRouteKey, string[]>;
}

export interface ModelDownloadStatus {
  job_id: string;
  status: string;
  current_file: string | null;
  progress_pct: number;
  bytes_downloaded: number;
  bytes_total: number;
  error: string | null;
}

export interface TemplateDefinition {
  id: TemplateId;
  name: string;
  description: string;
  sections: string[];
}

export interface AudioClipItem {
  clip_id: string;
  filename: string;
  order: number;
  duration_seconds: number;
  size_bytes: number;
}

export interface DraftState {
  draft_id: string;
  session_id: string;
  title: string;
  speaking_language: SpeakingLanguage;
  status: 'recording' | 'awaiting_stage1_review' | 'awaiting_stage2_review' | 'finalized';
  clips: AudioClipItem[];
  stage1_raw_transcript: string;
  stage1_cleaned_draft: string;
  template_id: TemplateId;
  custom_outline: string;
  stage2_structured_script: string;
  tags: string[];
  summary: string;
  updated_at: string;
}

export interface SavedNoteSummary {
  id: string;
  title: string;
  date: string;
  language: SpeakingLanguage;
  template_used: string;
  tags: string[];
  summary: string;
  ingestion_status: IngestionStatus;
  locked: boolean;
  word_count: number;
}

export interface SavedNoteDetail extends SavedNoteSummary {
  raw_markdown: string;
  final_transcript: string;
  wiki_reference_path: string | null;
  source_id: string | null;
}

export interface FinalizeDraftResult {
  note: SavedNoteDetail;
  deleted_audio_bytes: number;
  deleted_audio_mb: number;
}

export interface IngestNoteResult {
  note: SavedNoteDetail;
  source_id: string;
  wiki_pages_updated: string[];
}

export interface WikiStats {
  total_notes: number;
  ingested_count: number;
  un_ingested_count: number;
  wiki_pages_count: number;
  last_maintenance_at: string | null;
  health_status: string;
}

export interface WikiMaintenanceReport {
  status: string;
  checked_at: string;
  stats: WikiStats;
  checks: {
    name: string;
    status: string;
    detail: string;
  }[];
  repairs_made: string[];
  issues: {
    severity: string;
    code: string;
    message: string;
    path?: string | null;
  }[];
  summary: string;
}

export interface AskWikiCitation {
  note_id: string;
  title: string;
  date: string;
  label: string;
}

export interface AskWikiResult {
  answer: string;
  citations: AskWikiCitation[];
  un_ingested_count: number;
  mode: 'qa' | 'remix';
  can_launch_teleprompter: boolean;
}

export interface TeleprompterSentence {
  index: number;
  text: string;
}

export interface TeleprompterPrepareResponse {
  session_id: string;
  sentences: TeleprompterSentence[];
  engine: string;
  whisper_tiny_running: boolean;
}

export interface TeleprompterCueMessage {
  type: 'cue';
  current_index: number;
  next_index: number;
  matched_text: string;
  confidence: number;
  off_script: boolean;
}

export interface TeleprompterOpenTarget {
  title: string;
  script: string;
  language: SpeakingLanguage;
  note_id?: string;
}
