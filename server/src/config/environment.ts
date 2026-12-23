import dotenv from "dotenv";
import path from "path";
import { AI_ACTIONS_PER_DAY, AI_LEADER_INTERVAL_H, AI_OTHER_INTERVAL_H } from "./gameBalance";

// Load environment variables
dotenv.config();

interface EnvironmentConfig {
  NODE_ENV: string;
  PORT: number;
  HOST: string;

  // Database
  DATABASE_URL: string;

  // Security
  JWT_SECRET: string;
  JWT_EXPIRES_IN: string;
  BCRYPT_ROUNDS: number;

  // Redis (for sessions and caching)
  REDIS_URL?: string;

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: number;
  RATE_LIMIT_MAX_REQUESTS: number;
  /** Live sockets one client IP may hold (players behind one NAT share it). */
  SOCKET_MAX_PER_IP: number;

  // Game settings
  MAX_CONCURRENT_PLAYERS: number;
  SESSION_TIMEOUT_MINUTES: number;

  // Multiplayer settings
  AUTO_SAVE_INTERVAL_SECONDS: number;

  // Security settings
  SCRIPT_EXECUTION_TIMEOUT_MS: number;
  SCRIPT_MEMORY_LIMIT_MB: number;

  // File upload limits
  MAX_FILE_SIZE_MB: number;
  MAX_FILES_PER_USER: number;

  // Logging
  LOG_LEVEL: string;
  LOG_FILE_PATH: string;

  // AI persona scheduler (defaults live in gameBalance)
  AI_INTERVAL_HOURS: number;
  AI_FACTION_LEADER_INTERVAL_HOURS: number;
  AI_MAX_ACTIONS_PER_DAY: number;
}

const getEnvVar = (key: string, defaultValue?: string): string => {
  const value = process.env[key];
  if (!value && !defaultValue) {
    throw new Error(`Environment variable ${key} is required`);
  }
  return value || defaultValue!;
};

const getEnvNumber = (key: string, defaultValue?: number): number => {
  const value = process.env[key];
  if (!value && defaultValue === undefined) {
    throw new Error(`Environment variable ${key} is required`);
  }
  if (!value) return defaultValue!;

  // parseInt returns NaN on garbage, and every `<` / `>` comparison against NaN
  // is false — so a typo'd value silently defeated every range check in
  // validateConfig(). Concretely: MAX_FILE_SIZE_MB=NaN produced a body limit of
  // "NaNmb", which bytes() parses as null, which disables request size
  // enforcement entirely (GHSA-v422-hmwv-36x6). Fail loudly at boot instead.
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(
      `Environment variable ${key} must be a finite number, got "${value}"`,
    );
  }
  return Math.trunc(parsed);
};

