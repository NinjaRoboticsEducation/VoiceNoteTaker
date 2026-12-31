/// <reference lib="webworker" />

/* Dedicated classic Web Worker running single-threaded sherpa-onnx WASM SenseVoice-Small (INT8).
 * Loads cached `model.int8.onnx` + `tokens.txt` from OPFS into the Emscripten virtual FS.
 * Zero network CDN scripts: loads bundled `wasm/sherpa-onnx-wasm-main-vad-asr.js` and
 * `wasm/sherpa-onnx-asr.js` strictly from extension `'self'` origin.
 */

import { cleanSenseVoiceOutput } from './sensevoiceCleaner';
import { readCachedModelFiles } from './modelStore';

declare function importScripts(...urls: string[]): void;

interface EmscriptenModuleLike {
  locateFile?: (path: string, scriptDirectory: string) => string;
  onRuntimeInitialized?: () => void;
  FS_createDataFile?: (
    parent: string,
    name: string,
    data: Uint8Array,
    canRead: boolean,
    canWrite: boolean,
    canOwn: boolean,
  ) => void;
  FS?: {
    writeFile: (path: string, data: Uint8Array) => void;
  };
  wasmBinary?: ArrayBuffer;
}

interface OfflineStreamLike {
  acceptWaveform: (sampleRate: number, samples: Float32Array) => void;
  free: () => void;
}

interface OfflineRecognizerLike {
  createStream: () => OfflineStreamLike;
  decode: (stream: OfflineStreamLike) => void;
  getResult: (stream: OfflineStreamLike) => { text?: string };
  free: () => void;
}

declare const OfflineRecognizer: new (
  configObj: Record<string, unknown>,
  mod: EmscriptenModuleLike,
) => OfflineRecognizerLike;

type WorkerInbound =
  | { type: 'init'; language: string; wasmBaseUrl: string }
  | { type: 'set_language'; language: string }
  | { type: 'decode'; id: number; samples: Float32Array; sampleRate: number }
  | { type: 'dispose' };

type WorkerOutbound =
  | { type: 'status'; status: 'loading' | 'ready' | 'error'; message?: string }
  | { type: 'result'; id: number; text: string; rawText: string; latencyMs: number }
  | { type: 'error'; id?: number; message: string };

let recognizer: OfflineRecognizerLike | null = null;
let emModule: EmscriptenModuleLike | null = null;
let runtimeReady = false;
let currentLanguage = 'auto';
let activeRecognizerLangHint = 'auto';

function post(msg: WorkerOutbound): void {
  self.postMessage(msg);
}

function mapLanguageHint(lang: string): string {
  if (lang === 'en') return 'en';
  if (lang === 'ja') return 'ja';
  if (lang === 'zh-Hant' || lang === 'zh-Hans') return 'zh';
  return 'auto';
}

function createRecognizer(language: string): OfflineRecognizerLike {
  if (!emModule) {
    throw new Error('WASM runtime module not initialized.');
  }
  const configObj = {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80,
    },
    modelConfig: {
      senseVoice: {
        model: '/model.int8.onnx',
        language: mapLanguageHint(language),
        useInverseTextNormalization: 1,
      },
      tokens: '/tokens.txt',
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
  };
  return new OfflineRecognizer(configObj, emModule);
}

function hotSwapRecognizerIfNeeded(language: string): void {
  const nextHint = mapLanguageHint(language);
  currentLanguage = language;
  if (!runtimeReady || !emModule) return;
  if (recognizer && activeRecognizerLangHint === nextHint) return;

  // Single-model RAM-safe hot-swap: free old recognizer before allocating the language-pinned one
  const old = recognizer;
  recognizer = null;
  try {
    old?.free();
  } catch {
    // ignore free error
  }
  recognizer = createRecognizer(language);
  activeRecognizerLangHint = nextHint;
}

