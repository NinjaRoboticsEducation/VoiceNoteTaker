export type LiveAudioMode = 'gemini-live' | 'local-sensevoice' | 'local-whisper-tiny';
export type LiveAudioProfile = 'studio' | 'teleprompter' | 'teleprompter-sliding';

export interface LiveAudioChunkMeta {
  isSpeech: boolean;
  rms: number;
  threshold: number;
  durationMs: number;
  mode: LiveAudioMode;
}

export interface LiveAudioTapOptions {
  mode: LiveAudioMode;
  profile: LiveAudioProfile;
  onChunk: (wavBuffer: ArrayBuffer, meta: LiveAudioChunkMeta) => void;
  onPauseFlush?: () => void;
  onLevel?: (rms: number, threshold: number, isSpeech: boolean) => void;
}

export interface LiveAudioTapHandle {
  setMode: (mode: LiveAudioMode) => void;
  flush: () => void;
  stop: () => void;
}

const TARGET_SAMPLE_RATE = 16000;
const NOISE_FLOOR_MIN = 0.005;
const NOISE_FLOOR_MAX = 0.115;
const THRESHOLD_MIN = 0.02;
const THRESHOLD_MAX = 0.25;
const THRESHOLD_MULTIPLIER = 2.2;

// Gemini Live continuous non-overlapping framing
const GEMINI_FRAME_SAMPLES = 5600; // 350 ms @ 16 kHz
const GEMINI_PAUSE_FLUSH_MS = 900;
const GEMINI_MIN_FLUSH_SAMPLES = 800; // 50 ms @ 16 kHz

// Local non-overlapping framing (Whisper Tiny default vs snappier SenseVoice-Small INT8)
const STUDIO_PRE_ROLL_SAMPLES = 3200; // 200 ms
const STUDIO_PAUSE_FLUSH_MS = 600;
const STUDIO_MAX_SEGMENT_SAMPLES = 56000; // 3.5 s

const PROMPTER_PRE_ROLL_SAMPLES = 2400; // 150 ms
const PROMPTER_WHISPER_PAUSE_FLUSH_MS = 450;
const PROMPTER_WHISPER_MIN_BURST_SAMPLES = 19200; // 1.2 s
const PROMPTER_WHISPER_MAX_SEGMENT_SAMPLES = 35200; // 2.2 s

const PROMPTER_SENSEVOICE_PAUSE_FLUSH_MS = 350;
const PROMPTER_SENSEVOICE_MIN_BURST_SAMPLES = 12800; // 0.8 s
const PROMPTER_SENSEVOICE_MAX_SEGMENT_SAMPLES = 28800; // 1.8 s

// Teleprompter low-latency overlapping sliding window (16 kHz mono PCM)
const SLIDING_HOP_SAMPLES = 10400; // 650 ms hop
const SLIDING_SENSEVOICE_WINDOW_SAMPLES = 22400; // 1400 ms window
const SLIDING_WHISPER_WINDOW_SAMPLES = 28800; // 1800 ms window
const SLIDING_PAUSE_FLUSH_MS = 250; // 250 ms silence flush
const SLIDING_MIN_SPEECH_SAMPLES = 5600; // 350 ms speech minimum

const LOCAL_MIN_FLUSH_SAMPLES = 3200; // 200 ms

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function concatFloat32(chunks: Float32Array[], totalLength: number): Float32Array {
  const out = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    return input;
  }
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(input.length - 1, left + 1);
    const frac = pos - left;
    result[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return result;
}

