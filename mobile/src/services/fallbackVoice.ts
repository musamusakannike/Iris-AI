import { closeLiveAudioSession, openLiveAudioSession } from './liveAudio';
import { speechService } from './speech';

let recognition: any = null;
try {
  recognition = require('expo-speech-recognition').ExpoSpeechRecognitionModule;
} catch {
  // Not available in this build
}

/** iOS before 18 never marks a sentence as finished while listening continuously */
const END_OF_SPEECH_MS = 1000;
const RESTART_MS = 250;
const RESTART_AFTER_ERROR_MS = 1500;
const DUPLICATE_MS = 4000;

const toWords = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .split(/\s+/)
    .filter(Boolean);

/** Did the microphone just pick up IRIS's own voice from the speaker? */
const isOwnVoice = (heard: string): boolean => {
  const spoken = new Set(toWords(speechService.getRecentSpeech()));
  const words = toWords(heard);
  if (!spoken.size || !words.length) return false;
  return words.filter((word) => spoken.has(word)).length / words.length >= 0.7;
};

interface VoiceHandlers {
  onQuestion: (question: string) => void;
  /** The user has started talking */
  onSpeech: (textSoFar: string) => void;
}

/** Hands-free questions through the phone's speech recognition, for when Gemini Live is unavailable */
class FallbackVoice {
  private handlers: VoiceHandlers | null = null;
  private subscriptions: { remove: () => void }[] = [];
  private muted = false;
  private heard = '';
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private lastQuestion = { text: '', at: 0 };
  private restartDelay = RESTART_MS;

  public async start(handlers: VoiceHandlers, muted: boolean): Promise<void> {
    await this.stop();
    if (!recognition) throw new Error('Speech recognition is not available');
    this.handlers = handlers;
    this.muted = muted;

    const permission = await recognition.requestPermissionsAsync();
    if (this.handlers !== handlers) return;
    if (!permission.granted) {
      this.handlers = null;
      throw new Error('Microphone permission was not granted');
    }
    // Sets up vibration while listening, which speech recognition does not do by itself
    await openLiveAudioSession();
    if (this.handlers !== handlers) return;

    this.subscriptions = [
      recognition.addListener('result', (event: any) => {
        this.handleResult(event?.results?.[0]?.transcript ?? '', event?.isFinal === true);
      }),
      recognition.addListener('error', (event: any) => {
        // Silence is normal here; real problems get a pause before the next try
        const isRoutine = event?.error === 'no-speech' || event?.error === 'aborted';
        this.restartDelay = isRoutine ? RESTART_MS : RESTART_AFTER_ERROR_MS;
      }),
      recognition.addListener('end', () => this.scheduleListening()),
    ];
    this.listen();
  }

  public async stop(): Promise<void> {
    if (!this.handlers) return;
    this.handlers = null;
    clearTimeout(this.endTimer);
    clearTimeout(this.restartTimer);
    this.subscriptions.forEach((subscription) => subscription.remove());
    this.subscriptions = [];
    this.heard = '';
    this.abort();
    await closeLiveAudioSession();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (!this.handlers) return;
    this.heard = '';
    clearTimeout(this.endTimer);
    if (muted) this.abort();
    else this.scheduleListening();
  }

  private listen(): void {
    if (!this.handlers || this.muted) return;
    this.heard = '';
    try {
      recognition.start({
        lang: 'en-US',
        interimResults: true,
        continuous: true,
        maxAlternatives: 1,
        iosVoiceProcessingEnabled: true,
        iosCategory: {
          category: 'playAndRecord',
          categoryOptions: ['defaultToSpeaker', 'allowBluetooth'],
          mode: 'voiceChat',
        },
      });
    } catch (err) {
      console.warn('Could not start listening:', err);
      this.restartDelay = RESTART_AFTER_ERROR_MS;
      this.scheduleListening();
    }
  }

  private scheduleListening(): void {
    clearTimeout(this.restartTimer);
    if (!this.handlers || this.muted) return;
    this.restartTimer = setTimeout(() => this.listen(), this.restartDelay);
    this.restartDelay = RESTART_MS;
  }

  private abort(): void {
    try {
      recognition?.abort();
    } catch {
      // Was not listening
    }
  }

  private handleResult(transcript: string, isFinal: boolean): void {
    const text = transcript.trim();
    if (!this.handlers || this.muted || !text) return;
    if (isOwnVoice(text)) {
      if (isFinal) this.heard = '';
      return;
    }

    if (text !== this.heard) {
      this.heard = text;
      this.handlers.onSpeech(text);
    }
    clearTimeout(this.endTimer);
    if (isFinal) {
      this.ask(text);
    } else {
      this.endTimer = setTimeout(() => {
        this.ask(text);
        // Restarting clears the transcript; otherwise the next question would include this one
        this.abort();
      }, END_OF_SPEECH_MS);
    }
  }

  private ask(text: string): void {
    this.heard = '';
    const now = Date.now();
    if (text === this.lastQuestion.text && now - this.lastQuestion.at < DUPLICATE_MS) return;
    this.lastQuestion = { text, at: now };
    this.handlers?.onQuestion(text);
  }
}

export const fallbackVoice = new FallbackVoice();