export const config: EnvironmentConfig = {
  NODE_ENV: getEnvVar("NODE_ENV", "development"),
  PORT: getEnvNumber("PORT", 3001),
  HOST: getEnvVar("HOST", "0.0.0.0"),

  // Database
  DATABASE_URL: getEnvVar("DATABASE_URL"),

  // Security
  JWT_SECRET: getEnvVar("JWT_SECRET"),
  JWT_EXPIRES_IN: getEnvVar("JWT_EXPIRES_IN", "24h"),
  BCRYPT_ROUNDS: getEnvNumber("BCRYPT_ROUNDS", 12),

  // Redis
  ...(process.env.REDIS_URL ? { REDIS_URL: process.env.REDIS_URL } : {}),

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: getEnvNumber("RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000), // 15 minutes
  RATE_LIMIT_MAX_REQUESTS: getEnvNumber("RATE_LIMIT_MAX_REQUESTS", 100),
  // MD7: was a hard-coded 12 in sockets/handlers.ts. One NAT (a school, an
  // office, a LAN party) is one IP, so this is a capacity limit as well as a
  // flood bound — and a load test from one host needs it raised.
  SOCKET_MAX_PER_IP: getEnvNumber("SOCKET_MAX_PER_IP", 12),

  // Game settings
  MAX_CONCURRENT_PLAYERS: getEnvNumber("MAX_CONCURRENT_PLAYERS", 100),
  SESSION_TIMEOUT_MINUTES: getEnvNumber("SESSION_TIMEOUT_MINUTES", 60),

  // Multiplayer settings
  AUTO_SAVE_INTERVAL_SECONDS: getEnvNumber("AUTO_SAVE_INTERVAL_SECONDS", 60),

  // Security settings
  SCRIPT_EXECUTION_TIMEOUT_MS: getEnvNumber(
    "SCRIPT_EXECUTION_TIMEOUT_MS",
    5000,
  ),
  SCRIPT_MEMORY_LIMIT_MB: getEnvNumber("SCRIPT_MEMORY_LIMIT_MB", 10),

  // File upload limits
  MAX_FILE_SIZE_MB: getEnvNumber("MAX_FILE_SIZE_MB", 1),
  MAX_FILES_PER_USER: getEnvNumber("MAX_FILES_PER_USER", 1000),

  // Logging
  LOG_LEVEL: getEnvVar("LOG_LEVEL", "info"),
  LOG_FILE_PATH: getEnvVar(
    "LOG_FILE_PATH",
    path.join(process.cwd(), "logs", "app.log"),
  ),

  // AI persona scheduler. aiSchedulerService used to read these with raw
  // parseInt, bypassing getEnvNumber — so a typo gave NaN, and
  // setInterval(fn, NaN) fires about every millisecond: a malformed env var
  // became a tight loop of AI calls. The same NaN class this file already
  // fixed once for MAX_FILE_SIZE_MB.
  AI_INTERVAL_HOURS: getEnvNumber("AI_INTERVAL_HOURS", AI_OTHER_INTERVAL_H),
  AI_FACTION_LEADER_INTERVAL_HOURS: getEnvNumber(
    "AI_FACTION_LEADER_INTERVAL_HOURS",
    AI_LEADER_INTERVAL_H,
  ),
  AI_MAX_ACTIONS_PER_DAY: getEnvNumber("AI_MAX_ACTIONS_PER_DAY", AI_ACTIONS_PER_DAY),
};

export const isDevelopment = config.NODE_ENV === "development";
export const isProduction = config.NODE_ENV === "production";
export const isTest = config.NODE_ENV === "test";

/** Single source of truth for allowed CORS origins */
const ORIGIN_REGEX = /^https?:\/\/[a-zA-Z0-9._-]+(:\d+)?$/;
export const CORS_ORIGINS: string[] = (() => {
  const defaults = ["http://localhost:8080", "http://localhost:8081", "http://localhost:5173"];
  if (!process.env.CORS_ORIGIN) return defaults;
  const origins = process.env.CORS_ORIGIN.split(",").map(s => s.trim()).filter(Boolean);
  // Validate all origins are proper URLs (reject wildcards, attacker domains with paths, etc.)
  for (const origin of origins) {
    if (!ORIGIN_REGEX.test(origin)) {
      throw new Error(`Invalid CORS origin: "${origin}" — must be http(s)://hostname(:port) with no path`);
    }
  }
  return origins.length > 0 ? origins : defaults;
})();

// Validation
export const validateConfig = (): void => {
  const required = ["DATABASE_URL", "JWT_SECRET"];

  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Environment variable ${key} is required`);
    }
  }

  // Validate database URL format
  if (!config.DATABASE_URL.startsWith("postgresql://")) {
    throw new Error(
      "DATABASE_URL must be a valid PostgreSQL connection string",
    );
  }

  // ── S8: NODE_ENV must be explicit and recognised ────────────────────
  //
  // It defaults to "development", and that default is load-bearing in the
  // wrong direction: `isDevelopment` gates the /admin panel being served as
  // static files, and the cookie config falls back to `sameSite: "none"`. So
  // deploying with NODE_ENV simply unset — the easiest possible mistake —
  // publishes the admin panel and ships cross-site cookies, silently.
  //
  // A typo is the same hazard with a friendlier face: "prod", "Production"
  // and "staging" all fail `=== "production"`, so they are development too.
  // Only the three known values are accepted, and anything else is fatal at
  // boot rather than quietly permissive.
  const KNOWN_ENVS = ["development", "production", "test"];
  if (!KNOWN_ENVS.includes(config.NODE_ENV)) {
    throw new Error(
      `NODE_ENV must be one of ${KNOWN_ENVS.join(" | ")}, got "${config.NODE_ENV}". ` +
        "It is not cosmetic: an unrecognised value is treated as development, " +
        "which serves the /admin panel and uses sameSite=none cookies.",
    );
  }
  if (!process.env.NODE_ENV) {
    // Not fatal — a bare `npm run dev` is a legitimate way to start. But it
    // must be loud, because the default is the permissive one.
    // console, not the logger: this module is imported by the logger's own
    // config, so it runs before a logger exists.
    console.warn(
      "[config] NODE_ENV is not set — defaulting to development. The /admin panel " +
        "WILL be served and cookies use sameSite=none. Set NODE_ENV=production to deploy.",
    );
  }

  // Validate JWT secret length
  if (config.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be at least 32 characters long");
  }

  // Validate numeric ranges
  if (config.PORT < 1000 || config.PORT > 65535) {
    throw new Error("PORT must be between 1000 and 65535");
  }

  if (config.BCRYPT_ROUNDS < 8 || config.BCRYPT_ROUNDS > 15) {
    throw new Error("BCRYPT_ROUNDS must be between 8 and 15");
  }

  if (config.MAX_CONCURRENT_PLAYERS < 1) {
    throw new Error("MAX_CONCURRENT_PLAYERS must be at least 1");
  }

  // Finite is not enough: getEnvNumber truncates, so "0.5" hours becomes 0,
  // and a 0ms interval is the same tight loop as NaN by a different door.
  for (const key of ["AI_INTERVAL_HOURS", "AI_FACTION_LEADER_INTERVAL_HOURS"] as const) {
    if (config[key] < 1) {
      throw new Error(`${key} must be a whole number of hours >= 1, got ${config[key]}`);
    }
  }
  // 0 is legitimate: it disables unprompted persona actions.
  if (config.AI_MAX_ACTIONS_PER_DAY < 0) {
    throw new Error("AI_MAX_ACTIONS_PER_DAY must be >= 0");
  }
};

export default config;
