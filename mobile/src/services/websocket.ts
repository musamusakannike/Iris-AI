import { DEFAULT_SERVER_URL } from './serverHost';
import { AssistiveMode, VisionResponse } from './api';

export type WebSocketStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Everything the server sends during a Live session */
export type LiveMessage =
  | { type: 'LIVE_ENGINE'; engine: 'gemini' | 'fallback' }
  | { type: 'DANGER'; kind: string; say: string; distance: 'near' | 'far' }
  | { type: 'GUIDE'; say: string; isForDanger: boolean }
  | { type: 'NOTICE'; kind: string; say: string }
  | { type: 'GUARD_STATUS'; view: 'ok' | 'dark' | 'blocked' | 'blurry' }
  | { type: 'USER_TRANSCRIPT'; text: string }
  | { type: 'LIVE_TRANSCRIPTION_CHUNK'; text: string; fullTextSoFar: string }
  | { type: 'LIVE_AUDIO_CHUNK'; replyId: number; audioPcm24k: string }
  | { type: 'LIVE_ANSWER'; question: string; answer: string }
  | { type: 'INTERRUPTED'; replyId: number }
  | { type: 'TURN_COMPLETE' };

const LIVE_MESSAGE_TYPES = new Set<string>([
  'LIVE_ENGINE',
  'DANGER',
  'GUIDE',
  'NOTICE',
  'GUARD_STATUS',
  'USER_TRANSCRIPT',
  'LIVE_TRANSCRIPTION_CHUNK',
  'LIVE_AUDIO_CHUNK',
  'LIVE_ANSWER',
  'INTERRUPTED',
  'TURN_COMPLETE',
] satisfies LiveMessage['type'][]);

const RECONNECT_MS = 4000;
const LIVE_RECONNECT_MS = 800;
/** More than this on its way means a slow connection: skip frames instead of sending old ones */
const MAX_FRAMES_IN_TRANSIT = 2;

export interface StreamListener {
  onDescription?: (data: VisionResponse) => void;
  onStatusChange?: (status: WebSocketStatus) => void;
  onError?: (source: 'query' | 'live', message?: string) => void;
  onLiveMessage?: (message: LiveMessage) => void;
}

let currentWsUrl = `${DEFAULT_SERVER_URL.replace(/^http/, 'ws')}/ws`;

export const getWsUrl = (): string => currentWsUrl;
export const setWsUrl = (url: string): void => {
  currentWsUrl = url;
};

class IrisWebSocketClient {
  private socket: WebSocket | null = null;
  private status: WebSocketStatus = 'disconnected';
  private listeners: Set<StreamListener> = new Set();
  private reconnectTimer: any = null;
  private isExplicitlyClosed = false;
  private isLiveSessionRunning = false;
  private liveMode: AssistiveMode = 'explore';
  private nextFrameId = 0;
  /** Frames sent but not yet received by the server, with the time they were sent */
  private framesInTransit = new Map<number, number>();

  public connect(url?: string): void {
    if (url) currentWsUrl = url;
    if (this.socket && (this.status === 'connected' || this.status === 'connecting')) {
      return;
    }

    this.isExplicitlyClosed = false;
    this.setStatus('connecting');

    try {
      const socket = new WebSocket(currentWsUrl);
      this.socket = socket;

      socket.onopen = () => {
        if (this.socket !== socket) return;
        this.framesInTransit.clear();
        this.setStatus('connected');
        console.log('🔌 Connected to IRIS AI WebSocket');
        // Live continues by itself after the connection drops
        if (this.isLiveSessionRunning) this.sendStart();
      };

      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        try {
          const message = JSON.parse(event.data);
          this.handleIncomingMessage(message);
        } catch (err) {
          console.warn('Failed to parse WebSocket message:', err);
        }
      };

      socket.onclose = () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.setStatus('disconnected');
        if (!this.isExplicitlyClosed) {
          this.scheduleReconnect();
        }
      };

