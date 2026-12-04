import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ContextDatabase } from '../database/database.js';
import { classifyTask, loadComplexityPolicy } from '../escalation/index.js';
import type { ComplexityLevel } from '../escalation/types.js';
import { runAgent, type AgentPhase, type ReviewResult } from '../services/agent-runner.js';
import { AGENT_TARGET_IDS, loadGovernanceConfig, type AgentTarget, type IGovernanceConfig } from '../services/adapters.js';
import { loadConfig } from '../services/config.js';
import {
  buildReviewDiff,
  persistFindings,
  recurringForFiles,
  reviewContextSnippets,
  runTestGate,
  type IRecurringFindingResult
} from '../services/flow-review.js';
import { formatContextSnippets, formatRecurringPatterns } from '../services/formatting-compact.js';
import { buildReviewPrompt } from '../utils/prompt-templates.js';
import { announce, humanDuration, formatIterationSummary, promoteApprovedPatch, preflightFlowExecution, isValidFlowMode, buildDeveloperPrompt } from './flow.js';
import { routeWithJev } from '../services/jev-router.js';

type FlowMode = string;
function git(root: string, args: string[]): string { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }); }
function highestSeverity(findings: ReviewResult['findings']): ReviewResult['findings'][number]['severity'] | undefined {
  const rank = { low: 0, medium: 1, high: 2 } as const;
  return findings.reduce<ReviewResult['findings'][number]['severity'] | undefined>((highest, finding) => !highest || rank[finding.severity] > rank[highest] ? finding.severity : highest, undefined);
}
function agents(mode: FlowMode): [AgentTarget, AgentTarget] { const parts = mode.split('+') as AgentTarget[]; return [parts[0], parts[1] ?? parts[0]]; }
function execution(config: IGovernanceConfig, agent: AgentTarget) { const value = config.targets[agent].execution; if (!value) throw new Error(`Execution is not configured for ${agent}`); return value; }
function modelForRecord(config: IGovernanceConfig, agent: AgentTarget, tier: string): string {
  const target = (config.targets as Partial<Record<AgentTarget, { execution?: { models?: Record<string, unknown> } }>>)[agent];
  const model = target?.execution?.models?.[tier];
  return typeof model === 'string' && model.trim() ? model : 'unknown';
}
function compactTask(task: string): string { return task.trim().replace(/\s+/g, ' ').slice(0, 4000); }

type FlowOptions = { mode?: FlowMode; root: string; json?: boolean };
type FlowPhase = 'develop' | 'test' | 'review' | 'apply';
type FlowUsage = { phase: string; agent: AgentTarget; inputTokens: number | null; outputTokens: number | null; durationMs: number };

export interface FlowCheckpoint {
  id: string;
  root: string;
  mode: FlowMode;
  originalBranch: string;
  originalHead: string;
  iteration: number;
  phase: FlowPhase;
  tier: ComplexityLevel;
  review?: ReviewResult;
  gate?: ReturnType<typeof runTestGate>;
  usage: FlowUsage[];
  iterationSummaries: string[];
  metrics: {
    omittedFiles: string[];
    reviewsExecuted: number;
    reviewsAvoidedByGate: number;
    snippetsUsed: number;
    findingsConsulted: number;
    findingComparisons: number;
  };
  status: string;
}

interface FlowControl {
  resume?: FlowCheckpoint;
  workspace: string;
  priorPatches?: Array<{ path: string; head: string }>;
  checkpoint(state: FlowCheckpoint, details?: string): Promise<boolean>;
}

