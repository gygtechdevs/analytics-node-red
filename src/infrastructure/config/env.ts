import { hostname } from 'node:os';
import type { BudgetConfig } from '../../application/use-cases/BudgetUseCase';
import type { FreeTierConfig } from '../../application/use-cases/FreeTierUseCase';

export interface Env {
  port: number;
  redisUrl: string;
  /** Shared secret for /internal/* endpoints (X-Internal-Secret). */
  internalSecret: string;
  /** HS256 secret used to verify access tokens (same AUTH_JWT_SECRET as intents/gateway). */
  jwtSecret: string;
  /** Id the ingest group is created at (prod: the stream id at T0; default replays everything). */
  groupStartId: string;
  pgSsl: boolean;
  consumerName: string;
  /** Meta's monthly free service-message tier per business number. */
  freeTier: FreeTierConfig;
  /** Monthly cost budget (USD); off when COSTS_MONTHLY_BUDGET_USD is unset. */
  budget: BudgetConfig;
}

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

/** Unset or blank = `fallback`; anything else must satisfy `valid`, so a typo fails at startup. */
function numeric(source: NodeJS.ProcessEnv, name: string, fallback: number, valid: (n: number) => boolean): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !valid(value)) throw new Error(`Invalid ${name}: ${raw}`);
  return value;
}

const percent = (n: number): boolean => n > 0 && n <= 100;

function timeZone(source: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = source[name]?.trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
  } catch {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return value;
}

/**
 * Postgres is configured through the standard PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD
 * variables, which `pg` reads by itself; only PG_SSL is ours.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const port = Number(source.PORT ?? 4004);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Invalid PORT: ${source.PORT}`);
  return {
    port,
    redisUrl: required(source, 'REDIS_URL'),
    internalSecret: required(source, 'INTERNAL_SECRET'),
    jwtSecret: required(source, 'AUTH_JWT_SECRET'),
    groupStartId: source.ANALYTICS_GROUP_START_ID?.trim() || '0',
    pgSsl: source.PG_SSL === 'true',
    consumerName: `analytics-${hostname()}-${process.pid}`,
    freeTier: {
      limit: numeric(source, 'META_FREE_SERVICE_LIMIT', 1000, (n) => Number.isInteger(n) && n > 0),
      warningPercent: numeric(source, 'META_FREE_SERVICE_WARNING_PERCENT', 80, percent),
      timeZone: timeZone(source, 'META_BILLING_TIMEZONE', 'America/Argentina/Buenos_Aires'),
    },
    budget: {
      budgetUsd: source.COSTS_MONTHLY_BUDGET_USD?.trim()
        ? numeric(source, 'COSTS_MONTHLY_BUDGET_USD', 0, (n) => n > 0)
        : null,
      warningPercent: numeric(source, 'COSTS_BUDGET_WARNING_PERCENT', 80, percent),
    },
  };
}