async function initWorker(language: string, wasmBaseUrl: string): Promise<void> {
  if (recognizer && runtimeReady) {
    hotSwapRecognizerIfNeeded(language);
    post({ type: 'status', status: 'ready' });
    return;
  }

  post({ type: 'status', status: 'loading', message: 'Reading cached SenseVoice model from OPFS...' });
  const cached = await readCachedModelFiles();
  if (!cached) {
    throw new Error('Offline SenseVoice model not found in OPFS. Download or import it first.');
  }

  const base = wasmBaseUrl.endsWith('/') ? wasmBaseUrl : `${wasmBaseUrl}/`;
  currentLanguage = language;

  // Fetch WASM binary cleanly from extension origin (`'self'`)
  post({ type: 'status', status: 'loading', message: 'Loading sherpa-onnx WASM runtime...' });
  const wasmRes = await fetch(`${base}sherpa-onnx-wasm-main-vad-asr.wasm`);
  if (!wasmRes.ok) {
    throw new Error(`Failed to load WASM binary (HTTP ${wasmRes.status}).`);
  }
  const wasmBinary = await wasmRes.arrayBuffer();

  await new Promise<void>((resolve, reject) => {
    const mod: EmscriptenModuleLike = {
      wasmBinary,
      locateFile: (file: string) => `${base}${file}`,
      onRuntimeInitialized: () => {
        try {
          emModule = mod;
          if (mod.FS_createDataFile) {
            mod.FS_createDataFile(
              '/',
              'model.int8.onnx',
              cached.modelBytes,
              true,
              false,
              true,
            );
            mod.FS_createDataFile(
              '/',
              'tokens.txt',
              cached.tokensBytes,
              true,
              false,
              true,
            );
          } else if (mod.FS?.writeFile) {
            mod.FS.writeFile('/model.int8.onnx', cached.modelBytes);
            mod.FS.writeFile('/tokens.txt', cached.tokensBytes);
          } else {
            throw new Error('Emscripten virtual filesystem unavailable.');
          }
          runtimeReady = true;
          resolve();
        } catch (err) {
          reject(err);
        }
      },
    };

    (self as unknown as { Module: EmscriptenModuleLike }).Module = mod;

    try {
      importScripts(`${base}sherpa-onnx-wasm-main-vad-asr.js`, `${base}sherpa-onnx-asr.js`);
    } catch (err) {
      reject(err);
    }
  });

  post({ type: 'status', status: 'loading', message: 'Initializing SenseVoice-Small (INT8)...' });
  recognizer = createRecognizer(language);
  activeRecognizerLangHint = mapLanguageHint(language);
  post({ type: 'status', status: 'ready' });
}

self.onmessage = (event: MessageEvent<WorkerInbound>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    void initWorker(msg.language, msg.wasmBaseUrl).catch((err) => {
      post({
        type: 'status',
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to initialize SenseVoice WASM.',
      });
    });
    return;
  }

  if (msg.type === 'set_language') {
    try {
      hotSwapRecognizerIfNeeded(msg.language);
    } catch (err) {
      post({
        type: 'status',
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to switch SenseVoice language.',
      });
    }
    return;
  }

  if (msg.type === 'decode') {
    if (!recognizer || !runtimeReady) {
      post({ type: 'error', id: msg.id, message: 'SenseVoice recognizer is not ready.' });
      return;
    }
    const started = performance.now();
    let stream: OfflineStreamLike | null = null;
    try {
      stream = recognizer.createStream();
      stream.acceptWaveform(msg.sampleRate || 16000, msg.samples);
      recognizer.decode(stream);
      const res = recognizer.getResult(stream);
      const rawText = String(res?.text ?? '').trim();
      const cleaned = cleanSenseVoiceOutput(rawText, currentLanguage);
      const latencyMs = Math.round(performance.now() - started);
      post({ type: 'result', id: msg.id, text: cleaned, rawText, latencyMs });
    } catch (err) {
      post({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : 'SenseVoice decode failed.',
      });
    } finally {
      try {
        stream?.free();
      } catch {
        // ignore free errors
      }
    }
    return;
  }

  if (msg.type === 'dispose') {
    try {
      recognizer?.free();
    } catch {
      // ignore
    }
    recognizer = null;
    runtimeReady = false;
  }
};
