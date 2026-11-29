export interface SarvamStreamCallbacks {
  onInterimTranscript?: (text: string) => void;
  onFinalSegment?: (segment: string, fullTranscript: string) => void;
  onError?: (err: string) => void;
  onReady?: () => void;
  onClose?: (fullTranscript: string) => void;
}

export class SarvamStreamClient {
  private ws: WebSocket | null = null;
  private callbacks: SarvamStreamCallbacks = {};
  private isConnected: boolean = false;
  private accumulatedTranscript: string = '';
  private currentPartial: string = '';
  private pendingChunks: string[] = [];
  private closeTimeout: any = null;

  constructor(callbacks: SarvamStreamCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public setCallbacks(callbacks: SarvamStreamCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public async connect(langCode: string = 'auto'): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.accumulatedTranscript = '';
    this.currentPartial = '';
    this.pendingChunks = [];

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const wsUrl = `${protocol}//${host}/api/voice/sarvam-ws?language_code=${encodeURIComponent(langCode)}`;

    return new Promise((resolve, reject) => {
      try {
        console.log(`[SarvamStreamClient] Connecting to ${wsUrl}...`);
        this.ws = new WebSocket(wsUrl);

        this.ws.onopen = () => {
          this.isConnected = true;
          console.log('[SarvamStreamClient] Connected to backend Sarvam proxy');
          this.callbacks.onReady?.();
          // Flush pending chunks
          while (this.pendingChunks.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
            const chunk = this.pendingChunks.shift();
            if (chunk) {
              this.ws.send(JSON.stringify({ type: 'audio', audio: chunk }));
            }
          }
          resolve();
        };

        this.ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'interim') {
              this.currentPartial = (data.text || '').trim();
              const fullText = (data.fullText || (this.accumulatedTranscript ? this.accumulatedTranscript + ' ' : '') + this.currentPartial).trim();
              if (fullText) {
                this.callbacks.onInterimTranscript?.(fullText);
              }
            } else if (data.type === 'final_segment') {
              if (data.fullTranscript) {
                this.accumulatedTranscript = data.fullTranscript.trim();
              } else if (data.text) {
                this.accumulatedTranscript = (this.accumulatedTranscript ? this.accumulatedTranscript + ' ' : '') + data.text.trim();
              }
              this.currentPartial = '';
              this.callbacks.onFinalSegment?.(data.text || '', this.accumulatedTranscript);
              if (this.accumulatedTranscript) {
                this.callbacks.onInterimTranscript?.(this.accumulatedTranscript);
              }
            } else if (data.type === 'error') {
              console.warn('[SarvamStreamClient] Error message from server:', data.error);
              this.callbacks.onError?.(data.error);
            }
          } catch (e) {
            console.warn('[SarvamStreamClient] Error parsing incoming frame:', e);
          }
        };

        this.ws.onerror = (e) => {
          console.warn('[SarvamStreamClient] WebSocket error event:', e);
          this.callbacks.onError?.('Sarvam real-time streaming error');
          reject(e);
        };

        this.ws.onclose = () => {
          this.isConnected = false;
          console.log('[SarvamStreamClient] WebSocket connection closed');
          const finalTotal = this.getFullTranscript();
          this.callbacks.onClose?.(finalTotal);
        };
      } catch (err: any) {
        console.error('[SarvamStreamClient] Connection exception:', err);
        reject(err);
      }
    });
  }

  public sendAudioChunk(base64Pcm: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'audio', audio: base64Pcm }));
    } else {
      // Buffer up to 40 chunks (~10s of audio) during handshake
      if (this.pendingChunks.length < 40) {
        this.pendingChunks.push(base64Pcm);
      }
    }
  }

  public clear(): void {
    this.accumulatedTranscript = '';
    this.currentPartial = '';
    this.pendingChunks = [];
  }

  public getFullTranscript(): string {
    const combined = (this.accumulatedTranscript + (this.currentPartial ? ' ' + this.currentPartial : '')).trim();
    return combined;
  }

  public async finalize(): Promise<string> {
    // 1. Flush any partial text into the accumulated transcript
    if (this.currentPartial && !this.accumulatedTranscript.includes(this.currentPartial)) {
      this.accumulatedTranscript = (this.accumulatedTranscript ? this.accumulatedTranscript + ' ' : '') + this.currentPartial;
      this.currentPartial = '';
    }

    // 2. If WebSocket is connected, give in-flight chunk responses a brief window to complete
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'flush' }));
      } catch {}
      // 250ms window for final STT frames from Sarvam
      await new Promise((r) => setTimeout(r, 250));
    }

    const finalTranscript = this.getFullTranscript();
    this.close();
    return finalTranscript;
  }

  public finish(): string {
    const finalTranscript = this.getFullTranscript();
    this.close();
    return finalTranscript;
  }

  public close(): void {
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'stop' }));
          this.ws.close();
        }
      } catch {}
      this.ws = null;
    }
    this.isConnected = false;
  }
}
