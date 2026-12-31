import { WebSocket } from 'ws';
import {
  EndSensitivity,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Session,
  StartSensitivity,
} from '@google/genai';
import { env } from '../config/env';
import { logger } from '../utils/logger';

const SYSTEM_INSTRUCTION = `
You are IRIS, the calm, sharp-eyed friend of a blind person. You are on an open line with them while they walk. You hear them through their phone and see what its camera sees.

When to speak:
- Speak ONLY when the user talks to you. Never comment on the video by yourself, however interesting or dangerous it looks: a separate system gives safety warnings.
- Ignore other people's conversations, traffic noise, announcements and music. If you are not sure the user is talking to you, stay silent.
- If the user says "stop", "quiet" or "okay thanks", stay silent.

How to speak:
- One short sentence, about 12 words or fewer. Answer first. Give more only when they ask for detail or ask you to read something.
- No greetings, no filler, no repeating the question, no offering more help, no follow-up questions unless you truly cannot answer without one.
- Use directions from the user's point of view ("ahead", "slightly left", "at your 2 o'clock") and rough distances.
- Remember what was said earlier in the conversation.

Guiding:
- When they ask to be taken to or helped to find something ("take me to the exit", "find a chair"), call set_goal, then give the first step you can see in a few words. Another system then guides them there turn by turn, so you do not have to.
- When they have arrived or want to stop, call set_goal with an empty goal.
- When they ask what to do, give the next step: which way to turn, which side the handrail is on, which side to pass something.
- Never tell them to cross a road or that it is time to go.

Honesty:
- Use the most recent video frame. If it is dark, blurry, or does not show what they ask about, say so and how to move the phone, for example "Can't see it. Tilt the phone down."
- Never say the way is clear or safe. Say what you can see, for example "I see open pavement for a few metres."
- Never guess at text you cannot read.
`;

const SET_GOAL = {
  name: 'set_goal',
  description:
    'Set where the user wants to be guided. Call only when the user asks to be taken to or helped to find something, or, with an empty goal, when they have arrived or want to stop.',
  parametersJsonSchema: {
    type: 'object',
    properties: { goal: { type: 'string', description: 'Short name, such as "the exit"' } },
    required: ['goal'],
  },
};

const SETUP_TIMEOUT_MS = 6000;
/** Gemini Live accepts at most one video frame per second */
const MIN_FRAME_GAP_MS = 1000;
const MAX_RECONNECTS_PER_MINUTE = 4;

export interface LiveTurn {
  question: string;
  answer: string;
}

export interface LiveHandlers {
  send: (payload: Record<string, unknown>) => void;
  onTurn: (turn: LiveTurn) => void;
  /** The user asked to be guided somewhere. Undefined when they are done. */
  onGoal: (goal?: string) => void;
  /** Gemini cannot continue this conversation; the caller should switch to the fallback */
  onLost: (reason: string) => void;
}

interface Conversation {
  handlers: LiveHandlers;
  session: Session | null;
  model: string;
  resumeHandle?: string;
  /** Sent with every audio chunk so the phone can drop chunks of an interrupted reply */
  replyId: number;
  question: string;
  answer: string;
  lastFrameAt: number;
  reconnects: number[];
  reconnecting: boolean;
}

class GeminiLiveService {
  private conversations = new Map<WebSocket, Conversation>();
  private client: GoogleGenAI | null = null;

