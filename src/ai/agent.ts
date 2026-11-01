import { metrics } from '../metrics.js';
import type { ActivityFn } from '../worker.js';
import type { WorkflowContext } from '../workflow.js';
import type { LlmProvider, LlmRequest, LlmResponse } from './provider.js';

/**
 * The request is stored as the activity input and the response as its result,
 * so history is the audit trail and replay never calls the model again.
 */
export function llmActivity(provider: LlmProvider): ActivityFn {
  return async (request: LlmRequest, ctx) => {
    const res = await provider.complete(request, ctx.signal);
    metrics.llmTokens.inc({ direction: 'input' }, res.inputTokens);
    metrics.llmTokens.inc({ direction: 'output' }, res.outputTokens);
    return res;
  };
}

export interface Budget {
  maxTokens: number;
  maxCostUsd: number;
  /** Prices are configuration. Set them to your provider's current rates. */
  usdPerMillionInput: number;
  usdPerMillionOutput: number;
}

export class BudgetExceededError extends Error {
  override name = 'BudgetExceededError';
}

/**
 * Wraps LLM calls with a per-workflow limit. A call is refused once the limit
 * is reached, so the last allowed call can overshoot by its own input size.
 * Failed attempts report no usage and are not counted.
 */
export function budgetedLlm(ctx: WorkflowContext, budget: Budget) {
  const used = { tokens: 0, costUsd: 0, calls: 0 };
  ctx.setQuery('usage', () => ({ ...used }));

  const call = async (request: LlmRequest): Promise<LlmResponse> => {
    const left = budget.maxTokens - used.tokens;
    if (left <= 0 || used.costUsd >= budget.maxCostUsd) {
      throw new BudgetExceededError(
        `budget exceeded after ${used.calls} calls: ${used.tokens} tokens, $${used.costUsd.toFixed(4)}`,
      );
    }
    const res = await ctx.activity<LlmResponse>(
      'llm',
      { ...request, maxTokens: Math.min(request.maxTokens, left) },
      { timeoutMs: 120_000 },
    );
    used.calls += 1;
    used.tokens += res.inputTokens + res.outputTokens;
    used.costUsd +=
      (res.inputTokens * budget.usdPerMillionInput +
        res.outputTokens * budget.usdPerMillionOutput) /
      1_000_000;
    return res;
  };
  return { call, used };
}
