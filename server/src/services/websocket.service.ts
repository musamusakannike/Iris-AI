import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { logger } from '../utils/logger';
import { aiVisionService } from './aiVision.service';
import { geminiLiveService } from './geminiLive.service';
import { openRouterService, LiveFrameResult } from './openrouter.service';
import { env } from '../config/env';
import { ScanModel, AssistiveMode } from '../models/scan.model';

/** Failed live frames in a row before the user is told guidance has stopped */
const MAX_LIVE_FAILURES = 3;

/** Replaced on stop, mode change or question; results for a replaced state are discarded */
interface LiveState {
  /** A frame is being analyzed. Each turn has its own state, so old requests never block it */
  busy: boolean;
  lastStartedAt: number;
  lastSpoken?: string;
  failures: number;
}

export class WebSocketService {
  private static instance: WebSocketService;
  private wss: WebSocketServer | null = null;
  private clients: Set<WebSocket> = new Set();
  private liveStates: Map<WebSocket, LiveState> = new Map();

  private constructor() {}

  public static getInstance(): WebSocketService {
    if (!WebSocketService.instance) {
      WebSocketService.instance = new WebSocketService();
    }
    return WebSocketService.instance;
  }

  /**
   * Initialize WebSocket server attached to HTTP server
   */
  public init(server: HttpServer, path = '/ws'): WebSocketServer {
    this.wss = new WebSocketServer({ server, path });

    this.wss.on('connection', (ws: WebSocket, req) => {
      this.clients.add(ws);
      this.resetLive(ws);

      const ip = req.socket.remoteAddress;
      logger.info(`🔌 WebSocket client connected [IP: ${ip}]. Total active: ${this.clients.size}`);

      // Send initial welcome handshake with live capabilities info
      this.sendToClient(ws, {
        type: 'CONNECTED',
        message: 'Connected to IRIS AI Real-Time Stream Engine',
        geminiLiveEnabled: geminiLiveService.isConfigured(),
        timestamp: new Date().toISOString(),
      });

      ws.on('message', async (data: Buffer | string) => {
        try {
          const parsed = JSON.parse(data.toString());
          await this.handleClientMessage(ws, parsed);
        } catch (err) {
          logger.warn('Received invalid or non-JSON WebSocket message:', err);
        }
      });

      ws.on('close', () => {
        geminiLiveService.closeSession(ws);
        this.clients.delete(ws);
        this.liveStates.delete(ws);
        logger.info(`🔌 WebSocket client disconnected. Total active: ${this.clients.size}`);
      });

      ws.on('error', (err) => {
        logger.error('WebSocket client error:', err);
      });
    });

    logger.info(`🚀 IRIS AI WebSocket server initialized on path: ${path}`);
    return this.wss;
  }

