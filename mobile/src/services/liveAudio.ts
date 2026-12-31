import {
  AudioBufferQueueSourceNode,
  AudioContext,
  AudioManager,
  AudioRecorder,
} from 'react-native-audio-api';

const MIC_SAMPLE_RATE = 16000;
const MIC_CHUNK_SECONDS = 0.05;
const REPLY_SAMPLE_RATE = 24000;

type Subscription = { remove: () => void } | undefined;

/** Float samples to base64 PCM16, the format Gemini Live listens to */
const toPcm16Base64 = (samples: Float32Array): string => {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, sample * 0x7fff, true);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

/**
 * Audio session for Live: microphone and speaker at once, with echo cancellation.
 * allowHaptics matters most: iOS otherwise blocks vibration while the microphone is on.
 */
export const openLiveAudioSession = async (): Promise<void> => {
  AudioManager.setSystemOptions({
    ios: {
      category: 'playAndRecord',
      mode: 'voiceChat',
      options: ['defaultToSpeaker', 'allowBluetoothHFP'],
      allowHaptics: true,
    },
    android: { mode: 'inCommunication', communicationDevice: 'speaker' },
  });
  await AudioManager.setAudioSessionActivity(true);
};

export const closeLiveAudioSession = async (): Promise<void> => {
  await AudioManager.setAudioSessionActivity(false).catch(() => {});
  // Descriptions should still be heard when the phone's silent switch is on
  AudioManager.setSystemOptions({
    ios: { category: 'playback', mode: 'default', options: ['duckOthers'] },
  });
};

/** Two-way audio with Gemini Live: streams the microphone out and plays replies as they arrive */
class LiveAudio {
  private recorder: AudioRecorder | null = null;
  private context: AudioContext | null = null;
  private queue: AudioBufferQueueSourceNode | null = null;
  private interruptions: Subscription;
  private decoding: Promise<void> = Promise.resolve();
  private run = 0;
  private currentReply = -1;
  private droppedReply = -1;
  private pendingBuffers = 0;

  /**
   * @param onChunk receives microphone audio
   * @param isSilenced while true, silence is sent instead of the microphone
   */
  public async start(onChunk: (pcm: string) => void, isSilenced: () => boolean): Promise<void> {
    await this.stop();
    const run = ++this.run;

    if ((await AudioManager.requestRecordingPermissions()) !== 'Granted') {
      throw new Error('Microphone permission was not granted');
    }
    await openLiveAudioSession();
    if (run !== this.run) return;

    const context = new AudioContext({
      sampleRate: REPLY_SAMPLE_RATE,
      androidOutputProfile: 'voiceCommunication',
    });
    const queue = context.createBufferQueueSource();
    queue.connect(context.destination);
    queue.onbufferended = () => {
      this.pendingBuffers = Math.max(0, this.pendingBuffers - 1);
    };
    queue.start();

    const recorder = new AudioRecorder({
      androidInputPreset: 'voiceCommunication',
      iosVoiceProcessing: true,
    });
    recorder.onAudioReady(
      {
        sampleRate: MIC_SAMPLE_RATE,
        bufferLength: MIC_SAMPLE_RATE * MIC_CHUNK_SECONDS,
        channelCount: 1,
      },
      ({ buffer, numFrames }) => {
        if (run !== this.run) return;
        const samples = isSilenced()
          ? new Float32Array(numFrames)
          : buffer.getChannelData(0).subarray(0, numFrames);
        onChunk(toPcm16Base64(samples));
      },
    );
    this.context = context;
    this.queue = queue;
    this.recorder = recorder;

    const result = await recorder.start();
    if (run !== this.run) return;
    if (result.status === 'error') {
      await this.stop();
      throw new Error(result.message);
    }

    // Phone calls and other apps take the audio away; pick up again when they finish
    AudioManager.observeAudioInterruptions(true);
    this.interruptions = AudioManager.addSystemEventListener('interruption', (event) => {
      if (event.type === 'began') {
        this.interrupt();
        return;
      }
      void (async () => {
        try {
          await AudioManager.setAudioSessionActivity(true);
          await context.resume();
          if (recorder.isPaused()) await recorder.resume();
          else if (!recorder.isRecording()) await recorder.start();
        } catch (err) {
          console.warn('Could not resume Live audio:', err);
        }
      })();
    });
  }

  public async stop(): Promise<void> {
    this.run += 1;
    const { recorder, context, queue } = this;
    this.recorder = null;
    this.context = null;
    this.queue = null;
    this.interruptions?.remove();
    this.interruptions = undefined;
    this.pendingBuffers = 0;
    this.currentReply = -1;
    this.droppedReply = -1;
    if (!recorder) return;

    try {
      recorder.clearOnAudioReady();
      queue?.clearBuffers();
      await recorder.stop();
      await context?.close();
    } catch (err) {
      console.warn('Could not close Live audio cleanly:', err);
    }
    await closeLiveAudioSession();
  }

  /** Queue the next piece of a spoken reply. Pieces of an interrupted reply are ignored. */
  public play(replyId: number, pcm: string): void {
    const { context, queue, run } = this;
    if (!context || !queue || replyId <= this.droppedReply) return;
    this.currentReply = replyId;
    this.decoding = this.decoding
      .then(async () => {
        const buffer = await context.decodePCMInBase64(pcm, REPLY_SAMPLE_RATE, 1);
        // Decoding takes a moment, so the reply may have been interrupted meanwhile
        if (run !== this.run || replyId <= this.droppedReply) return;
        this.pendingBuffers += 1;
        queue.enqueueBuffer(buffer);
      })
      .catch((err) => console.warn('Could not play a piece of the reply:', err));
  }

  /** Go quiet now and ignore whatever is still arriving for the current reply */
  public interrupt(): void {
    this.droppedReply = Math.max(this.droppedReply, this.currentReply);
    this.pendingBuffers = 0;
    this.queue?.clearBuffers();
  }

  /** Ignore a reply that has not started playing */
  public skip(replyId: number): void {
    this.currentReply = Math.max(this.currentReply, replyId);
    this.interrupt();
  }

  public isPlaying(): boolean {
    return this.pendingBuffers > 0;
  }
}

export const liveAudio = new LiveAudio();
