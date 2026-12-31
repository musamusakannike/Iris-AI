import { env } from '../config/env';
import { logger } from '../utils/logger';
import { AssistiveMode } from '../models/scan.model';
import { geminiService, VisionAnalysisResult, generateMockAssistiveResponse } from './gemini.service';
import { vlmService } from './vlm.service';
import { openRouterService } from './openrouter.service';

export { VisionAnalysisResult, generateMockAssistiveResponse };

export const aiVisionService = {
  /**
   * Universal vision analysis gateway
   * Routes to configured AI_PROVIDER (OpenRouter / Ollama / OpenAI-Compatible VLM / Gemini / Mock).
   * Throws when no provider can answer, so the app can tell the user it failed.
   */
  async analyzeAssistiveImage(
    base64Image: string,
    mimeType = 'image/jpeg',
    mode: AssistiveMode = 'explore',
    customQuery?: string
  ): Promise<VisionAnalysisResult> {
    const provider = env.AI_PROVIDER;

    logger.info(`🎯 AI Vision Dispatcher selected provider: [${provider}] for mode: [${mode}]`);

    // 0. OpenRouter (tries OPENROUTER_FALLBACK_MODEL itself if the main model fails)
    if (provider === 'openrouter') {
      return openRouterService.analyze(base64Image, mimeType, mode, customQuery);
    }

    // 1. Ollama Self-Hosted VLM (Moondream, Qwen2.5-VL)
    if (provider === 'ollama') {
      try {
        return await vlmService.analyzeWithOllama(base64Image, mode, customQuery);
      } catch (ollamaErr: any) {
        logger.warn(
          `⚠️ Primary Ollama provider failed (${ollamaErr.message}). Initiating fallback sequence...`
        );
        return this.fallbackInference(base64Image, mimeType, mode, customQuery, ollamaErr);
      }
    }

    // 2. OpenAI-Compatible VLM (vLLM, SGLang, LocalAI)
    if (provider === 'openai-compatible') {
      try {
        return await vlmService.analyzeWithOpenAICompatible(
          base64Image,
          mimeType,
          mode,
          customQuery
        );
      } catch (customVlmErr: any) {
        logger.warn(
          `⚠️ OpenAI-compatible VLM provider failed (${customVlmErr.message}). Initiating fallback sequence...`
        );
        return this.fallbackInference(base64Image, mimeType, mode, customQuery, customVlmErr);
      }
    }

    // 3. Google Gemini Cloud API
    if (provider === 'gemini') {
      return geminiService.analyzeAssistiveImage(base64Image, mimeType, mode, customQuery);
    }

    // 4. Mock / Offline Mode
    logger.info('ℹ️ Using local assistive mock engine (AI_PROVIDER=mock).');
    return generateMockAssistiveResponse(mode, customQuery);
  },

  /**
   * Try Gemini when a self-hosted VLM fails, otherwise surface the original error
   */
  async fallbackInference(
    base64Image: string,
    mimeType: string,
    mode: AssistiveMode,
    customQuery: string | undefined,
    originalError: Error
  ): Promise<VisionAnalysisResult> {
    if (env.GEMINI_API_KEY && env.GEMINI_API_KEY !== 'missing-api-key') {
      logger.info('🔄 Attempting fallback to Gemini API...');
      return geminiService.analyzeAssistiveImage(base64Image, mimeType, mode, customQuery);
    }
    throw originalError;
  },

  /**
   * Health check for active AI provider
   */
  async getProviderStatus(): Promise<{
    activeProvider: string;
    openRouter?: { model: string; liveModel: string; fallbackModel: string };
    ollamaStatus?: { available: boolean; models: string[]; error?: string };
    geminiConfigured: boolean;
  }> {
    const geminiConfigured = Boolean(
      env.GEMINI_API_KEY && env.GEMINI_API_KEY !== 'missing-api-key'
    );

    let ollamaStatus = undefined;
    if (env.AI_PROVIDER === 'ollama') {
      ollamaStatus = await vlmService.checkOllamaHealth();
    }

    return {
      activeProvider: env.AI_PROVIDER,
      openRouter:
        env.AI_PROVIDER === 'openrouter'
          ? {
              model: env.OPENROUTER_MODEL,
              liveModel: env.OPENROUTER_LIVE_MODEL,
              fallbackModel: env.OPENROUTER_FALLBACK_MODEL,
            }
          : undefined,
      ollamaStatus,
      geminiConfigured,
    };
  },
};
