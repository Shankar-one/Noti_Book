import { detectLanguage, toDevanagariForHindiTTS, prepareEnglishForTTS, prepareTextForTTS } from './LanguageUtils';

export class AudioManager {
  private mediaStream: MediaStream | null = null;
  private inputAudioCtx: AudioContext | null = null;
  private outputAudioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private recordingMimeType: string = 'audio/webm';
  private isCapturing: boolean = false;
  private isPlaying: boolean = false;
  private hasAudioActivity: boolean = false;
  private nextStartTime: number = 0;
  private activeSources: AudioBufferSourceNode[] = [];
  private onAudioChunkCallback?: (base64Chunk: string) => void;
  private onVolumeChangeCallback?: (volume: number) => void;
  private volumeInterval?: any;
  private cachedVoices: SpeechSynthesisVoice[] = [];

  constructor() {
    this.initVoices();
  }

  private initVoices() {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.cachedVoices = window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () => {
        this.cachedVoices = window.speechSynthesis.getVoices();
      };
    }
  }

  private getVoices(): SpeechSynthesisVoice[] {
    if (this.cachedVoices.length > 0) return this.cachedVoices;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.cachedVoices = window.speechSynthesis.getVoices();
      return this.cachedVoices;
    }
    return [];
  }

  private async waitForVoices(): Promise<SpeechSynthesisVoice[]> {
    const existing = this.getVoices();
    if (existing.length > 0) return existing;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];

    return new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          this.cachedVoices = window.speechSynthesis.getVoices();
          resolve(this.cachedVoices);
        }
      };
      const timer = setTimeout(done, 350);
      window.speechSynthesis.onvoiceschanged = () => {
        clearTimeout(timer);
        done();
      };
    });
  }

  public static async checkPermission(): Promise<'granted' | 'denied' | 'prompt'> {
    if (typeof navigator === 'undefined' || !navigator.permissions) {
      return 'prompt';
    }
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      return status.state as 'granted' | 'denied' | 'prompt';
    } catch {
      return 'prompt';
    }
  }

  public static async requestPermission(): Promise<{ granted: boolean; error?: string }> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return { granted: false, error: 'Microphone is not supported in this browser environment.' };
    }
    if (typeof window !== 'undefined' && !window.isSecureContext && window.location.hostname !== 'localhost') {
      return { granted: false, error: 'Microphone access requires this site to use HTTPS.' };
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      // Release stream after confirmation
      stream.getTracks().forEach((track) => track.stop());
      return { granted: true };
    } catch (err: any) {
      console.warn('[AudioManager] Permission request failed:', err);
      return { granted: false, error: err.name || err.message };
    }
  }

  public unlockAudioContext(): void {
    if (typeof window === 'undefined') return;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!this.inputAudioCtx || this.inputAudioCtx.state === 'closed') {
        this.inputAudioCtx = new AudioCtx();
      }
      if (this.inputAudioCtx.state === 'suspended') {
        this.inputAudioCtx.resume().catch(() => {});
      }
      if (!this.outputAudioCtx || this.outputAudioCtx.state === 'closed') {
        this.outputAudioCtx = new AudioCtx({ sampleRate: 24000 });
      }
      if (this.outputAudioCtx.state === 'suspended') {
        this.outputAudioCtx.resume().catch(() => {});
      }
    } catch (e) {
      console.warn('[AudioManager] unlockAudioContext error:', e);
    }
  }

  public async startCapture(
    onChunk: (base64Chunk: string) => void,
    onVolume?: (volume: number) => void
  ): Promise<void> {
    if (this.isCapturing) return;
    if (typeof window !== 'undefined' && !window.isSecureContext && window.location.hostname !== 'localhost') {
      throw new Error('Microphone access requires HTTPS on deployed websites.');
    }

    this.onAudioChunkCallback = onChunk;
    this.onVolumeChangeCallback = onVolume;

    try {
      this.unlockAudioContext();
      if (this.inputAudioCtx && this.inputAudioCtx.state === 'suspended') {
        this.inputAudioCtx.resume().catch(() => {});
      }

      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      this.isCapturing = true;

      if (!this.inputAudioCtx || this.inputAudioCtx.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        this.inputAudioCtx = new AudioCtx();
      }
      if (this.inputAudioCtx.state === 'suspended') {
        this.inputAudioCtx.resume().catch(() => {});
      }

      this.hasAudioActivity = false;
      this.source = this.inputAudioCtx.createMediaStreamSource(this.mediaStream);
      this.processor = this.inputAudioCtx.createScriptProcessor(4096, 1, 1);
      this.analyser = this.inputAudioCtx.createAnalyser();
      this.analyser.fftSize = 64;

      // Connect microphone stream directly to processor for zero-attenuation PCM capture
      this.source.connect(this.processor);
      this.source.connect(this.analyser);

      // Mute loopback gain so user does NOT hear delayed audio feedback in their speakers
      const muteGain = this.inputAudioCtx.createGain();
      muteGain.gain.value = 0;
      this.processor.connect(muteGain);
      muteGain.connect(this.inputAudioCtx.destination);

      // Pin processor to window to prevent garbage collection in Chrome
      if (typeof window !== 'undefined') {
        (window as any).__notibook_audio_processor = this.processor;
      }

      this.processor.onaudioprocess = (e) => {
        if (!this.isCapturing) return;
        const inputData = e.inputBuffer.getChannelData(0);

        // Hardware-level energy calculation (RMS) to detect real human voice activity
        let sumSq = 0;
        for (let i = 0; i < inputData.length; i++) {
          sumSq += inputData[i] * inputData[i];
        }
        const rms = Math.sqrt(sumSq / inputData.length);
        if (rms > 0.012) {
          this.hasAudioActivity = true;
        }

        const actualRate = this.inputAudioCtx?.sampleRate || e.inputBuffer.sampleRate || 48000;
        const pcm16 = this.downsampleTo16k(inputData, actualRate);
        const base64 = this.arrayBufferToBase64(pcm16.buffer as ArrayBuffer);
        if (this.onAudioChunkCallback && pcm16.length > 0) {
          this.onAudioChunkCallback(base64);
        }
      };

      // Initialize MediaRecorder for high-fidelity audio capture & server transcription
      this.recordedChunks = [];
      try {
        let mime = 'audio/webm;codecs=opus';
        if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
          if (!MediaRecorder.isTypeSupported(mime)) {
            if (MediaRecorder.isTypeSupported('audio/webm')) mime = 'audio/webm';
            else if (MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')) mime = 'audio/ogg;codecs=opus';
            else if (MediaRecorder.isTypeSupported('audio/mp4')) mime = 'audio/mp4';
            else mime = '';
          }
        }
        this.recordingMimeType = mime || 'audio/webm';
        this.mediaRecorder = mime ? new MediaRecorder(this.mediaStream, { mimeType: mime }) : new MediaRecorder(this.mediaStream);
        this.mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            this.recordedChunks.push(ev.data);
          }
        };
        this.mediaRecorder.start(250);
        console.log(`[AudioManager] MediaRecorder capturing (${this.recordingMimeType})`);
      } catch (recErr) {
        console.warn('[AudioManager] MediaRecorder fallback unavailable:', recErr);
      }

      if (onVolume) {
        const dataArray = new Uint8Array(this.analyser.frequencyBinCount);
        this.volumeInterval = setInterval(() => {
          if (!this.analyser || !this.isCapturing) return;
          this.analyser.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i++) {
            sum += dataArray[i];
          }
          const avg = sum / dataArray.length;
          const normalized = Math.min(1, avg / 128);
          onVolume(normalized);
        }, 60);
      }

      this.isCapturing = true;
    } catch (err: any) {
      console.warn('[AudioManager] startCapture error:', err);
      throw err;
    }
  }

  public stopCapture(): void {
    this.isCapturing = false;
    if (this.volumeInterval) {
      clearInterval(this.volumeInterval);
      this.volumeInterval = undefined;
    }
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        if (this.mediaRecorder.state === 'recording') {
          this.mediaRecorder.requestData();
        }
        this.mediaRecorder.stop();
      } catch {}
      this.mediaRecorder = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch {}
      });
      this.mediaStream = null;
    }
    if (this.processor) {
      try { this.processor.disconnect(); } catch {}
      this.processor = null;
      if (typeof window !== 'undefined') {
        try {
          delete (window as any).__notibook_audio_processor;
        } catch {}
      }
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.analyser) {
      try { this.analyser.disconnect(); } catch {}
      this.analyser = null;
    }
  }

  public async stopCaptureAsync(): Promise<void> {
    this.isCapturing = false;
    if (this.volumeInterval) {
      clearInterval(this.volumeInterval);
      this.volumeInterval = undefined;
    }
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      try {
        this.mediaRecorder.requestData();
      } catch {}
      // Brief tick to allow ondataavailable to deliver the final audio packet
      await new Promise((r) => setTimeout(r, 60));
      try {
        this.mediaRecorder.stop();
      } catch {}
      this.mediaRecorder = null;
    } else if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try { this.mediaRecorder.stop(); } catch {}
      this.mediaRecorder = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch {}
      });
      this.mediaStream = null;
    }
    if (this.processor) {
      try { this.processor.disconnect(); } catch {}
      this.processor = null;
      if (typeof window !== 'undefined') {
        try {
          delete (window as any).__notibook_audio_processor;
        } catch {}
      }
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.analyser) {
      try { this.analyser.disconnect(); } catch {}
      this.analyser = null;
    }
  }

  /**
   * Retrieves the recorded audio as base64 string only if real human audio activity was detected.
   * Completely rejects silent or empty background noise.
   */
  public async getRecordedAudioBase64(): Promise<{ base64: string; mimeType: string } | null> {
    if (!this.hasAudioActivity) {
      console.log('[AudioManager] Ignoring audio fallback: no voice activity detected (silence)');
      return null;
    }

    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      try {
        this.mediaRecorder.requestData();
      } catch {}
      // Give the event loop time to process ondataavailable
      await new Promise((r) => setTimeout(r, 60));
    }
    if (this.recordedChunks.length === 0) return null;
    try {
      const blob = new Blob(this.recordedChunks, { type: this.recordingMimeType });
      if (blob.size < 500) return null;
      const buffer = await blob.arrayBuffer();
      const base64 = this.arrayBufferToBase64(buffer);
      return { base64, mimeType: this.recordingMimeType };
    } catch {
      return null;
    }
  }

  public resetRecordedAudio(): void {
    this.recordedChunks = [];
    this.hasAudioActivity = false;
  }

  public getHasAudioActivity(): boolean {
    return this.hasAudioActivity;
  }

  /**
   * Transcribe recorded audio with server-side Gemini 3.8 Flash
   */
  public async transcribeAudio(base64Audio: string, mimeType: string = 'audio/webm', language?: string): Promise<string> {
    try {
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioData: base64Audio,
          mimeType,
          language,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        return (data.transcript || '').trim();
      }
    } catch (err) {
      console.warn('[AudioManager] Transcription API error:', err);
    }
    return '';
  }

  /**
   * Play an immediate pleasant acoustic wake chime (D5 -> A5 ascending tone)
   * notifying the user that Jarvis has woken up and is actively listening.
   */
  public playWakeChime(): void {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const ctx = this.outputAudioCtx || this.inputAudioCtx || new AudioCtx();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.connect(gain);
      gain.connect(ctx.destination);

      const now = ctx.currentTime;
      osc.frequency.setValueAtTime(587.33, now); // D5
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.1); // A5
      gain.gain.setValueAtTime(0.2, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);

      osc.start(now);
      osc.stop(now + 0.23);
    } catch (e) {
      console.warn('[AudioManager] Wake chime error:', e);
    }
  }

  // Playback handling with 24kHz for Gemini Live output
  public async playAudioChunk(base64PcmOrWav: string, isWav: boolean = false): Promise<void> {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!this.outputAudioCtx || this.outputAudioCtx.state === 'closed') {
        this.outputAudioCtx = new AudioCtx({ sampleRate: 24000 });
      }
      if (this.outputAudioCtx.state === 'suspended') {
        await this.outputAudioCtx.resume();
      }

      this.isPlaying = true;
      const arrayBuffer = this.base64ToArrayBuffer(base64PcmOrWav);

      if (isWav) {
        const audioBuffer = await this.outputAudioCtx.decodeAudioData(arrayBuffer);
        const sourceNode = this.outputAudioCtx.createBufferSource();
        sourceNode.buffer = audioBuffer;
        sourceNode.connect(this.outputAudioCtx.destination);
        sourceNode.onended = () => {
          this.activeSources = this.activeSources.filter((s) => s !== sourceNode);
          if (this.activeSources.length === 0) this.isPlaying = false;
        };
        this.activeSources.push(sourceNode);
        sourceNode.start();
        return;
      }

      // Raw 24kHz 16-bit PCM little-endian
      const int16Array = new Int16Array(arrayBuffer);
      const float32Array = new Float32Array(int16Array.length);
      for (let i = 0; i < int16Array.length; i++) {
        float32Array[i] = int16Array[i] / 32768.0;
      }

      const buffer = this.outputAudioCtx.createBuffer(1, float32Array.length, 24000);
      buffer.copyToChannel(float32Array, 0);

      const source = this.outputAudioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.outputAudioCtx.destination);

      const now = this.outputAudioCtx.currentTime;
      if (this.nextStartTime < now) {
        this.nextStartTime = now + 0.05; // tiny buffer to avoid clicks
      }

      source.start(this.nextStartTime);
      this.nextStartTime += buffer.duration;
      this.activeSources.push(source);

      source.onended = () => {
        this.activeSources = this.activeSources.filter((s) => s !== source);
        if (this.activeSources.length === 0) {
          this.isPlaying = false;
        }
      };
    } catch (err) {
      console.warn('[AudioManager] playAudioChunk error:', err);
    }
  }

  /**
   * Automatically speaks English text in a natural English voice and Hindi/Hinglish text in a natural Hindi voice.
   * Uses server-side neural TTS (/api/voice/tts) as primary so Hindi is always spoken by a real Hindi voice
   * even on systems without local OS Hindi voice packs, with browser SpeechSynthesis as instant fallback.
   */
  public async speakText(
    text: string,
    lang?: 'hindi' | 'hinglish' | 'english' | string,
    onEnd?: () => void
  ): Promise<void> {
    this.interruptPlayback();

    const rawText = (text || '').trim();
    if (!rawText) {
      onEnd?.();
      return;
    }

    const effectiveLang = (lang || detectLanguage(rawText) || 'english') as 'hindi' | 'hinglish' | 'english';
    const spokenText = prepareTextForTTS(rawText, effectiveLang);

    // 1. Primary: Server-side Sarvam AI Bulbul neural voice (/api/voice/tts)
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7000);
      const res = await fetch('/api/voice/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: spokenText,
          lang: effectiveLang,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (res.ok) {
        const data = await res.json();
        if (data.audioData) {
          await this.playDecodedAudioAndWait(data.audioData, onEnd);
          return;
        }
      }
    } catch (err) {
      console.warn('[AudioManager] Server TTS unavailable, falling back to browser synthesis:', err);
    }

    // 2. Fallback: Browser SpeechSynthesis with natural voice
    const voices = await this.waitForVoices();
    return new Promise((resolve) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        onEnd?.();
        resolve();
        return;
      }

      window.speechSynthesis.cancel();

      let targetLang = effectiveLang === 'hindi' ? 'hi-IN' : 'en-IN';
      let chosenVoice: SpeechSynthesisVoice | undefined;

      if (effectiveLang === 'hindi') {
        chosenVoice =
          voices.find((v) => v.lang === 'hi-IN' || v.lang.startsWith('hi')) ||
          voices.find((v) => v.lang === 'en-IN');
      } else {
        chosenVoice =
          voices.find(
            (v) =>
              (v.lang === 'en-IN' || v.lang === 'en-US' || v.lang === 'en-GB') &&
              (v.name.includes('Google') || v.name.includes('Natural') || v.name.includes('Ravi') || v.name.includes('Heera'))
          ) ||
          voices.find((v) => v.lang === 'en-IN') ||
          voices.find((v) => v.lang === 'en-US');
      }

      if (chosenVoice?.lang) {
        targetLang = chosenVoice.lang;
      }

      const utterance = new SpeechSynthesisUtterance(spokenText);
      utterance.rate = 0.95;
      utterance.pitch = 1.0;
      utterance.lang = targetLang;
      if (chosenVoice) {
        utterance.voice = chosenVoice;
      }

      this.isPlaying = true;

      const finish = () => {
        this.isPlaying = false;
        onEnd?.();
        resolve();
      };

      utterance.onend = finish;
      utterance.onerror = (e) => {
        console.warn('[AudioManager] TTS utterance ended/error:', e);
        finish();
      };

      try {
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        console.warn('[AudioManager] SpeechSynthesis speak failed:', err);
        finish();
      }
    });
  }

  private async playDecodedAudioAndWait(base64Audio: string, onEnd?: () => void): Promise<void> {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!this.outputAudioCtx || this.outputAudioCtx.state === 'closed') {
      this.outputAudioCtx = new AudioCtx();
    }
    if (this.outputAudioCtx.state === 'suspended') {
      await this.outputAudioCtx.resume();
    }

    const arrayBuffer = this.base64ToArrayBuffer(base64Audio);
    const audioBuffer = await this.outputAudioCtx.decodeAudioData(arrayBuffer);

    return new Promise((resolve) => {
      if (!this.outputAudioCtx) {
        onEnd?.();
        resolve();
        return;
      }
      this.isPlaying = true;
      const sourceNode = this.outputAudioCtx.createBufferSource();
      sourceNode.buffer = audioBuffer;
      sourceNode.connect(this.outputAudioCtx.destination);

      let completed = false;
      const done = () => {
        if (completed) return;
        completed = true;
        this.activeSources = this.activeSources.filter((s) => s !== sourceNode);
        if (this.activeSources.length === 0) {
          this.isPlaying = false;
        }
        onEnd?.();
        resolve();
      };

      sourceNode.onended = done;
      this.activeSources.push(sourceNode);
      sourceNode.start(0);
    });
  }

  // Interruption / Barge-in: stops any currently playing audio immediately
  public interruptPlayback(): void {
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }

    this.activeSources.forEach((src) => {
      try {
        src.stop();
        src.disconnect();
      } catch {}
    });
    this.activeSources = [];
    if (this.outputAudioCtx) {
      this.nextStartTime = this.outputAudioCtx.currentTime;
    }
    this.isPlaying = false;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getIsCapturing(): boolean {
    return this.isCapturing;
  }

  public cleanup(): void {
    this.stopCapture();
    this.interruptPlayback();
    if (this.outputAudioCtx) {
      this.outputAudioCtx.close().catch(() => {});
      this.outputAudioCtx = null;
    }
  }

  private downsampleTo16k(input: Float32Array, inputSampleRate: number): Int16Array {
    if (!inputSampleRate || inputSampleRate === 16000) {
      return this.floatTo16BitPCM(input);
    }
    const sampleRateRatio = inputSampleRate / 16000;
    const newLength = Math.round(input.length / sampleRateRatio);
    const result = new Int16Array(newLength);
    let offsetResult = 0;
    let offsetInput = 0;
    while (offsetResult < result.length) {
      const nextOffsetInput = Math.round((offsetResult + 1) * sampleRateRatio);
      let accum = 0;
      let count = 0;
      for (let i = offsetInput; i < nextOffsetInput && i < input.length; i++) {
        accum += input[i];
        count++;
      }
      const sample = count > 0 ? accum / count : 0;
      const s = Math.max(-1, Math.min(1, sample));
      result[offsetResult] = s < 0 ? s * 0x8000 : s * 0x7fff;
      offsetResult++;
      offsetInput = nextOffsetInput;
    }
    return result;
  }

  private floatTo16BitPCM(input: Float32Array): Int16Array {
    const output = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return output;
  }

  private arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < len; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSize, len)) as any);
    }
    return window.btoa(binary);
  }

  private base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binary = window.atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }
}
