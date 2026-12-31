# Lumina Eye - Backend Server

Production-ready Node.js + Express API & WebSocket server built with TypeScript, Mongoose, Helmet, Morgan, Pino, `@google/genai`, `expo-server-sdk`, and `ws`.

## 🚀 Features

- **TypeScript**: Strict type checking with modern ES2022 setup.
- **Express 4.x & WebSockets (`ws`)**: HTTP REST API + Real-time bidirectional WebSocket support.
- **Mongoose 8.x**: MongoDB object modeling with reconnect handling & graceful shutdown.
- **Google GenAI (`@google/genai`)**: Next-gen Gemini 2.5/Flash AI integrations for multimodal analysis and text generation.
- **Expo Server SDK (`expo-server-sdk`)**: Push notification management with batching and validation for the Lumina Eye mobile app.
- **Pino & Pino-HTTP (`pino`, `pino-http`)**: High-throughput structured logging with colorized development pretty printing (`pino-pretty`).
- **Morgan**: HTTP request logging for development and production.
- **Helmet**: Secures Express apps by setting various HTTP headers.
- **CORS**: Configurable Cross-Origin Resource Sharing.
- **Zod**: Type-safe environment variable parsing & validation.
- **Express Rate Limit**: Protects against brute-force and DDoS attacks.
- **Compression**: Response compression using gzip/deflate.
- **Standardized API Responses**: Consistent JSON response formatting & centralized error handling.
- **Live Reload**: Rapid development with `tsx watch`.

---

## 📁 Project Structure

```
server/
├── .env.example            # Environment variable template
├── .env                    # Local environment variables
├── .gitignore              # Git ignore rules
├── package.json            # Scripts & dependencies
├── tsconfig.json           # TypeScript configuration
├── README.md               # Server documentation
└── src/
    ├── config/
    │   ├── db.ts           # Mongoose MongoDB connection & event handlers
    │   └── env.ts          # Zod-validated environment config
    ├── middlewares/
    │   ├── error.middleware.ts   # 404 handler & global exception handler
    │   ├── logger.middleware.ts  # Morgan & Pino-HTTP logging middlewares
    │   └── rateLimiter.ts        # Express rate limiting middleware
    ├── routes/
    │   ├── index.ts        # Master router mounted at /api/v1
    │   └── health.route.ts # Healthcheck endpoint with DB status & metrics
    ├── services/
    │   ├── openrouter.service.ts       # OpenRouter vision client (Describe, Ask, Live)
    │   ├── gemini.service.ts           # Google GenAI (Gemini) client & helpers
    │   ├── pushNotification.service.ts # Expo Push Notification service
    │   └── websocket.service.ts        # WebSocket (ws) server & client manager
    ├── utils/
    │   ├── apiResponse.ts  # Standardized response & error utilities
    │   └── logger.ts       # Structured Pino logger utility
    ├── app.ts              # Express application configuration
    └── index.ts            # Entry point, HTTP/WS servers, and graceful shutdown
```

---

## 🛠️ Getting Started

### 1. Install Dependencies

```bash
cd server
npm install
```

### 2. Environment Configuration

Copy `.env.example` to `.env` and customize as needed:

```bash
cp .env.example .env
```

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | HTTP Server Port | `5000` |
| `NODE_ENV` | Environment mode (`development`, `test`, `production`) | `development` |
| `LOG_LEVEL` | Pino log level (`debug`, `info`, `warn`, `error`) | `info` |
| `MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017/lumina_eye` |
| `CORS_ORIGIN` | Allowed CORS origins (comma-separated or `*`) | `*` |
| `JWT_SECRET` | Secret key for JWT signing | `...` |
| `JWT_EXPIRES_IN` | Default token expiration | `7d` |
| `AI_PROVIDER` | `openrouter`, `ollama`, `gemini`, `openai-compatible` or `mock` | `openrouter` |
| `OPENROUTER_API_KEY` | OpenRouter API key | required for `openrouter` |
| `OPENROUTER_MODEL` | Vision model for Describe and Ask | `anthropic/claude-haiku-5.5` |
| `OPENROUTER_FALLBACK_MODEL` | Used when the main model is unavailable | `openai/gpt-6-luna` |
| `OPENROUTER_LIVE_MODEL` | Live answers when Gemini Live is unavailable | `openai/gpt-6-luna` |
| `OPENROUTER_GUARD_MODEL` | Live danger checks and walking guidance | `google/gemini-3.1-flash-lite` |
| `OPENROUTER_GUARD_BACKUP_MODEL` | Backup for danger checks. It never announces stairs as up or down | `openai/gpt-6-luna` |
| `LIVE_MIN_INTERVAL_MS` | Minimum gap between Live danger checks | `700` |
| `GEMINI_API_KEY` | Google GenAI API key, for Live conversation and `AI_PROVIDER=gemini`. Needs billing enabled | `optional` |
| `GEMINI_LIVE_MODEL` | Voice model for Live conversation | `gemini-4-live` |
| `GEMINI_LIVE_FALLBACK_MODEL` | Tried when the main Live model is unavailable | `gemini-3.8-live` |
| `EXPO_ACCESS_TOKEN`| Expo Push Notification access token | `optional` |

### 3. Run Development Server

```bash
npm run dev
```

### 4. Build and Run Production

```bash
npm run build
npm start
```

---

## 📡 API & WebSocket Endpoints

- **Root**: `GET http://localhost:5000/`
- **Health Check**: `GET http://localhost:5000/api/v1/health`
- **WebSocket Gateway**: `ws://localhost:5000/ws`
