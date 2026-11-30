import { AudioManager } from './AudioManager';
import { GeminiLiveManager } from './GeminiLiveManager';
import { WakeWordManager } from './WakeWordManager';
import { ContextManager } from './ContextManager';
import { ActionRouter, ActionRouterCallbacks } from './ActionRouter';
import { SarvamStreamClient } from './SarvamStreamClient';
import { VoiceState, PendingConfirmation } from './types';
import { 
  detectLanguage, 
  UserLanguage, 
  PreferredLanguage, 
  getStoredLanguagePreference, 
  setStoredLanguagePreference,
  getWakeGreetingText
} from './LanguageUtils';

export interface VoiceOrchestratorEvents {
  onStateChange?: (state: VoiceState) => void;
  onTranscript?: (role: 'user' | 'assistant', text: string, lang?: UserLanguage) => void;
  onInterimTranscript?: (text: string) => void;
  onVolumeChange?: (volume: number) => void;
  onJarvisSpokenText?: (text: string, lang?: UserLanguage) => void;
  onLanguageChange?: (lang: UserLanguage, pref: PreferredLanguage) => void;
  onPendingConfirmationChange?: (pending: PendingConfirmation | null) => void;
}

export class VoiceOrchestrator {
  private audioManager: AudioManager;
  private contextManager: ContextManager;
  private actionRouter: ActionRouter;
  private geminiLive: GeminiLiveManager;
  private wakeWordManager: WakeWordManager;

  private currentState: VoiceState = 'IDLE';
  private events: VoiceOrchestratorEvents = {};

  // Speech recognition for continuous voice capture
  private recognition: any = null;
  private isContinuousListening: boolean = false;
  private isRecognizing: boolean = false;
  private isAssistantSpeaking: boolean = false;
  private isExplicitlyStopped: boolean = false;
  private ignoreSpeechUntil: number = 0;
  private lastAssistantSpokenText: string = '';
  private lastAssistantSpokenAt: number = 0;
  private speechCommitTimer: any = null;
  private latestHeardText: string = '';
  private hasDetectedUserVoiceInTurn: boolean = false;
  private currentLanguagePreference: PreferredLanguage = 'english';
  private currentVoiceLanguage: UserLanguage = 'english';
  private sarvamClient: SarvamStreamClient;
  private sarvamUnavailableNoticeShown: boolean = false;

  constructor(actionCallbacks: ActionRouterCallbacks = {}, events: VoiceOrchestratorEvents = {}) {
    this.events = events;
    this.currentLanguagePreference = 'english';
    this.currentVoiceLanguage = 'english';

    this.audioManager = new AudioManager();
    this.contextManager = new ContextManager();
    this.actionRouter = new ActionRouter(actionCallbacks);

    this.sarvamClient = new SarvamStreamClient({
      onInterimTranscript: (text) => {
        if (this.isAssistantSpeaking || this.audioManager.getIsPlaying() || Date.now() < this.ignoreSpeechUntil) {
          return;
        }
        if (!text) return;
        this.hasDetectedUserVoiceInTurn = true;
        this.latestHeardText = text;
        this.events.onInterimTranscript?.(text);

        // Reset silence timer: 2.2s of natural pause after speech ends -> commit
        if (this.speechCommitTimer) clearTimeout(this.speechCommitTimer);
        this.speechCommitTimer = setTimeout(() => {
          void this.commitCurrentSpeech();
        }, 2200);
      },
      onFinalSegment: (_segment, full) => {
        if (!this.isAssistantSpeaking && full) {
          this.hasDetectedUserVoiceInTurn = true;
          this.latestHeardText = full;
          this.events.onInterimTranscript?.(full);
        }
      },
      onError: (err) => {
        console.warn('[VoiceOrchestrator] Sarvam streaming error:', err);
        if (!this.sarvamUnavailableNoticeShown) {
          this.sarvamUnavailableNoticeShown = true;
          const message = 'Live Sarvam voice transcription is unavailable. You can continue with manual billing.';
          this.events.onTranscript?.('assistant', message, 'english');
          this.events.onJarvisSpokenText?.(message, 'english');
        }
      },
    });

    this.geminiLive = new GeminiLiveManager(this.contextManager, this.actionRouter, {
      onStateChange: (state) => this.setState(state),
      onPendingConfirmationChange: (pending) => {
        this.events.onPendingConfirmationChange?.(pending);
        if (pending) {
          this.setState('WAITING_FOR_CONFIRMATION');
        }
      },
      onTranscript: (role, text, lang) => {
        const detectedLang = lang || this.currentVoiceLanguage;
        this.currentVoiceLanguage = detectedLang;
        this.events.onTranscript?.(role, text, detectedLang);
        if (role === 'assistant') {
          this.speakAssistantResponse(text, detectedLang);
        }
      },
      onEndSession: async (farewellText, lang) => {
        this.setState('ENDING');
        const detectedLang = lang || this.currentVoiceLanguage;
        this.events.onTranscript?.('assistant', farewellText, detectedLang);
        await this.speakAssistantResponse(farewellText, detectedLang);
        await this.stopActiveSession();
      },
    });

    this.wakeWordManager = new WakeWordManager();
    this.wakeWordManager.setOnWakeWordDetected((rawTranscript?: string) => {
      this.handleWakeWordTriggered(rawTranscript);
    });

    this.initSpeechRecognition();
    this.initUserGestureUnblocking();
    this.checkAndAutoStartWakeWord();
  }

