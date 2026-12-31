import type { UILocale } from '@/i18n';

export type SpeakingLanguage = 'en' | 'ja' | 'zh-Hant' | 'zh-Hans';
export type AIMode = 'local' | 'cloud' | 'hybrid';
export type GeminiPlanTier = 'free' | 'paid';
export type ProviderOverride = 'local' | 'gemini';
export type TranscriptionSource = 'high_accuracy' | 'live_preview';
export type IngestionStatus = 'not_ingested' | 'ingested';

export interface GeminiQuotaProfile {
  detected_tier: GeminiPlanTier;
  detected_stt_tpm: number | null;
  last_quota_event_at: string | null;
}

export type BuiltinTemplateId =
  | 'default_hook_middle_end'
  | 'youtube_tutorial'
  | 'reporting_asset_overview'
  | 'short_form_60s'
  | 'storytelling'
  | 'custom';

export type TemplateId = BuiltinTemplateId | (string & {});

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

export type ServiceHealthState = 'ready' | 'loading' | 'unavailable' | 'ok' | 'healthy' | string;

export interface HealthStatus {
  ready: boolean;
  app: string;
  version: string;
  port: number;
  studio_live_ws?: boolean;
  llm: {
    status: ServiceHealthState;
    url: string;
    shared: boolean;
    active_model: string | null;
    models: string[];
  };
  whisper: {
    status: ServiceHealthState;
    url: string;
    shared: boolean;
  };
  teleprompter_whisper: {
    status: ServiceHealthState;
    url: string;
    engine?: string;
    available_local_engine?: string;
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
  installed_local?: boolean;
  installed_echo?: boolean;
  recommended: boolean;
}

export interface WhisperModelsStatus {
  local: { large_installed: boolean; tiny_installed: boolean; sensevoice_installed?: boolean };
  echo: { large_installed: boolean; tiny_installed: boolean; sensevoice_installed?: boolean };
}

export interface AppSettings {
  onboarding_completed: boolean;
  ui_language: UILocale;
  speaking_language: SpeakingLanguage;
  ai_mode: AIMode;
  gemini_plan_tier?: GeminiPlanTier;
  auto_fallback_to_local?: boolean;
  gemini_quota_profile?: GeminiQuotaProfile | null;
  cloud_recording_limit_seconds?: number | null;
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
  whisper_models_status?: WhisperModelsStatus;
  available_gemini_models: Record<TaskRouteKey, string[]>;
}

export interface StudioDraftEdits {
  draftId: string | null;
  titleInput: string;
  tagsInput: string;
  cleanedDraftText: string;
  structuredScriptText: string;
  selectedTemplate: TemplateId;
  customOutline: string;
  activeStage: 'capture' | 'stage1' | 'stage2';
  stage1ProviderOverride: '' | ProviderOverride;
  stage2ProviderOverride: '' | ProviderOverride;
  livePreviewEnabled?: boolean;
}

export interface ModelDownloadStatus {
  job_id: string;
  status: string;
  stage?: string;
  current_file: string | null;
  selected_model_id?: string | null;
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
  speaking_style?: string;
  is_builtin?: boolean;
  is_customized?: boolean;
}

export interface TemplatePayload {
  name: string;
  description: string;
  sections: string[];
}

export interface DeleteTemplateResult {
  deleted: boolean;
  reset_builtin: boolean;
  templates: TemplateDefinition[];
}

export interface AudioClipItem {
  clip_id: string;
  filename: string;
  order: number;
  duration_seconds: number;
  size_bytes: number;
  live_transcript?: string;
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

export interface NoteSummary {
  note_id: string;
  content_sha256: string;
  language: string;
  tldr: string;
  key_topics: string[];
  summary_markdown: string;
  model_used: string;
  provider: string;
  fallback_used: boolean;
  generated_at: string;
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
  editable?: boolean;
  content_sha256?: string;
  updated_at?: string;
  word_count: number;
  has_summary?: boolean;
  ai_tldr?: string;
}

export interface NoteUpdatePayload {
  title?: string;
  tags?: string[];
  final_transcript?: string;
  expected_sha256?: string;
}

export interface SavedNoteDetail extends SavedNoteSummary {
  raw_markdown: string;
  final_transcript: string;
  wiki_reference_path: string | null;
  source_id: string | null;
  ai_summary?: NoteSummary | null;
}

export interface NoteSummaryResult {
  note_id: string;
  summary: NoteSummary;
  note: SavedNoteDetail;
}

export interface OwnedServiceInfo {
  id: string;
  label: string;
  pid: number;
  port: number | null;
  running: boolean;
}

export interface SharedServiceInfo {
  id: string;
  label: string;
  url: string;
  note: string;
}

export interface ActiveJobsInfo {
  downloads_running: number;
  teleprompter_active: boolean;
}

export interface SystemServicesStatus {
  owned_services: OwnedServiceInfo[];
  shared_services: SharedServiceInfo[];
  active_jobs: ActiveJobsInfo;
}

export interface ShutdownResponse {
  shutting_down: boolean;
  stopping_services: Array<string | OwnedServiceInfo>;
  untouched_shared_services: Array<string | SharedServiceInfo>;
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

export interface DeleteNoteResult {
  deleted: boolean;
  note_id: string;
  cleaned_wiki_files: string[];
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
  kind?: 'spoken' | 'heading' | 'cue';
  speakable?: boolean;
}

export interface TeleprompterPrepareResponse {
  session_id: string;
  sentences: TeleprompterSentence[];
  initial_index?: number;
  engine: string;
  whisper_tiny_running: boolean;
}

export interface StudioLiveStatusMessage {
  type: 'status';
  state?: string;
  engine?: string;
  message?: string;
}

export interface StudioLiveTranscriptMessage {
  type: 'transcript';
  text: string;
  is_final: boolean;
  engine?: string;
}

export interface StudioLiveNoticeMessage {
  type: 'notice';
  code: string;
  message: string;
  engine?: string;
}

export interface StudioLiveFlushedMessage {
  type: 'flushed';
}

export interface StudioLiveErrorMessage {
  type: 'error';
  message: string;
  code?: string;
}

export type StudioLiveWsMessage =
  | StudioLiveStatusMessage
  | StudioLiveTranscriptMessage
  | StudioLiveNoticeMessage
  | StudioLiveFlushedMessage
  | StudioLiveErrorMessage;

export interface TeleprompterCueMessage {
  type: 'cue';
  current_index: number;
  next_index: number;
  matched_text: string;
  confidence: number;
  off_script: boolean;
  heard_text?: string;
  tracker_engine?: string;
  is_final?: boolean;
  tracking_state?: 'tracking' | 'off_script' | 'relocking';
  jumped_from?: number | null;
  jump_epoch?: number;
  tracking_mode?: 'presentation' | 'strict_lock';
  intra_sentence_progress?: number;
  matched_token_index?: number | null;
}

export interface TeleprompterNoticeMessage {
  type: 'notice';
  code: string;
  message: string;
  engine?: string;
}

export interface TeleprompterStatusMessage {
  type: 'status';
  state?: string;
  engine?: string;
  message?: string;
  tracking_mode?: 'presentation' | 'strict_lock';
}

export interface TeleprompterFlushedMessage {
  type: 'flushed';
}

export interface TeleprompterErrorMessage {
  type: 'error';
  message: string;
  code?: string;
}

export type TeleprompterWsMessage =
  | TeleprompterCueMessage
  | TeleprompterNoticeMessage
  | TeleprompterStatusMessage
  | TeleprompterFlushedMessage
  | TeleprompterErrorMessage;

export interface TeleprompterOpenTarget {
  title: string;
  script: string;
  language: SpeakingLanguage;
  note_id?: string;
}
