import type { ModelStoreStatus } from '../types/extension';

export const MODEL_VERSION = '2024-07-17';
export const MODEL_HF_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';

const OPFS_DIR_NAME = 'sensevoice-small-int8';

export const MODEL_FILES = {
  model: {
    name: 'model.int8.onnx',
    url: `https://huggingface.co/${MODEL_HF_REPO}/resolve/main/model.int8.onnx`,
    approxBytes: 239_254_170, // ~228 MB
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  },
  tokens: {
    name: 'tokens.txt',
    url: `https://huggingface.co/${MODEL_HF_REPO}/resolve/main/tokens.txt`,
    approxBytes: 315_682, // ~308 KB
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  },
} as const;

export const TOTAL_APPROX_BYTES = MODEL_FILES.model.approxBytes + MODEL_FILES.tokens.approxBytes;

function isOpfsAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function')
  );
}

async function getModelDir(create: boolean): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR_NAME, { create });
}

async function readFileSizeIfPresent(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<number> {
  try {
    const handle = await dir.getFileHandle(name, { create: false });
    const file = await handle.getFile();
    return file.size;
  } catch {
    return 0;
  }
}

export async function sha256HexOfBuffer(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Inspects OPFS to report whether SenseVoice-Small (INT8) is cached locally.
 */
export async function getModelStoreStatus(): Promise<ModelStoreStatus> {
  if (!isOpfsAvailable()) {
    return {
      state: 'not_installed',
      modelVersion: MODEL_VERSION,
      storageBackend: 'unavailable',
      modelBytes: 0,
      tokensBytes: 0,
      totalBytes: TOTAL_APPROX_BYTES,
      downloadedBytes: 0,
      progressPct: 0,
      error: 'OPFS (Origin Private File System) is unavailable in this browser context.',
    };
  }

  try {
    const dir = await getModelDir(false);
    const modelBytes = await readFileSizeIfPresent(dir, MODEL_FILES.model.name);
    const tokensBytes = await readFileSizeIfPresent(dir, MODEL_FILES.tokens.name);
    const ready = modelBytes > 10_000_000 && tokensBytes > 1_000;
    const total = ready ? modelBytes + tokensBytes : TOTAL_APPROX_BYTES;
    return {
      state: ready ? 'ready' : 'not_installed',
      modelVersion: MODEL_VERSION,
      storageBackend: 'opfs',
      modelBytes,
      tokensBytes,
      totalBytes: total,
      downloadedBytes: modelBytes + tokensBytes,
      progressPct: ready ? 100 : 0,
    };
  } catch {
    return {
      state: 'not_installed',
      modelVersion: MODEL_VERSION,
      storageBackend: 'opfs',
      modelBytes: 0,
      tokensBytes: 0,
      totalBytes: TOTAL_APPROX_BYTES,
      downloadedBytes: 0,
      progressPct: 0,
    };
  }
}

export async function readCachedModelFiles(): Promise<{
  modelBytes: Uint8Array;
  tokensBytes: Uint8Array;
} | null> {
  if (!isOpfsAvailable()) return null;
  try {
    const dir = await getModelDir(false);
    const modelHandle = await dir.getFileHandle(MODEL_FILES.model.name, { create: false });
    const tokensHandle = await dir.getFileHandle(MODEL_FILES.tokens.name, { create: false });
    const [modelFile, tokensFile] = await Promise.all([
      modelHandle.getFile(),
      tokensHandle.getFile(),
    ]);
    const [modelBuf, tokensBuf] = await Promise.all([
      modelFile.arrayBuffer(),
      tokensFile.arrayBuffer(),
    ]);
    return {
      modelBytes: new Uint8Array(modelBuf),
      tokensBytes: new Uint8Array(tokensBuf),
    };
  } catch {
    return null;
  }
}

async function downloadFileToOpfs(
  dir: FileSystemDirectoryHandle,
  fileSpec: { name: string; url: string; approxBytes: number; sha256: string },
  priorBytes: number,
  grandTotal: number,
  onProgress: (status: ModelStoreStatus) => void,
  signal?: AbortSignal,
): Promise<{ size: number; shaOk: boolean }> {
  const response = await fetch(fileSpec.url, { signal });
  if (!response.ok) {
    throw new Error(`Download failed for ${fileSpec.name} (HTTP ${response.status}).`);
  }

  const contentLength = Number(response.headers.get('content-length') || '0');
  const fileTotal = contentLength > 0 ? contentLength : fileSpec.approxBytes;
  const effectiveGrandTotal = Math.max(grandTotal, priorBytes + fileTotal);

  const fileHandle = await dir.getFileHandle(fileSpec.name, { create: true });
  const writable = await fileHandle.createWritable();
  const reader = response.body?.getReader();

  let received = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          await writable.write(value as BufferSource);
          received += value.byteLength;
          const totalDownloaded = priorBytes + received;
          const pct = Math.min(99, Math.round((totalDownloaded / effectiveGrandTotal) * 100));
          onProgress({
            state: 'downloading',
            modelVersion: MODEL_VERSION,
            storageBackend: 'opfs',
            modelBytes: fileSpec.name === MODEL_FILES.model.name ? received : priorBytes,
            tokensBytes: fileSpec.name === MODEL_FILES.tokens.name ? received : 0,
            totalBytes: effectiveGrandTotal,
            downloadedBytes: totalDownloaded,
            progressPct: pct,
            currentFile: fileSpec.name,
          });
        }
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      await writable.write(buf);
      received = buf.byteLength;
    }
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    await dir.removeEntry(fileSpec.name).catch(() => {});
    throw err;
  }

  // Verify SHA-256 checksum on the completed OPFS file
  const savedFile = await fileHandle.getFile();
  const savedBuf = await savedFile.arrayBuffer();
  const actualSha = await sha256HexOfBuffer(savedBuf);
  const shaOk = actualSha === fileSpec.sha256;
  return { size: savedFile.size, shaOk };
}

