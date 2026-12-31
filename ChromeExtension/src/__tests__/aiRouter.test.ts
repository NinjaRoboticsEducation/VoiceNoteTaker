import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_TEMPLATES,
  createTemplate,
  deleteTemplate,
  listTemplates,
  updateTemplate,
} from '../ai/templates';
import { runLocalRuleCleanup, runLocalRuleStructure } from '../ai/localRules';
import { runStage1Cleanup, runStage2Structure, transcribeAudioClips } from '../ai/router';
import { testGeminiConnection } from '../ai/geminiClient';
import { testOpenAiConnection, transcribeAudioWithOpenAi } from '../ai/openaiClient';
import { DEFAULT_SETTINGS, redactSecret } from '../storage/settingsStore';
import type { ExtensionSettings } from '../types/extension';

function makeSseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('templates and local rules', () => {
  it('exposes the exact 6 built-in desktop templates and supports CRUD', async () => {
    expect(BUILTIN_TEMPLATES.map((t) => t.id)).toEqual([
      'default_hook_middle_end',
      'youtube_tutorial',
      'reporting_asset_overview',
      'short_form_60s',
      'storytelling',
      'custom',
    ]);

    const created = await createTemplate({
      name: 'Product Demo',
      description: 'Short live demo script',
      sections: ['Problem', 'Demo', 'Call to Action'],
    });
    expect(created.id.startsWith('custom-product-demo-')).toBe(true);

    const updated = await updateTemplate(created.id, {
      name: 'Product Demo v2',
      description: 'Updated',
      sections: ['Hook', 'Demo'],
    });
    expect(updated.name).toBe('Product Demo v2');

    const all = await listTemplates();
    expect(all.some((t) => t.id === created.id)).toBe(true);

    const del = await deleteTemplate(created.id);
    expect(del.deleted).toBe(true);
    expect(del.templates.some((t) => t.id === created.id)).toBe(false);
  });

  it('cleans fillers and structures drafts deterministically across all 4 languages', () => {
    expect(runLocalRuleCleanup('um we we should launch today uh thanks', 'en')).toBe(
      'We should launch today thanks.',
    );
    expect(runLocalRuleCleanup('えーと今日は新しい機能を紹介します', 'ja')).toBe(
      '今日は新しい機能を紹介します。',
    );
    const zhHant = runLocalRuleCleanup('那個我们今天介紹语音识别系统', 'zh-Hant');
    expect(zhHant).toContain('我們');
    expect(zhHant).not.toContain('那個');

    const zhHans = runLocalRuleCleanup('那個我們今天介紹語音辨識系統', 'zh-Hans');
    expect(zhHans).toContain('我们');

    const structured = runLocalRuleStructure(
      'First sentence here. Second sentence here. Third sentence here.',
      BUILTIN_TEMPLATES[0],
      'en',
    );
    expect(structured).toContain('## Opening Hook');
    expect(structured).toContain('## Main Story & Key Points');
    expect(structured).toContain('## Closing Takeaway');
  });

  it('redacts API secrets cleanly', () => {
    expect(redactSecret('')).toBe('');
    expect(redactSecret('short')).toBe('••••••••');
    expect(redactSecret('AIzaSy1234567890abcd')).toBe('AIza••••abcd');
  });
});

describe('multi-tier AI router (mocked providers)', () => {
  it('sends Gemini API key in x-goog-api-key header (NEVER in URL) and parses SSE', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      expect(urlStr).not.toContain('AIzaSECRETKEY123');
      expect(urlStr).toContain('generativelanguage.googleapis.com');
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe('AIzaSECRETKEY123');
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}',
        'data: {"candidates":[{"content":{"parts":[{"text":"world."}]}}]}',
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      aiTier: 'gemini',
      geminiApiKey: 'AIzaSECRETKEY123',
      geminiModel: 'gemini-2.5-flash',
    };

    const res = await runStage1Cleanup({
      rawTranscript: 'um hello world',
      language: 'en',
      settings,
    });
    expect(res.provider).toBe('gemini');
    expect(res.text).toBe('Hello world.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('redacts Gemini key in connection test error messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Bad key AIzaSUPERSECRET999', { status: 403 })),
    );
    const result = await testGeminiConnection('AIzaSUPERSECRET999', 'gemini-2.5-flash');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('AIzaSUPERSECRET999');
    expect(result.message).toContain('[REDACTED]');
  });

  it('falls back from gpt-4o-transcribe to whisper-1 on HTTP 404 and streams OpenAI chat', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer sk-test-key-123');

      if (urlStr.includes('/audio/transcriptions')) {
        const body = init?.body as FormData;
        const model = String(body.get('model'));
        calls.push(model);
        if (model === 'gpt-4o-transcribe') {
          return new Response(JSON.stringify({ error: { message: 'Model not found' } }), {
            status: 404,
          });
        }
        return new Response(JSON.stringify({ text: 'Fallback transcript ok' }), { status: 200 });
      }

      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"## Opening Hook\\n\\nHi team."}}]}',
        'data: [DONE]',
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' });
    const tr = await transcribeAudioWithOpenAi({
      apiKey: 'sk-test-key-123',
      audioBlob: blob,
      language: 'en',
    });
    expect(calls).toEqual(['gpt-4o-transcribe', 'whisper-1']);
    expect(tr.model).toBe('whisper-1');
    expect(tr.text).toBe('Fallback transcript ok');

    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      aiTier: 'openai',
      openaiApiKey: 'sk-test-key-123',
      openaiModel: 'gpt-4o-mini',
    };
    const clipText = await transcribeAudioClips(
      [
        {
          id: 'c1',
          name: 'clip1.webm',
          mimeType: 'audio/webm',
          durationSec: 5,
          sizeBytes: 3,
          createdAt: '2026-12-31T00:00:00Z',
          blob,
        },
      ],
      'en',
      settings,
    );
    expect(clipText).toBe('Fallback transcript ok');

    const structured = await runStage2Structure({
      cleanedDraft: 'Hi team.',
      templateId: 'default_hook_middle_end',
      language: 'en',
      settings,
    });
    expect(structured.provider).toBe('openai');
    expect(structured.text).toContain('## Opening Hook');

    const conn = await testOpenAiConnection('sk-test-key-123', 'gpt-4o-mini');
    expect(conn.ok).toBe(true);
  });

  it('uses local_rules transparently when Chrome Built-in AI is absent', async () => {
    const res = await runStage1Cleanup({
      rawTranscript: 'um hello team',
      language: 'en',
      settings: { ...DEFAULT_SETTINGS, aiTier: 'local_free' },
    });
    expect(res.provider).toBe('local_rules');
    expect(res.text).toBe('Hello team.');
  });
});
