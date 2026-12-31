import type {
  AiProgressEvent,
  AiTextResult,
  AskMode,
  AskResult,
  AudioClip,
  ConnectionTestResult,
  ExtensionSettings,
  Language,
  SavedNote,
  ScriptTemplate,
} from '../types/extension';
import { normalizeChineseScript } from '../stt/sensevoiceCleaner';
import { runChromeNanoIfReady } from './chromeBuiltinAi';
import { detectQueryLanguage, verifyCitations } from './citationVerifier';
import {
  resolveGeminiModel,
  streamGeminiText,
  testGeminiConnection,
  transcribeAudioWithGemini,
} from './geminiClient';
import {
  cleanSpokenScriptFormatting,
  runLocalRuleAsk,
  runLocalRuleCleanup,
  runLocalRuleStructure,
  runLocalRuleWikiSynthesis,
} from './localRules';
import {
  resolveOpenAiModel,
  streamOpenAiText,
  testOpenAiConnection,
  transcribeAudioWithOpenAi,
} from './openaiClient';
import { BUILTIN_TEMPLATES, SPOKEN_SCRIPT_STYLE_RULES, getTemplate } from './templates';

const LANGUAGE_LABELS: Record<Language, string> = {
  en: 'English',
  ja: 'Japanese (日本語)',
  'zh-Hant': 'Traditional Chinese (繁體中文)',
  'zh-Hans': 'Simplified Chinese (简体中文)',
};

export function resolveActiveModelLabel(settings: ExtensionSettings): string {
  if (settings.aiTier === 'gemini') {
    return resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel);
  }
  if (settings.aiTier === 'openai') {
    return resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
  }
  return 'Local Free';
}

export async function testAiConnection(
  provider: 'gemini' | 'openai',
  apiKey: string,
  model: string,
): Promise<ConnectionTestResult> {
  if (provider === 'gemini') {
    return testGeminiConnection(apiKey, model);
  }
  return testOpenAiConnection(apiKey, model);
}

/**
 * Transcribes one or more recorded audio clips via the active BYOK cloud provider.
 * Clips that already have a liveTranscript are reused if `preferLiveTranscript` is true.
 */
export async function transcribeAudioClips(
  clips: ReadonlyArray<AudioClip>,
  language: Language,
  settings: ExtensionSettings,
  onProgress?: (ev: AiProgressEvent) => void,
  signal?: AbortSignal,
): Promise<string> {
  const parts: string[] = [];
  const total = Math.max(1, clips.length);

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const pct = Math.round(10 + (i / total) * 45);
    onProgress?.({
      stage: 'transcribing',
      pct,
      message: `Transcribing clip ${i + 1} of ${clips.length} (${clip.name})...`,
    });

    if (clip.blob && settings.aiTier === 'gemini' && settings.geminiApiKey.trim()) {
      const text = await transcribeAudioWithGemini({
        apiKey: settings.geminiApiKey,
        model: resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel),
        audioBlob: clip.blob,
        mimeType: clip.mimeType || clip.blob.type || 'audio/webm',
        language,
        signal,
      });
      if (text) parts.push(normalizeChineseScript(text, language));
    } else if (clip.blob && settings.aiTier === 'openai' && settings.openaiApiKey.trim()) {
      const { text } = await transcribeAudioWithOpenAi({
        apiKey: settings.openaiApiKey,
        audioBlob: clip.blob,
        filename: clip.name || `clip-${i + 1}.webm`,
        language,
        signal,
      });
      if (text) parts.push(normalizeChineseScript(text, language));
    } else if (clip.liveTranscript?.trim()) {
      parts.push(normalizeChineseScript(clip.liveTranscript.trim(), language));
    }
  }

  return parts.join('\n\n').trim();
}

export interface Stage1CleanupInput {
  rawTranscript: string;
  language: Language;
  settings: ExtensionSettings;
  onProgress?: (ev: AiProgressEvent) => void;
  signal?: AbortSignal;
}