export function encodeWav16kMono(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const clamped = clamp(samples[i], -1, 1);
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Shared non-overlapping adaptive-VAD audio tap.
 * Completely decoupled from MediaRecorder and routed through a zero-gain sink so there is no mic echo.
 */
export function createLiveAudioTap(
  stream: MediaStream,
  opts: LiveAudioTapOptions,
): LiveAudioTapHandle {
  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    return {
      setMode: () => {},
      flush: () => {},
      stop: () => {},
    };
  }

  let stopped = false;
  let currentMode: LiveAudioMode = opts.mode;

  // Profile constants resolved dynamically so setMode() upgrades/downgrades VAD timing immediately
  const preRollMaxSamples =
    opts.profile === 'studio' ? STUDIO_PRE_ROLL_SAMPLES : PROMPTER_PRE_ROLL_SAMPLES;
  const getLocalTiming = () => {
    if (opts.profile === 'studio') {
      return {
        pauseFlushMs: STUDIO_PAUSE_FLUSH_MS,
        minBurstSamples: 0,
        maxSegmentSamples: STUDIO_MAX_SEGMENT_SAMPLES,
      };
    }
    if (currentMode === 'local-sensevoice') {
      return {
        pauseFlushMs: PROMPTER_SENSEVOICE_PAUSE_FLUSH_MS,
        minBurstSamples: PROMPTER_SENSEVOICE_MIN_BURST_SAMPLES,
        maxSegmentSamples: PROMPTER_SENSEVOICE_MAX_SEGMENT_SAMPLES,
      };
    }
    return {
      pauseFlushMs: PROMPTER_WHISPER_PAUSE_FLUSH_MS,
      minBurstSamples: PROMPTER_WHISPER_MIN_BURST_SAMPLES,
      maxSegmentSamples: PROMPTER_WHISPER_MAX_SEGMENT_SAMPLES,
    };
  };

  // Auto-calibrating asymmetric noise floor state
  let noiseFloor = 0.012;
  let calibrationFrames = 0;
  let continuousSpeechMs = 0;
  let currentThreshold = clamp(noiseFloor * THRESHOLD_MULTIPLIER, THRESHOLD_MIN, THRESHOLD_MAX);

  // Gemini Live state (strictly non-overlapping continuous stream)
  let geminiPending: Float32Array[] = [];
  let geminiPendingSamples = 0;
  let geminiHadSpeech = false;
  let geminiSilenceMs = 0;
  let geminiPauseFlushed = false;

  // Local Whisper Tiny / SenseVoice state
  let preRoll: Float32Array = new Float32Array(0);
  let segmentParts: Float32Array[] = [];
  let segmentSamples = 0;
  let localInSpeech = false;
  let localSilenceMs = 0;
  let slidingSinceLastEmitSamples = 0;
  let slidingSpeechSamples = 0;

  const updateVad = (rms: number, frameMs: number): { isSpeech: boolean; threshold: number } => {
    if (calibrationFrames < 3) {
      if (calibrationFrames === 0) {
        noiseFloor = clamp(rms, NOISE_FLOOR_MIN, NOISE_FLOOR_MAX);
      } else {
        noiseFloor = clamp(Math.min(noiseFloor, rms), NOISE_FLOOR_MIN, NOISE_FLOOR_MAX);
      }
      calibrationFrames += 1;
      currentThreshold = clamp(noiseFloor * THRESHOLD_MULTIPLIER, THRESHOLD_MIN, THRESHOLD_MAX);
      const isSpeech = rms >= currentThreshold;
      continuousSpeechMs = isSpeech ? continuousSpeechMs + frameMs : 0;
      return { isSpeech, threshold: currentThreshold };
    }

    const thresholdBefore = clamp(noiseFloor * THRESHOLD_MULTIPLIER, THRESHOLD_MIN, THRESHOLD_MAX);
    const isSpeech = rms >= thresholdBefore;

    if (rms < noiseFloor) {
      // Drop quickly on quieter frames
      noiseFloor = noiseFloor * 0.72 + rms * 0.28;
      continuousSpeechMs = 0;
    } else if (!isSpeech) {
      // Rise very slowly when quiet
      noiseFloor = noiseFloor * 0.985 + rms * 0.015;
      continuousSpeechMs = 0;
    } else {
      // Freeze adaptation while actively speaking; guard only if uncalibrated hot noise lasts > 6s
      continuousSpeechMs += frameMs;
      if (continuousSpeechMs > 6000) {
        noiseFloor = noiseFloor * 0.995 + rms * 0.005;
      }
    }

    noiseFloor = clamp(noiseFloor, NOISE_FLOOR_MIN, NOISE_FLOOR_MAX);
    currentThreshold = clamp(noiseFloor * THRESHOLD_MULTIPLIER, THRESHOLD_MIN, THRESHOLD_MAX);
    return { isSpeech, threshold: currentThreshold };
  };

  const pushPreRoll = (samples: Float32Array) => {
    const mergedLen = Math.min(preRollMaxSamples, preRoll.length + samples.length);
    const merged = new Float32Array(mergedLen);
    const keepFromPrev = Math.max(0, mergedLen - samples.length);
    if (keepFromPrev > 0) {
      merged.set(preRoll.subarray(preRoll.length - keepFromPrev), 0);
    }
    const copyStart = Math.max(0, samples.length - mergedLen);
    merged.set(samples.subarray(copyStart), keepFromPrev);
    preRoll = merged;
  };

  const resetBuffers = () => {
    geminiPending = [];
    geminiPendingSamples = 0;
    geminiHadSpeech = false;
    geminiSilenceMs = 0;
    geminiPauseFlushed = false;
    preRoll = new Float32Array(0);
    segmentParts = [];
    segmentSamples = 0;
    localInSpeech = false;
    localSilenceMs = 0;
    slidingSinceLastEmitSamples = 0;
    slidingSpeechSamples = 0;
  };

  const emitSlidingWindow = (keepOverlap: boolean) => {
    const windowSamples =
      currentMode === 'local-sensevoice'
        ? SLIDING_SENSEVOICE_WINDOW_SAMPLES
        : SLIDING_WHISPER_WINDOW_SAMPLES;
    if (segmentSamples === 0) return;
    const all = concatFloat32(segmentParts, segmentSamples);
    const frameStart = Math.max(0, all.length - windowSamples);
    const frame = all.slice(frameStart);
    const rms = computeRms(frame);
    const durationMs = Math.round((frame.length / TARGET_SAMPLE_RATE) * 1000);
    slidingSinceLastEmitSamples = 0;
    if (keepOverlap) {
      const overlapSamples = Math.max(0, windowSamples - SLIDING_HOP_SAMPLES);
      const keepStart = Math.max(0, all.length - overlapSamples);
      const tail = all.slice(keepStart);
      segmentParts = tail.length > 0 ? [tail] : [];
      segmentSamples = tail.length;
    } else {
      segmentParts = [];
      segmentSamples = 0;
      preRoll = new Float32Array(0);
      localInSpeech = false;
      localSilenceMs = 0;
      slidingSpeechSamples = 0;
    }
    opts.onChunk(encodeWav16kMono(frame), {
      isSpeech: true,
      rms,
      threshold: currentThreshold,
      durationMs,
      mode: currentMode === 'gemini-live' ? 'local-whisper-tiny' : currentMode,
    });
  };

  const flushLocalSegment = (minSamples: number) => {
    if (segmentSamples < minSamples) {
      segmentParts = [];
      segmentSamples = 0;
      localInSpeech = false;
      localSilenceMs = 0;
      return;
    }
    const combined = concatFloat32(segmentParts, segmentSamples);
    const rms = computeRms(combined);
    const durationMs = Math.round((combined.length / TARGET_SAMPLE_RATE) * 1000);
    segmentParts = [];
    segmentSamples = 0;
    preRoll = new Float32Array(0);
    localInSpeech = false;
    localSilenceMs = 0;
    opts.onChunk(encodeWav16kMono(combined), {
      isSpeech: true,
      rms,
      threshold: currentThreshold,
      durationMs,
      mode: currentMode === 'gemini-live' ? 'local-whisper-tiny' : currentMode,
    });
  };

  const flushGeminiPending = (minSamples: number) => {
    if (geminiPendingSamples < minSamples) {
      geminiPending = [];
      geminiPendingSamples = 0;
      return;
    }
    const combined = concatFloat32(geminiPending, geminiPendingSamples);
    const rms = computeRms(combined);
    const durationMs = Math.round((combined.length / TARGET_SAMPLE_RATE) * 1000);
    geminiPending = [];
    geminiPendingSamples = 0;
    opts.onChunk(encodeWav16kMono(combined), {
      isSpeech: rms >= currentThreshold,
      rms,
      threshold: currentThreshold,
      durationMs,
      mode: 'gemini-live',
    });
  };

  const emitGeminiFrames = () => {
    if (geminiPendingSamples < GEMINI_FRAME_SAMPLES) return;
    const all = concatFloat32(geminiPending, geminiPendingSamples);
    let offset = 0;
    while (offset + GEMINI_FRAME_SAMPLES <= all.length) {
      const frame = all.slice(offset, offset + GEMINI_FRAME_SAMPLES);
      const rms = computeRms(frame);
      opts.onChunk(encodeWav16kMono(frame), {
        isSpeech: rms >= currentThreshold,
        rms,
        threshold: currentThreshold,
        durationMs: Math.round((GEMINI_FRAME_SAMPLES / TARGET_SAMPLE_RATE) * 1000),
        mode: 'gemini-live',
      });
      offset += GEMINI_FRAME_SAMPLES;
    }
    const remainder = all.slice(offset);
    geminiPending = remainder.length > 0 ? [remainder] : [];
    geminiPendingSamples = remainder.length;
  };

  const audioCtx = new AudioCtx();
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  const sourceNode = audioCtx.createMediaStreamSource(stream);
  const processorNode = audioCtx.createScriptProcessor(2048, 1, 1);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  processorNode.onaudioprocess = (ev) => {
    if (stopped) return;
    const raw = ev.inputBuffer.getChannelData(0);
    const downsampled = downsampleTo16k(raw, audioCtx.sampleRate);
    // Copy so AudioBuffer reuse cannot mutate buffered samples
    const chunk =
      downsampled === raw ? new Float32Array(downsampled) : downsampled;
    if (chunk.length === 0) return;

    const frameMs = (chunk.length / TARGET_SAMPLE_RATE) * 1000;
    const rms = computeRms(chunk);
    const { isSpeech, threshold } = updateVad(rms, frameMs);
    opts.onLevel?.(rms, threshold, isSpeech);

    if (currentMode === 'gemini-live') {
      geminiPending.push(chunk);
      geminiPendingSamples += chunk.length;
      emitGeminiFrames();

      if (isSpeech) {
        geminiHadSpeech = true;
        geminiSilenceMs = 0;
        geminiPauseFlushed = false;
      } else if (geminiHadSpeech) {
        geminiSilenceMs += frameMs;
        if (geminiSilenceMs >= GEMINI_PAUSE_FLUSH_MS && !geminiPauseFlushed) {
          geminiPauseFlushed = true;
          geminiHadSpeech = false;
          geminiSilenceMs = 0;
          opts.onPauseFlush?.();
        }
      }
      return;
    }

    // teleprompter-sliding mode: overlapping low-latency window (1400/1800ms window, 650ms hop)
    if (opts.profile === 'teleprompter-sliding') {
      const windowSamples =
        currentMode === 'local-sensevoice'
          ? SLIDING_SENSEVOICE_WINDOW_SAMPLES
          : SLIDING_WHISPER_WINDOW_SAMPLES;
      if (!localInSpeech) {
        if (isSpeech) {
          localInSpeech = true;
          localSilenceMs = 0;
          segmentParts = preRoll.length > 0 ? [new Float32Array(preRoll), chunk] : [chunk];
          segmentSamples = (preRoll.length > 0 ? preRoll.length : 0) + chunk.length;
          slidingSpeechSamples = chunk.length;
          slidingSinceLastEmitSamples = chunk.length;
          preRoll = new Float32Array(0);
        } else {
          pushPreRoll(chunk);
        }
        return;
      }

      segmentParts.push(chunk);
      segmentSamples += chunk.length;
      slidingSinceLastEmitSamples += chunk.length;
      if (isSpeech) {
        localSilenceMs = 0;
        slidingSpeechSamples += chunk.length;
      } else {
        localSilenceMs += frameMs;
      }

      if (localSilenceMs >= SLIDING_PAUSE_FLUSH_MS) {
        if (slidingSpeechSamples >= SLIDING_MIN_SPEECH_SAMPLES) {
          emitSlidingWindow(false);
        } else {
          segmentParts = [];
          segmentSamples = 0;
          preRoll = new Float32Array(0);
          localInSpeech = false;
          localSilenceMs = 0;
          slidingSpeechSamples = 0;
          slidingSinceLastEmitSamples = 0;
        }
        return;
      }

      if (slidingSinceLastEmitSamples >= SLIDING_HOP_SAMPLES && segmentSamples >= SLIDING_MIN_SPEECH_SAMPLES) {
        emitSlidingWindow(true);
      } else if (segmentSamples > windowSamples * 2) {
        // Hard safety trim so buffer never grows unbounded during prolonged speech
        const all = concatFloat32(segmentParts, segmentSamples);
        const tail = all.slice(all.length - windowSamples);
        segmentParts = [tail];
        segmentSamples = tail.length;
      }
      return;
    }

    // local-sensevoice / local-whisper-tiny mode: non-overlapping speech bursts, skip pure silence
    const { pauseFlushMs, minBurstSamples, maxSegmentSamples } = getLocalTiming();
    if (!localInSpeech) {
      if (isSpeech) {
        localInSpeech = true;
        localSilenceMs = 0;
        segmentParts = preRoll.length > 0 ? [new Float32Array(preRoll), chunk] : [chunk];
        segmentSamples = (preRoll.length > 0 ? preRoll.length : 0) + chunk.length;
        preRoll = new Float32Array(0);
      } else {
        pushPreRoll(chunk);
      }
      return;
    }

    segmentParts.push(chunk);
    segmentSamples += chunk.length;
    if (isSpeech) {
      localSilenceMs = 0;
    } else {
      localSilenceMs += frameMs;
    }

    const reachedTeleprompterBurst =
      opts.profile === 'teleprompter' &&
      segmentSamples >= minBurstSamples &&
      localSilenceMs >= 200;

    if (
      localSilenceMs >= pauseFlushMs ||
      segmentSamples >= maxSegmentSamples ||
      reachedTeleprompterBurst
    ) {
      flushLocalSegment(LOCAL_MIN_FLUSH_SAMPLES);
    }
  };

  sourceNode.connect(processorNode);
  processorNode.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  return {
    setMode(nextMode: LiveAudioMode) {
      if (stopped || nextMode === currentMode) return;
      currentMode = nextMode;
      // Clear pending buffers cleanly on mode switch so no mixed-framing artifacts occur
      resetBuffers();
    },
    flush() {
      if (stopped) return;
      if (currentMode === 'gemini-live') {
        flushGeminiPending(GEMINI_MIN_FLUSH_SAMPLES);
        geminiHadSpeech = false;
        geminiSilenceMs = 0;
      } else if (localInSpeech) {
        if (opts.profile === 'teleprompter-sliding') {
          if (slidingSpeechSamples >= SLIDING_MIN_SPEECH_SAMPLES) {
            emitSlidingWindow(false);
          } else {
            resetBuffers();
          }
        } else {
          flushLocalSegment(LOCAL_MIN_FLUSH_SAMPLES);
        }
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      resetBuffers();
      processorNode.onaudioprocess = null;
      try {
        processorNode.disconnect();
      } catch {
        // ignore
      }
      try {
        silentGain.disconnect();
      } catch {
        // ignore
      }
      try {
        sourceNode.disconnect();
      } catch {
        // ignore
      }
      audioCtx.close().catch(() => {});
    },
  };
}