/**
 * Streams SenseVoice-Small (INT8) `model.int8.onnx` + `tokens.txt` from the pinned
 * Hugging Face repo directly into OPFS with progress reporting, abort support, and SHA-256 verification.
 */
export async function downloadModelFromHf(
  onProgress: (status: ModelStoreStatus) => void,
  signal?: AbortSignal,
): Promise<ModelStoreStatus> {
  if (!isOpfsAvailable()) {
    const errStatus: ModelStoreStatus = {
      state: 'error',
      modelVersion: MODEL_VERSION,
      storageBackend: 'unavailable',
      modelBytes: 0,
      tokensBytes: 0,
      totalBytes: TOTAL_APPROX_BYTES,
      downloadedBytes: 0,
      progressPct: 0,
      error: 'OPFS is unavailable in this browser context.',
    };
    onProgress(errStatus);
    return errStatus;
  }

  try {
    // Check available storage quota if exposed
    if (navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est.quota && est.usage !== undefined) {
        const free = est.quota - est.usage;
        if (free < TOTAL_APPROX_BYTES + 20_000_000) {
          throw new Error(
            'Insufficient browser storage quota (~250 MB free required for offline SenseVoice model).',
          );
        }
      }
    }

    const dir = await getModelDir(true);
    const tokensRes = await downloadFileToOpfs(
      dir,
      MODEL_FILES.tokens,
      0,
      TOTAL_APPROX_BYTES,
      onProgress,
      signal,
    );
    const modelRes = await downloadFileToOpfs(
      dir,
      MODEL_FILES.model,
      tokensRes.size,
      tokensRes.size + MODEL_FILES.model.approxBytes,
      onProgress,
      signal,
    );

    const verified = tokensRes.shaOk && modelRes.shaOk;
    if (!verified) {
      throw new Error(
        'Downloaded model failed SHA-256 integrity verification. Please retry or import local files.',
      );
    }

    const readyStatus: ModelStoreStatus = {
      state: 'ready',
      modelVersion: MODEL_VERSION,
      storageBackend: 'opfs',
      modelBytes: modelRes.size,
      tokensBytes: tokensRes.size,
      totalBytes: modelRes.size + tokensRes.size,
      downloadedBytes: modelRes.size + tokensRes.size,
      progressPct: 100,
      verifiedSha256: true,
    };
    onProgress(readyStatus);
    return readyStatus;
  } catch (err) {
    const message =
      err instanceof DOMException && err.name === 'AbortError'
        ? 'Download cancelled.'
        : err instanceof Error
          ? err.message
          : 'Failed to download offline speech model.';
    const status: ModelStoreStatus = {
      state: err instanceof DOMException && err.name === 'AbortError' ? 'not_installed' : 'error',
      modelVersion: MODEL_VERSION,
      storageBackend: 'opfs',
      modelBytes: 0,
      tokensBytes: 0,
      totalBytes: TOTAL_APPROX_BYTES,
      downloadedBytes: 0,
      progressPct: 0,
      error: message,
    };
    onProgress(status);
    return status;
  }
}

