import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Load environment variables from .env file
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.string().transform(Number).pipe(z.number().positive().max(65535)).default('5000'),
  MONGODB_URI: z.string().default('mongodb://localhost:27017/lumina_eye'),
  CORS_ORIGIN: z.string().default('*'),
  JWT_SECRET: z.string().min(8).default('lumina_eye_jwt_secret_development_key_12345'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_LIVE_MODEL: z.string().default('gemini-4-live'),
  GEMINI_LIVE_FALLBACK_MODEL: z.string().default('gemini-3.8-live'),
  AI_PROVIDER: z
    .enum(['openrouter', 'ollama', 'gemini', 'openai-compatible', 'mock'])
    .default('openrouter'),
  OPENROUTER_API_KEY: z.string().trim().optional(),
  OPENROUTER_MODEL: z.string().default('anthropic/claude-haiku-5.5'),
  OPENROUTER_FALLBACK_MODEL: z.string().default('openai/gpt-6-luna'),
  OPENROUTER_LIVE_MODEL: z.string().default('openai/gpt-6-luna'),
  // Danger checks. Claude Haiku mistook stairs down for up in tests, so do not use it here
  OPENROUTER_GUARD_MODEL: z.string().default('google/gemini-3.1-flash-lite'),
  OPENROUTER_GUARD_BACKUP_MODEL: z.string().default('openai/gpt-6-luna'),
  // Minimum gap between Walk Guard checks; lower is more responsive but costs more
  LIVE_MIN_INTERVAL_MS: z.coerce.number().int().min(500).default(700),
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('moondream'),
  OPENAI_COMPATIBLE_BASE_URL: z.string().optional(),
  OPENAI_COMPATIBLE_API_KEY: z.string().optional(),
  OPENAI_COMPATIBLE_MODEL: z.string().default('moondream'),
  EXPO_ACCESS_TOKEN: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
}).superRefine((value, ctx) => {
  if (value.AI_PROVIDER === 'openrouter' && !value.OPENROUTER_API_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['OPENROUTER_API_KEY'],
      message: 'OPENROUTER_API_KEY is required when AI_PROVIDER=openrouter',
    });
  }
});

const parseEnv = () => {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('❌ Invalid environment variables:', JSON.stringify(parsed.error.format(), null, 2));
    process.exit(1);
  }

  return parsed.data;
};

export const env = parseEnv();
export type Env = z.infer<typeof envSchema>;
