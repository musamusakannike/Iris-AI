import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiService, AssistiveMode, UserSettings, VisionResponse } from '../services/api';
import { speechService } from '../services/speech';
import { hapticService } from '../services/haptics';
import { irisWebSocket } from '../services/websocket';

export type AIState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';

/** Newest Live update waiting for the current sentence, question or answer to finish */
let pendingLiveUpdate: VisionResponse | null = null;

const isUrgent = (desc: VisionResponse | null): boolean =>
  desc?.hazardLevel === 'medium' || desc?.hazardLevel === 'high';

const SETTINGS_STORAGE_KEY = '@iris_user_settings_v1';

interface IrisState {
  activeMode: AssistiveMode;
  aiState: AIState;
  isLiveScanning: boolean;
  isGeminiLiveStreaming: boolean;
  liveStreamingTranscript: string;
  torchOn: boolean;
  currentDescription: VisionResponse | null;
  currentSpokenText: string;
  hazardAlert: { level: string; details: string } | null;
  history: VisionResponse[];
  settings: UserSettings;
  isLoadingHistory: boolean;

  // Actions
  setActiveMode: (mode: AssistiveMode) => void;
  setAiState: (state: AIState) => void;
  toggleLiveScanning: () => void;
  setLiveScanning: (active: boolean) => void;
  setLiveStreamingTranscript: (text: string) => void;
  appendLiveStreamingTranscript: (chunk: string, fullText?: string) => void;
  clearLiveStreamingTranscript: () => void;
  toggleTorch: () => void;
  setCurrentDescription: (desc: VisionResponse | null) => void;
  receiveLiveUpdate: (desc: VisionResponse) => void;
  clearCurrentDescription: () => void;
  setHazardAlert: (alert: { level: string; details: string } | null) => void;
  dismissHazardAlert: () => void;
  fetchHistory: () => Promise<void>;
  addHistoryItem: (item: VisionResponse) => void;
  deleteHistoryItem: (id: string) => Promise<void>;
  clearAllHistory: () => Promise<void>;
  loadSettings: () => Promise<void>;
  updateSettings: (newSettings: Partial<UserSettings>) => Promise<void>;
  speakDescription: (text: string) => Promise<void>;
  stopSpeaking: () => Promise<void>;
}

