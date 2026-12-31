import { DEFAULT_SERVER_URL } from './serverHost';
import { AssistiveMode, VisionResponse } from './api';

export type WebSocketStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface StreamListener {
  onDescription?: (data: VisionResponse) => void;
  onHazardAlert?: (data: { hazardLevel: string; details: string }) => void;
  onStatusChange?: (status: WebSocketStatus) => void;
  onTranscriptionChunk?: (chunk: string, fullText: string) => void;
  onAudioChunk?: (data: { audioPcm24k: string; mimeType: string }) => void;
  onInterrupted?: () => void;
  onError?: (source: 'query' | 'live', message?: string) => void;
  onSessionStatus?: (status: string, message?: string) => void;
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

  public connect(url?: string): void {
    if (url) currentWsUrl = url;
    if (this.socket && (this.status === 'connected' || this.status === 'connecting')) {
      return;
    }

    this.isExplicitlyClosed = false;
    this.setStatus('connecting');

    try {
      this.socket = new WebSocket(currentWsUrl);

      this.socket.onopen = () => {
        this.setStatus('connected');
        console.log('🔌 Connected to IRIS AI WebSocket');
      };

      this.socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          this.handleIncomingMessage(message);
        } catch (err) {
          console.warn('Failed to parse WebSocket message:', err);
        }
      };

      this.socket.onclose = () => {
        this.setStatus('disconnected');
        this.socket = null;
        if (!this.isExplicitlyClosed) {
          this.scheduleReconnect();
        }
      };

      this.socket.onerror = (err) => {
        console.warn('IRIS WebSocket error:', err);
        this.setStatus('error');
      };
    } catch (err) {
      console.warn('Error instantiating WebSocket:', err);
      this.setStatus('error');
      this.scheduleReconnect();
    }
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

  /**
   * Start a Live session
   */
  public startLiveSession(mode: AssistiveMode = 'explore'): void {
    this.isLiveSessionRunning = true;
    if (!this.socket || this.status !== 'connected') {
      this.connect();
      return;
    }

    this.socket.send(
      JSON.stringify({
        type: 'START_LIVE_SESSION',
        mode,
        timestamp: new Date().toISOString(),
      })
    );
  }

  /**
   * Stop the active Live session
   */
  public stopLiveSession(): void {
    this.isLiveSessionRunning = false;
    if (!this.socket || this.status !== 'connected') {
      return;
    }

    this.socket.send(
      JSON.stringify({
        type: 'STOP_LIVE_SESSION',
        timestamp: new Date().toISOString(),
      })
    );
  }

  /**
   * Update active mode during live session
   */
  public setMode(mode: AssistiveMode): void {
    if (!this.socket || this.status !== 'connected') {
      return;
    }

    this.socket.send(
      JSON.stringify({
        type: 'MODE_CHANGE',
        mode,
        timestamp: new Date().toISOString(),
      })
    );
  }

  /**
   * Send continuous video/camera frame for Live guidance
   */
  public sendFrame(base64Image: string, mode: AssistiveMode = 'explore'): void {
    if (!this.socket || this.status !== 'connected') {
      return;
    }

    this.socket.send(
      JSON.stringify({
        type: 'FRAME_STREAM',
        image: base64Image,
        mode,
        timestamp: new Date().toISOString(),
      })
    );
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
    switch (msg.type) {
      // Real-time live transcript token chunk from Gemini Live
      case 'LIVE_TRANSCRIPTION_CHUNK': {
        const text = msg.text || '';
        const fullTextSoFar = msg.fullTextSoFar || '';
        for (const listener of this.listeners) {
          listener.onTranscriptionChunk?.(text, fullTextSoFar);
        }
        break;
      }

      // Real-time live audio chunk (24kHz PCM)
      case 'LIVE_AUDIO_CHUNK': {
        for (const listener of this.listeners) {
          listener.onAudioChunk?.({
            audioPcm24k: msg.audioPcm24k,
            mimeType: msg.mimeType,
          });
        }
        break;
      }

      // User barge-in / model interrupted
      case 'INTERRUPTED': {
        for (const listener of this.listeners) {
          listener.onInterrupted?.();
        }
        break;
      }

      // The server could not answer a question or keep Live guidance going
      case 'ERROR': {
        for (const listener of this.listeners) {
          listener.onError?.(msg.source === 'live' ? 'live' : 'query', msg.message);
        }
        break;
      }

      // Status updates
      case 'STATUS_UPDATE': {
        for (const listener of this.listeners) {
          listener.onSessionStatus?.(msg.status, msg.message);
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
          live: msg.live === true,
          createdAt: msg.timestamp || new Date().toISOString(),
        };
        for (const listener of this.listeners) {
          listener.onDescription?.(data);
        }
        break;
      }

      // Hazard alerts
      case 'HAZARD_ALERT': {
        for (const listener of this.listeners) {
          listener.onHazardAlert?.({
            hazardLevel: msg.hazardLevel,
            details: msg.details,
          });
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
    }, 4000);
  }

  public getStatus(): WebSocketStatus {
    return this.status;
  }

  public isLiveActive(): boolean {
    return this.isLiveSessionRunning;
  }
}

export const irisWebSocket = new IrisWebSocketClient();
