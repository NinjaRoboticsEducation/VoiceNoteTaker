import { describe, expect, it } from 'vitest';
import { computeRms, downsampleTo16k, encodeWav16kMono } from '../stt/liveAudioCapture';

describe('liveAudioCapture utilities', () => {
  it('computes RMS accurately', () => {
    expect(computeRms(new Float32Array(0))).toBe(0);
    expect(computeRms(new Float32Array([0, 0, 0, 0]))).toBe(0);
    expect(computeRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);
  });

  it('downsamples 48 kHz audio to 16 kHz mono', () => {
    const input = new Float32Array(48000);
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    const down = downsampleTo16k(input, 48000);
    expect(down.length).toBe(16000);
    expect(computeRms(down)).toBeGreaterThan(0.65);

    const same = downsampleTo16k(down, 16000);
    expect(same).toBe(down);
  });

  it('encodes valid RIFF/WAVE 16 kHz mono PCM16 header', () => {
    const samples = new Float32Array(1600);
    samples[0] = 0.5;
    samples[1] = -0.5;
    const wav = encodeWav16kMono(samples);
    expect(wav.byteLength).toBe(44 + 1600 * 2);

    const view = new DataView(wav);
    const readStr = (off: number, len: number) =>
      String.fromCharCode(...new Uint8Array(wav, off, len));
    expect(readStr(0, 4)).toBe('RIFF');
    expect(readStr(8, 4)).toBe('WAVE');
    expect(readStr(12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(16000); // 16 kHz
    expect(view.getUint16(34, true)).toBe(16); // 16-bit
    expect(readStr(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(1600 * 2);
  });
});