// Resume desktop checkpoints written before the visual graph runner.
export async function runFlow(task: string, options: FlowOptions, control?: FlowControl) {
  const saved = control?.resume;
  const root = path.resolve(options.root); const config = await loadGovernanceConfig(root); let mode = options.mode ?? config.workflow?.mode ?? 'codex';
  if (!isValidFlowMode(mode)) throw new Error(`Invalid flow mode: ${mode}`);
  if (!config.escalation?.enabled || config.escalation.mode !== 'execute') throw new Error('Enable escalation and set escalation.mode to "execute" before running agents');
  git(root, ['rev-parse','--show-toplevel']);
  const originalBranch = saved?.originalBranch ?? git(root, ['branch','--show-current']).trim(); const originalHead = saved?.originalHead ?? git(root, ['rev-parse','HEAD']).trim();
  if (!originalBranch) throw new Error('rods flow run requires an active branch; detached HEAD cannot receive approved changes');
  const policy = await loadComplexityPolicy(root); let classification = classifyTask({ task, root, policy, preExecution: true });
  const candidates = AGENT_TARGET_IDS.filter((agent) => config.targets[agent]?.enabled && config.targets[agent]?.execution && Object.values(config.targets[agent].execution.models).every((model) => typeof model === 'string' && model.trim()));
  const routing = saved ? { reason: 'resumed', decision: undefined } : await routeWithJev({ task, config, candidates });
  if (routing.decision) {
    classification = { ...classification, level: routing.decision.tier, confidence: Math.min(routing.decision.confidence.tier, routing.decision.confidence.developer), reasons: [...classification.reasons, 'tier escolhido pelo Jev'], planningRequired: routing.decision.tier === 'high' };
    if (!options.mode) { const reviewer = agents(mode)[1]; mode = routing.decision.developer === reviewer ? reviewer : `${routing.decision.developer}+${reviewer}`; }
  }
  if (saved) {
    if (saved.root !== root) throw new Error('O checkpoint pertence a outro projeto.');
    mode = saved.mode;
    classification = { ...classification, level: saved.tier };
  }
  announce(`routing=${routing.reason} tier=${classification.level} mode=${mode}`);
  const [developer, reviewer] = agents(mode); const maxIterations = config.workflow?.maxIterations ?? 3; const failOnSeverity = config.workflow?.failOnSeverity ?? 'high';
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) throw new Error('workflow.maxIterations must be >= 1');
  if (failOnSeverity !== 'high' && failOnSeverity !== 'medium') throw new Error('workflow.failOnSeverity must be high or medium');
  for (const tier of ['simple', 'medium', 'high'] as ComplexityLevel[]) preflightFlowExecution(config, developer, reviewer, tier);
  const id = saved?.id ?? randomUUID(); const short = id.slice(0, 8); const worktree = path.join(control?.workspace ?? os.tmpdir(), `rods-flow-${short}`); const branch = `rods-flow/${short}`; const patchPath = path.join(control?.workspace ?? os.tmpdir(), `rods-flow-${short}.patch`);
  if (!saved) git(root, ['worktree','add','-b',branch,worktree,'HEAD']);
  let db!: ContextDatabase; let project: ReturnType<ContextDatabase['upsertProject']>;
  try {
    if (!saved && control?.priorPatches?.length) {
      for (const prior of control.priorPatches) {
        if (prior.head !== originalHead) throw new Error('O HEAD mudou desde a última tarefa aplicada da fila.');
        git(worktree, ['apply', '--index', prior.path]);
      }
      const baseline = git(worktree, ['diff', '--cached', '--binary', 'HEAD']);
      if (baseline) {
        const baselinePath = path.join(control.workspace, `rods-flow-${short}-baseline.patch`);
        await fs.writeFile(baselinePath, baseline, { mode: 0o600 });
        try {
          git(root, ['apply', '--reverse', '--check', baselinePath]);
          git(worktree, [
            '-c', 'user.name=RODS Flow', '-c', 'user.email=flow@rods.local',
            '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
            'commit', '--no-verify', '-m', 'RODS Flow queue baseline'
          ]);
        } finally {
          await fs.rm(baselinePath, { force: true });
        }
      }
    }
    db = new ContextDatabase(loadConfig(root));
    project = db.findProjectForPath(root) ?? db.upsertProject(path.basename(root), root);
    if (!saved) db.createFlowRun({ id, projectId: project.id, task: compactTask(task), mode, tier: classification.level, status: 'running', worktreePath: worktree });
  } catch (cause) {
    if (db) db.close();
    if (!saved) try { git(root, ['worktree', 'remove', '--force', worktree]); git(root, ['branch', '-D', branch]); } catch { /* preserve original failure */ }
    throw cause;
  }
  let status = saved?.status ?? 'failed', iterations = 0, review: ReviewResult | undefined = saved?.review, error: string | undefined;
  const usage: FlowUsage[] = saved?.usage ?? [];
  const iterationSummaries: string[] = saved?.iterationSummaries ?? [];
  const omittedFiles = new Set(saved?.metrics.omittedFiles);
  let { reviewsExecuted, reviewsAvoidedByGate, snippetsUsed, findingsConsulted, findingComparisons } = saved?.metrics ?? {
    reviewsExecuted: 0, reviewsAvoidedByGate: 0, snippetsUsed: 0, findingsConsulted: 0, findingComparisons: 0
  };
  const metrics = () => ({ reviewsExecuted, reviewsAvoidedByGate, omittedFiles: [...omittedFiles], snippetsUsed, findingsConsulted, findingComparisons });
  let recurring: IRecurringFindingResult | undefined;
  const recordFailure = (phase: AgentPhase, agent: AgentTarget, cause: unknown, started: number) => db.addFlowStep({ runId: id, phase, agent, model: modelForRecord(config, agent, classification.level), status: 'failed', durationMs: Date.now() - started, error: cause instanceof Error ? cause.message : String(cause) });
  const checkpoint = async (phase: FlowPhase, gate?: ReturnType<typeof runTestGate>, details?: string) => control?.checkpoint({
    id, root, mode, originalBranch, originalHead, iteration: iterations, phase,
    tier: classification.level, review, gate, usage, iterationSummaries, status, metrics: metrics()
  }, details);
  try {
    for (iterations = saved?.iteration ?? 1; status !== 'approved' && iterations <= maxIterations; iterations++) {
      const iterationLabel = `[iteração ${iterations}/${maxIterations}]`;
      const resumePhase = iterations === saved?.iteration ? saved.phase : undefined;
      if (resumePhase !== 'test' && resumePhase !== 'review') {
        if (await checkpoint('develop', undefined, review?.findings.map((finding) => finding.message).join('\n'))) return;
        if (iterations > 1 && !recurring) recurring = recurringForFiles(db, project.id, buildReviewDiff(worktree).touchedFiles);
        const phase = iterations === 1 ? 'develop' : 'patch'; const started = Date.now();
        announce(`${iterationLabel} ${developer} está ${iterations === 1 ? 'desenvolvendo' : 'corrigindo'}…`);
        try {
          const priorityFiles = review?.findings.flatMap((finding) => finding.file ? [finding.file] : []) ?? [];
          const correctionDiff = iterations === 1 ? undefined : buildReviewDiff(worktree, { priorityFiles });
          const phaseTier = classification.level;
          const prompt = buildDeveloperPrompt(task, iterations === 1 ? undefined : review, recurring, correctionDiff?.content);
          const result = await runAgent({ agent: developer, config: execution(config, developer), tier: phaseTier, cwd: worktree, prompt, phase });
          const tokenDetail = result.inputTokens === null ? '' : `, ${result.inputTokens.toLocaleString('pt-BR')} tokens de entrada`;
          const testDetail = config.workflow?.testCommand ? ' → rodando testes' : '';
          announce(`${iterationLabel} ${developer} entregou (${humanDuration(result.durationMs)}${tokenDetail})${testDetail}`);
          usage.push({ phase, agent: developer, inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: result.durationMs });
          db.addFlowStep({ runId: id, phase, agent: developer, model: execution(config, developer).models[phaseTier], status: 'completed', durationMs: result.durationMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, exitCode: result.exitCode, summary: result.output.slice(0, 2000) });
        } catch (cause) { recordFailure(phase, developer, cause, started); throw cause; }

        if (iterations === 1) {
          const observed = classifyTask({ task, root: worktree, policy });
          const order: ComplexityLevel[] = ['simple', 'medium', 'high'];
          classification = { ...observed, level: order[Math.max(order.indexOf(classification.level), order.indexOf(observed.level))] };
        }
      }

      let bundle = buildReviewDiff(worktree);
      recurring = recurringForFiles(db, project.id, bundle.touchedFiles);
      bundle = buildReviewDiff(worktree, { recurringFiles: recurring.patterns.map((pattern) => pattern.file) });
      if (resumePhase !== 'review') {
        if (await checkpoint('test', undefined, bundle.content)) return;
        for (const file of bundle.omittedFiles) omittedFiles.add(file);
        findingsConsulted += recurring.findingsConsulted;
        findingComparisons += recurring.comparisons;
      }
      const gate = resumePhase === 'review' ? saved!.gate! : runTestGate(config.workflow?.testCommand, worktree);
      if (resumePhase !== 'review') db.addFlowStep({ runId: id, phase: 'test', agent: 'system', model: 'none', status: gate.status, durationMs: gate.durationMs, exitCode: gate.status === 'passed' ? 0 : gate.status === 'failed' ? 1 : null, summary: gate.output?.slice(-2000) });

      if (gate.status === 'failed') {
        announce(`${iterationLabel} gate de teste falhou → revisão pulada`);
        iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: 'gate_failed', exhausted: iterations === maxIterations }));
        review = { approved: false, summary: 'Automated test gate failed before LLM review.', findings: [gate.finding!] };
        persistFindings(db, { projectId: project.id, runId: id, findings: review.findings, root: worktree }); reviewsAvoidedByGate++;
        db.addFlowStep({ runId: id, phase: 'review', agent: 'system', model: 'none', status: 'changes_requested', durationMs: 0, approved: false, summary: JSON.stringify({ review, modelClaimedApproved: null, testGate: gate.status, diff: { includedFiles: bundle.includedFiles, omittedFiles: bundle.omittedFiles }, recurring, reviewContext: { enabled: false, snippets: 0 } }) });
        continue;
      }
      if (gate.status === 'passed') announce(`${iterationLabel} testes passaram → enviando pra revisão`);

      if (await checkpoint('review', gate, gate.output)) return;
      let contextResults: ReturnType<typeof reviewContextSnippets> = []; let contextError: string | undefined;
      if (config.workflow?.reviewContext) { try { contextResults = reviewContextSnippets(db, project.id, bundle); } catch (cause) { contextError = cause instanceof Error ? cause.message : String(cause); } }
      snippetsUsed += contextResults.length;
      const reviewStarted = Date.now();
      announce(`${iterationLabel} ${reviewer} está revisando…`);
      try {
        const prompt = buildReviewPrompt(
          compactTask(task),
          gate.status === 'passed' ? 'passed' : 'skipped',
          formatRecurringPatterns(recurring.patterns),
          config.workflow?.reviewContext ? formatContextSnippets(contextResults) : '',
          bundle.content
        );
        const result = await runAgent({ agent: reviewer, config: execution(config, reviewer), tier: classification.level, cwd: worktree, review: true, failOnSeverity, prompt });
        review = result.review!; reviewsExecuted++;
        if (review.approved) announce(`${iterationLabel} ${reviewer} revisou → aprovado`);
        else {
          const severity = highestSeverity(review.findings);
          announce(`${iterationLabel} ${reviewer} revisou → mudanças solicitadas (${review.findings.length} findings${severity ? `, severidade: ${severity}` : ''})`);
        }
        persistFindings(db, { projectId: project.id, runId: id, findings: review.findings, root: worktree });
        db.addFlowStep({ runId: id, phase: 'review', agent: reviewer, model: execution(config, reviewer).models[classification.level], status: review.approved ? 'approved' : 'changes_requested', durationMs: result.durationMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, exitCode: result.exitCode, modelClaimedApproved: result.modelClaimedApproved, approved: review.approved, summary: JSON.stringify({ review, modelClaimedApproved: result.modelClaimedApproved, testGate: gate.status, diff: { includedFiles: bundle.includedFiles, omittedFiles: bundle.omittedFiles }, recurring, reviewContext: { enabled: config.workflow?.reviewContext ?? false, snippets: contextResults.length, error: contextError } }).slice(0, 12000) });
        usage.push({ phase: 'review', agent: reviewer, inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: result.durationMs });
      } catch (cause) { recordFailure('review', reviewer, cause, reviewStarted); throw cause; }
      if (review.approved) {
        iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: 'approved' }));
        status = 'approved'; break;
      }
      iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: iterations === maxIterations ? 'max_iterations' : 'changes_requested', findings: review.findings.length }));
    }
    if (status !== 'approved') { status = 'max_iterations'; announce(`[iteração ${maxIterations}/${maxIterations}] limite de iterações atingido sem aprovação`); }
    if (await checkpoint('apply', undefined, review?.summary)) return;
    git(worktree, ['add','-A']); const patch = git(worktree, ['diff','--cached','--binary','HEAD']); await fs.writeFile(patchPath, patch, { mode: 0o600 });
    let appliedTo: string | undefined; let applied = false; let cleanupError: string | undefined;
    if (status === 'approved') {
      const promotion = promoteApprovedPatch({ root, patchPath, expectedBranch: originalBranch, expectedHead: originalHead, hasChanges: patch.length > 0 });
      appliedTo = promotion.branch; applied = promotion.applied;
      try { git(root, ['worktree','remove','--force',worktree]); git(root, ['branch','-D',branch]); } catch (cause) { cleanupError = cause instanceof Error ? cause.message : String(cause); }
    }
    db.finishFlowRun(id, { status, tier: classification.level, patchPath, iterations: Math.min(iterations, maxIterations) });
    const knownInputTokens = usage.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0); const knownOutputTokens = usage.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0); const unavailableSteps = usage.filter((item) => item.inputTokens === null || item.outputTokens === null).length;
    const reviewMetrics = metrics();
    const output = { id, status, tier: classification.level, mode, routing: { source: routing.decision ? 'jev' : 'rules', reason: routing.reason, confidence: routing.decision?.confidence ?? null, usage: routing.decision?.usage ?? null }, iterations: Math.min(iterations, maxIterations), worktree: status === 'approved' && !cleanupError ? null : worktree, branch: status === 'approved' && !cleanupError ? null : branch, patchPath, appliedTo, applied, cleanupError, review, usage, reviewMetrics, totals: { knownInputTokens, knownOutputTokens, unavailableSteps } };
    return output;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause); db.finishFlowRun(id, { status: 'failed', tier: classification.level, patchPath, iterations: Math.min(iterations, maxIterations), error }); throw cause;
  } finally { db.close(); }
}