export const useIrisStore = create<IrisState>((set, get) => ({
  activeMode: 'explore',
  aiState: 'idle',
  isLiveScanning: false,
  isGeminiLiveStreaming: false,
  liveStreamingTranscript: '',
  torchOn: false,
  currentDescription: null,
  currentSpokenText: '',
  hazardAlert: null,
  history: [],
  isLoadingHistory: false,
  settings: {
    deviceId: 'default_device',
    speechRate: 1.0,
    speechPitch: 1.0,
    voiceIdentifier: undefined,
    verbosity: 'concise',
    hazardAlertSound: true,
    hazardVibration: true,
    autoTorch: true,
    preferredMode: 'explore',
  },

  setActiveMode: (mode: AssistiveMode) => {
    set({ activeMode: mode });
    pendingLiveUpdate = null;
    hapticService.selection();
    // Notify the Live session about mode change if active
    irisWebSocket.setMode(mode);

    const modeNames: Record<AssistiveMode, string> = {
      explore: 'Explore Surroundings Mode',
      read: 'Read and OCR Mode',
      hazard: 'Hazard and Safety Mode',
      color: 'Color and Object Mode',
      ask: 'Ask Question Mode',
    };
    speechService.announce(`${modeNames[mode] || mode} active`);
  },

  setAiState: (aiState: AIState) => {
    set({ aiState });
    if (aiState === 'idle' && !speechService.getSpeakingStatus()) presentPendingLiveUpdate();
  },

  toggleLiveScanning: () => {
    const nextState = !get().isLiveScanning;
    pendingLiveUpdate = null;
    set({
      isLiveScanning: nextState,
      isGeminiLiveStreaming: nextState,
      liveStreamingTranscript: nextState ? get().liveStreamingTranscript : '',
    });
    hapticService.triggerHeavy();

    if (nextState) {
      irisWebSocket.startLiveSession(get().activeMode);
      speechService.announce('Live mode active.');
    } else {
      irisWebSocket.stopLiveSession();
      speechService.stop();
      speechService.announce('Live mode stopped');
    }
  },

  setLiveScanning: (active: boolean) => {
    set({ isLiveScanning: active, isGeminiLiveStreaming: active });
    if (active) {
      irisWebSocket.startLiveSession(get().activeMode);
    } else {
      irisWebSocket.stopLiveSession();
    }
  },

  setLiveStreamingTranscript: (text: string) => {
    set({
      liveStreamingTranscript: text,
      isGeminiLiveStreaming: text.length > 0,
    });
  },

  appendLiveStreamingTranscript: (chunk: string, fullText?: string) => {
    set((state) => ({
      liveStreamingTranscript: fullText !== undefined ? fullText : state.liveStreamingTranscript + chunk,
      isGeminiLiveStreaming: true,
      aiState: 'speaking',
    }));
  },

  clearLiveStreamingTranscript: () => {
    set({
      liveStreamingTranscript: '',
      isGeminiLiveStreaming: false,
    });
  },

  toggleTorch: () => {
    const next = !get().torchOn;
    set({ torchOn: next });
    hapticService.tap();
    speechService.announce(next ? 'Flashlight on' : 'Flashlight off');
  },

  setCurrentDescription: (desc: VisionResponse | null) => {
    set({
      currentDescription: desc,
      currentSpokenText: desc?.spokenSummary || '',
      aiState: desc ? 'speaking' : 'idle',
    });

    if (desc) {
      get().addHistoryItem(desc);
      get().speakDescription(desc.spokenSummary);
    }
  },

  receiveLiveUpdate: (desc: VisionResponse) => {
    const { isLiveScanning, aiState } = get();
    if (!isLiveScanning) return;

    const userIsAsking = aiState === 'listening' || aiState === 'thinking';
    const canSpeakNow = !userIsAsking && (isUrgent(desc) || !speechService.getSpeakingStatus());

    if (canSpeakNow) {
      pendingLiveUpdate = null;
      get().setCurrentDescription(desc);
    } else if (isUrgent(desc) || !isUrgent(pendingLiveUpdate)) {
      // Keep only the newest update, but never replace a hazard with something routine
      pendingLiveUpdate = desc;
    }
  },

  clearCurrentDescription: () => {
    pendingLiveUpdate = null;
    speechService.stop();
    set({ currentDescription: null, currentSpokenText: '', aiState: 'idle' });
  },

  setHazardAlert: (alert) => {
    set({ hazardAlert: alert });
    if (alert) {
      hapticService.warning();
      speechService.speak(`Warning: ${alert.details}`);
    }
  },

  dismissHazardAlert: () => {
    set({ hazardAlert: null });
  },

  fetchHistory: async () => {
    set({ isLoadingHistory: true });
    try {
      const res = await apiService.getHistory(1, 30);
      set({ history: res.items, isLoadingHistory: false });
    } catch {
      set({ isLoadingHistory: false });
    }
  },

  addHistoryItem: (item: VisionResponse) => {
    set((state) => ({
      history: [item, ...state.history.filter((h) => h.id !== item.id && h.spokenSummary !== item.spokenSummary)].slice(0, 50),
    }));
  },

  deleteHistoryItem: async (id: string) => {
    await apiService.deleteHistory(id);
    set((state) => ({
      history: state.history.filter((h) => h.id !== id),
    }));
    hapticService.tap();
  },

  clearAllHistory: async () => {
    await apiService.clearHistory();
    set({ history: [] });
    hapticService.triggerHeavy();
    speechService.announce('History cleared');
  },

  loadSettings: async () => {
    try {
      // 1. Try loading from AsyncStorage
      const cached = await AsyncStorage.getItem(SETTINGS_STORAGE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        const merged = { ...get().settings, ...parsed };
        set({ settings: merged });
        speechService.setPreferences(merged.speechRate, merged.speechPitch, merged.voiceIdentifier);
      }

      // 2. Fetch latest from API if online
      const remote = await apiService.getSettings(get().settings.deviceId);
      if (remote) {
        const merged = { ...get().settings, ...remote };
        set({ settings: merged });
        speechService.setPreferences(merged.speechRate, merged.speechPitch, merged.voiceIdentifier);
        await AsyncStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(merged));
      }
    } catch (e) {
      console.warn('Could not load settings:', e);
    }
  },

  updateSettings: async (newSettings: Partial<UserSettings>) => {
    const updated = { ...get().settings, ...newSettings };
    set({ settings: updated });
    speechService.setPreferences(updated.speechRate, updated.speechPitch, updated.voiceIdentifier);
    
    try {
      await AsyncStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(updated));
    } catch {}

    try {
      await apiService.updateSettings(updated);
    } catch {}
  },

  speakDescription: async (text: string) => {
    if (!text) return;
    set({ aiState: 'speaking' });
    hapticService.success();
    await speechService.speak(text, {
      rate: get().settings.speechRate,
      pitch: get().settings.speechPitch,
      voice: get().settings.voiceIdentifier,
      onDone: () => {
        set({ aiState: 'idle' });
      },
    });
  },

  stopSpeaking: async () => {
    pendingLiveUpdate = null;
    await speechService.stop();
    set({ aiState: 'idle' });
  },
}));

function presentPendingLiveUpdate(): void {
  const update = pendingLiveUpdate;
  if (!update) return;
  pendingLiveUpdate = null;
  // Queued again if the user is asking something, dropped if Live was turned off
  useIrisStore.getState().receiveLiveUpdate(update);
}

speechService.setOnFinished(presentPendingLiveUpdate);
