import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

function summarize(results, phase) {
  const steps = results.flatMap(result => (result.report?.steps ?? []).filter(step => step.isLlm && (!phase || step.phase === phase)));
  const measured = steps.filter(step => step.inputTokens !== null && step.outputTokens !== null);
  const tools = steps.filter(step => step.telemetry?.tools?.available);
  const caches = steps.filter(step => Number.isSafeInteger(step.telemetry?.cachedInputTokens) && step.telemetry.cachedInputTokens >= 0);
  const knownInputTokens = steps.reduce((n, step) => n + (step.inputTokens ?? 0), 0);
  const knownOutputTokens = steps.reduce((n, step) => n + (step.outputTokens ?? 0), 0);
  const complete = results.length > 0 && results.every(result => result.report?.totals.telemetryCoverage === 1) && measured.length === steps.length;
  return {
    runs: results.length, llmSteps: steps.length, measuredSteps: measured.length, telemetryCoverage: steps.length ? measured.length / steps.length : null,
    tokens: complete ? knownInputTokens + knownOutputTokens : null, knownInputTokens, knownOutputTokens,
    knownCachedInputTokens: caches.length ? caches.reduce((n, step) => n + step.telemetry.cachedInputTokens, 0) : null,
    cachedTelemetrySteps: caches.length, toolTelemetrySteps: tools.length,
    tools: tools.reduce((counts, step) => { for (const [name, count] of Object.entries(step.telemetry.tools.counts)) counts[name] = (counts[name] ?? 0) + count; return counts; }, {}),
    promptBytes: steps.reduce((n, step) => n + (step.telemetry?.prompt?.bytes ?? 0), 0),
    knownToolOutputBytes: tools.reduce((n, step) => n + (step.telemetry.tools.outputBytes ?? 0), 0),
    durationMs: steps.reduce((n, step) => n + step.durationMs, 0),
    approved: results.filter(result => result.status === 'approved').length,
    independentTestsPassed: results.filter(result => result.testsPassed).length,
    iterations: results.reduce((n, result) => n + (result.report?.run.iterations ?? 0), 0),
    estimatedCostUsd: results.length && results.every(result => result.report?.totals.estimatedCostUsd != null) ? results.reduce((n, result) => n + result.report.totals.estimatedCostUsd, 0) : null
  };
}

export function analyzeRounds(rounds) {
  if (!rounds.length) throw new Error('Supply benchmark rounds.');
  const baseline = rounds[0];
  for (const round of rounds) for (const field of ['sdkSourceHash', 'casesHash', 'model', 'effort', 'cliVersion']) {
    if (round[field] !== baseline[field]) throw new Error(`Incompatible rounds: ${field}`);
  }
  const pairs = rounds.flatMap((round, index) => [...new Set(round.results.map(result => result.case))].map(name => {
    const control = round.results.find(result => result.case === name && !result.ponytail);
    const ponytail = round.results.find(result => result.case === name && result.ponytail);
    const comparable = !!control && !!ponytail && control.report?.totals.telemetryCoverage === 1 && ponytail.report?.totals.telemetryCoverage === 1;
    return { round: round.round ?? index + 1, case: name, comparable, control, ponytail };
  }));
  const selected = pairs.filter(pair => pair.comparable);
  const compare = phase => {
    const control = summarize(selected.map(pair => pair.control), phase);
    const ponytail = summarize(selected.map(pair => pair.ponytail), phase);
    const deltaTokens = control.tokens !== null && ponytail.tokens !== null ? ponytail.tokens - control.tokens : null;
    return { control, ponytail, deltaTokens, deltaPercent: deltaTokens !== null && control.tokens ? deltaTokens / control.tokens * 100 : null };
  };
  const all = rounds.flatMap(round => round.results);
  return {
    kind: 'exploratory-flow-analysis', rounds: rounds.length, runs: all.length, completeRounds: rounds.filter(round => round.complete).length,
    configuration: Object.fromEntries(['sdkVersion', 'sdkSourceHash', 'casesVersion', 'casesHash', 'model', 'effort', 'cliVersion'].map(field => [field, baseline[field]])),
    allRuns: { control: summarize(all.filter(result => !result.ponytail)), ponytail: summarize(all.filter(result => result.ponytail)) },
    paired: { comparablePairs: selected.length, excludedPairs: pairs.length - selected.length, ...compare(), byStage: Object.fromEntries(['develop', 'patch', 'review'].map(phase => [phase, compare(phase)])) },
    pairs: pairs.map(pair => ({ round: pair.round, case: pair.case, comparable: pair.comparable, controlStatus: pair.control?.status ?? null, ponytailStatus: pair.ponytail?.status ?? null, testsPreserved: !!pair.control?.testsPassed && !!pair.ponytail?.testsPassed, controlTokens: pair.comparable ? summarize([pair.control]).tokens : null, ponytailTokens: pair.comparable ? summarize([pair.ponytail]).tokens : null })),
    limitations: ['Exploratory small corpus; two observations do not establish statistical significance.', 'Unknown usage is excluded from paired comparisons, never treated as zero. Failures remain in allRuns and pairs.', 'Cached input remains part of input totals. No billing claim or cache discount without supplied prices.', 'Prompt bytes describe the SDK request; CLI private context is not observable.', 'The historical v1 corpus and SDK differ, so changes from its 19.9% are not a controlled before/after experiment.']
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), index = args.indexOf('--output');
  if (index < 0 || !args[index + 1]) throw new Error('Supply --output <file> and input round files.');
  const output = args[index + 1]; args.splice(index, 2);
  const inputs = await Promise.all(args.map(async file => { const text = await fs.readFile(file, 'utf8'); return { path: file, sha256: createHash('sha256').update(text).digest('hex'), round: JSON.parse(text) }; }));
  const analysis = { ...analyzeRounds(inputs.map(input => input.round)), sources: inputs.map(({ path, sha256 }) => ({ path, sha256 })) };
  await fs.writeFile(output, JSON.stringify(analysis, null, 2) + '\n');
  console.log(`analysis=${output} pairs=${analysis.paired.comparablePairs} deltaPercent=${analysis.paired.deltaPercent ?? 'unavailable'}`);
}
