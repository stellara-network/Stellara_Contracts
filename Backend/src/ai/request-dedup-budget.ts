import crypto from 'crypto';

export interface AiBudgetConfig {
  maxTokensPerWindow: number;
  windowMs: number;
  cacheTtlMs: number;
}

interface CachedResponse<T> {
  value: T;
  expiresAt: number;
}

/**
 * Deduplicates identical in-flight and cached AI requests and enforces
 * per-window token budget ceilings so runaway model usage is blocked.
 */
export class AiRequestDedupAndBudgetGuard<T = unknown> {
  private readonly cache = new Map<string, CachedResponse<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private tokensUsed = 0;
  private windowStartedAt = Date.now();

  constructor(private readonly config: AiBudgetConfig) {}

  static computeKey(model: string, prompt: string, params?: Record<string, unknown>): string {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify({ model, prompt, params: params ?? null }))
      .digest('hex');
  }

  private rollWindow(now: number): void {
    if (now - this.windowStartedAt >= this.config.windowMs) {
      this.tokensUsed = 0;
      this.windowStartedAt = now;
    }
  }

  invalidate(key: string): void {
    this.cache.delete(key);
  }

  async execute(
    key: string,
    estimatedTokens: number,
    runner: () => Promise<T>,
    now: number = Date.now(),
  ): Promise<{ value: T; cached: boolean }> {
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      return { value: cached.value, cached: true };
    }
    if (cached && cached.expiresAt <= now) {
      this.cache.delete(key);
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      return { value: await existingFlight, cached: true };
    }

    this.rollWindow(now);
    if (this.tokensUsed + estimatedTokens > this.config.maxTokensPerWindow) {
      throw new Error('AI_TOKEN_BUDGET_EXCEEDED');
    }

    this.tokensUsed += estimatedTokens;
    const promise = runner()
      .then((value) => {
        this.cache.set(key, { value, expiresAt: now + this.config.cacheTtlMs });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return { value: await promise, cached: false };
  }
}