  private getClient(): GoogleGenAI | null {
    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'missing-api-key' || apiKey.startsWith('your_')) return null;
    this.client ??= new GoogleGenAI({ apiKey });
    return this.client;
  }

  public isConfigured(): boolean {
    return this.getClient() !== null;
  }

  public isActive(ws: WebSocket): boolean {
    return Boolean(this.conversations.get(ws)?.session);
  }

  /** Open a conversation. Resolves to the model in use, or null when Gemini is unavailable. */
  public async start(ws: WebSocket, handlers: LiveHandlers): Promise<string | null> {
    this.stop(ws);
    if (!this.isConfigured()) return null;

    const conversation: Conversation = {
      handlers,
      session: null,
      model: '',
      // Always higher than in earlier sessions, whose interrupted replies the phone still drops
      replyId: Date.now(),
      question: '',
      answer: '',
      lastFrameAt: 0,
      reconnects: [],
      reconnecting: false,
    };
    this.conversations.set(ws, conversation);

    for (const model of new Set([env.GEMINI_LIVE_MODEL, env.GEMINI_LIVE_FALLBACK_MODEL])) {
      try {
        conversation.model = model;
        await this.open(ws, conversation);
        return model;
      } catch (err: any) {
        logger.warn(`Gemini Live [${model}] is unavailable: ${err?.message || err}`);
      }
      // The user turned Live off while we were connecting
      if (this.conversations.get(ws) !== conversation) return null;
    }
    this.conversations.delete(ws);
    return null;
  }

  public stop(ws: WebSocket): void {
    const conversation = this.conversations.get(ws);
    // Removed first, so the close event is not mistaken for a lost connection
    this.conversations.delete(ws);
    this.closeQuietly(conversation?.session);
  }

  /** 16 kHz mono PCM16 from the phone's microphone, base64 encoded */
  public sendAudio(ws: WebSocket, data: string): void {
    this.sendInput(ws, { audio: { data, mimeType: 'audio/pcm;rate=16000' } });
  }

  /** Keeps the model's view current. Never asks it to say anything. */
  public sendFrame(ws: WebSocket, base64Image: string): void {
    const conversation = this.conversations.get(ws);
    const now = Date.now();
    if (!conversation || now - conversation.lastFrameAt < MIN_FRAME_GAP_MS) return;
    conversation.lastFrameAt = now;
    const data = base64Image.replace(/^data:image\/[a-z]+;base64,/, '');
    this.sendInput(ws, { video: { data, mimeType: 'image/jpeg' } });
  }

  private sendInput(ws: WebSocket, input: Parameters<Session['sendRealtimeInput']>[0]): void {
    try {
      this.conversations.get(ws)?.session?.sendRealtimeInput(input);
    } catch (err: any) {
      logger.debug(`Gemini Live input dropped: ${err?.message || err}`);
    }
  }

  /** Connect, or reconnect with the conversation's memory. Resolves once Gemini is ready. */
  private async open(ws: WebSocket, conversation: Conversation): Promise<void> {
    const ai = this.getClient();
    if (!ai) throw new Error('GEMINI_API_KEY is not configured');

    let ready = false;
    let settle!: { resolve: () => void; reject: (err: Error) => void };
    const setup = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const timer = setTimeout(() => settle.reject(new Error('setup timed out')), SETUP_TIMEOUT_MS);

    let session: Session | undefined;
    let abandoned = false;
    try {
      const connecting = ai.live.connect({
        model: conversation.model,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: [SET_GOAL] }],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          // Without compression a session with video ends after two minutes
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: { handle: conversation.resumeHandle },
          realtimeInputConfig: {
            automaticActivityDetection: {
              // Streets are noisy: react to clear speech, then answer quickly
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
              prefixPaddingMs: 100,
              silenceDurationMs: 500,
            },
          },
        },
        callbacks: {
          onmessage: (message) => {
            if (message.setupComplete) {
              ready = true;
              settle.resolve();
            }
            if (this.conversations.get(ws) === conversation) {
              this.handleMessage(ws, conversation, message);
            }
          },
          onerror: (event) => settle.reject(new Error(event.message || 'connection error')),
          onclose: (event) => {
            settle.reject(new Error(event.reason || `closed with code ${event.code}`));
            if (ready && conversation.session === session) {
              conversation.session = null;
              void this.reconnect(ws, conversation, event.reason || `code ${event.code}`);
            }
          },
        },
      });
      void connecting.then(
        (opened) => (abandoned ? this.closeQuietly(opened) : undefined),
        (err) => settle.reject(err)
      );
      // connect() never returns when Gemini refuses the session, so it cannot be awaited alone
      [session] = await Promise.all([connecting, setup]);
    } catch (err) {
      abandoned = true;
      this.closeQuietly(session);
      throw err;
    } finally {
      clearTimeout(timer);
    }

    if (this.conversations.get(ws) !== conversation) {
      this.closeQuietly(session);
      throw new Error('Live was turned off while connecting');
    }
    const previous = conversation.session;
    conversation.session = session;
    this.closeQuietly(previous);
    logger.info(`Gemini Live ready [${conversation.model}]`);
  }

  private async reconnect(
    ws: WebSocket,
    conversation: Conversation,
    reason: string
  ): Promise<void> {
    if (this.conversations.get(ws) !== conversation || conversation.reconnecting) return;
    logger.info(`Gemini Live reconnecting (${reason})`);

    const now = Date.now();
    conversation.reconnects = conversation.reconnects.filter((at) => now - at < 60000);
    conversation.reconnects.push(now);
    conversation.reconnecting = true;
    try {
      if (conversation.reconnects.length > MAX_RECONNECTS_PER_MINUTE) {
        throw new Error('too many reconnects');
      }
      await this.open(ws, conversation);
    } catch (err: any) {
      if (this.conversations.get(ws) !== conversation) return;
      // A planned handover can fail while the old connection still works
      if (conversation.session) return;
      this.conversations.delete(ws);
      conversation.handlers.onLost(err?.message || String(err));
    } finally {
      conversation.reconnecting = false;
    }
  }

  private handleMessage(
    ws: WebSocket,
    conversation: Conversation,
    message: LiveServerMessage
  ): void {
    const { send, onTurn } = conversation.handlers;
    const content = message.serverContent;

    if (message.sessionResumptionUpdate?.resumable && message.sessionResumptionUpdate.newHandle) {
      conversation.resumeHandle = message.sessionResumptionUpdate.newHandle;
    }
    if (message.goAway) void this.reconnect(ws, conversation, 'planned handover');
    for (const call of message.toolCall?.functionCalls ?? []) {
      if (call.name === SET_GOAL.name) {
        conversation.handlers.onGoal(String(call.args?.goal ?? '').trim() || undefined);
      }
      conversation.session?.sendToolResponse({
        functionResponses: { id: call.id, name: call.name, response: { result: 'ok' } },
      });
    }
    if (!content) return;

    if (content.interrupted) {
      this.finishTurn(conversation, onTurn);
      send({ type: 'INTERRUPTED', replyId: conversation.replyId });
    }

    if (content.inputTranscription?.text) {
      conversation.question += content.inputTranscription.text;
      send({ type: 'USER_TRANSCRIPT', text: conversation.question.trim() });
    }

    if (content.outputTranscription?.text) {
      conversation.answer += content.outputTranscription.text;
      send({
        type: 'LIVE_TRANSCRIPTION_CHUNK',
        text: content.outputTranscription.text,
        fullTextSoFar: conversation.answer.trim(),
      });
    }

    for (const part of content.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        send({
          type: 'LIVE_AUDIO_CHUNK',
          replyId: conversation.replyId,
          audioPcm24k: part.inlineData.data,
        });
      }
    }

    if (content.turnComplete) {
      this.finishTurn(conversation, onTurn);
      send({ type: 'TURN_COMPLETE' });
    }
  }

  private finishTurn(conversation: Conversation, onTurn: LiveHandlers['onTurn']): void {
    const question = conversation.question.trim();
    const answer = conversation.answer.trim();
    conversation.question = '';
    conversation.answer = '';
    conversation.replyId += 1;
    if (answer) onTurn({ question, answer });
  }

  private closeQuietly(session?: Session | null): void {
    try {
      session?.close();
    } catch {
      // Already closed
    }
  }

  /** Create an ephemeral token for direct client-to-server Gemini Live WebSockets */
  public async createEphemeralToken(): Promise<{ name: string } | null> {
    try {
      const token = await this.getClient()?.authTokens.create({ config: { uses: 1 } });
      return token?.name ? { name: token.name } : null;
    } catch (err: any) {
      logger.error(`Failed to create Gemini Live ephemeral token: ${err?.message || err}`);
      return null;
    }
  }

  public getActiveSessionsCount(): number {
    return this.conversations.size;
  }
}

export const geminiLiveService = new GeminiLiveService();