export async function runStage1Cleanup(input: Stage1CleanupInput): Promise<AiTextResult> {
  const { rawTranscript, language, settings, onProgress, signal } = input;
  const trimmed = (rawTranscript || '').trim();
  if (!trimmed) {
    throw new Error('No transcript text to clean up.');
  }

  const langLabel = LANGUAGE_LABELS[language] ?? language;
  const systemPrompt =
    'You are a careful script editor. Clean voice transcripts while preserving ' +
    "100% of the creator's meaning, wording style, and target language/script.";
  const userPrompt =
    `Language: ${langLabel} (${language}).\n` +
    'Clean up the following stitched voice transcript. Remove filler words (um, uh, ah, あの, えっと, 那個, 然後), ' +
    "fix speech-to-text typos and punctuation, and keep 100% of the speaker's original ideas, facts, and tone.\n" +
    'Return ONLY the cleaned draft text in the same language and script.\n\n' +
    `Raw Transcript:\n${trimmed}`;

  let chars = 0;
  const emitToken = (token: string) => {
    chars += token.length;
    onProgress?.({
      stage: 'cleaning',
      pct: Math.min(92, 40 + Math.round(chars / 40)),
      message: 'Cleaning transcript...',
      chars,
      token,
    });
  };

  onProgress?.({
    stage: 'cleaning',
    pct: 20,
    message: 'Starting Stage 1 cleanup...',
  });

  if (settings.aiTier === 'gemini' && settings.geminiApiKey.trim()) {
    const model = resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel);
    const out = await streamGeminiText({
      apiKey: settings.geminiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      signal,
      onToken: emitToken,
    });
    const text = normalizeChineseScript(out, language);
    onProgress?.({ stage: 'complete', pct: 100, message: 'Cleanup complete', chars: text.length });
    return { text, provider: 'gemini', model };
  }

  if (settings.aiTier === 'openai' && settings.openaiApiKey.trim()) {
    const model = resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
    const out = await streamOpenAiText({
      apiKey: settings.openaiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      signal,
      onToken: emitToken,
    });
    const text = normalizeChineseScript(out, language);
    onProgress?.({ stage: 'complete', pct: 100, message: 'Cleanup complete', chars: text.length });
    return { text, provider: 'openai', model };
  }

  // Tier 1 Free Local: Chrome Built-in AI (if already ready & language supported) -> 0 MB local rules
  try {
    const nanoOut = await runChromeNanoIfReady(systemPrompt, userPrompt, language, emitToken);
    if (nanoOut) {
      const text = normalizeChineseScript(nanoOut, language);
      onProgress?.({ stage: 'complete', pct: 100, message: 'Cleanup complete (on-device)', chars: text.length });
      return { text, provider: 'chrome_nano', model: 'gemini-nano' };
    }
  } catch {
    // Fall through cleanly to deterministic rules
  }

  const ruleText = runLocalRuleCleanup(trimmed, language);
  emitToken(ruleText);
  onProgress?.({ stage: 'complete', pct: 100, message: 'Cleanup complete (local rules)', chars: ruleText.length });
  return {
    text: ruleText,
    provider: 'local_rules',
    model: 'deterministic-rules',
    fallbackReason:
      language === 'zh-Hant' || language === 'zh-Hans'
        ? 'Chrome Built-in AI does not yet support Chinese; used 0 MB local rules.'
        : 'Chrome Built-in AI unavailable; used 0 MB local rules.',
  };
}

export interface Stage2StructureInput {
  cleanedDraft: string;
  templateId: string;
  customOutline?: string;
  language: Language;
  settings: ExtensionSettings;
  onProgress?: (ev: AiProgressEvent) => void;
  signal?: AbortSignal;
}

