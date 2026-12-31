import { env } from '../config/env';
import { logger } from '../utils/logger';
import { AssistiveMode, HazardLevel } from '../models/scan.model';
import { VisionAnalysisResult } from './gemini.service';
import { BASE_ASSISTIVE_PROMPT, getModePrompt, parseVLMJsonResponse } from './vlm.service';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export const objectSchema = (properties: Record<string, unknown>) => ({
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

const LIVE_ANSWER_SCHEMA = objectSchema({
  answer: { type: 'string' },
  goalAction: { type: 'string', enum: ['keep', 'set', 'clear'] },
  goal: { type: 'string' },
});

export interface LiveReply {
  answer: string;
  goalAction: 'keep' | 'set' | 'clear';
  goal: string;
}

export interface LiveExchange {
  question: string;
  answer: string;
}

const getLiveAnswerPrompt = (question: string, earlier: LiveExchange[], goal?: string): string => `
You are IRIS, the calm, sharp-eyed friend of a blind person who is walking. The image is what their camera sees right now. Your answer is spoken aloud.
${
  earlier.length
    ? `\nEarlier in this conversation:\n${earlier
        .map((turn) => `User: ${turn.question}\nYou: ${turn.answer}`)
        .join('\n')}\n`
    : ''
}
The user now says: ${JSON.stringify(question)}

- Answer in one short sentence, about 12 words or fewer, unless they ask for detail or ask you to read something.
- Answer first. No greetings, no filler, no repeating the question, no offering more help.
- Use directions from their point of view and rough distances when they help.
- If the image does not show it, say so and how to move the phone. Never guess at text you cannot read. Never say the way is clear or safe; say what you can see.
- The words come from speech recognition in a public place. If they are clearly not meant for you, use an empty answer.
- When they ask how to go somewhere, give the next step you can see, for example "Turn left at the sign." If you cannot see the way, tell them to turn slowly so you can look. Never tell them to cross a road.

goalAction: "set" when they ask to be taken to or helped to find something ("take me to the exit", "find a chair"), with goal as a short name such as "the exit". "clear" when they have arrived or want to stop. Otherwise "keep". goal is an empty string unless setting it.${
  goal ? `\nYou are currently guiding them to: ${JSON.stringify(goal)}.` : ''
}`;

export interface CompletionRequest {
  prompt: string;
  imageUrl?: string;
  model: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
  /** Tried in order when the main model is unavailable. Defaults to the Describe models */
  backupModels?: string[];
  /** Route to the quickest provider instead of the cheapest */
  preferFast?: boolean;
}

export const toDataUrl = (base64Image: string, mimeType: string): string | undefined => {
  const clean = base64Image.replace(/^data:image\/[a-z]+;base64,/, '');
  return clean ? `data:${mimeType};base64,${clean}` : undefined;
};

const sendRequest = async (request: CompletionRequest, stream: boolean): Promise<Response> => {
  // OpenRouter tries these in order. Including the main model gives Live a backup too
  const backups = request.backupModels ?? [env.OPENROUTER_FALLBACK_MODEL, env.OPENROUTER_MODEL];
  const models = [...new Set([request.model, ...backups])].filter(Boolean);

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
      stream,
      // Speed matters more than deliberation when someone is waiting to hear the answer
      reasoning: { effort: 'none' },
      response_format: {
        type: 'json_schema',
        json_schema: { name: request.schemaName, strict: true, schema: request.schema },
      },
      // Camera images are private: only use providers that do not retain them for training
      provider: {
        require_parameters: true,
        data_collection: 'deny',
        ...(request.preferFast ? { sort: { by: 'latency', partition: 'model' } } : {}),
      },
    }),
    signal: AbortSignal.timeout(request.timeoutMs),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter returned HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  return response;
};

/** Send one image + prompt. Throws on any failure so callers never present a guess as a result. */
const complete = async (request: CompletionRequest): Promise<string> => {
  const startTime = Date.now();
  const response = await sendRequest(request, false);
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

export interface StreamResult {
  content: string;
  model: string;
  cost?: number;
}

/**
 * Same as complete(), but calls onText with everything received so far as it arrives, so a
 * warning can go out before the reply has finished.
 */
export const streamCompletion = async (
  request: CompletionRequest,
  onText: (textSoFar: string, model: string) => void
): Promise<StreamResult> => {
  const response = await sendRequest(request, true);
  if (!response.body) throw new Error('OpenRouter returned no stream');

  const decoder = new TextDecoder();
  let buffered = '';
  let content = '';
  let model = request.model;
  let cost: number | undefined;
  let finishReason: string | undefined;

  const readLine = (line: string): void => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    const event = JSON.parse(payload);
    const choice = event.choices?.[0];
    if (event.error || choice?.error) {
      throw new Error(`OpenRouter error: ${(event.error || choice.error).message}`);
    }
    model = event.model ?? model;
    cost = event.usage?.cost ?? cost;
    finishReason = choice?.finish_reason ?? finishReason;
    if (choice?.delta?.content) {
      content += choice.delta.content;
      onText(content, model);
    }
  };

  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    lines.forEach(readLine);
  }
  readLine(buffered);

  if (!content.trim()) throw new Error('OpenRouter returned an empty reply');
  if (finishReason === 'length') throw new Error('OpenRouter reply was cut off');
  return { content, model, cost };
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

  /** A spoken Live question, when Gemini Live is unavailable. Empty when it was not for IRIS. */
  async answerLive(
    base64Image: string,
    question: string,
    earlier: LiveExchange[],
    goal?: string
  ): Promise<LiveReply> {
    const content = await complete({
      prompt: getLiveAnswerPrompt(question, earlier, goal),
      imageUrl: toDataUrl(base64Image, 'image/jpeg'),
      model: env.OPENROUTER_LIVE_MODEL,
      schemaName: 'live_answer',
      schema: LIVE_ANSWER_SCHEMA,
      backupModels: [env.OPENROUTER_GUARD_MODEL],
      maxTokens: 500,
      timeoutMs: 10000,
      preferFast: true,
    });
    const reply = JSON.parse(content) as LiveReply;
    return { ...reply, answer: reply.answer.trim(), goal: reply.goal.trim() };
  },
};
