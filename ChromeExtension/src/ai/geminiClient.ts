import type { ConnectionTestResult } from '../types/extension';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
] as const;

export function resolveGeminiModel(model: string, customModel?: string): string {
  if (model === 'custom' && customModel?.trim()) {
    return customModel.trim();
  }
  return model?.trim() || DEFAULT_GEMINI_MODEL;
}

function sanitizeErrorMessage(raw: string, apiKey: string): string {
  let msg = raw || 'Gemini API request failed.';
  if (apiKey && apiKey.length >= 6) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg;
}

function buildHeaders(apiKey: string): Record<string, string> {
  if (!apiKey?.trim()) {
    throw new Error('Gemini API key is missing. Add it in Settings.');
  }
  // Security Catch #4: ALWAYS send key in x-goog-api-key header, NEVER in URL query string.
  return {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey.trim(),
  };
}

function extractGeminiError(status: number, bodyText: string, apiKey: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
    if (parsed.error?.message) {
      return sanitizeErrorMessage(`Gemini HTTP ${status}: ${parsed.error.message}`, apiKey);
    }
  } catch {
    // ignore JSON error
  }
  return sanitizeErrorMessage(`Gemini HTTP ${status}: ${bodyText.slice(0, 200)}`, apiKey);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to encode audio clip for upload.'));
    reader.readAsDataURL(blob);
  });
}

export interface GeminiGenerateOptions {
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
}

/**
 * Direct HTTPS Gemini SSE streaming text generation using `x-goog-api-key` header.
 */
export async function streamGeminiText(opts: GeminiGenerateOptions): Promise<string> {
  const model = resolveGeminiModel(opts.model);
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const payload = {
    systemInstruction: {
      parts: [{ text: opts.systemPrompt }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: opts.userPrompt }],
      },
    ],
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: buildHeaders(opts.apiKey),
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractGeminiError(response.status, errText, opts.apiKey));
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? '';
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
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(jsonStr) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const chunk =
          parsed.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? '';
        if (chunk) {
          fullText += chunk;
          opts.onToken?.(chunk);
        }
      } catch {
        // Ignore partial or non-JSON SSE keepalives
      }
    }
  }

  return fullText.trim();
}

export interface GeminiAudioTranscribeOptions {
  apiKey: string;
  model: string;
  audioBlob: Blob;
  mimeType: string;
  language: string;
  signal?: AbortSignal;
}

/**
 * Direct multimodal transcription of compressed `audio/webm;codecs=opus` clips using Gemini.
 */
export async function transcribeAudioWithGemini(
  opts: GeminiAudioTranscribeOptions,
): Promise<string> {
  const model = resolveGeminiModel(opts.model);
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const maxInlineBytes = 15 * 1024 * 1024;
  if (opts.audioBlob.size > maxInlineBytes) {
    throw new Error(
      'Audio clip exceeds 15 MB inline limit. Split into shorter clips (<15 min) or use offline SenseVoice.',
    );
  }

  const base64Audio = await blobToBase64(opts.audioBlob);
  const cleanMime = (opts.mimeType || opts.audioBlob.type || 'audio/webm').split(';')[0];

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: cleanMime,
              data: base64Audio,
            },
          },
          {
            text:
              `Transcribe this spoken audio accurately in language '${opts.language}'. ` +
              'Keep exact names, numbers, and technical terms. Output ONLY the clean transcript text without commentary.',
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.0,
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: buildHeaders(opts.apiKey),
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(extractGeminiError(response.status, errText, opts.apiKey));
  }

  const data = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return (
    data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? ''
  ).trim();
}

export async function testGeminiConnection(
  apiKey: string,
  model: string,
): Promise<ConnectionTestResult> {
  const resolved = resolveGeminiModel(model);
  const start = performance.now();
  try {
    const text = await streamGeminiText({
      apiKey,
      model: resolved,
      systemPrompt: 'Reply with OK.',
      userPrompt: 'Ping',
      temperature: 0,
    });
    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: Boolean(text),
      provider: 'gemini',
      model: resolved,
      latencyMs,
      message: text ? `Connected (${resolved}, ${latencyMs} ms)` : 'Empty response from Gemini.',
    };
  } catch (err) {
    return {
      ok: false,
      provider: 'gemini',
      model: resolved,
      latencyMs: Math.round(performance.now() - start),
      message: sanitizeErrorMessage(
        err instanceof Error ? err.message : 'Connection failed.',
        apiKey,
      ),
    };
  }
}
