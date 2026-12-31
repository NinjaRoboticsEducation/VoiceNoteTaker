import type { Language } from '../types/extension';

type EngineStatus = 'idle' | 'loading' | 'ready' | 'error';

interface PendingDecode {
  resolve: (result: { text: string; rawText: string; latencyMs: number }) => void;
  reject: (err: Error) => void;
}

type WorkerInboundMessage =
  | { type: 'status'; status: 'loading' | 'ready' | 'error'; message?: string }
  | { type: 'result'; id: number; text: string; rawText: string; latencyMs: number }
  | { type: 'error'; id?: number; message: string };

function resolveWasmBaseUrl(): string {
  if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
    return chrome.runtime.getURL('wasm/');
  }
  return './wasm/';
}

/**
 * Main-thread controller wrapping the dedicated SenseVoice-Small (INT8) Web Worker.
 * Uses transferable `Float32Array` buffers so the Side Panel UI stays 100% responsive.
 */
export class SenseVoiceEngine {
  private worker: Worker | null = null;
  private status: EngineStatus = 'idle';
  private nextRequestId = 1;
  private pending = new Map<number, PendingDecode>();
  private statusListener: ((status: EngineStatus, message?: string) => void) | null = null;

  isReady(): boolean {
    return this.status === 'ready' && this.worker !== null;
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  async init(
    language: Language,
    onStatus?: (status: EngineStatus, message?: string) => void,
  ): Promise<void> {
    this.statusListener = onStatus ?? null;
    if (this.status === 'ready' && this.worker) {
      this.setLanguage(language);
      onStatus?.('ready');
      return;
    }

    this.dispose();
    this.status = 'loading';
    onStatus?.('loading', 'Starting offline speech worker...');

    const worker = new Worker(new URL('./sensevoiceWorker.ts', import.meta.url));
    this.worker = worker;

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      worker.onmessage = (event: MessageEvent<WorkerInboundMessage>) => {
        const msg = event.data;
        if (!msg) return;

        if (msg.type === 'status') {
          this.status = msg.status;
          this.statusListener?.(msg.status, msg.message);
          if (!settled && msg.status === 'ready') {
            settled = true;
            resolve();
          } else if (!settled && msg.status === 'error') {
            settled = true;
            reject(new Error(msg.message || 'SenseVoice worker failed to initialize.'));
          }
          return;
        }

        if (msg.type === 'result') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.resolve({
              text: msg.text,
              rawText: msg.rawText,
              latencyMs: msg.latencyMs,
            });
          }
          return;
        }

        if (msg.type === 'error') {
          if (msg.id !== undefined) {
            const entry = this.pending.get(msg.id);
            if (entry) {
              this.pending.delete(msg.id);
              entry.reject(new Error(msg.message));
            }
          } else if (!settled) {
            settled = true;
            this.status = 'error';
            reject(new Error(msg.message));
          }
        }
      };

      worker.onerror = (ev) => {
        const err = new Error(ev.message || 'SenseVoice Web Worker crashed.');
        this.status = 'error';
        this.statusListener?.('error', err.message);
        if (!settled) {
          settled = true;
          reject(err);
        }
        for (const pending of this.pending.values()) {
          pending.reject(err);
        }
        this.pending.clear();
      };

      worker.postMessage({
        type: 'init',
        language,
        wasmBaseUrl: resolveWasmBaseUrl(),
      });
    });
  }

  setLanguage(language: Language): void {
    this.worker?.postMessage({ type: 'set_language', language });
  }

  decodePcm(
    samples: Float32Array,
    sampleRate = 16000,
  ): Promise<{ text: string; rawText: string; latencyMs: number }> {
    if (!this.worker || this.status !== 'ready') {
      return Promise.reject(new Error('SenseVoice engine is not ready.'));
    }
    const id = this.nextRequestId++;
    const copy = new Float32Array(samples);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage(
        { type: 'decode', id, samples: copy, sampleRate },
        [copy.buffer],
      );
    });
  }

  dispose(): void {
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' });
      } catch {
        // ignore
      }
      this.worker.terminate();
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('SenseVoice engine disposed.'));
    }
    this.pending.clear();
    this.status = 'idle';
  }
}
