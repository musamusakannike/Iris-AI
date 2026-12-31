import { env } from '../config/env';
import { logger } from '../utils/logger';
import { AssistiveMode } from '../models/scan.model';
import { aiVisionService } from './aiVision.service';
import { objectSchema, streamCompletion, toDataUrl } from './openrouter.service';

export type GuardLevel = 'none' | 'notice' | 'guide' | 'danger';
export type GuardView = 'ok' | 'dark' | 'blocked' | 'blurry';

export interface GuardReading {
  level: GuardLevel;
  kind: string;
  say: string;
  distance: 'near' | 'far';
}

export interface GuardResult extends GuardReading {
  view: GuardView;
  /** What to do about a danger. Follows the warning, so it never slows the warning down */
  advice: string;
}

export interface GuardContext {
  mode: AssistiveMode;
  /** What the user was told in the last seconds, oldest first */
  recent: { say: string; secondsAgo: number }[];
  /** Where the user asked to be taken, e.g. "the exit" */
  goal?: string;
}

/** At walking pace, a reading older than this describes somewhere the user no longer is */
const MAX_READING_AGE_MS = 3000;
const CHECK_TIMEOUT_MS = 4500;
const MAX_CHECKS_IN_FLIGHT = 2;
/** First repeat of the same danger. Doubles while the user stays near it, e.g. at a kerb. */
const DANGER_REPEAT_MS = 6000;
/** A danger not seen for this long is treated as new when it shows up again */
const DANGER_FORGET_MS = 5000;
/** Time for a warning to be heard before a different one may cut it off */
const WARNING_SPOKEN_MS = 1500;
const NOTICE_GAP_MS = 10000;
const GUIDE_GAP_MS = 4000;
/** The same instruction again, e.g. for a junction the user is still standing at */
const GUIDE_REPEAT_MS = 9000;
const REMEMBER_SAID_MS = 20000;

const KINDS = [
  'none',
  'stairs_down',
  'stairs_up',
  'stairs_unclear',
  'drop',
  'curb',
  'obstacle',
  'head_height',
  'trip',
  'slippery',
  'vehicle',
  'person',
  'door',
  'crossing',
  'turn',
  'junction',
  'path_end',
  'goal',
  'place',
  'text',
  'item',
];

// Order matters: the reply is streamed, and an alert goes out as soon as `say` is complete
const GUARD_SCHEMA = objectSchema({
  level: { type: 'string', enum: ['none', 'notice', 'guide', 'danger'] },
  kind: { type: 'string', enum: KINDS },
  distance: { type: 'string', enum: ['near', 'far'] },
  say: { type: 'string' },
  view: { type: 'string', enum: ['ok', 'dark', 'blocked', 'blurry'] },
  advice: { type: 'string' },
});

const MODE_NOTICES: Record<AssistiveMode, string> = {
  explore: 'a door, a road crossing, a person approaching, or arriving somewhere different',
  ask: 'a door, a road crossing, a person approaching, or arriving somewhere different',
  hazard: 'nothing; use only none or danger',
  read: 'a sign or text that is newly in view: say its main words verbatim, at most 12 words',
  color: 'a new item held up to the camera: say its color and name',
};