export async function runStage2Structure(input: Stage2StructureInput): Promise<AiTextResult> {
  const { cleanedDraft, templateId, customOutline = '', language, settings, onProgress, signal } =
    input;
  const trimmed = (cleanedDraft || '').trim();
  if (!trimmed) {
    throw new Error('No cleaned draft text to structure.');
  }

  const template: ScriptTemplate =
    (await getTemplate(templateId)) ?? {
      ...BUILTIN_TEMPLATES[0],
      sections: [...BUILTIN_TEMPLATES[0].sections],
    };

  const sectionsText =
    templateId === 'custom' && customOutline.trim()
      ? customOutline.trim()
      : template.sections.length > 0
        ? template.sections.map((s) => `- ${s}`).join('\n')
        : BUILTIN_TEMPLATES[0].sections.map((s) => `- ${s}`).join('\n');

  const langLabel = LANGUAGE_LABELS[language] ?? language;
  const systemPrompt =
    'You are a presentation scriptwriter writing natural spoken scripts meant to be read aloud to an audience.';
  const userPrompt =
    `Language: ${langLabel} (${language}).\n` +
    `Delivery Style: ${template.speakingStyle}\n\n` +
    `${SPOKEN_SCRIPT_STYLE_RULES}\n\n` +
    'Reorganize and polish the cleaned draft below into a camera-ready spoken presentation script following these exact sections:\n' +
    `${sectionsText}\n\n` +
    'Keep every factual point complete and authentic. Output clean Markdown headings (## ...) on their own lines for each section, ' +
    'and natural spoken sentences underneath.\n\n' +
    `Cleaned Draft:\n${trimmed}`;

  let chars = 0;
  const emitToken = (token: string) => {
    chars += token.length;
    onProgress?.({
      stage: 'structuring',
      pct: Math.min(94, 25 + Math.round(chars / 45)),
      message: 'Structuring spoken script...',
      chars,
      token,
    });
  };

  onProgress?.({
    stage: 'structuring',
    pct: 15,
    message: `Structuring with "${template.name}"...`,
  });

  if (settings.aiTier === 'gemini' && settings.geminiApiKey.trim()) {
    const model = resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel);
    const out = await streamGeminiText({
      apiKey: settings.geminiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.3,
      signal,
      onToken: emitToken,
    });
    const text = normalizeChineseScript(cleanSpokenScriptFormatting(out), language);
    onProgress?.({ stage: 'complete', pct: 100, message: 'Script ready', chars: text.length });
    return { text, provider: 'gemini', model };
  }

  if (settings.aiTier === 'openai' && settings.openaiApiKey.trim()) {
    const model = resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
    const out = await streamOpenAiText({
      apiKey: settings.openaiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.3,
      signal,
      onToken: emitToken,
    });
    const text = normalizeChineseScript(cleanSpokenScriptFormatting(out), language);
    onProgress?.({ stage: 'complete', pct: 100, message: 'Script ready', chars: text.length });
    return { text, provider: 'openai', model };
  }

  try {
    const nanoOut = await runChromeNanoIfReady(systemPrompt, userPrompt, language, emitToken);
    if (nanoOut) {
      const text = normalizeChineseScript(cleanSpokenScriptFormatting(nanoOut), language);
      onProgress?.({ stage: 'complete', pct: 100, message: 'Script ready (on-device)', chars: text.length });
      return { text, provider: 'chrome_nano', model: 'gemini-nano' };
    }
  } catch {
    // Fall back to deterministic rules
  }

  const ruleText = runLocalRuleStructure(trimmed, template, language, customOutline);
  emitToken(ruleText);
  onProgress?.({ stage: 'complete', pct: 100, message: 'Script ready (local rules)', chars: ruleText.length });
  return {
    text: ruleText,
    provider: 'local_rules',
    model: 'deterministic-rules',
    fallbackReason: 'Used 0 MB local section organizer.',
  };
}

