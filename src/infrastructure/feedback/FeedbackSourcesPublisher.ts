import type { MedioRepository } from '../../domain/repositories/MedioRepository';
import { logError } from '../../shared/logger';

/** Read by the gateway to decide which sources collect feedback. */
export const FEEDBACK_SOURCES_KEY = 'analytics:feedback:sources';
/** If this service stops publishing, the key expires and the gateway stops asking (fail closed). */
export const FEEDBACK_SOURCES_TTL_SECONDS = 600;
const REFRESH_MS = 30_000;

interface RedisSetter {
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
}

/**
 * Projects the per-medio feedback opt-in into Redis, which the gateway already shares. Published on
 * startup, after every medio change and periodically, so it heals after a Redis flush.
 */
export class FeedbackSourcesPublisher {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly medios: Pick<MedioRepository, 'list'>,
    private readonly redis: RedisSetter
  ) {}

  /** Never throws: a failed refresh is retried by the next one. */
  async publish(): Promise<void> {
    try {
      const sources: Record<string, string[]> = { whatsapp: [], web: [] };
      for (const medio of await this.medios.list()) {
        if (medio.feedbackEnabled) (sources[medio.channel] ??= []).push(medio.sourceKey);
      }
      await this.redis.set(FEEDBACK_SOURCES_KEY, JSON.stringify(sources), 'EX', FEEDBACK_SOURCES_TTL_SECONDS);
    } catch (error) {
      logError('feedback.sources_publish_failed', error);
    }
  }

  start(): void {
    if (this.timer) return;
    void this.publish();
    this.timer = setInterval(() => void this.publish(), REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