const getGuardPrompt = ({ mode, recent, goal }: GuardContext): string => `
You guide a blind person who is walking forward, holding this camera at chest height. This is what is ahead of them right now. Your words are spoken aloud immediately. Left and right are theirs, which match the image.
${goal ? `\nThey asked to be taken to: ${JSON.stringify(goal)}. Steer them there.\n` : ''}${
  recent.length
    ? `\nYou already told them:\n${recent
        .map(({ say, secondsAgo }) => `- ${secondsAgo}s ago: ${say}`)
        .join('\n')}\nDo not repeat instructions that still hold. Give the next one when it is needed.\n`
    : ''
}
level:
- "danger": continuing to walk forward could make them trip, fall, or hit or be hit by something, within about 4 metres: stairs or steps (up or down), a drop or platform edge, a curb, something on the floor in their path, a pole, wall, glass or furniture directly in their path, something at head height, a wet or icy floor, a moving vehicle or bicycle.
- "guide": no danger, but they must act within the next few steps to stay on course: the path bends so much that walking straight would take them off it (turn), it splits or meets another (junction), it ends (path_end), they are drifting off it, they are on stairs you already told them about and a landing or the last step is coming${goal ? ', or their goal is in view or clearly signposted (goal)' : ''}.
  Every guide tells them something to do. If you only have a description, it is not a guide.
- "notice": neither, but one of these is newly in view: ${MODE_NOTICES[mode]}.
- "none": everything else. This is the usual answer, also when the path simply goes on straight.
Judge danger by the strip of ground they will walk on, about one metre wide, straight up from the bottom centre of the image. Poles, traffic and furniture outside it are not danger, nor is anything far away. A gentle curve is "none". If they are close up to a desk, screen or object and not walking, use "none". A real danger is never "none".

kind: the closest match. "none" when level is "none".
Stairs: mistaking down for up can cause a serious fall, so decide from the picture, not from habit.
- stairs_down: you look over the edges of the steps and see mostly their tops or just edge lines; the floor beyond, people or handrails get lower as they get further away; the steps start at the bottom of the image and drop out of view.
- stairs_up: you see the upright front faces of the steps stacked above each other, rising towards the top of the image; handrails rise as they get further away.
- stairs_unclear: anything else.
distance: "near" if about two steps away or less, otherwise "far".
say:
- danger: at most 4 words, the thing first, with a side if not straight ahead. Start with "Stop." when near and serious, and always for stairs: "Stop. Stairs down.", "Stop. Stairs up." or "Stop. Stairs, direction unclear." Other examples: "Step up." "Pole, left." "Low branch." "Car, right."
- guide: one instruction, at most 9 words, that includes the action. Examples: "Path bends right. Turn slightly right." "Junction. You can go left or right." "Drifting left. Move a little right." "Landing in about three steps."
${
  goal
    ? '  At a junction, say which way leads to their goal only if you can see it or a sign for it; otherwise name the ways open to them. Example: "Exit sign points left. Turn left here."'
    : '  You do not know where they want to go, so at a junction name the ways open to them and never choose for them.'
}
- notice: at most 7 words. Example: "Door ahead, slightly right."
- none: empty string.
view: "dark", "blocked" (covered lens or nothing but a surface filling the frame), "blurry" (too blurred to judge), otherwise "ok".
advice: for danger only, otherwise an empty string. What to do now, at most 12 words, adding to "say" without repeating it:
- Stairs: which side the handrail is on if you see one (never say there is none), and to find the first step with foot or cane. Example: "Handrail on your right. Feel for the first step."
- An obstacle: which side to pass it, only if you can see open, level ground there. Example: "Step left, then carry on."
- A road, vehicle, platform edge or drop: stay or step back. Example: "Step back, away from the edge." Never tell them to cross a road or that it is time to go.
- If you cannot see a way around: "Wait. Check ahead with your cane."
Only use what is visible. Never invent a handrail, step count, opening or sign. Never say that the way is clear or safe.`;

