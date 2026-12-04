import { z } from 'zod';
import type { IFlowRun, IFlowStep } from '../database/database.js';

export const PricesSchema = z.object({
  currency: z.literal('USD'),
  rates: z.record(z.string(), z.record(z.string(), z.object({ inputPerMillion: z.number().finite().nonnegative(), outputPerMillion: z.number().finite().nonnegative() }).strict()))
}).strict();
export type FlowPrices = z.infer<typeof PricesSchema>;

export function flowReport(run: IFlowRun, steps: IFlowStep[], prices?: FlowPrices) {
  const llm = steps.filter((step) => ['codex', 'claude', 'gemini'].includes(step.agent));
  const completeSteps = llm.filter((step) => step.inputTokens !== null && step.outputTokens !== null).length;
  let pricedSteps = 0;
  let knownEstimatedCostUsd = 0;
  const detailed = steps.map((step) => {
    const rate = prices?.rates[step.agent]?.[step.model];
    const isLlm = llm.includes(step);
    const cost = isLlm && rate && step.inputTokens !== null && step.outputTokens !== null
      ? (step.inputTokens * rate.inputPerMillion + step.outputTokens * rate.outputPerMillion) / 1_000_000 : null;
    if (cost !== null) { pricedSteps++; knownEstimatedCostUsd += cost; }
    return { ...step, telemetryJson: undefined, telemetry: step.telemetryJson == null ? null : JSON.parse(step.telemetryJson), isLlm, estimatedCostUsd: cost };
  });
  const cached = detailed.filter(step => step.isLlm && Number.isSafeInteger(step.telemetry?.cachedInputTokens) && step.telemetry.cachedInputTokens >= 0);
  return {
    run: { ...run, adapters: run.adaptersJson === null ? null : JSON.parse(run.adaptersJson), adaptersJson: undefined },
    steps: detailed,
    totals: {
      iterations: run.iterations,
      durationMs: steps.reduce((sum, step) => sum + step.durationMs, 0),
      knownInputTokens: llm.reduce((sum, step) => sum + (step.inputTokens ?? 0), 0),
      knownOutputTokens: llm.reduce((sum, step) => sum + (step.outputTokens ?? 0), 0),
      llmSteps: llm.length, completeSteps, unavailableSteps: llm.length - completeSteps,
      telemetryCoverage: llm.length ? completeSteps / llm.length : null,
      knownCachedInputTokens: cached.length ? cached.reduce((sum, step) => sum + step.telemetry.cachedInputTokens, 0) : null,
      cachedInputTokens: llm.length && cached.length === llm.length ? cached.reduce((sum, step) => sum + step.telemetry.cachedInputTokens, 0) : null,
      cachedTelemetrySteps: cached.length,
      toolTelemetrySteps: detailed.filter(step => step.isLlm && step.telemetry?.tools?.available).length,
      estimatedCostUsd: prices && llm.length && pricedSteps === llm.length ? knownEstimatedCostUsd : null,
      knownEstimatedCostUsd: pricedSteps ? knownEstimatedCostUsd : null,
      pricedSteps
    },
    pricing: prices ? { ...prices, nominal: true, note: 'Nominal USD estimate at supplied rates, without cache discounts; not a billing statement.' } : null
  };
}
