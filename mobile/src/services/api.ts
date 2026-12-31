import axios from 'axios';
import { DEFAULT_SERVER_URL } from './serverHost';

export type AssistiveMode = 'explore' | 'read' | 'hazard' | 'color' | 'ask';
export type HazardLevel = 'none' | 'low' | 'medium' | 'high';

export interface VisionResponse {
  id?: string;
  mode: AssistiveMode;
  prompt?: string;
  question?: string;
  spokenSummary: string;
  response: string;
  hazardLevel: HazardLevel;
  hazardDetails?: string;
  detectedEntities?: string[];
  tags?: string[];
  createdAt: string;
  /** Continuous Live mode update rather than an answer the user asked for */
  live?: boolean;
}

export interface UserSettings {
  deviceId: string;
  speechRate: number;
  speechPitch: number;
  voiceIdentifier?: string;
  verbosity: 'concise' | 'detailed';
  hazardAlertSound: boolean;
  hazardVibration: boolean;
  autoTorch: boolean;
  preferredMode: 'explore' | 'read' | 'hazard' | 'color';
}

let currentBaseUrl = `${DEFAULT_SERVER_URL}/api/v1`;

export const getApiBaseUrl = (): string => currentBaseUrl;

export const setApiBaseUrl = (url: string): void => {
  currentBaseUrl = url.endsWith('/api/v1') ? url : `${url.replace(/\/$/, '')}/api/v1`;
};

const client = axios.create({
  // Longer than the server's own AI timeout, so its error arrives first
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

export const apiService = {
  /**
   * Analyze camera image snapshot with chosen assistive mode
   */
  async analyzeScene(
    base64Image: string,
    mode: AssistiveMode = 'explore',
    prompt?: string
  ): Promise<VisionResponse> {
    try {
      const response = await client.post(`${currentBaseUrl}/vision/analyze`, {
        image: base64Image,
        mode,
        prompt,
      });

      if (response.data && response.data.success && response.data.data) {
        return response.data.data;
      }
      throw new Error(response.data?.message || 'Failed to analyze scene');
    } catch (err: any) {
      // Never substitute a sample answer: the user would take it for the real scene
      console.warn('API error analyzing scene:', err.message);
      throw err;
    }
  },

  /**
   * Ask visual question about camera frame
   */
  async askQuestion(
    base64Image: string,
    question: string
  ): Promise<VisionResponse> {
    try {
      const response = await client.post(`${currentBaseUrl}/vision/ask`, {
        image: base64Image,
        question,
      });

      if (response.data && response.data.success && response.data.data) {
        return response.data.data;
      }
      throw new Error(response.data?.message || 'Failed to answer visual question');
    } catch (err: any) {
      console.warn('API error asking question:', err.message);
      throw err;
    }
  },

  /**
   * Fetch scan and question history
   */
  async getHistory(page = 1, limit = 20, mode?: AssistiveMode): Promise<{ items: VisionResponse[]; total: number }> {
    try {
      const params: Record<string, string | number> = { page, limit };
      if (mode) params.mode = mode;

      const response = await client.get(`${currentBaseUrl}/history`, { params });
      if (response.data && response.data.success) {
        return {
          items: response.data.data || [],
          total: response.data.meta?.pagination?.total || 0,
        };
      }
      return { items: [], total: 0 };
    } catch (err) {
      console.warn('Failed to fetch remote history:', err);
      return { items: [], total: 0 };
    }
  },

  /**
   * Delete specific history entry
   */
  async deleteHistory(id: string): Promise<boolean> {
    try {
      const response = await client.delete(`${currentBaseUrl}/history/${id}`);
      return response.data?.success ?? false;
    } catch {
      return false;
    }
  },

  /**
   * Clear all history
   */
  async clearHistory(): Promise<boolean> {
    try {
      const response = await client.delete(`${currentBaseUrl}/history`);
      return response.data?.success ?? false;
    } catch {
      return false;
    }
  },

  /**
   * Get user accessibility settings
   */
  async getSettings(deviceId = 'default_device'): Promise<UserSettings> {
    try {
      const response = await client.get(`${currentBaseUrl}/settings`, { params: { deviceId } });
      if (response.data?.success && response.data?.data) {
        return response.data.data;
      }
    } catch {}

    return {
      deviceId,
      speechRate: 1.0,
      speechPitch: 1.0,
      verbosity: 'concise',
      hazardAlertSound: true,
      hazardVibration: true,
      autoTorch: true,
      preferredMode: 'explore',
    };
  },

  /**
   * Update user settings
   */
  async updateSettings(settings: Partial<UserSettings>): Promise<UserSettings | null> {
    try {
      const response = await client.put(`${currentBaseUrl}/settings`, settings);
      if (response.data?.success && response.data?.data) {
        return response.data.data;
      }
    } catch {}
    return null;
  },
};
