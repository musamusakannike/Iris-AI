import { env } from '../config/env';
import { logger } from '../utils/logger';
import { AssistiveMode, HazardLevel } from '../models/scan.model';
import { VisionAnalysisResult } from './gemini.service';
import { BASE_ASSISTIVE_PROMPT, getModePrompt, parseVLMJsonResponse } from './vlm.service';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export interface LiveFrameResult {
  changed: boolean;
  spokenSummary: string;
  hazardLevel: HazardLevel;
  hazardDetails: string;
}

const objectSchema = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const HAZARD_LEVEL_SCHEMA = { type: 'string', enum: ['none', 'low', 'medium', 'high'] };
const STRING_LIST_SCHEMA = { type: 'array', items: { type: 'string' } };

const ANALYSIS_SCHEMA = objectSchema({
  spokenSummary: { type: 'string' },
  fullDescription: { type: 'string' },
  hazardLevel: HAZARD_LEVEL_SCHEMA,
  hazardDetails: { type: 'string' },
  detectedEntities: STRING_LIST_SCHEMA,
  tags: STRING_LIST_SCHEMA,
});

const LIVE_SCHEMA = objectSchema({
  changed: { type: 'boolean' },
  spokenSummary: { type: 'string' },
  hazardLevel: HAZARD_LEVEL_SCHEMA,
  hazardDetails: { type: 'string' },
});

const LIVE_MODE_FOCUS: Record<AssistiveMode, string> = {
  explore: 'the main objects, people and open path around the user',
  read: 'visible text, read out verbatim, most prominent first',
  hazard: 'walking safety: steps, drop-offs, obstacles, traffic and overhead hazards',
  color: 'the colors, patterns and names of the items in the center of view',
  ask: 'the main objects, people and open path around the user',
};

const getLivePrompt = (mode: AssistiveMode, lastSpoken?: string): string => `
You are IRIS AI, live eyes for a blind person who is moving with their phone camera. This is the latest camera frame. Your spokenSummary is read aloud immediately.

Focus on ${LIVE_MODE_FOCUS[mode]}.
- One natural spoken sentence, at most 20 words. Give the most useful thing first, with a direction ("ahead", "at your 2 o'clock") and rough distance when it helps.
- Always mention a real walking hazard, whatever the focus. Use "medium" or "high" only for something that could hurt the user if they keep moving.
- Describe only what is visible. If the frame is dark, blurry or blocked, say so briefly. Never say the path is clear unless the ground ahead is visible, and do not mention the ground at all when the user is looking at text, an item or a person up close.
- hazardDetails: a few words naming the hazard, or an empty string.

${
  lastSpoken
    ? `You last told the user: ${JSON.stringify(lastSpoken)}
Set changed to true only if this frame shows something new that is worth saying: a new hazard, a different place, a new person or key object, or new text. Small camera movement, extra detail about the same things or different wording is not a change. When changed is false, use an empty spokenSummary. When true, say only what is new.`
    : 'This is the first frame, so set changed to true and briefly say where the user is and what is ahead.'
}`;

interface CompletionRequest {
  prompt: string;
  imageUrl?: string;
  model: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
}

const toDataUrl = (base64Image: string, mimeType: string): string | undefined => {
  const clean = base64Image.replace(/^data:image\/[a-z]+;base64,/, '');
  return clean ? `data:${mimeType};base64,${clean}` : undefined;
};

/** Send one image + prompt. Throws on any failure so callers never present a guess as a result. */
const complete = async (request: CompletionRequest): Promise<string> => {
  const startTime = Date.now();
  // OpenRouter tries these in order. Including the main model gives Live a backup too
  const models = [
    ...new Set([request.model, env.OPENROUTER_FALLBACK_MODEL, env.OPENROUTER_MODEL]),
  ].filter(Boolean);

  const response = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
    },
    body: JSON.stringify({
      models,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: request.prompt },
            ...(request.imageUrl
              ? [{ type: 'image_url', image_url: { url: request.imageUrl } }]
              : []),
          ],
        },
      ],
      max_tokens: request.maxTokens,
      // Speed matters more than deliberation when someone is waiting to hear the answer
      reasoning: { effort: 'none' },
      response_format: {
        type: 'json_schema',
        json_schema: { name: request.schemaName, strict: true, schema: request.schema },
      },
      // Camera images are private: only use providers that do not retain them for training
      provider: { require_parameters: true, data_collection: 'deny' },
    }),
    signal: AbortSignal.timeout(request.timeoutMs),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter returned HTTP ${response.status}: ${body.slice(0, 300)}`);
  }

  const data = (await response.json()) as any;
  const choice = data.choices?.[0];
  const content = choice?.message?.content;

  if (data.error || choice?.error) {
    throw new Error(`OpenRouter error: ${(data.error || choice.error).message}`);
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(`OpenRouter returned an empty reply (finish: ${choice?.finish_reason})`);
  }
  if (choice.finish_reason === 'length') {
    throw new Error('OpenRouter reply was cut off before it finished');
  }

  logger.info(
    `✅ OpenRouter [${data.model}] ${request.schemaName} in ${Date.now() - startTime}ms, cost $${data.usage?.cost ?? 'unknown'}`
  );
  return content;
};

export const openRouterService = {
  /** Full analysis for Describe and Ask */
  async analyze(
    base64Image: string,
    mimeType = 'image/jpeg',
    mode: AssistiveMode = 'explore',
    customQuery?: string,
    model = env.OPENROUTER_MODEL
  ): Promise<VisionAnalysisResult> {
    const imageUrl = toDataUrl(base64Image, mimeType);
    if (!imageUrl) throw new Error('No image was provided');

    const content = await complete({
      prompt: `${BASE_ASSISTIVE_PROMPT}\n\n${getModePrompt(mode, customQuery)}`,
      imageUrl,
      model,
      schemaName: 'scene_analysis',
      schema: ANALYSIS_SCHEMA,
      maxTokens: 2000,
      timeoutMs: 25000,
    });
    JSON.parse(content); // reject malformed output instead of speaking raw JSON
    return parseVLMJsonResponse(content, mode);
  },

  /** Short update for Live mode, aware of what the user was last told */
  async describeLiveFrame(
    base64Image: string,
    mode: AssistiveMode,
    lastSpoken?: string,
    model = env.OPENROUTER_LIVE_MODEL
  ): Promise<LiveFrameResult> {
    const imageUrl = toDataUrl(base64Image, 'image/jpeg');
    if (!imageUrl) throw new Error('No image was provided');

    const content = await complete({
      prompt: getLivePrompt(mode, lastSpoken),
      imageUrl,
      model,
      schemaName: 'live_update',
      schema: LIVE_SCHEMA,
      maxTokens: 300,
      timeoutMs: 10000,
    });
    return JSON.parse(content) as LiveFrameResult;
  },
};
