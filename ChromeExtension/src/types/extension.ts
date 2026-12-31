export type Language = 'en' | 'ja' | 'zh-Hant' | 'zh-Hans';

export type AppTab = 'studio' | 'teleprompter' | 'notes';
export type NotesSubTab = 'library' | 'ask' | 'settings';

export type AiTier = 'local_free' | 'gemini' | 'openai';
export type AiProviderUsed = 'chrome_nano' | 'local_rules' | 'gemini' | 'openai';

export type SttEngineChoice = 'auto' | 'sensevoice_wasm' | 'web_speech';
export type ActiveSttEngine = 'sensevoice_wasm' | 'web_speech';

export type TrackingMode = 'presentation' | 'strict_lock';
export type TrackingState = 'tracking' | 'off_script' | 'relocking';
export type SegmentKind = 'spoken' | 'heading' | 'cue';
export type TeleprompterTheme = 'navy' | 'contrast' | 'warm' | 'seafoam';

export interface TeleprompterSegment {
  index: number;
  text: string;
  kind: SegmentKind;
  speakable: boolean;
  matchText: string | null;
}

export interface TeleprompterCue {
  current_index: number;
  next_index: number;
  matched_text: string;
  confidence: number;
  off_script: boolean;
  tracking_state: TrackingState;
  jumped_from: number | null;
  jump_epoch: number;
  intra_sentence_progress: number;
  matched_token_index: number | null;
}

export interface ScriptTemplate {
  id: string;
  name: string;
  description: string;
  sections: string[];
  speakingStyle: string;
  isBuiltin: boolean;
  isCustomized: boolean;
}

export interface AudioClip {
  id: string;
  name: string;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  createdAt: string;
  liveTranscript?: string;
  blob?: Blob;
}

export interface StudioDraft {
  id: string;
  title: string;
  language: Language;
  rawTranscript: string;
  cleanedDraft: string;
  structuredScript: string;
  templateId: string;
  customOutline: string;
  tags: string[];
  updatedAt: string;
}

export type IngestionStatus = 'not_ingested' | 'ingested';

export interface SavedNote {
  id: string;
  title: string;
  date: string;
  updatedAt?: string;
  language: Language;
  templateUsed: string;
  tags: string[];
  summary: string;
  finalScript: string;
  rawMarkdown: string;
  contentSha256: string;
  ingestionStatus: IngestionStatus;
  wordCount: number;
  locked: boolean;
  wikiReferencePath?: string;
}

export interface WikiReferencePage {
  noteId: string;
  pagePath: string;
  title: string;
  description: string;
  tags: string[];
  status: 'draft' | 'reviewed';
  generatedAt: string;
  sourceId: string;
  contentHash: string;
  markdown: string;
  body: string;
}

export interface Citation {
  note_id: string;
  title: string;
  date: string;
  label: string;
}

export type AskMode = 'qa' | 'remix';

export interface AskResult {
  answer: string;
  citations: Citation[];
  mode: AskMode;
  unIngestedCount: number;
  canLaunchTeleprompter: boolean;
  provider?: AiProviderUsed;
  model?: string;
}

export type GeminiModelId = 'gemini-2.5-flash' | 'gemini-2.5-pro' | 'gemini-2.5-flash-lite' | 'custom';
export type OpenAiModelId = 'gpt-4o-mini' | 'gpt-4o' | 'gpt-4.1-mini' | 'gpt-4.1' | 'custom';

export interface ExtensionSettings {
  uiLanguage: Language;
  speakingLanguage: Language;
  aiTier: AiTier;
  geminiApiKey: string;
  geminiModel: GeminiModelId;
  geminiCustomModel: string;
  openaiApiKey: string;
  openaiModel: OpenAiModelId;
  openaiCustomModel: string;
  sttEngine: SttEngineChoice;
  teleprompterTheme: TeleprompterTheme;
  teleprompterFontSize: number;
  teleprompterTrackingMode: TrackingMode;
  teleprompterMirror: boolean;
  localWikiEnabled: boolean;
  localWikiFolderPath: string;
  localWikiMcpScriptPath: string;
  autoScrollSpeed: number;
}

export type BuiltinAiAvailability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable'
  | 'unsupported';

export interface ChromeBuiltinAiStatus {
  supported: boolean;
  languageModelAvailability: BuiltinAiAvailability;
  rewriterAvailability: BuiltinAiAvailability;
  summarizerAvailability: BuiltinAiAvailability;
  detail?: string;
}

export type ModelCacheState = 'not_installed' | 'downloading' | 'ready' | 'error';

export interface ModelStoreStatus {
  state: ModelCacheState;
  modelVersion: string;
  storageBackend: 'opfs' | 'unavailable';
  modelBytes: number;
  tokensBytes: number;
  totalBytes: number;
  downloadedBytes: number;
  progressPct: number;
  currentFile?: string;
  verifiedSha256?: boolean;
  error?: string;
}

export type LocalWikiPermissionState = 'prompt' | 'granted' | 'denied' | 'unsupported';

export interface LocalWikiStatus {
  enabled: boolean;
  connected: boolean;
  supported: boolean;
  permissionState: LocalWikiPermissionState;
  folderName: string;
  displayPath: string;
  lastSyncedAt?: string;
  error?: string;
}

export interface AiProgressEvent {
  stage: 'preparing' | 'transcribing' | 'cleaning' | 'structuring' | 'searching' | 'thinking' | 'verifying' | 'ingesting' | 'complete';
  pct: number;
  message: string;
  chars?: number;
  token?: string;
}

export interface AiTextResult {
  text: string;
  provider: AiProviderUsed;
  model: string;
  fallbackReason?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  provider: 'gemini' | 'openai';
  model: string;
  latencyMs: number;
  message: string;
}

export interface McpSnippetsBundle {
  claudeCodeJson: string;
  codexToml: string;
  antigravityJson: string;
  wikiDir: string;
  mcpScriptPath: string;
}
