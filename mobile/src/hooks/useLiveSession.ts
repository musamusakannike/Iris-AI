import { RefObject, useEffect } from 'react';
import { AppState } from 'react-native';
import type { CameraView } from 'expo-camera';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { alerts } from '../services/alerts';
import { captureFrame } from '../services/capture';
import { fallbackVoice } from '../services/fallbackVoice';
import { hapticService } from '../services/haptics';
import { liveAudio } from '../services/liveAudio';
import { speechService } from '../services/speech';
import { irisWebSocket, LiveMessage } from '../services/websocket';
import { LiveEngine, useIrisStore } from '../store/useIrisStore';

const KEEP_AWAKE_TAG = 'iris-live';
const FRAME_INTERVAL_MS = 700;
const FRAME_SIZE = 768;
/** Small text needs more pixels */
const READ_FRAME_SIZE = 1600;
/** No completed safety check for this long means guidance is not working */
const GUIDANCE_LOST_MS = 5000;
const GUIDANCE_REMINDER_MS = 20000;
/** Bad views in a row before saying so; a single dark or covered frame is normal */
const BAD_VIEWS = 3;
/** The connection looks open but delivers nothing */
const STALLED_CONNECTION_MS = 4000;
const USER_TALKING_MS = 2500;
/** Closing the audio session cuts off speech, so the last words get this long first */
const LAST_WORDS_MS = 1300;

/** Ends the session after saying a few last words */
type EndSession = (lastWords: string) => void;