  /**
   * Handle incoming WebSocket messages from the mobile client
   */
  private async handleClientMessage(ws: WebSocket, message: Record<string, unknown>): Promise<void> {
    const messageType = message.type as string;

    switch (messageType) {
      case 'PING':
        this.sendToClient(ws, {
          type: 'PONG',
          timestamp: new Date().toISOString(),
        });
        break;

      case 'START_LIVE_SESSION': {
        const mode = (message.mode as AssistiveMode) || 'explore';
        logger.info(`✨ Client requested START_LIVE_SESSION with mode: ${mode}`);
        this.resetLive(ws);
        const sessionState = geminiLiveService.isConfigured()
          ? await geminiLiveService.getOrCreateSession(ws, mode)
          : null;
        this.sendToClient(ws, {
          type: 'STATUS_UPDATE',
          status: 'LIVE_ACTIVE',
          provider: sessionState ? 'gemini-live' : env.AI_PROVIDER,
          message: sessionState
            ? `Gemini Live active (${sessionState.model})`
            : 'Live guidance active',
          timestamp: new Date().toISOString(),
        });
        break;
      }

      case 'STOP_LIVE_SESSION': {
        logger.info('🛑 Client requested STOP_LIVE_SESSION');
        this.resetLive(ws);
        geminiLiveService.closeSession(ws);
        this.sendToClient(ws, {
          type: 'STATUS_UPDATE',
          status: 'LIVE_STOPPED',
          timestamp: new Date().toISOString(),
        });
        break;
      }

      case 'MODE_CHANGE': {
        const mode = (message.mode as AssistiveMode) || 'explore';
        logger.info(`🔄 Mode change received: ${mode}`);
        this.resetLive(ws);
        await geminiLiveService.handleModeChange(ws, mode);
        break;
      }

      case 'FRAME_STREAM': {
        // Continuous live camera stream frame
        const imageBase64 = message.image as string;
        const mode = (message.mode as AssistiveMode) || 'explore';

        if (!imageBase64) {
          return;
        }

        // 1. Prioritize Gemini Live real-time bidirectional stream
        if (geminiLiveService.isConfigured()) {
          const handled = await geminiLiveService.handleFrame(ws, imageBase64, mode);
          if (handled) {
            return;
          }
        }

        // 2. Snapshot-based live guidance for every other provider
        await this.handleLiveFrame(ws, imageBase64, mode);
        break;
      }

      case 'VOICE_QUERY': {
        // User asked a question verbally or typed while pointing camera
        const imageBase64 = message.image as string;
        const question = (message.question as string) || 'What is in front of me?';
        const mode = (message.mode as AssistiveMode) || 'ask';

        // The answer takes priority over any live update still being generated
        this.resetLive(ws, true);

        this.sendToClient(ws, {
          type: 'STATUS_UPDATE',
          status: 'THINKING',
          message: `Analyzing visual query: "${question}"`,
          timestamp: new Date().toISOString(),
        });

        // 1. Try Gemini Live query first
        if (geminiLiveService.isConfigured()) {
          const handled = await geminiLiveService.handleVoiceQuery(ws, question, imageBase64, mode);
          if (handled) {
            return;
          }
        }

        // 2. Fallback to AI Vision REST
        try {
          const result = await aiVisionService.analyzeAssistiveImage(
            imageBase64 || '',
            'image/jpeg',
            mode,
            question
          );
          this.sendToClient(ws, {
            type: 'AI_DESCRIPTION',
            mode: 'ask',
            prompt: question,
            spokenSummary: result.spokenSummary,
            response: result.response,
            hazardLevel: result.hazardLevel,
            hazardDetails: result.hazardDetails,
            detectedEntities: result.detectedEntities,
            provider: env.AI_PROVIDER,
            timestamp: new Date().toISOString(),
          });

          // Save Q&A to MongoDB
          ScanModel.create({
            mode: 'ask',
            prompt: question,
            response: result.response,
            spokenSummary: result.spokenSummary,
            hazardLevel: result.hazardLevel,
            hazardDetails: result.hazardDetails,
            detectedEntities: result.detectedEntities,
            tags: ['voice_query', ...result.tags],
          }).catch((dbErr) => {
            logger.debug('Non-blocking DB save error for voice query:', dbErr.message);
          });
        } catch (queryErr) {
          logger.error('Error handling voice query in WebSocket fallback:', queryErr);
          this.sendToClient(ws, {
            type: 'ERROR',
            source: 'query',
            message: 'Failed to process voice query with current scene.',
          });
        }
        break;
      }

      default:
        logger.debug(`Unknown WebSocket message type: ${messageType}`);
    }
  }

  /**
   * Start a new live turn. Anything still in flight from the previous turn is discarded.
   */
  private resetLive(ws: WebSocket, keepContext = false): void {
    const previous = this.liveStates.get(ws);
    this.liveStates.set(ws, {
      busy: false,
      lastStartedAt: 0,
      lastSpoken: keepContext ? previous?.lastSpoken : undefined,
      failures: 0,
    });
  }