      socket.onerror = (err) => {
        if (this.socket !== socket) return;
        console.warn('IRIS WebSocket error:', err);
        this.setStatus('error');
      };
    } catch (err) {
      console.warn('Error instantiating WebSocket:', err);
      this.setStatus('error');
      this.scheduleReconnect();
    }
  }

  /** Replace a connection that looks open but no longer delivers anything */
  public reconnect(): void {
    const stale = this.socket;
    this.socket = null;
    this.setStatus('disconnected');
    stale?.close();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connect();
  }

  public disconnect(): void {
    this.isExplicitlyClosed = true;
    this.isLiveSessionRunning = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.setStatus('disconnected');
  }

  public subscribe(listener: StreamListener): () => void {
    this.listeners.add(listener);
    listener.onStatusChange?.(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private send(message: Record<string, unknown>): boolean {
    if (!this.socket || this.status !== 'connected') return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private sendStart(): void {
    this.framesInTransit.clear();
    this.send({ type: 'START_LIVE_SESSION', mode: this.liveMode });
  }

  /** Start Live. If the connection is down, Live starts as soon as it is back. */
  public startLiveSession(mode: AssistiveMode = 'explore'): void {
    this.isLiveSessionRunning = true;
    this.liveMode = mode;
    if (this.status === 'connected') this.sendStart();
    else this.connect();
  }

  public stopLiveSession(): void {
    this.isLiveSessionRunning = false;
    this.send({ type: 'STOP_LIVE_SESSION' });
  }

  public setMode(mode: AssistiveMode): void {
    this.liveMode = mode;
    this.send({ type: 'MODE_CHANGE', mode });
  }

  /** Whether the connection is keeping up; check before capturing a frame */
  public canSendFrame(): boolean {
    return this.status === 'connected' && this.framesInTransit.size < MAX_FRAMES_IN_TRANSIT;
  }

  /** How long the oldest frame has been on its way to the server */
  public getTransitDelay(): number {
    const [oldest] = this.framesInTransit.values();
    return oldest === undefined ? 0 : Date.now() - oldest;
  }

  public sendFrame(image: string): void {
    const id = ++this.nextFrameId;
    if (this.send({ type: 'FRAME_STREAM', id, image })) this.framesInTransit.set(id, Date.now());
  }

  /** Microphone audio for the Live conversation: base64 PCM16, 16 kHz, mono */
  public sendAudio(audio: string): void {
    this.send({ type: 'AUDIO_INPUT', audio });
  }

  /** A spoken question for the fallback Live conversation */
  public sendLiveQuestion(image: string, question: string): boolean {
    return this.send({ type: 'LIVE_QUESTION', image, question });
  }

  /**
   * Send visual voice or text query
   */
  public sendVoiceQuery(base64Image: string, question: string, mode: AssistiveMode = 'ask'): void {
    if (!this.socket || this.status !== 'connected') {
      return;
    }

    this.socket.send(
      JSON.stringify({
        type: 'VOICE_QUERY',
        image: base64Image,
        question,
        mode,
        timestamp: new Date().toISOString(),
      })
    );
  }

  private handleIncomingMessage(msg: Record<string, any>): void {
    if (LIVE_MESSAGE_TYPES.has(msg.type)) {
      // Late messages from a session that has been turned off
      if (!this.isLiveSessionRunning) return;
      for (const listener of this.listeners) listener.onLiveMessage?.(msg as LiveMessage);
      return;
    }

    switch (msg.type) {
      case 'FRAME_ACK': {
        this.framesInTransit.delete(msg.id);
        break;
      }

      // The server could not answer a question or keep Live guidance going
      case 'ERROR': {
        for (const listener of this.listeners) {
          listener.onError?.(msg.source === 'live' ? 'live' : 'query', msg.message);
        }
        break;
      }

      // Complete Turn AI Description
      case 'AI_DESCRIPTION': {
        const data: VisionResponse = {
          id: msg.id,
          mode: msg.mode || 'explore',
          prompt: msg.prompt,
          spokenSummary: msg.spokenSummary,
          response: msg.response,
          hazardLevel: msg.hazardLevel || 'none',
          hazardDetails: msg.hazardDetails,
          detectedEntities: msg.detectedEntities,
          tags: msg.tags,
          createdAt: msg.timestamp || new Date().toISOString(),
        };
        for (const listener of this.listeners) {
          listener.onDescription?.(data);
        }
        break;
      }
    }
  }

  private setStatus(newStatus: WebSocketStatus): void {
    this.status = newStatus;
    for (const listener of this.listeners) {
      listener.onStatusChange?.(newStatus);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      console.log('🔄 Attempting WebSocket reconnect...');
      this.connect();
    }, this.isLiveSessionRunning ? LIVE_RECONNECT_MS : RECONNECT_MS);
  }

  public getStatus(): WebSocketStatus {
    return this.status;
  }

  public isLiveActive(): boolean {
    return this.isLiveSessionRunning;
  }
}

export const irisWebSocket = new IrisWebSocketClient();