export interface AskNotesInput {
  prompt: string;
  mode: AskMode;
  notes: ReadonlyArray<SavedNote>;
  settings: ExtensionSettings;
  onProgress?: (ev: AiProgressEvent) => void;
  signal?: AbortSignal;
}

function buildLanguageInstruction(queryLang: Language): string {
  if (queryLang === 'zh-Hant') {
    return (
      ' Write your entire answer in natural Traditional Chinese (繁體中文). ' +
      'Keep inline citations in their exact original format [Note Title, YYYY-MM-DD].'
    );
  }
  if (queryLang === 'zh-Hans') {
    return (
      ' Write your entire answer in natural Simplified Chinese (简体中文). ' +
      'Keep inline citations in their exact original format [Note Title, YYYY-MM-DD].'
    );
  }
  if (queryLang === 'ja') {
    return (
      ' Write your entire answer in natural Japanese (日本語). ' +
      'Keep inline citations in their exact original format [Note Title, YYYY-MM-DD].'
    );
  }
  return (
    ' Write your entire answer in clear, plain English. ' +
    'Keep inline citations in their exact original format [Note Title, YYYY-MM-DD].'
  );
}

/**
 * Answers questions or remixes saved voice scripts with strict citation verification.
 */
export async function runAskNotes(input: AskNotesInput): Promise<AskResult> {
  const { prompt, mode, notes, settings, onProgress, signal } = input;
  const cleanPrompt = (prompt || '').trim();
  if (!cleanPrompt) throw new Error('Prompt cannot be empty.');

  const unIngestedCount = notes.filter((n) => n.ingestionStatus === 'not_ingested').length;
  const activeNotes = notes.slice(0, 12);

  if (activeNotes.length === 0) {
    return {
      answer: 'No saved notes found yet. Record and save a script in Studio first.',
      citations: [],
      mode,
      unIngestedCount,
      canLaunchTeleprompter: false,
    };
  }

  const queryLang = detectQueryLanguage(cleanPrompt, settings.uiLanguage);

  onProgress?.({ stage: 'searching', pct: 20, message: 'Gathering relevant notes...' });

  const contextBlocks = activeNotes.map((note, idx) => {
    const dateShort = note.date.slice(0, 10);
    return (
      `### Note ${idx + 1}: ${note.title} | Date: ${dateShort} | Citation: [${note.title}, ${dateShort}]\n` +
      note.finalScript.slice(0, 2800)
    );
  });

  let systemPrompt =
    'You are the VoiceNoteTaker Ask My Notes & Script Remix assistant. ' +
    'Use ONLY the provided notes below. Cite every factual point inline using [Note Title, YYYY-MM-DD]. ' +
    'Never fabricate note titles or dates.' +
    buildLanguageInstruction(queryLang);
  if (mode === 'remix') {
    systemPrompt +=
      ' Create a natural spoken presentation script remixing the notes while keeping [Note Title, YYYY-MM-DD] citations.';
  }

  const userPrompt =
    `User Request (${mode}): ${cleanPrompt}\n\nNotes:\n\n${contextBlocks.join('\n\n')}`;

  let chars = 0;
  const emitToken = (token: string) => {
    chars += token.length;
    onProgress?.({
      stage: 'thinking',
      pct: Math.min(82, 38 + Math.round(chars / 40)),
      message: 'Synthesizing answer...',
      chars,
      token,
    });
  };

  let rawAnswer = '';
  let providerUsed: AskResult['provider'] = 'local_rules';
  let modelUsed = 'deterministic-rules';

  if (settings.aiTier === 'gemini' && settings.geminiApiKey.trim()) {
    const model = resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel);
    rawAnswer = await streamGeminiText({
      apiKey: settings.geminiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      signal,
      onToken: emitToken,
    });
    providerUsed = 'gemini';
    modelUsed = model;
  } else if (settings.aiTier === 'openai' && settings.openaiApiKey.trim()) {
    const model = resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
    rawAnswer = await streamOpenAiText({
      apiKey: settings.openaiApiKey,
      model,
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      signal,
      onToken: emitToken,
    });
    providerUsed = 'openai';
    modelUsed = model;
  } else {
    try {
      const nano = await runChromeNanoIfReady(systemPrompt, userPrompt, queryLang, emitToken);
      if (nano) {
        rawAnswer = nano;
        providerUsed = 'chrome_nano';
        modelUsed = 'gemini-nano';
      }
    } catch {
      // fall through
    }
    if (!rawAnswer) {
      rawAnswer = runLocalRuleAsk(cleanPrompt, activeNotes);
      emitToken(rawAnswer);
    }
  }

  onProgress?.({ stage: 'verifying', pct: 90, message: 'Verifying citations...' });
  const { text: verifiedText, citations } = verifyCitations(rawAnswer, activeNotes);
  const normalizedAnswer = normalizeChineseScript(verifiedText, queryLang);

  onProgress?.({ stage: 'complete', pct: 100, message: 'Complete', chars: normalizedAnswer.length });
  return {
    answer: normalizedAnswer,
    citations,
    mode,
    unIngestedCount,
    canLaunchTeleprompter: Boolean(normalizedAnswer.trim()),
    provider: providerUsed,
    model: modelUsed,
  };
}

