import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { logger } from '../utils/logger';
import { aiVisionService } from './aiVision.service';
import { geminiLiveService, LiveTurn } from './geminiLive.service';
import { openRouterService } from './openrouter.service';
import { WalkGuard } from './walkGuard.service';
import { env } from '../config/env';
import { ScanModel, AssistiveMode, HazardLevel } from '../models/scan.model';

/** Earlier questions the fallback conversation remembers */
const REMEMBERED_TURNS = 4;

/** Everything belonging to one Live session. Replaced on start, removed on stop. */
interface LiveSession {
  guard: WalkGuard;
  mode: AssistiveMode;
  turns: LiveTurn[];
  /** Where the user asked to be guided */
  goal?: string;
  /** Only the newest question gets answered */
  questionId: number;
}

export class WebSocketService {
  private static instance: WebSocketService;
  private wss: WebSocketServer | null = null;
  private clients: Set<WebSocket> = new Set();
  private liveSessions: Map<WebSocket, LiveSession> = new Map();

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
        this.stopLive(ws);
        this.clients.delete(ws);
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

      case 'START_LIVE_SESSION':
        await this.startLive(ws, (message.mode as AssistiveMode) || 'explore');
        break;

      case 'STOP_LIVE_SESSION':
        this.stopLive(ws);
        break;

      case 'MODE_CHANGE': {
        const live = this.liveSessions.get(ws);
        if (live) live.mode = (message.mode as AssistiveMode) || 'explore';
        break;
      }

      case 'AUDIO_INPUT':
        if (typeof message.audio === 'string') geminiLiveService.sendAudio(ws, message.audio);
        break;

      case 'FRAME_STREAM': {
        const live = this.liveSessions.get(ws);
        const image = message.image;
        // Tells the phone how well the connection keeps up, so it never queues old frames
        this.sendToClient(ws, { type: 'FRAME_ACK', id: message.id });
        if (!live || typeof image !== 'string' || !image) return;
        geminiLiveService.sendFrame(ws, image);
        await live.guard.handleFrame(image, live.mode);
        break;
      }

      case 'LIVE_QUESTION':
        await this.answerLiveQuestion(ws, String(message.question || ''), message.image as string);
        break;

      case 'VOICE_QUERY': {
        // User asked a question verbally or typed while pointing camera
        const imageBase64 = message.image as string;
        const question = (message.question as string) || 'What is in front of me?';
        const mode = (message.mode as AssistiveMode) || 'ask';

        this.sendToClient(ws, {
          type: 'STATUS_UPDATE',
          status: 'THINKING',
          message: `Analyzing visual query: "${question}"`,
          timestamp: new Date().toISOString(),
        });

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
   * Live runs two independent lanes: Walk Guard watches for danger and speaks up by itself,
   * while the conversation only answers. Neither waits for the other.
   */
  private async startLive(ws: WebSocket, mode: AssistiveMode): Promise<void> {
    this.stopLive(ws);
    const live: LiveSession = {
      mode,
      turns: [],
      questionId: 0,
      guard: new WalkGuard({
        onDanger: ({ kind, say, distance }) => {
          logger.info(`⚠️ Danger (${kind}, ${distance}): ${say}`);
          this.sendToClient(ws, { type: 'DANGER', kind, say, distance });
          this.saveLiveScan(live.mode, say, distance === 'near' ? 'high' : 'medium');
        },
        onNotice: ({ kind, say }) => {
          this.sendToClient(ws, { type: 'NOTICE', kind, say });
          this.saveLiveScan(live.mode, say, 'none');
        },
        onGuide: (say, isForDanger) => {
          logger.info(`🧭 Guide: ${say}`);
          this.sendToClient(ws, { type: 'GUIDE', say, isForDanger });
        },
        onChecked: (view) => this.sendToClient(ws, { type: 'GUARD_STATUS', view }),
      }),
    };
    this.liveSessions.set(ws, live);

    const model = await geminiLiveService.start(ws, {
      send: (payload) => this.sendToClient(ws, payload),
      onTurn: (turn) => {
        live.turns.push(turn);
        this.saveLiveScan('ask', turn.answer, 'none', turn.question);
      },
      onGoal: (goal) => this.setGoal(live, goal),
      onLost: (reason) => {
        logger.warn(`Gemini Live lost, using the fallback conversation: ${reason}`);
        this.sendToClient(ws, { type: 'LIVE_ENGINE', engine: 'fallback' });
      },
    });
    if (this.liveSessions.get(ws) !== live) return;
    logger.info(`Live started: ${model ?? 'fallback conversation'}`);
    this.sendToClient(ws, { type: 'LIVE_ENGINE', engine: model ? 'gemini' : 'fallback' });
  }

  private setGoal(live: LiveSession, goal?: string): void {
    logger.info(`🧭 Goal: ${goal ?? 'none'}`);
    live.goal = goal;
    live.guard.setGoal(goal);
  }

  private stopLive(ws: WebSocket): void {
    this.liveSessions.get(ws)?.guard.stop();
    this.liveSessions.delete(ws);
    geminiLiveService.stop(ws);
  }

  /** Fallback conversation: the phone turns speech into text and reads the answer aloud */
  private async answerLiveQuestion(ws: WebSocket, question: string, image = ''): Promise<void> {
    const live = this.liveSessions.get(ws);
    if (!live || !question.trim()) return;
    const questionId = ++live.questionId;
    const isCurrent = (): boolean =>
      this.liveSessions.get(ws) === live && live.questionId === questionId;

    try {
      let answer: string;
      if (env.OPENROUTER_API_KEY) {
        const earlier = live.turns.slice(-REMEMBERED_TURNS);
        const reply = await openRouterService.answerLive(image, question, earlier, live.goal);
        answer = reply.answer;
        if (isCurrent() && reply.goalAction === 'set' && reply.goal) this.setGoal(live, reply.goal);
        if (isCurrent() && reply.goalAction === 'clear') this.setGoal(live);
      } else {
        const analysis = await aiVisionService.analyzeAssistiveImage(
          image,
          'image/jpeg',
          'ask',
          question
        );
        answer = analysis.spokenSummary;
      }
      if (!isCurrent()) return;
      if (answer) {
        live.turns.push({ question, answer });
        this.saveLiveScan('ask', answer, 'none', question);
      }
      this.sendToClient(ws, { type: 'LIVE_ANSWER', question, answer });
    } catch (err: any) {
      logger.error(`Live question failed: ${err?.message || err}`);
      if (isCurrent()) this.sendToClient(ws, { type: 'ERROR', source: 'live' });
    }
  }

  private saveLiveScan(
    mode: AssistiveMode,
    text: string,
    hazardLevel: HazardLevel,
    prompt?: string
  ): void {
    ScanModel.create({
      mode,
      prompt,
      response: text,
      spokenSummary: text,
      hazardLevel,
      hazardDetails: hazardLevel === 'none' ? '' : text,
      detectedEntities: [],
      tags: ['live', mode],
    }).catch((err) => logger.debug(`Live history was not saved: ${err.message}`));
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
      for (const client of this.liveSessions.keys()) this.stopLive(client);

      this.wss.close(() => {
        logger.info('WebSocket server closed.');
        resolve();
      });
    });
  }
}

export const webSocketService = WebSocketService.getInstance();