const readString = (json: string, field: string): string | undefined => {
  const match = json.match(new RegExp(`"${field}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
  return match ? (JSON.parse(match[1]) as string) : undefined;
};

/** Reads the urgent fields from a partly received reply. Undefined until all have arrived. */
export const readPartial = (json: string): GuardReading | undefined => {
  const level = readString(json, 'level');
  const kind = readString(json, 'kind');
  const distance = readString(json, 'distance');
  const say = readString(json, 'say');
  if (!level || !kind || !distance || say === undefined) return undefined;
  return { level, kind, distance, say } as GuardReading;
};

/**
 * Backup models are good at spotting stairs but not at telling down from up, and that mistake
 * can cause a fall. Only the main model's word is taken for it.
 */
export const withoutDirection = <T extends GuardReading>(reading: T): T => {
  if (reading.level !== 'danger' || !reading.kind.startsWith('stairs')) return reading;
  const vague = { ...reading, kind: 'stairs_unclear', say: 'Stop. Stairs.' };
  if ('advice' in vague) vague.advice = 'Check with your cane whether they go up or down.';
  return vague;
};

export interface GuardCheck {
  result: GuardResult;
  /** Time until the warning itself had arrived */
  readingMs: number;
  model: string;
  cost?: number;
}

/** Check one frame. onReading fires as soon as the warning is readable, before the reply ends. */
export const checkFrame = async (
  base64Image: string,
  context: GuardContext,
  onReading?: (reading: GuardReading) => void,
  model = env.OPENROUTER_GUARD_MODEL
): Promise<GuardCheck> => {
  const imageUrl = toDataUrl(base64Image, 'image/jpeg');
  if (!imageUrl) throw new Error('No image was provided');

  const startedAt = Date.now();
  let readingMs = 0;
  const vet = <T extends GuardReading>(reading: T, answeredBy: string): T =>
    answeredBy.startsWith(model) ? reading : withoutDirection(reading);
  const reply = await streamCompletion(
    {
      prompt: getGuardPrompt(context),
      imageUrl,
      model,
      schemaName: 'walk_guard',
      schema: GUARD_SCHEMA,
      maxTokens: 250,
      timeoutMs: CHECK_TIMEOUT_MS,
      preferFast: true,
      backupModels: [env.OPENROUTER_GUARD_BACKUP_MODEL],
    },
    (text, answeredBy) => {
      if (readingMs) return;
      const reading = readPartial(text);
      if (!reading) return;
      readingMs = Date.now() - startedAt;
      onReading?.(vet(reading, answeredBy));
    }
  );
  const result = vet(JSON.parse(reply.content) as GuardResult, reply.model);
  logger.debug(`Walk Guard [${reply.model}] ${result.level} "${result.say}" in ${readingMs}ms`);
  return { result, readingMs, model: reply.model, cost: reply.cost };
};

/** For setups without OpenRouter: slower, but the same kind of answer */
const checkWithProvider = async (
  base64Image: string,
  mode: AssistiveMode,
  onReading: (reading: GuardReading) => void
): Promise<GuardResult> => {
  const analysis = await aiVisionService.analyzeAssistiveImage(base64Image, 'image/jpeg', 'hazard');
  const isDanger = analysis.hazardLevel === 'high' || analysis.hazardLevel === 'medium';
  const result: GuardResult = {
    level: isDanger ? 'danger' : 'none',
    kind: isDanger ? 'obstacle' : 'none',
    distance: analysis.hazardLevel === 'high' ? 'near' : 'far',
    say: isDanger ? analysis.hazardDetails || analysis.spokenSummary : '',
    view: 'ok',
    advice: '',
  };
  onReading(result);
  return result;
};

interface SeenDanger {
  lastSeenAt: number;
  lastSaidAt: number;
  distance: 'near' | 'far';
  repeatAfter: number;
}

export interface GuardHandlers {
  onDanger: (reading: GuardReading) => void;
  onNotice: (reading: GuardReading) => void;
  /** An instruction: how to handle the danger just announced, or how to stay on course */
  onGuide: (say: string, isForDanger: boolean) => void;
  /** Every completed check. The phone treats a gap in these as lost guidance. */
  onChecked: (view: GuardView) => void;
}

/** Decides what is worth saying for one user during one Live session */
export class WalkGuard {
  private inFlight = 0;
  private lastStartedAt = 0;
  private sequence = 0;
  private newestReading = 0;
  private dangers = new Map<string, SeenDanger>();
  private lastWarning: { at: number; distance: 'near' | 'far' } | null = null;
  private lastGuide = { kind: '', say: '', at: 0 };
  private said: { say: string; at: number }[] = [];
  private goal?: string;
  private lastNotice?: string;
  private lastNoticeAt = 0;
  private stopped = false;

  constructor(
    private readonly handlers: GuardHandlers,
    private readonly check = checkFrame
  ) {}

  /** Where to steer the user. Undefined when they are just walking */
  public setGoal(goal?: string): void {
    this.goal = goal;
    this.lastGuide = { kind: '', say: '', at: 0 };
  }

  public stop(): void {
    this.stopped = true;
  }

  /** Frames that arrive while enough checks are running are dropped, never queued */
  public async handleFrame(base64Image: string, mode: AssistiveMode): Promise<void> {
    const startedAt = Date.now();
    if (
      this.stopped ||
      this.inFlight >= MAX_CHECKS_IN_FLIGHT ||
      startedAt - this.lastStartedAt < env.LIVE_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.lastStartedAt = startedAt;
    this.inFlight += 1;
    const sequence = ++this.sequence;
    let warned = false;
    const onReading = (reading: GuardReading): void => {
      // An older check that finishes late must not overrule a newer one
      if (this.stopped || sequence < this.newestReading) return;
      this.newestReading = sequence;
      if (Date.now() - startedAt <= MAX_READING_AGE_MS) {
        warned = this.decide(reading, mode);
      }
    };

    try {
      const result = env.OPENROUTER_API_KEY
        ? (await this.check(base64Image, this.getContext(mode), onReading)).result
        : await checkWithProvider(base64Image, mode, onReading);
      if (this.stopped) return;
      if (warned && result.advice.trim()) {
        this.remember(result.advice);
        this.handlers.onGuide(result.advice, true);
      }
      // A provider that is always too slow is not guidance, so it does not count as a check
      if (!env.OPENROUTER_API_KEY || Date.now() - startedAt <= MAX_READING_AGE_MS + 500) {
        this.handlers.onChecked(result.view);
      }
    } catch (err: any) {
      if (!this.stopped) logger.warn(`Walk Guard check failed: ${err?.message || err}`);
    } finally {
      this.inFlight -= 1;
    }
  }

  private getContext(mode: AssistiveMode): GuardContext {
    const now = Date.now();
    this.said = this.said.filter(({ at }) => now - at < REMEMBER_SAID_MS);
    return {
      mode,
      goal: this.goal,
      recent: this.said
        .slice(-5)
        .map(({ say, at }) => ({ say, secondsAgo: Math.round((now - at) / 1000) })),
    };
  }

  private remember(say: string): void {
    this.said.push({ say, at: Date.now() });
  }

  /** Returns true when a danger warning went out, so its advice should follow */
  private decide(reading: GuardReading, mode: AssistiveMode): boolean {
    if (!reading.say.trim()) return false;
    if (reading.level === 'danger') return this.decideDanger(reading);
    if (reading.level === 'guide') this.decideGuide(reading);
    else if (reading.level === 'notice' && mode !== 'hazard') this.decideNotice(reading);
    return false;
  }

  private decideGuide(reading: GuardReading): void {
    const now = Date.now();
    const age = now - this.lastGuide.at;
    const isRepeat = reading.kind === this.lastGuide.kind || reading.say === this.lastGuide.say;
    if (age < (isRepeat ? GUIDE_REPEAT_MS : GUIDE_GAP_MS)) return;
    this.lastGuide = { kind: reading.kind, say: reading.say, at: now };
    this.remember(reading.say);
    this.handlers.onGuide(reading.say, false);
  }

  private decideDanger(reading: GuardReading): boolean {
    const now = Date.now();
    const seen = this.dangers.get(reading.kind);
    const isKnown = seen !== undefined && now - seen.lastSeenAt < DANGER_FORGET_MS;
    const gotCloser = isKnown && seen.distance === 'far' && reading.distance === 'near';

    if (isKnown && !gotCloser && now - seen.lastSaidAt < seen.repeatAfter) {
      seen.lastSeenAt = now;
      return false;
    }
    // Often the same thing under another name. If it is still there, the next check says it
    const isWarning = this.lastWarning && now - this.lastWarning.at < WARNING_SPOKEN_MS;
    const isMoreUrgent =
      gotCloser ||
      reading.kind === 'vehicle' ||
      (reading.distance === 'near' && this.lastWarning?.distance === 'far');
    if (isWarning && !isMoreUrgent) return false;

    this.lastWarning = { at: now, distance: reading.distance };
    this.dangers.set(reading.kind, {
      lastSeenAt: now,
      lastSaidAt: now,
      distance: reading.distance,
      repeatAfter: isKnown && !gotCloser ? seen.repeatAfter * 2 : DANGER_REPEAT_MS,
    });
    this.remember(reading.say);
    this.handlers.onDanger(reading);
    return true;
  }

  private decideNotice(reading: GuardReading): void {
    const now = Date.now();
    if (now - this.lastNoticeAt < NOTICE_GAP_MS || reading.say === this.lastNotice) return;
    this.lastNoticeAt = now;
    this.lastNotice = reading.say;
    this.remember(reading.say);
    this.handlers.onNotice(reading);
  }
}
