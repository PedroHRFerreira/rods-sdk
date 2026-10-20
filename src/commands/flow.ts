import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { ContextDatabase } from '../database/database.js';
import { classifyTask, loadComplexityPolicy } from '../escalation/index.js';
import type { ComplexityLevel } from '../escalation/types.js';
import { runAgent, AgentExecutionError, validateAgentExecutionConfig, type AgentPhase, type ReviewResult } from '../services/agent-runner.js';
import { AGENT_TARGET_IDS, loadGovernanceConfig, ponytailConflict, type AgentTarget, type IGovernanceConfig } from '../services/adapters.js';
import { ponytailFlowInstructions, PONYTAIL_VERSION, PONYTAIL_COMMIT, PONYTAIL_ORCHESTRATION_VERSION } from '../services/ponytail-content.js';
import { withoutInteractivePonytail, instructionFiles } from '../services/ponytail.js';
import { diffFingerprint, failureFingerprint, type FlowEvidence } from '../services/flow-evidence.js';
import { contextSourceFingerprints } from '../services/flow-telemetry.js';
import { scanShortcuts } from '../services/flow-shortcuts.js';
import { saveFlowPatch } from '../services/flow-clean.js';
import { registerFindingsPrune, registerFlowMaintenance } from './flow-maintenance.js';
import { loadConfig } from '../services/config.js';
import {
  buildReviewDiff,
  persistFindings,
  recurringFindings,
  recurringForFiles,
  reviewContextSnippets,
  runTestGate,
  type IRecurringFindingResult
} from '../services/flow-review.js';
import { formatContextSnippets, formatRecurringPatterns } from '../services/formatting-compact.js';
import { buildCorrectionDeveloperPrompt, buildInitialDeveloperPrompt, buildReviewPrompt } from '../utils/prompt-templates.js';
import { routeWithJev } from '../services/jev-router.js';