  /**
   * Automatically start wake word if permission is already granted
   */
  private async checkAndAutoStartWakeWord() {
    try {
      const status = await AudioManager.checkPermission();
      if (status === 'granted') {
        console.log('[VoiceOrchestrator] Microphone permission already granted, arming wake word');
        await this.wakeWordManager.start();
      }
    } catch {}
  }

  /**
   * Unblocks audio context on user interaction,
   * ensuring browser audio output and microphone permissions are unlocked.
   */
  private initUserGestureUnblocking() {
    if (typeof window === 'undefined') return;

    const unblock = async () => {
      try {
        this.audioManager.unlockAudioContext();
      } catch {}

      // If in IDLE state and wake word is not active, try arming wake word
      if (this.currentState === 'IDLE' && !this.wakeWordManager.isListening()) {
        try {
          const perm = await AudioManager.checkPermission();
          if (perm === 'granted') {
            await this.wakeWordManager.start();
          }
        } catch {}
      }
    };

    window.addEventListener('click', unblock, { passive: true });
    window.addEventListener('keydown', unblock, { passive: true });
    window.addEventListener('touchstart', unblock, { passive: true });
  }

  private setState(state: VoiceState) {
    if (this.currentState === state) return;
    this.currentState = state;
    console.log(`[VoiceOrchestrator] State changed to: ${state}`);
    this.events.onStateChange?.(state);
  }

  public getState(): VoiceState {
    return this.currentState;
  }

  public getContextManager(): ContextManager {
    return this.contextManager;
  }

  public getPendingConfirmation(): PendingConfirmation | undefined {
    return this.contextManager.getPendingConfirmation();
  }

  public async confirmPendingAction(
    editedFields?: Partial<PendingConfirmation>
  ): Promise<{ success: boolean; reply: string }> {
    this.audioManager.interruptPlayback();
    return await this.geminiLive.confirmPendingAction(editedFields);
  }

  public async cancelPendingAction(): Promise<string> {
    this.audioManager.interruptPlayback();
    return await this.geminiLive.cancelPendingAction();
  }

  public getLanguagePreference(): PreferredLanguage {
    return this.currentLanguagePreference;
  }

  public getCurrentVoiceLanguage(): UserLanguage {
    return this.currentVoiceLanguage;
  }

  public setLanguagePreference(_pref: PreferredLanguage) {
    this.currentLanguagePreference = 'english';
    this.currentVoiceLanguage = 'english';
    setStoredLanguagePreference('english');
    if (this.recognition) {
      this.recognition.lang = 'en-US';
    }
    this.events.onLanguageChange?.('english', 'english');
  }