type Problem = 'lost' | 'dark' | 'blocked';
const PROBLEM_WORDS: Record<Problem, string> = {
  lost: 'Guidance lost.',
  dark: 'Too dark to see.',
  blocked: 'Camera blocked.',
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The microphone of the previous session, which must be released before the next one opens it */
let lastSessionClosed: Promise<void> = Promise.resolve();

/** Starts and stops the parts of one Live session. Returns the function that ends it. */
const startLiveSession = (cameraRef: RefObject<CameraView | null>): EndSession => {
  const store = useIrisStore;
  let running = true;
  let engine: LiveEngine = 'connecting';
  // Opening and closing the microphone must never overlap
  let audioWork: Promise<void> = Promise.resolve();

  let lastCheckAt = Date.now();
  let badViews = 0;
  let badView: Problem | null = null;
  let problem: Problem | null = null;
  let problemSaidAt = 0;
  let userTalkedAt = 0;
  let waitingForAnswer = false;

  /* ---------- Conversation ---------- */

  const askFallback = async (question: string): Promise<void> => {
    store.setState({ liveHeard: question, liveSaid: '' });
    hapticService.tap();
    waitingForAnswer = true;
    try {
      if (!cameraRef.current) throw new Error('The camera is not ready');
      const image = await captureFrame(cameraRef.current, 1024);
      if (!running) return;
      if (!irisWebSocket.sendLiveQuestion(image, question)) throw new Error('Not connected');
    } catch (err) {
      waitingForAnswer = false;
      console.warn('Could not send the question:', err);
      if (running) void speechService.announce("Couldn't check. Ask again.");
    }
  };

  const switchEngine = (next: LiveEngine): void => {
    if (next === engine) return;
    engine = next;
    waitingForAnswer = false;
    store.setState({ liveEngine: next });
    audioWork = audioWork
      .then(async () => {
        await liveAudio.stop();
        await fallbackVoice.stop();
        if (!running || engine !== next) return;
        if (next === 'gemini') {
          await liveAudio.start(
            (pcm) => irisWebSocket.sendAudio(pcm),
            // IRIS must not hear its own warnings and answer them
            () => store.getState().liveMuted || speechService.getSpeakingStatus(),
          );
        } else if (next === 'fallback') {
          await fallbackVoice.start(
            {
              onQuestion: (question) => void askFallback(question),
              onSpeech: (text) => {
                userTalkedAt = Date.now();
                store.setState({ liveHeard: text });
                // The user can interrupt an answer, but not a warning
                if (speechService.getSpeakingStatus() && !speechService.isAlerting()) {
                  void speechService.stop();
                }
              },
            },
            store.getState().liveMuted,
          );
        }
        if (running && next !== 'connecting') void speechService.announce('Live on.');
      })
      .catch((err) => {
        console.warn('Live microphone failed:', err);
        // Safety checks do not need the microphone, so Live carries on
        if (running) void speechService.announce("Watching. I can't hear you.");
      });
  };

  const handleMessage = (message: LiveMessage): void => {
    switch (message.type) {
      case 'LIVE_ENGINE':
        switchEngine(message.engine);
        break;
      case 'DANGER':
        alerts.danger(message.say);
        store.setState({ liveSaid: message.say });
        break;
      case 'GUIDE':
        alerts.guide(
          message.say,
          message.isForDanger,
          () => Date.now() - userTalkedAt < 1000,
        );
        break;
      case 'NOTICE':
        if (!waitingForAnswer && Date.now() - userTalkedAt > USER_TALKING_MS) {
          alerts.notice(message.say);
          store.setState({ liveSaid: message.say });
        }
        break;
      case 'GUARD_STATUS':
        lastCheckAt = Date.now();
        if (message.view === 'dark' || message.view === 'blocked') {
          badViews += 1;
          if (badViews >= BAD_VIEWS) badView = message.view;
        } else {
          badViews = 0;
          badView = null;
        }
        break;
      case 'USER_TRANSCRIPT':
        userTalkedAt = Date.now();
        store.setState({ liveHeard: message.text, liveSaid: '' });
        break;
      case 'LIVE_TRANSCRIPTION_CHUNK':
        store.setState({ liveSaid: message.fullTextSoFar });
        break;
      case 'LIVE_AUDIO_CHUNK':
        // A reply must not play over a warning
        if (speechService.isAlerting()) liveAudio.skip(message.replyId);
        else liveAudio.play(message.replyId, message.audioPcm24k);
        break;
      case 'INTERRUPTED':
        liveAudio.interrupt();
        break;
      case 'LIVE_ANSWER':
        waitingForAnswer = false;
        if (!message.answer) break;
        store.setState({ liveSaid: message.answer });
        void speechService.speak(message.answer);
        break;
    }
  };

  /* ---------- Camera ---------- */

  const sendFrames = async (): Promise<void> => {
    while (running) {
      const startedAt = Date.now();
      if (cameraRef.current && irisWebSocket.canSendFrame()) {
        try {
          const size = store.getState().activeMode === 'read' ? READ_FRAME_SIZE : FRAME_SIZE;
          const frame = await captureFrame(cameraRef.current, size);
          if (!running) return;
          irisWebSocket.sendFrame(frame);
        } catch (err) {
          // If this keeps happening, the watchdog below tells the user
          console.warn('Live frame error:', err);
        }
      }
      await sleep(Math.max(50, FRAME_INTERVAL_MS - (Date.now() - startedAt)));
    }
  };

  /* ---------- Watchdog: silence must always mean "nothing seen", never "not working" ---------- */

  const watchdog = setInterval(() => {
    const now = Date.now();
    if (irisWebSocket.getTransitDelay() > STALLED_CONNECTION_MS) irisWebSocket.reconnect();

    const current: Problem | null = now - lastCheckAt > GUIDANCE_LOST_MS ? 'lost' : badView;
    if (current && (current !== problem || now - problemSaidAt > GUIDANCE_REMINDER_MS)) {
      problemSaidAt = now;
      alerts.guidanceProblem(PROBLEM_WORDS[current]);
    } else if (!current && problem) {
      hapticService.success();
      void speechService.announce('Guidance back.');
    }
    problem = current;
  }, 500);

  /* ---------- Start and stop ---------- */

  const unsubscribeSocket = irisWebSocket.subscribe({
    onLiveMessage: handleMessage,
    onStatusChange: (status) => {
      // The server starts a fresh conversation after a reconnect and announces its engine again
      if (status !== 'connected') waitingForAnswer = false;
    },
    onError: (source) => {
      if (source !== 'live') return;
      waitingForAnswer = false;
      void speechService.announce("Couldn't check. Ask again.");
    },
  });
  const unsubscribeStore = store.subscribe((state, previous) => {
    if (state.liveMuted === previous.liveMuted) return;
    if (engine === 'fallback') fallbackVoice.setMuted(state.liveMuted);
    if (state.liveMuted) liveAudio.interrupt();
  });

  void speechService.warmUp();
  activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
  irisWebSocket.startLiveSession(store.getState().activeMode);
  void sendFrames();

  return (lastWords) => {
    running = false;
    clearInterval(watchdog);
    alerts.cancelGuide();
    unsubscribeSocket();
    unsubscribeStore();
    irisWebSocket.stopLiveSession();
    deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    speechService.speakAlert(lastWords);
    audioWork = audioWork
      .then(async () => {
        await sleep(LAST_WORDS_MS);
        await liveAudio.stop();
        await fallbackVoice.stop();
      })
      .catch((err) => console.warn('Live audio did not close cleanly:', err));
    lastSessionClosed = audioWork;
  };
};

/** Runs Live mode for as long as it is switched on and the app is in front */
export const useLiveSession = (cameraRef: RefObject<CameraView | null>): void => {
  const isLive = useIrisStore((state) => state.isLiveScanning);

  useEffect(() => {
    if (!isLive) return;
    let cancelled = false;
    let end: EndSession | null = null;

    const begin = async (): Promise<void> => {
      await lastSessionClosed;
      if (cancelled || end || AppState.currentState === 'background') return;
      useIrisStore.setState({ liveEngine: 'connecting' });
      end = startLiveSession(cameraRef);
    };
    void begin();

    // iOS turns the camera off in the background, so guidance really does stop
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'background' && end) {
        hapticService.guidanceLost();
        end('Guidance paused.');
        end = null;
      } else if (state === 'active' && !end) {
        void begin();
      }
    });

    return () => {
      cancelled = true;
      appState.remove();
      end?.('Live off.');
    };
  }, [isLive, cameraRef]);
};
