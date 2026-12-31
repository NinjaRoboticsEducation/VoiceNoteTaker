import type { ConnectionTestResult } from '../types/extension';

const OPENAI_API_BASE = 'https://api.openai.com/v1';

export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
export const OPENAI_MODELS = ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'] as const;

export function resolveOpenAiModel(model: string, customModel?: string): string {
  if (model === 'custom' && customModel?.trim()) {
    return customModel.trim();
  }
  return model?.trim() || DEFAULT_OPENAI_MODEL;
}

function sanitizeErrorMessage(raw: string, apiKey: string): string {
  let msg = raw || 'OpenAI API request failed.';
  if (apiKey && apiKey.length >= 6) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg;
}

function authHeader(apiKey: string): string {
  if (!apiKey?.trim()) {
    throw new Error('OpenAI API key is missing. Add it in Settings.');
  }
  return `Bearer ${apiKey.trim()}`;
}

function extractOpenAiError(status: number, bodyText: string, apiKey: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
    if (parsed.error?.message) {
      return sanitizeErrorMessage(`OpenAI HTTP ${status}: ${parsed.error.message}`, apiKey);
    }
  } catch {
    // ignore JSON parse error
  }
  return sanitizeErrorMessage(`OpenAI HTTP ${status}: ${bodyText.slice(0, 200)}`, apiKey);
}

export interface OpenAiGenerateOptions {
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
}

/**
 * Direct HTTPS OpenAI streaming chat completions using `Authorization: Bearer`.
 */
export async function streamOpenAiText(opts: OpenAiGenerateOptions): Promise<string> {
  const model = resolveOpenAiModel(opts.model);
  const response = await fetch(`${OPENAI_API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader(opts.apiKey),
    },
    body: JSON.stringify({
      model,
      stream: true,
      temperature: opts.temperature ?? 0.2,
      messages: [
        { role: 'system', content: opts.systemPrompt },
        { role: 'user', content: opts.userPrompt },
      ],
    }),
    signal: opts.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractOpenAiError(response.status, errText, opts.apiKey));
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content ?? '';
    if (text && opts.onToken) opts.onToken(text);
    return text.trim();
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const chunk = parsed.choices?.[0]?.delta?.content ?? '';
        if (chunk) {
          fullText += chunk;
          opts.onToken?.(chunk);
        }
      } catch {
        // Ignore partial chunk
      }
    }
  }

  return fullText.trim();
}

export interface OpenAiTranscribeOptions {
  apiKey: string;
  audioBlob: Blob;
  filename?: string;
  language?: string;
  signal?: AbortSignal;
}

const OPENAI_TRANSCRIBE_LANG: Record<string, string> = {
  en: 'en',
  ja: 'ja',
  'zh-Hant': 'zh',
  'zh-Hans': 'zh',
};

/**
 * Direct audio transcription using `gpt-4o-transcribe` with automatic `whisper-1` fallback.
 */
export async function transcribeAudioWithOpenAi(
  opts: OpenAiTranscribeOptions,
): Promise<{ text: string; model: string }> {
  const modelsToTry = ['gpt-4o-transcribe', 'whisper-1'] as const;
  let lastError: Error | null = null;

  for (const model of modelsToTry) {
    const form = new FormData();
    form.append('file', opts.audioBlob, opts.filename || 'clip.webm');
    form.append('model', model);
    const isoLang = opts.language ? OPENAI_TRANSCRIBE_LANG[opts.language] : undefined;
    if (isoLang) {
      form.append('language', isoLang);
    }

    const response = await fetch(`${OPENAI_API_BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: authHeader(opts.apiKey),
      },
      body: form,
      signal: opts.signal,
    });

    if (response.ok) {
      const data = (await response.json()) as { text?: string };
      return { text: (data.text || '').trim(), model };
    }

    const errText = await response.text().catch(() => '');
    lastError = new Error(extractOpenAiError(response.status, errText, opts.apiKey));

    // Only fall back from gpt-4o-transcribe to whisper-1 on model-unavailable errors (400/404)
    if (model === 'gpt-4o-transcribe' && (response.status === 400 || response.status === 404)) {
      continue;
    }
    throw lastError;
  }

  throw lastError ?? new Error('OpenAI transcription failed.');
}

export async function testOpenAiConnection(
  apiKey: string,
  model: string,
): Promise<ConnectionTestResult> {
  const resolved = resolveOpenAiModel(model);
  const start = performance.now();
  try {
    const text = await streamOpenAiText({
      apiKey,
      model: resolved,
      systemPrompt: 'Reply with OK.',
      userPrompt: 'Ping',
      temperature: 0,
    });
    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: Boolean(text),
      provider: 'openai',
      model: resolved,
      latencyMs,
      message: text ? `Connected (${resolved}, ${latencyMs} ms)` : 'Empty response from OpenAI.',
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'openai',
      model: resolved,
      latencyMs: Math.round(performance.now() - start),
      message: sanitizeErrorMessage(
        err instanceof Error ? err.message : 'Connection failed.',
        apiKey,
      ),
    };
  }
}