  public setCallbacks(actionCallbacks: ActionRouterCallbacks, events: VoiceOrchestratorEvents) {
    this.actionRouter.setCallbacks(actionCallbacks);
    this.events = { ...this.events, ...events };
  }

  private initSpeechRecognition() {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      console.log('[VoiceOrchestrator] Web SpeechRecognition unavailable, will use MediaRecorder + Gemini STT');
      return;
    }

    try {
      this.recognition = new SpeechRecognition();
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.maxAlternatives = 1;
      this.recognition.lang = 'en-IN';

      this.recognition.onstart = () => {
        this.isContinuousListening = true;
        this.isRecognizing = true;
        if (!this.isAssistantSpeaking) {
          this.setState('LISTENING');
        }
        console.log('[VoiceOrchestrator] Speech recognition active (en-IN)');
      };

      this.recognition.onresult = (event: any) => {
        // Strict Echo Guard: Never transcribe while Jarvis is speaking or during acoustic tail cooldown
        if (this.isAssistantSpeaking || this.audioManager.getIsPlaying() || Date.now() < this.ignoreSpeechUntil) {
          return;
        }

        // If Sarvam AI real-time stream already has transcript in this turn, do NOT overwrite it with browser SpeechRecognition
        if (this.sarvamClient.getFullTranscript().length > 0) {
          return;
        }

        let fullFinalText = '';
        let currentInterimText = '';

        for (let i = 0; i < event.results.length; ++i) {
          const item = event.results[i];
          if (item && item[0]) {
            const part = item[0].transcript || '';
            if (item.isFinal) {
              fullFinalText += (fullFinalText ? ' ' : '') + part.trim();
            } else {
              currentInterimText += (currentInterimText ? ' ' : '') + part.trim();
            }
          }
        }

        const combined = (fullFinalText + (currentInterimText ? ' ' + currentInterimText : '')).trim();
        if (!combined) return;

        // Filter out residual speaker echo matching what Jarvis just said
        if (this.isLikelyAssistantEcho(combined)) {
          console.log('[VoiceOrchestrator] Ignored assistant echo:', combined);
          this.latestHeardText = '';
          this.events.onInterimTranscript?.('');
          return;
        }

        this.hasDetectedUserVoiceInTurn = true;
        this.latestHeardText = combined;
        this.events.onInterimTranscript?.(combined);

        // Reset silence timer: wait 1.4 seconds of silence after speech ends for snappy response
        if (this.speechCommitTimer) clearTimeout(this.speechCommitTimer);
        this.speechCommitTimer = setTimeout(() => {
          void this.commitCurrentSpeech();
        }, 1400);
      };

      this.recognition.onerror = async (e: any) => {
        console.warn('[VoiceOrchestrator] Speech recognition error event:', e.error);
        if (e.error === 'not-allowed') {
          console.warn('[VoiceOrchestrator] Microphone permission not allowed');
          this.setState('ERROR');
          const errorMsg = 'Microphone access is compulsory. Please allow microphone access in your browser.';
          this.events.onJarvisSpokenText?.(errorMsg, 'english');
          this.events.onTranscript?.('assistant', errorMsg, 'english');
          return;
        }

        // Silent timeout or no audible speech detected in this chunk
        if (e.error === 'no-speech') {
          return;
        }

        // Fallback to server-side Gemini audio transcription on network or service errors
        if (e.error === 'network' || e.error === 'service-not-allowed') {
          console.log('[VoiceOrchestrator] Using server-side Gemini audio transcription fallback...');
          await this.attemptGeminiAudioTranscription();
        }
      };

      this.recognition.onend = () => {
        this.isRecognizing = false;
        // Only auto-restart if actively listening AND Jarvis is not currently speaking
        if (
          this.isContinuousListening &&
          !this.isAssistantSpeaking &&
          this.currentState !== 'IDLE' &&
          this.currentState !== 'ERROR' &&
          this.currentState !== 'ENDING'
        ) {
          setTimeout(() => {
            if (
              this.isContinuousListening &&
              !this.isAssistantSpeaking &&
              this.recognition &&
              !this.isRecognizing
            ) {
              try {
                this.recognition.start();
              } catch {}
            }
          }, 150);
        }
      };
    } catch (err) {
      console.warn('[VoiceOrchestrator] Speech init error:', err);
    }
  }

  /**
   * Commits the entire voice utterance (from Web Speech API or recorded audio via Gemini)
   */
  public async commitCurrentSpeech(): Promise<void> {
    if (this.speechCommitTimer) {
      clearTimeout(this.speechCommitTimer);
      this.speechCommitTimer = null;
    }

    this.setState('PROCESSING');

    // Collect complete final transcript from Sarvam AI stream
    const sarvamFinal = await this.sarvamClient.finalize();
    const textToCommit = (sarvamFinal || this.latestHeardText).trim();
    this.latestHeardText = '';
    this.events.onInterimTranscript?.('');

    if (textToCommit && textToCommit.length >= 2) {
      console.log('[VoiceOrchestrator] Committing full voice utterance from Sarvam AI:', textToCommit);
      this.audioManager.resetRecordedAudio();
      this.hasDetectedUserVoiceInTurn = false;
      this.setState('UNDERSTANDING');
      
      // Momentarily abort and restart recognition so Chrome clears its buffer for the next utterance
      if (this.recognition) {
        try {
          this.recognition.abort();
        } catch {}
      }

      await this.handleFinalUserUtterance(textToCommit);
      return;
    }

    // Strict protection: If user remained silent or no audible speech was detected, NEVER submit to Gemini!
    if (!this.hasDetectedUserVoiceInTurn && !this.audioManager.getHasAudioActivity()) {
      console.log('[VoiceOrchestrator] No speech detected in turn. Ignoring silence without generating any action.');
      this.audioManager.resetRecordedAudio();
      this.setState('IDLE');
      if (this.isContinuousListening && !this.isExplicitlyStopped) {
        const sarvamLang = this.currentVoiceLanguage === 'hindi' ? 'hi-IN' : 'auto';
        this.sarvamClient.connect(sarvamLang).catch(() => {});
        this.setState('LISTENING');
      }
      return;
    }

    // Only if voice activity was genuinely detected:
    this.setState('UNDERSTANDING');
    const transcribed = await this.attemptGeminiAudioTranscription();
    this.hasDetectedUserVoiceInTurn = false;
    if (!transcribed) {
      this.setState('IDLE');
      if (this.isContinuousListening && !this.isExplicitlyStopped) {
        // Reconnect Sarvam stream to keep listening
        const sarvamLang = this.currentVoiceLanguage === 'hindi' ? 'hi-IN' : 'auto';
        this.sarvamClient.connect(sarvamLang).catch(() => {});
        this.setState('LISTENING');
      }
    }
  }

  /**
   * Transcribe recorded audio with server-side Gemini STT fallback only when genuine speech was detected
   */
  private async attemptGeminiAudioTranscription(): Promise<boolean> {
    if (!this.audioManager.getHasAudioActivity()) {
      console.log('[VoiceOrchestrator] Skipping audio fallback: microphone detected silence.');
      this.audioManager.resetRecordedAudio();
      return false;
    }

    const recorded = await this.audioManager.getRecordedAudioBase64();
    if (recorded && recorded.base64) {
      console.log(`[VoiceOrchestrator] Attempting audio transcription fallback (${recorded.mimeType}, size: ${recorded.base64.length} chars)`);
      this.setState('THINKING');
      this.events.onInterimTranscript?.('Transcribing audio...');
      const transcript = await this.audioManager.transcribeAudio(
        recorded.base64,
        recorded.mimeType,
        this.currentVoiceLanguage
      );
      this.events.onInterimTranscript?.('');
      this.audioManager.resetRecordedAudio();
      const cleanTranscript = (transcript || '').trim();
      const hasRealWords = /[a-zA-Z\u0900-\u097F]{2,}/.test(cleanTranscript) && !/^(0+:[0-9]+|00:00|likh\s*lo)$/i.test(cleanTranscript);
      if (cleanTranscript && cleanTranscript.length >= 3 && hasRealWords) {
        console.log('[VoiceOrchestrator] Successfully transcribed full audio via STT fallback:', cleanTranscript);
        await this.handleFinalUserUtterance(cleanTranscript);
        return true;
      } else {
        console.log('[VoiceOrchestrator] Fallback STT produced empty or non-speech artifact. Ignoring silence.');
      }
    }
    this.audioManager.resetRecordedAudio();
    return false;
  }

  /**
   * Called when "Hey Jarvis" wake word is spoken
   */
  private async handleWakeWordTriggered(rawTranscript?: string) {
    console.log('[VoiceOrchestrator] Wake word "Hey Jarvis" activated! Opening recording feature immediately. Transcript:', rawTranscript);
    await this.wakeWordManager.stop();

    // Play immediate affirmative acoustic chime so user knows recording has started
    this.audioManager.playWakeChime();

    let trailingCommand = '';
    if (rawTranscript) {
      trailingCommand = rawTranscript
        .replace(
          /\b(hey|hay|hi|hello|ok|okay|oye|sun|suno)?\s*(jarvis|jervis|jarves|javis|jarvish|service|travis|charvis|jahvis|jarvisis|jarvises|jar\s*vis|job\s*is|tarvis|jawis)\b/gi,
          ''
        )
        .replace(/(जार्विस|हे\s*जार्विस|हाय\s*जार्विस|सुनो\s*जार्विस|जारविस|ए\s*जार्विस|सर्विस)/gi, '')
        .replace(/^[,:.\s]+|[,:.\s]+$/g, '')
        .trim();
    }

    // Open the recording feature immediately!
    await this.startActiveSession();

    if (trailingCommand.length >= 2) {
      console.log('[VoiceOrchestrator] Direct command detected with wake word:', trailingCommand);
      await this.handleFinalUserUtterance(trailingCommand);
      await this.stopActiveSession();
      return;
    }
  }

  public getAudioManager(): AudioManager {
    return this.audioManager;
  }

  /**
   * Start a continuous voice session
   */
  public async startActiveSession(initialGreeting?: string, forceAccentLang?: string): Promise<void> {
    if (this.currentState !== 'IDLE' && this.currentState !== 'ERROR') {
      console.log('[VoiceOrchestrator] Session already active, ignoring redundant start');
      return;
    }

    this.isExplicitlyStopped = false;

    // Synchronously unlock audio context inside the user activation turn!
    this.audioManager.unlockAudioContext();

    this.audioManager.interruptPlayback();
    this.setState('CONNECTING');

    await this.wakeWordManager.stop();

    // Play instant pleasant wake chime so user knows Jarvis is listening
    this.audioManager.playWakeChime();

    // Reset voice activity detection and clear all previous transcripts
    this.latestHeardText = '';
    this.hasDetectedUserVoiceInTurn = false;
    this.audioManager.resetRecordedAudio();
    this.sarvamClient.clear();
    this.sarvamUnavailableNoticeShown = false;
    this.events.onInterimTranscript?.('');
    this.contextManager.clearPendingConfirmation();
    this.events.onPendingConfirmationChange?.(null);

    // Wait a brief tick for microphone device release before reconnecting
    await new Promise((r) => setTimeout(r, 60));

    await this.geminiLive.connect();

    // Connect Sarvam AI real-time streaming STT
    const sarvamLang = (forceAccentLang || this.currentVoiceLanguage) === 'hindi' ? 'hi-IN' : 'auto';
    this.sarvamClient.connect(sarvamLang).catch((err) => {
      console.warn('[VoiceOrchestrator] Sarvam stream connect note:', err);
    });

    // Start audio volume analysis and stream audio chunks to Sarvam AI
    try {
      await this.audioManager.startCapture(
        (pcmBase64) => {
          this.sarvamClient.sendAudioChunk(pcmBase64);
        },
        (vol) => {
          this.events.onVolumeChange?.(vol);
          // If user is actively speaking (vol > 0.02) and Jarvis is NOT speaking
          if (!this.isAssistantSpeaking && this.currentState === 'LISTENING') {
            if (vol > 0.02) {
              this.hasDetectedUserVoiceInTurn = true;
              if (this.speechCommitTimer) {
                clearTimeout(this.speechCommitTimer);
                this.speechCommitTimer = null;
              }
            } else if (this.hasDetectedUserVoiceInTurn && !this.speechCommitTimer) {
              // User was speaking and is now silent: commit speech after 1.5s
              this.speechCommitTimer = setTimeout(() => {
                void this.commitCurrentSpeech();
              }, 1500);
            }
          }
        }
      );
    } catch (err: any) {
      console.warn('[VoiceOrchestrator] Microphone capture failed:', err);
      this.setState('ERROR');
      const errorMsg = err?.message === 'Microphone access requires HTTPS on deployed websites.'
        ? 'Microphone access requires HTTPS. Open the secure public website and try again.'
        : 'Microphone access is compulsory. Please allow microphone access to talk to Jarvis.';
      this.events.onJarvisSpokenText?.(errorMsg, 'english');
      this.events.onTranscript?.('assistant', errorMsg, 'english');
      return;
    }

    // Start continuous speech recognition if available in browser immediately
    this.isContinuousListening = true;
    if (this.recognition) {
      try {
        const langCode = (forceAccentLang || this.currentVoiceLanguage) === 'hindi' ? 'hi-IN' : 'en-IN';
        this.recognition.lang = langCode;
        if (!this.isRecognizing) {
          this.recognition.start();
        }
      } catch (e) {
        console.warn('[VoiceOrchestrator] recognition start warning:', e);
      }
    }

    // Immediately open recording state
    this.setState('LISTENING');

    if (initialGreeting) {
      // Display greeting in transcript record, but do NOT block microphone with spoken TTS
      this.events.onTranscript?.('assistant', initialGreeting, this.currentVoiceLanguage);
    }
  }

  /**
   * Stop active voice session immediately and return to clean IDLE state.
   * Completely stops microphone capture, finalizes pending audio, transcribes,
   * routes to Gemini exactly once, and releases the microphone without auto-restarting.
   */
  public async stopActiveSession(): Promise<void> {
    console.log('[VoiceOrchestrator] Stopping active session via explicit Stop...');
    this.isExplicitlyStopped = true;
    this.isContinuousListening = false;
    if (this.speechCommitTimer) {
      clearTimeout(this.speechCommitTimer);
      this.speechCommitTimer = null;
    }

    // Immediately stop wake-word if it was somehow running
    try {
      await this.wakeWordManager.stop();
    } catch {}

    // STEP 1: Immediately stop microphone capture so browser mic turns OFF right away!
    await this.audioManager.stopCaptureAsync();

    if (this.recognition) {
      try {
        this.recognition.abort();
      } catch {}
      try {
        this.recognition.stop();
      } catch {}
      this.isRecognizing = false;
    }

    this.audioManager.interruptPlayback();

    // STEP 2: Transition to PROCESSING state (mic is stopped, audio finalizing)
    this.setState('PROCESSING');

    // STEP 3: Finalize Sarvam AI stream to receive complete final transcript
    const sarvamFinal = await this.sarvamClient.finalize();
    const textToProcess = (sarvamFinal || this.latestHeardText).trim();
    this.latestHeardText = '';
    this.events.onInterimTranscript?.('');

    if (textToProcess && textToProcess.length >= 2) {
      // STEP 4: Transition to UNDERSTANDING state (Gemini processing transcript)
      this.setState('UNDERSTANDING');
      this.audioManager.resetRecordedAudio();
      this.geminiLive.disconnect();
      await this.handleFinalUserUtterance(textToProcess);
      this.setState('IDLE');
      return;
    }

    // Strict protection: If user remained silent or no speech was detected, stop cleanly without generating any action!
    if (this.hasDetectedUserVoiceInTurn || this.audioManager.getHasAudioActivity()) {
      console.log('[VoiceOrchestrator] Speech activity detected during session, attempting final audio transcription...');
      this.setState('UNDERSTANDING');
      await this.attemptGeminiAudioTranscription();
    } else {
      console.log('[VoiceOrchestrator] No speech detected during session. Remaining clean without creating any transaction.');
    }

    this.hasDetectedUserVoiceInTurn = false;
    this.audioManager.resetRecordedAudio();
    this.geminiLive.disconnect();
    this.setState('IDLE');
  }

  private reArmWakeWord(): void {
    if (this.isExplicitlyStopped) {
      console.log('[VoiceOrchestrator] Not re-arming wake word: session was explicitly stopped.');
      return;
    }

    const tryArm = async (attempts = 0) => {
      if (this.isExplicitlyStopped) return;
      if (this.isAssistantSpeaking || this.currentState === 'SPEAKING' || this.currentState === 'LISTENING') {
        if (attempts < 30) {
          setTimeout(() => tryArm(attempts + 1), 300);
        }
        return;
      }

      if (this.currentState === 'IDLE' || this.currentState === 'WAITING_FOR_CONFIRMATION') {
        try {
          if (!this.wakeWordManager.isListening()) {
            await this.wakeWordManager.start();
            console.log('[VoiceOrchestrator] Wake word listener re-armed successfully');
          }
        } catch (err) {
          console.warn('[VoiceOrchestrator] WakeWord re-arm error:', err);
        }
      }
    };

    setTimeout(() => tryArm(0), 300);
  }

  /**
   * Toggle between starting session and stopping
   */
  public async toggleSession(): Promise<void> {
    if (this.currentState === 'IDLE' || this.currentState === 'ERROR') {
      await this.startActiveSession();
    } else {
      await this.stopActiveSession();
    }
  }

  public async enableWakeWord(): Promise<void> {
    if (this.currentState === 'IDLE') {
      await this.wakeWordManager.start();
    }
  }

  public isWakeWordListening(): boolean {
    return this.wakeWordManager.isListening();
  }

  /**
   * Handle user speaking in continuous session
   */
  public async handleFinalUserUtterance(rawText: string): Promise<void> {
    let text = rawText.trim();

    // Strip leading "Hey Jarvis" / "Jarvis" if spoken inside the utterance (both English & Hindi)
    text = text
      .replace(/^(hey\s+jarvis|hi\s+jarvis|hello\s+jarvis|ok\s+jarvis|jarvis|हे\s*जार्विस|हाय\s*जार्विस|सुनो\s*जार्विस|जारविस|ए\s*जार्विस|सर्विस)\s*[,:]?\s*/i, '')
      .trim();

    const userLang = detectLanguage(text, this.getLanguagePreference());
    this.currentVoiceLanguage = userLang;
    const isHindi = userLang === 'hindi' || userLang === 'hinglish';

    if (!text) {
      const ack = isHindi ? 'हाँ, मैं सुन रहा हूँ।' : 'Yes, I am listening.';
      this.events.onTranscript?.('assistant', ack, userLang);
      await this.speakAssistantResponse(ack, userLang);
      return;
    }

    const lower = text.toLowerCase();

    // Check for exit keywords
    if (
      lower === 'stop' ||
      lower === 'bye jarvis' ||
      lower === 'exit' ||
      lower === 'close' ||
      lower === 'bye' ||
      lower === 'goodbye' ||
      lower === 'alvida' ||
      lower === 'band karo'
    ) {
      const byeMsg = isHindi ? 'अलविदा! आपका दिन शुभ हो।' : 'Goodbye! Have a great day.';
      this.events.onTranscript?.('assistant', byeMsg, userLang);
      await this.speakAssistantResponse(byeMsg, userLang);
      await this.stopActiveSession();
      return;
    }

    // Process user input with Gemini Live & Action Router
    await this.geminiLive.sendUserInput(text);
  }

  /**
   * Pauses browser SpeechRecognition and clears any buffered audio/transcript
   * before Jarvis speaks so Jarvis never records its own voice.
   */
  private pauseRecognitionForSpeech(): void {
    this.isAssistantSpeaking = true;
    this.latestHeardText = '';
    this.events.onInterimTranscript?.('');
    if (this.speechCommitTimer) {
      clearTimeout(this.speechCommitTimer);
      this.speechCommitTimer = null;
    }
    this.audioManager.resetRecordedAudio();
    this.sarvamClient.close();

    if (this.recognition && this.isRecognizing) {
      try {
        this.recognition.abort();
      } catch {}
    }
  }

  /**
   * Resumes browser SpeechRecognition after a brief acoustic tail cooldown
   * once Jarvis finishes speaking.
   */
  private resumeRecognitionAfterSpeech(): void {
    this.isAssistantSpeaking = false;
    this.ignoreSpeechUntil = Date.now() + 500;
    this.latestHeardText = '';
    this.audioManager.resetRecordedAudio();

    if (
      this.isContinuousListening &&
      this.currentState !== 'IDLE' &&
      this.currentState !== 'ENDING' &&
      this.currentState !== 'ERROR'
    ) {
      const sarvamLang = this.currentVoiceLanguage === 'hindi' ? 'hi-IN' : 'auto';
      this.sarvamClient.connect(sarvamLang).catch(() => {});

      if (this.recognition && !this.isRecognizing) {
        setTimeout(() => {
          if (
            this.isContinuousListening &&
            !this.isAssistantSpeaking &&
            this.recognition &&
            !this.isRecognizing &&
            this.currentState !== 'IDLE' &&
            this.currentState !== 'ENDING'
          ) {
            try {
              this.recognition.lang = 'en-IN';
              this.recognition.start();
            } catch {}
          }
        }, 350);
      }
    } else {
      this.reArmWakeWord();
    }
  }

  /**
   * Detects whether a recognized transcript is just residual speaker echo of what Jarvis just said.
   */
  private isLikelyAssistantEcho(heard: string): boolean {
    if (!this.lastAssistantSpokenText || Date.now() - this.lastAssistantSpokenAt > 6000) {
      return false;
    }
    const cleanHeard = heard.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const cleanSpoken = this.lastAssistantSpokenText.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    if (!cleanHeard || cleanHeard.length < 4) return false;
    if (cleanSpoken.includes(cleanHeard) || cleanHeard.includes(cleanSpoken)) {
      return true;
    }
    const heardWords = cleanHeard.split(/\s+/);
    const spokenWords = new Set(cleanSpoken.split(/\s+/));
    if (heardWords.length >= 3) {
      const overlap = heardWords.filter((w) => spokenWords.has(w)).length;
      if (overlap / heardWords.length >= 0.75) {
        return true;
      }
    }
    return false;
  }

  /**
   * Speaks the response while pausing mic recognition to prevent echo feedback, then resumes listening.
   */
  private async speakAssistantResponse(text: string, lang?: string): Promise<void> {
    this.lastAssistantSpokenText = text;
    this.lastAssistantSpokenAt = Date.now();
    this.pauseRecognitionForSpeech();

    const hasPendingConfirm = Boolean(this.contextManager.getPendingConfirmation());
    this.setState(hasPendingConfirm ? 'WAITING_FOR_CONFIRMATION' : 'SPEAKING');
    const spokenLang = (lang as UserLanguage) || this.currentVoiceLanguage;
    this.events.onJarvisSpokenText?.(text, spokenLang);

    let finished = false;
    const onDone = () => {
      if (!finished) {
        finished = true;
        clearTimeout(safetyTimer);
        this.isAssistantSpeaking = false;
        if (this.contextManager.getPendingConfirmation()) {
          this.setState('WAITING_FOR_CONFIRMATION');
        } else if (this.isContinuousListening && this.currentState !== 'IDLE' && this.currentState !== 'ENDING') {
          this.setState('LISTENING');
        } else if (!this.isContinuousListening) {
          this.setState('IDLE');
        }
        this.resumeRecognitionAfterSpeech();
        this.reArmWakeWord();
      }
    };

    const safetyTimer = setTimeout(onDone, 12000);

    await this.audioManager.speakText(text, spokenLang, onDone);
  }

  public cleanup(): void {
    this.stopActiveSession();
    this.sarvamClient.close();
    this.wakeWordManager.destroy();
    this.audioManager.cleanup();
  }
}