/**
 * Synthesizes an OKF Markdown reference page body when user manually clicks "Ingest to Wiki".
 */
export async function synthesizeWikiReference(
  note: Pick<SavedNote, 'id' | 'title' | 'date' | 'language' | 'tags' | 'summary' | 'finalScript'>,
  sourceId: string,
  settings: ExtensionSettings,
  onProgress?: (ev: AiProgressEvent) => void,
): Promise<{ body: string; generatedBy: string }> {
  onProgress?.({ stage: 'ingesting', pct: 40, message: 'Synthesizing wiki reference...' });

  const systemPrompt =
    'You are a knowledge organizer turning a creator voice script into a concise OKF Markdown reference page. ' +
    'Output clean Markdown sections (## Overview, ## Key Takeaways, ## Script Highlights) ' +
    `and cite every paragraph with [^${sourceId}].`;
  const userPrompt =
    `Title: ${note.title}\nLanguage: ${note.language}\nDate: ${note.date}\n` +
    `Tags: ${note.tags.join(', ')}\n\nTranscript:\n${note.finalScript}`;

  try {
    if (settings.aiTier === 'gemini' && settings.geminiApiKey.trim()) {
      const model = resolveGeminiModel(settings.geminiModel, settings.geminiCustomModel);
      const out = await streamGeminiText({
        apiKey: settings.geminiApiKey,
        model,
        systemPrompt,
        userPrompt,
        temperature: 0.2,
      });
      if (out) {
        return {
          body: normalizeChineseScript(out, note.language),
          generatedBy: `voicenotetaker/gemini:${model}`,
        };
      }
    } else if (settings.aiTier === 'openai' && settings.openaiApiKey.trim()) {
      const model = resolveOpenAiModel(settings.openaiModel, settings.openaiCustomModel);
      const out = await streamOpenAiText({
        apiKey: settings.openaiApiKey,
        model,
        systemPrompt,
        userPrompt,
        temperature: 0.2,
      });
      if (out) {
        return {
          body: normalizeChineseScript(out, note.language),
          generatedBy: `voicenotetaker/openai:${model}`,
        };
      }
    } else {
      const nano = await runChromeNanoIfReady(systemPrompt, userPrompt, note.language);
      if (nano) {
        return {
          body: normalizeChineseScript(nano, note.language),
          generatedBy: 'voicenotetaker/chrome-nano',
        };
      }
    }
  } catch {
    // Fall back deterministically if provider call fails during manual ingestion
  }

  return {
    body: runLocalRuleWikiSynthesis(note, sourceId),
    generatedBy: 'voicenotetaker/local-rules',
  };
}