/**
 * Lets desktop VoiceNoteTaker users reuse their existing `model.int8.onnx` and `tokens.txt`
 * without re-downloading ~228 MB from Hugging Face.
 */
export async function importLocalModelFiles(
  modelFile: File,
  tokensFile: File,
  onProgress?: (status: ModelStoreStatus) => void,
): Promise<ModelStoreStatus> {
  if (!isOpfsAvailable()) {
    throw new Error('OPFS is unavailable in this browser context.');
  }
  if (!modelFile.name.endsWith('.onnx') || modelFile.size < 10_000_000) {
    throw new Error('Please select a valid SenseVoice ONNX file (e.g. model.int8.onnx).');
  }
  if (!tokensFile.name.endsWith('.txt') || tokensFile.size < 1_000) {
    throw new Error('Please select a valid tokens.txt vocabulary file.');
  }

  const totalBytes = modelFile.size + tokensFile.size;
  onProgress?.({
    state: 'downloading',
    modelVersion: MODEL_VERSION,
    storageBackend: 'opfs',
    modelBytes: 0,
    tokensBytes: 0,
    totalBytes,
    downloadedBytes: 0,
    progressPct: 10,
    currentFile: tokensFile.name,
  });

  const dir = await getModelDir(true);

  const tokensHandle = await dir.getFileHandle(MODEL_FILES.tokens.name, { create: true });
  const tokensWritable = await tokensHandle.createWritable();
  const tokensBuf = await tokensFile.arrayBuffer();
  await tokensWritable.write(tokensBuf);
  await tokensWritable.close();

  onProgress?.({
    state: 'downloading',
    modelVersion: MODEL_VERSION,
    storageBackend: 'opfs',
    modelBytes: 0,
    tokensBytes: tokensFile.size,
    totalBytes,
    downloadedBytes: tokensFile.size,
    progressPct: 30,
    currentFile: modelFile.name,
  });

  const modelHandle = await dir.getFileHandle(MODEL_FILES.model.name, { create: true });
  const modelWritable = await modelHandle.createWritable();
  const modelBuf = await modelFile.arrayBuffer();
  await modelWritable.write(modelBuf);
  await modelWritable.close();

  const [actualModelSha, actualTokensSha] = await Promise.all([
    sha256HexOfBuffer(modelBuf),
    sha256HexOfBuffer(tokensBuf),
  ]);
  const verified =
    actualModelSha === MODEL_FILES.model.sha256 &&
    actualTokensSha === MODEL_FILES.tokens.sha256;

  const readyStatus: ModelStoreStatus = {
    state: 'ready',
    modelVersion: MODEL_VERSION,
    storageBackend: 'opfs',
    modelBytes: modelFile.size,
    tokensBytes: tokensFile.size,
    totalBytes,
    downloadedBytes: totalBytes,
    progressPct: 100,
    verifiedSha256: verified,
  };
  onProgress?.(readyStatus);
  return readyStatus;
}

export async function clearModelCache(): Promise<ModelStoreStatus> {
  if (isOpfsAvailable()) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(OPFS_DIR_NAME, { recursive: true });
    } catch {
      // Directory already absent
    }
  }
  return getModelStoreStatus();
}