  /**
   * Analyze one live frame. Frames arriving while one is in progress are dropped, so the
   * user always hears about a recent view and updates never arrive out of order.
   */
  private async handleLiveFrame(
    ws: WebSocket,
    imageBase64: string,
    mode: AssistiveMode
  ): Promise<void> {
    const state = this.liveStates.get(ws);
    const now = Date.now();
    if (!state || state.busy || now - state.lastStartedAt < env.LIVE_MIN_INTERVAL_MS) {
      return;
    }
    state.busy = true;
    state.lastStartedAt = now;

    try {
      const result = await this.describeFrame(imageBase64, mode, state.lastSpoken);
      if (this.liveStates.get(ws) !== state) return;
      state.failures = 0;

      if (!result.changed || !result.spokenSummary.trim()) return;
      state.lastSpoken = result.spokenSummary;

      const timestamp = new Date().toISOString();
      this.sendToClient(ws, {
        type: 'AI_DESCRIPTION',
        mode,
        live: true,
        spokenSummary: result.spokenSummary,
        response: result.spokenSummary,
        hazardLevel: result.hazardLevel,
        hazardDetails: result.hazardDetails,
        detectedEntities: [],
        tags: ['live', mode],
        provider: env.AI_PROVIDER,
        timestamp,
      });

      if (result.hazardLevel === 'medium' || result.hazardLevel === 'high') {
        this.sendToClient(ws, {
          type: 'HAZARD_ALERT',
          hazardLevel: result.hazardLevel,
          details: result.hazardDetails || result.spokenSummary,
          timestamp,
        });
      }

      ScanModel.create({
        mode,
        response: result.spokenSummary,
        spokenSummary: result.spokenSummary,
        hazardLevel: result.hazardLevel,
        hazardDetails: result.hazardDetails,
        detectedEntities: [],
        tags: ['live', mode],
      }).catch((dbErr) => {
        logger.debug('Non-blocking DB save error for live frame:', dbErr.message);
      });
    } catch (err: any) {
      if (this.liveStates.get(ws) !== state) return;
      state.failures += 1;
      logger.error(`Live frame failed (${state.failures} in a row): ${err?.message || err}`);
      if (state.failures === MAX_LIVE_FAILURES) {
        // Describe the scene afresh on recovery so the user hears that guidance is back
        state.lastSpoken = undefined;
        this.sendToClient(ws, {
          type: 'ERROR',
          source: 'live',
          message: 'Live guidance is not working right now.',
        });
      }
    } finally {
      state.busy = false;
    }
  }

  private async describeFrame(
    imageBase64: string,
    mode: AssistiveMode,
    lastSpoken?: string
  ): Promise<LiveFrameResult> {
    if (env.AI_PROVIDER === 'openrouter') {
      return openRouterService.describeLiveFrame(imageBase64, mode, lastSpoken);
    }
    const result = await aiVisionService.analyzeAssistiveImage(imageBase64, 'image/jpeg', mode);
    return {
      changed: result.spokenSummary !== lastSpoken,
      spokenSummary: result.spokenSummary,
      hazardLevel: result.hazardLevel,
      hazardDetails: result.hazardDetails || '',
    };
  }

  /**
   * Send JSON message to a single WebSocket client safely
   */
  public sendToClient(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  /**
   * Broadcast message to all connected clients
   */
  public broadcast(payload: Record<string, unknown>): void {
    const data = JSON.stringify(payload);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    }
  }

  /**
   * Close all client connections and terminate WebSocket server
   */
  public close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.wss) {
        return resolve();
      }

      for (const client of this.clients) {
        client.terminate();
      }
      this.clients.clear();
      this.liveStates.clear();

      this.wss.close(() => {
        logger.info('WebSocket server closed.');
        resolve();
      });
    });
  }
}

export const webSocketService = WebSocketService.getInstance();