type FlowMode = string;
type IterationOutcome = 'gate_failed' | 'changes_requested' | 'approved' | 'max_iterations';
function git(root: string, args: string[]): string { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }); }
export function announce(message: string): void { process.stderr.write(`${message}\n`); }
export function humanDuration(ms: number): string { const seconds = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(seconds / 60)}m${seconds % 60}s`; }
function highestSeverity(findings: ReviewResult['findings']): ReviewResult['findings'][number]['severity'] | undefined {
  const rank = { low: 0, medium: 1, high: 2 } as const;
  return findings.reduce<ReviewResult['findings'][number]['severity'] | undefined>((highest, finding) => !highest || rank[finding.severity] > rank[highest] ? finding.severity : highest, undefined);
}
export function formatIterationSummary(input: { iteration: number; developer: AgentTarget; reviewer: AgentTarget; first: boolean; outcome: IterationOutcome; findings?: number; exhausted?: boolean }): string {
  const developed = `${input.developer} ${input.first ? 'desenvolveu' : 'corrigiu'}`;
  if (input.outcome === 'gate_failed') return `${input.iteration}: ${developed} → gate de teste falhou → revisão pulada${input.exhausted ? ' → limite atingido sem aprovação' : ''}`;
  if (input.outcome === 'approved') return `${input.iteration}: ${developed} → ${input.reviewer} revisou → aprovado`;
  if (input.outcome === 'max_iterations') return `${input.iteration}: ${developed} → ${input.reviewer} revisou → limite atingido sem aprovação`;
  return `${input.iteration}: ${developed} → ${input.reviewer} revisou → mudanças solicitadas (${input.findings ?? 0} findings)`;
}
export function promoteApprovedPatch(input: { root: string; patchPath: string; expectedBranch: string; expectedHead: string; hasChanges: boolean }): { branch: string; applied: boolean } {
  const branch = git(input.root, ['branch','--show-current']).trim();
  const head = git(input.root, ['rev-parse','HEAD']).trim();
  if (branch !== input.expectedBranch || head !== input.expectedHead) throw new Error(`Cannot promote approved flow: expected ${input.expectedBranch}@${input.expectedHead.slice(0, 12)}, found ${branch || 'detached HEAD'}@${head.slice(0, 12)}. The patch was preserved at ${input.patchPath}`);
  if (!input.hasChanges) return { branch, applied: false };
  try { git(input.root, ['apply','--check',input.patchPath]); git(input.root, ['apply',input.patchPath]); }
  catch (cause) { throw new Error(`Cannot promote approved flow to ${branch}: the patch does not apply cleanly. It was preserved at ${input.patchPath}. ${cause instanceof Error ? cause.message : String(cause)}`); }
  return { branch, applied: true };
}
function agents(mode: FlowMode): [AgentTarget, AgentTarget] { const parts = mode.split('+') as AgentTarget[]; return [parts[0], parts[1] ?? parts[0]]; }
function execution(config: IGovernanceConfig, agent: AgentTarget) { const value = config.targets[agent].execution; if (!value) throw new Error(`Execution is not configured for ${agent}`); return value; }
function modelForRecord(config: IGovernanceConfig, agent: AgentTarget, tier: string): string {
  const target = (config.targets as Partial<Record<AgentTarget, { execution?: { models?: Record<string, unknown> } }>>)[agent];
  const model = target?.execution?.models?.[tier];
  return typeof model === 'string' && model.trim() ? model : 'unknown';
}
export function preflightFlowExecution(config: IGovernanceConfig, developer: AgentTarget, reviewer: AgentTarget, tier: ComplexityLevel): void {
  validateAgentExecutionConfig({ agent: developer, config: config.targets[developer]?.execution, tier, phase: 'develop' });
  validateAgentExecutionConfig({ agent: reviewer, config: config.targets[reviewer]?.execution, tier, phase: 'review' });
}
function compactTask(task: string): string { return task.trim().replace(/\s+/g, ' ').slice(0, 4000); }
function posix(value: string): string { return value.split(path.sep).join('/').replace(/^\.\//, ''); }

export function validFlowModes(): string[] {
  const solo = [...AGENT_TARGET_IDS];
  const pairs = AGENT_TARGET_IDS.flatMap((developer) => AGENT_TARGET_IDS
    .filter((reviewer) => reviewer !== developer)
    .map((reviewer) => `${developer}+${reviewer}`));
  return [...solo, ...pairs];
}

export function isValidFlowMode(mode: string): boolean {
  return validFlowModes().includes(mode);
}

export function buildDeveloperPrompt(task: string, review?: ReviewResult, recurring?: IRecurringFindingResult, correctionDiff?: string, evidence?: FlowEvidence): string {
  if (!review) return buildInitialDeveloperPrompt(compactTask(task), evidence);
  return buildCorrectionDeveloperPrompt(compactTask(task), review, recurring, correctionDiff ?? '', evidence);
}

async function runFlowAgent(root: string, input: Parameters<typeof runAgent>[0], ponytail: string) {
  return withoutInteractivePonytail(root, suppressed => {
    const projection = suppressed.length ? '\nRods temporarily emptied only rods:ponytail managed instruction blocks. Their temporary Git diffs are bookkeeping, not task changes; leave the delimiters and bodies untouched. Rods restores them before tests and patch generation.\n' : '';
    const sections = [{ name: 'task-and-evidence', text: input.prompt }, { name: 'ponytail', text: ponytail }, { name: 'projection-suppression', text: projection }];
    return runAgent({ ...input, prompt: sections.map(section => section.text).join(''), promptSections: sections });
  });
}

export function registerFlowCommand(program: Command): void {
  const flow = program.command('flow').description('Run an isolated CLI-first agent workflow');

  registerFlowMaintenance(flow);
  const findings = flow.command('findings')
    .option('--file <path>', 'project-relative file path (required for review source)')
    .option('--source <source>', 'review, shortcut or all', 'review')
    .option('--project <name>', 'registered project name')
    .option('--root <path>', 'project root', '.')
    .option('--json')
    .action((options: { file?: string; source: string; project?: string; root: string; json?: boolean }) => {
      if (!['review', 'shortcut', 'all'].includes(options.source)) throw new Error('--source must be review, shortcut or all');
      if (!options.file && options.source === 'review') throw new Error('--file is required for review findings');
      const root = path.resolve(options.root); const db = new ContextDatabase(loadConfig(root));
      try {
        const project = options.project ? db.listProjects().find((item) => item.name === options.project) : db.findProjectForPath(root);
        if (!project) throw new Error(options.project ? `Unknown project: ${options.project}` : `No registered project contains ${root}`);
        const absolute = options.file ? path.resolve(options.project ? project.root : root, options.file) : undefined;
        const relative = absolute ? path.relative(project.root, absolute) : undefined;
        if (relative !== undefined && (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) throw new Error('--file must resolve inside the project');
        const file = relative === undefined ? undefined : posix(relative);
        const result = options.source === 'shortcut' ? { patterns: [], findingsConsulted: 0, comparisons: 0 } : recurringFindings(db.listFlowFindings(project.id, file));
        const shortcuts = options.source === 'review' ? undefined : db.listFlowShortcuts(project.id, file);
        const output = { project: project.name, file, source: options.source, ...result, shortcuts };
        if (options.json) console.log(JSON.stringify(output));
        else { console.log(`project=${project.name} file=${output.file} findingsConsulted=${result.findingsConsulted} comparisons=${result.comparisons}`); for (const pattern of result.patterns) console.log(`severity=${pattern.severity} count=${pattern.count} message=${JSON.stringify(pattern.message)}`); }
        if (!options.json) for (const row of shortcuts ?? []) console.log(`shortcut=${row.file}:${row.line} ceiling=${JSON.stringify(row.ceiling)} upgrade=${JSON.stringify(row.upgrade)} noTrigger=${row.noTrigger}`);
      } finally { db.close(); }
    });
  registerFindingsPrune(findings);

  flow.command('run').argument('<task>').option('--mode <mode>').option('--root <path>', 'project root', '.').option('--json').action(async (task: string, options: { mode?: FlowMode; root: string; json?: boolean }) => {
    const root = path.resolve(options.root); const config = await loadGovernanceConfig(root); let mode = options.mode ?? config.workflow?.mode ?? 'codex';
    if (!isValidFlowMode(mode)) throw new Error(`Invalid flow mode: ${mode}`);
    if (!config.escalation?.enabled || config.escalation.mode !== 'execute') throw new Error('Enable escalation and set escalation.mode to "execute" before running agents');
    git(root, ['rev-parse','--show-toplevel']);
    const originalBranch = git(root, ['branch','--show-current']).trim(); const originalHead = git(root, ['rev-parse','HEAD']).trim();
    if (!originalBranch) throw new Error('rods flow run requires an active branch; detached HEAD cannot receive approved changes');
    const policy = await loadComplexityPolicy(root); let classification = classifyTask({ task, root, policy, preExecution: true });
    const candidates = AGENT_TARGET_IDS.filter((agent) => config.targets[agent]?.enabled && config.targets[agent]?.execution && Object.values(config.targets[agent].execution.models).every((model) => typeof model === 'string' && model.trim()));
    const routing = await routeWithJev({ task, config, candidates });
    if (routing.decision) {
      classification = { ...classification, level: routing.decision.tier, confidence: Math.min(routing.decision.confidence.tier, routing.decision.confidence.developer), reasons: [...classification.reasons, 'tier escolhido pelo Jev'], planningRequired: routing.decision.tier === 'high' };
      if (!options.mode) { const reviewer = agents(mode)[1]; mode = routing.decision.developer === reviewer ? reviewer : `${routing.decision.developer}+${reviewer}`; }
    }
    announce(`routing=${routing.reason} tier=${classification.level} mode=${mode}`);
    const [developer, reviewer] = agents(mode); const maxIterations = config.workflow?.maxIterations ?? 3; const failOnSeverity = config.workflow?.failOnSeverity ?? 'high';
    if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) throw new Error('workflow.maxIterations must be >= 1');
    if (failOnSeverity !== 'high' && failOnSeverity !== 'medium') throw new Error('workflow.failOnSeverity must be high or medium');
    for (const tier of ['simple', 'medium', 'high'] as ComplexityLevel[]) preflightFlowExecution(config, developer, reviewer, tier);
    const ponytailEnabled = config.adapters.ponytail.enabled;
    const conflict = await ponytailConflict(root, config, [...new Set([developer, reviewer].filter((agent): agent is 'codex' | 'claude' => agent !== 'gemini'))]);
    if (ponytailEnabled && conflict !== 'none') throw new Error(`Ponytail flow preflight refused: ${conflict}`);
    const contextSources = await contextSourceFingerprints(root, await instructionFiles(root));
    const id = randomUUID(); const short = id.slice(0, 8); const worktree = path.join(os.tmpdir(), `rods-flow-${short}`); const branch = `codex/rods-flow/${short}`; const patchPath = path.join(os.tmpdir(), `rods-flow-${short}.patch`);
    git(root, ['worktree','add','-b',branch,worktree,'HEAD']);
    let db!: ContextDatabase; let project: ReturnType<ContextDatabase['upsertProject']>;
    try {
      db = new ContextDatabase(loadConfig(root));
      project = db.findProjectForPath(root) ?? db.upsertProject(path.basename(root), root);
      db.createFlowRun({ id, projectId: project.id, task: compactTask(task), mode, tier: classification.level, status: 'running', worktreePath: worktree, branchName: branch, baseHead: originalHead, adapters: { ...config.adapters, ponytailSource: ponytailEnabled ? { version: PONYTAIL_VERSION, commit: PONYTAIL_COMMIT, orchestrationVersion: PONYTAIL_ORCHESTRATION_VERSION } : null, contextSources } });
    } catch (cause) {
      if (db) db.close();
      try { git(root, ['worktree', 'remove', '--force', worktree]); git(root, ['branch', '-D', branch]); } catch { /* preserve original failure */ }
      throw cause;
    }
    let status = 'failed', iterations = 0, review: ReviewResult | undefined, error: string | undefined;
    const usage: Array<{ phase: string; agent: AgentTarget; inputTokens: number | null; outputTokens: number | null; durationMs: number }> = [];
    const iterationSummaries: string[] = [];
    const omittedFiles = new Set<string>(); let reviewsExecuted = 0, reviewsAvoidedByGate = 0, snippetsUsed = 0, findingsConsulted = 0, findingComparisons = 0;
    let recurring: IRecurringFindingResult | undefined;
    let evidence: FlowEvidence = { testCommand: config.workflow?.testCommand };
    let previousFailure: string | undefined, stopReason: string | undefined;
    const stalled = (state: string, failure: unknown): boolean => {
      const fingerprint = failureFingerprint(state, { command: config.workflow?.testCommand, failOnSeverity, developer, reviewer }, failure);
      const repeats = previousFailure === fingerprint;
      previousFailure = fingerprint;
      if (!repeats) return false;
      status = 'stalled'; stopReason = 'No progress: identical worktree state, test configuration and failure after correction.';
      db.addFlowStep({ runId: id, iteration: iterations, phase: 'stop', agent: 'system', model: 'none', status, durationMs: 0, summary: stopReason, telemetry: { state, failureFingerprint: fingerprint } });
      announce(stopReason);
      return true;
    };
    const recordFailure = (phase: AgentPhase, agent: AgentTarget, cause: unknown, started: number) => {
      const result = cause instanceof AgentExecutionError ? cause.result : undefined;
      db.addFlowStep({ runId: id, iteration: iterations, phase, agent, model: modelForRecord(config, agent, classification.level), status: 'failed', durationMs: result?.durationMs ?? Date.now() - started, inputTokens: result?.inputTokens, outputTokens: result?.outputTokens, exitCode: result?.exitCode, telemetry: result?.telemetry, error: cause instanceof Error ? cause.message : String(cause) });
    };
    try {
      for (iterations = 1; iterations <= maxIterations; iterations++) {
        const phase = iterations === 1 ? 'develop' : 'patch'; const started = Date.now();
        const iterationLabel = `[iteração ${iterations}/${maxIterations}]`;
        announce(`${iterationLabel} ${developer} está ${iterations === 1 ? 'desenvolvendo' : 'corrigindo'}…`);
        try {
          const priorityFiles = review?.findings.flatMap((finding) => finding.file ? [finding.file] : []) ?? [];
          const correctionDiff = iterations === 1 ? undefined : buildReviewDiff(worktree, { priorityFiles });
          const phaseTier = classification.level;
          const prompt = buildDeveloperPrompt(task, iterations === 1 ? undefined : review, recurring, correctionDiff?.content, evidence);
          const result = await runFlowAgent(worktree, { agent: developer, config: execution(config, developer), tier: phaseTier, cwd: worktree, prompt, phase }, ponytailEnabled ? ponytailFlowInstructions() : '');
          evidence = { ...evidence, developerSummary: result.output };
          const tokenDetail = result.inputTokens === null ? '' : `, ${result.inputTokens.toLocaleString('pt-BR')} tokens de entrada`;
          const testDetail = config.workflow?.testCommand ? ' → rodando testes' : '';
          announce(`${iterationLabel} ${developer} entregou (${humanDuration(result.durationMs)}${tokenDetail})${testDetail}`);
          usage.push({ phase, agent: developer, inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: result.durationMs });
          db.addFlowStep({ runId: id, iteration: iterations, phase, agent: developer, model: execution(config, developer).models[phaseTier], status: 'completed', durationMs: result.durationMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, exitCode: result.exitCode, telemetry: result.telemetry, summary: result.output.slice(0, 2000) });
        } catch (cause) { recordFailure(phase, developer, cause, started); throw cause; }

        if (iterations === 1) {
          const observed = classifyTask({ task, root: worktree, policy });
          const order: ComplexityLevel[] = ['simple', 'medium', 'high'];
          classification = { ...observed, level: order[Math.max(order.indexOf(classification.level), order.indexOf(observed.level))] };
        }

        let bundle = buildReviewDiff(worktree);
        recurring = recurringForFiles(db, project.id, bundle.touchedFiles);
        bundle = buildReviewDiff(worktree, { recurringFiles: recurring.patterns.map((pattern) => pattern.file) });
        for (const file of bundle.omittedFiles) omittedFiles.add(file);
        findingsConsulted += recurring.findingsConsulted; findingComparisons += recurring.comparisons;

        const gate = runTestGate(config.workflow?.testCommand, worktree);
        const testedState = diffFingerprint(bundle);
        const afterTests = buildReviewDiff(worktree, { recurringFiles: recurring.patterns.map(pattern => pattern.file) });
        if (gate.status === 'passed' && diffFingerprint(afterTests) !== testedState) {
          gate.status = 'failed'; gate.finding = { severity: 'high', file: null, message: 'The test command changed non-ignored worktree content. Restore test side effects and validate the intended patch.' };
        }
        bundle = afterTests;
        evidence = { ...evidence, gate, testedState };
        db.addFlowStep({ runId: id, iteration: iterations, phase: 'test', agent: 'system', model: 'none', status: gate.status, durationMs: gate.durationMs, exitCode: gate.status === 'passed' ? 0 : gate.status === 'failed' ? 1 : null, telemetry: { testedState }, summary: gate.output?.slice(-2000) });

        if (gate.status === 'failed') {
          announce(`${iterationLabel} gate de teste falhou → revisão pulada`);
          iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: 'gate_failed', exhausted: iterations === maxIterations }));
          review = { approved: false, summary: 'Automated test gate failed before LLM review.', findings: [gate.finding!] };
          persistFindings(db, { projectId: project.id, runId: id, findings: review.findings, root: worktree }); reviewsAvoidedByGate++;
          db.addFlowStep({ runId: id, iteration: iterations, phase: 'review', agent: 'system', model: 'none', status: 'changes_requested', durationMs: 0, approved: false, summary: JSON.stringify({ review, modelClaimedApproved: null, testGate: gate.status, diff: { includedFiles: bundle.includedFiles, omittedFiles: bundle.omittedFiles }, recurring, reviewContext: { enabled: false, snippets: 0 } }) });
          if (stalled(diffFingerprint(bundle), review.findings)) break;
          continue;
        }
        if (gate.status === 'passed') announce(`${iterationLabel} testes passaram → enviando pra revisão`);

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
            bundle.content,
            evidence
          );
          const result = await runFlowAgent(worktree, { agent: reviewer, config: execution(config, reviewer), tier: classification.level, cwd: worktree, review: true, failOnSeverity, prompt }, ponytailEnabled ? ponytailFlowInstructions(true) : '');
          if (diffFingerprint(buildReviewDiff(worktree)) !== diffFingerprint(bundle)) throw new AgentExecutionError('Reviewer changed the tested worktree; approval refused and patch preserved.', result);
          review = result.review!; reviewsExecuted++;
          if (review.approved) announce(`${iterationLabel} ${reviewer} revisou → aprovado`);
          else {
            const severity = highestSeverity(review.findings);
            announce(`${iterationLabel} ${reviewer} revisou → mudanças solicitadas (${review.findings.length} findings${severity ? `, severidade: ${severity}` : ''})`);
          }
          persistFindings(db, { projectId: project.id, runId: id, findings: review.findings, root: worktree });
          db.addFlowStep({ runId: id, iteration: iterations, phase: 'review', agent: reviewer, model: execution(config, reviewer).models[classification.level], status: review.approved ? 'approved' : 'changes_requested', durationMs: result.durationMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, exitCode: result.exitCode, modelClaimedApproved: result.modelClaimedApproved, approved: review.approved, telemetry: { ...result.telemetry, testedState }, summary: JSON.stringify({ review, modelClaimedApproved: result.modelClaimedApproved, testGate: gate.status, diff: { includedFiles: bundle.includedFiles, omittedFiles: bundle.omittedFiles }, recurring, reviewContext: { enabled: config.workflow?.reviewContext ?? false, snippets: contextResults.length, error: contextError } }).slice(0, 12000) });
          usage.push({ phase: 'review', agent: reviewer, inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: result.durationMs });
        } catch (cause) { recordFailure('review', reviewer, cause, reviewStarted); throw cause; }
        if (review.approved) {
          iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: 'approved' }));
          status = 'approved'; break;
        }
        if (stalled(diffFingerprint(bundle), review.findings)) break;
        iterationSummaries.push(formatIterationSummary({ iteration: iterations, developer, reviewer, first: iterations === 1, outcome: iterations === maxIterations ? 'max_iterations' : 'changes_requested', findings: review.findings.length }));
      }
      if (status !== 'approved' && status !== 'stalled') { status = 'max_iterations'; announce(`[iteração ${maxIterations}/${maxIterations}] limite de iterações atingido sem aprovação`); }
      await saveFlowPatch(worktree, originalHead, patchPath);
      const patch = await fs.readFile(patchPath, 'utf8');
      if (ponytailEnabled) db.reconcileFlowShortcuts(project.id, await scanShortcuts(worktree), id);
      let appliedTo: string | undefined; let applied = false; let cleanupError: string | undefined;
      if (status === 'approved') {
        const promotion = promoteApprovedPatch({ root, patchPath, expectedBranch: originalBranch, expectedHead: originalHead, hasChanges: patch.length > 0 });
        appliedTo = promotion.branch; applied = promotion.applied;
        try { git(root, ['worktree','remove','--force',worktree]); git(root, ['branch','-D',branch]); } catch (cause) { cleanupError = cause instanceof Error ? cause.message : String(cause); }
      }
      db.finishFlowRun(id, { status, tier: classification.level, patchPath, iterations: Math.min(iterations, maxIterations), error: stopReason });
      const knownInputTokens = usage.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0); const knownOutputTokens = usage.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0); const unavailableSteps = usage.filter((item) => item.inputTokens === null || item.outputTokens === null).length;
      const reviewMetrics = { reviewsExecuted, reviewsAvoidedByGate, omittedFiles: [...omittedFiles], snippetsUsed, findingsConsulted, findingComparisons };
      const output = { id, status, stopReason, tier: classification.level, mode, routing: { source: routing.decision ? 'jev' : 'rules', reason: routing.reason, confidence: routing.decision?.confidence ?? null, usage: routing.decision?.usage ?? null }, iterations: Math.min(iterations, maxIterations), worktree: status === 'approved' && !cleanupError ? null : worktree, branch: status === 'approved' && !cleanupError ? null : branch, patchPath, appliedTo, applied, cleanupError, review, usage, reviewMetrics, totals: { knownInputTokens, knownOutputTokens, unavailableSteps } };
      if (options.json) console.log(JSON.stringify(output)); else { console.log(`run=${id} status=${status} tier=${classification.level} iterations=${output.iterations}`); for (const summary of iterationSummaries) console.log(`  ${summary}`); for (const item of usage) console.log(`step=${item.phase} agent=${item.agent} inputTokens=${item.inputTokens ?? 'unavailable'} outputTokens=${item.outputTokens ?? 'unavailable'} durationMs=${item.durationMs}`); console.log(`reviewsExecuted=${reviewsExecuted} reviewsAvoidedByGate=${reviewsAvoidedByGate} snippetsUsed=${snippetsUsed} findingsConsulted=${findingsConsulted} findingComparisons=${findingComparisons}`); console.log(`knownInputTokens=${knownInputTokens} knownOutputTokens=${knownOutputTokens} unavailableSteps=${unavailableSteps}`); if (appliedTo) console.log(`appliedTo=${appliedTo} changes=${applied ? 'applied' : 'none'}`); if (cleanupError) { console.log(`worktree=${worktree}`); console.log(`cleanupError=${JSON.stringify(cleanupError)}`); } console.log(`patch=${patchPath}`); if (status !== 'approved') { console.log(`worktree=${worktree}`); console.log(`apply=git apply ${JSON.stringify(patchPath)}`); } if (review && !review.approved) for (const finding of review.findings) console.log(`finding=${finding.severity}:${finding.message}`); }
      if (status !== 'approved') process.exitCode = 2;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      let recoveredPatch: string | undefined;
      try { await saveFlowPatch(worktree, originalHead, patchPath); recoveredPatch = patchPath; }
      catch (recoveryError) { announce(`Patch recovery failed; worktree preserved at ${worktree}: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`); }
      if (ponytailEnabled) {
        try { db.reconcileFlowShortcuts(project.id, await scanShortcuts(worktree), id); }
        catch (scanError) { announce(`Shortcut scan incomplete; ledger preserved: ${scanError instanceof Error ? scanError.message : String(scanError)}`); }
      }
      db.finishFlowRun(id, { status: 'failed', tier: classification.level, patchPath: recoveredPatch, iterations: Math.min(iterations, maxIterations), error }); throw cause;
    } finally { db.close(); }
  });
}
