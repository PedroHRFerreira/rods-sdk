import fs from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { ContextDatabase, type IFlowFinding } from '../database/database.js';
import { loadConfig } from '../services/config.js';
import { cleanFlowRuns } from '../services/flow-clean.js';
import { flowReport, PricesSchema } from '../services/flow-report.js';
import { scanShortcuts } from '../services/flow-shortcuts.js';

export function registerFindingsPrune(findings: Command): void {
  findings.command('prune').option('--root <path>', 'project root', '.')
    .option('--older-than <days>', 'minimum age in days', '90').option('--severity <list>', 'comma-separated low,medium,high', 'low,medium')
    .option('--dry-run', 'preview only (default)').option('--apply', 'delete matching findings').option('--json')
    .action((_localOptions: unknown, command: Command) => {
      // Commander may parse shared --root/--json options on the findings parent.
      const options = command.optsWithGlobals() as { root: string; olderThan: string; severity: string; dryRun?: boolean; apply?: boolean; json?: boolean };
      if (options.apply && options.dryRun) throw new Error('--apply and --dry-run are mutually exclusive');
      const days = Number(options.olderThan);
      if (!Number.isFinite(days) || days < 0) throw new Error('--older-than must be a non-negative number of days');
      const severities = [...new Set(options.severity.split(',').map((value) => value.trim()))] as IFlowFinding['severity'][];
      if (!severities.length || severities.some((value) => !['low', 'medium', 'high'].includes(value))) throw new Error('--severity must contain low, medium or high');
      const cutoff = new Date(Date.now() - days * 86_400_000);
      if (!Number.isFinite(cutoff.getTime())) throw new Error('--older-than is outside the supported date range');
      const root = path.resolve(options.root); const db = new ContextDatabase(loadConfig(root));
      try {
        const project = db.findProjectForPath(root);
        if (!project) throw new Error(`No registered project contains ${root}`);
        const result = db.pruneFlowFindings(project.id, cutoff.toISOString(), severities, options.apply);
        const output = { project: project.name, dryRun: !options.apply, cutoff: cutoff.toISOString(), severities, ...result };
        if (options.json) console.log(JSON.stringify(output)); else console.log(`project=${project.name} dryRun=${output.dryRun} matching=${result.ids.length} deleted=${result.deleted}`);
      } finally { db.close(); }
    });
}

export function registerFlowMaintenance(flow: Command): void {
  flow.command('report').argument('[runId]').option('--root <path>', 'project root', '.')
    .option('--prices <file>', 'nominal USD rates JSON').option('--json')
    .action(async (id: string | undefined, options: { root: string; prices?: string; json?: boolean }) => {
      const root = path.resolve(options.root);
      const prices = options.prices ? PricesSchema.parse(JSON.parse(await fs.readFile(path.resolve(options.prices), 'utf8'))) : undefined;
      const db = new ContextDatabase(loadConfig(root));
      try {
        const project = db.findProjectForPath(root);
        if (!project) throw new Error(`No registered project contains ${root}`);
        const run = db.getFlowRun(project.id, id);
        if (!run) throw new Error(id ? `Run ${id} does not belong to this project or does not exist` : 'This project has no flow runs');
        const output = flowReport(run, db.listFlowSteps(run.id), prices);
        if (options.json) console.log(JSON.stringify(output));
        else {
          console.log(`run=${run.id} status=${run.status} mode=${run.mode} iterations=${run.iterations}`);
          for (const step of output.steps) console.log(`iteration=${step.iteration ?? 'unavailable'} step=${step.phase} agent=${step.agent} model=${step.model} status=${step.status} inputTokens=${step.isLlm ? step.inputTokens ?? 'unavailable' : 'n/a'} outputTokens=${step.isLlm ? step.outputTokens ?? 'unavailable' : 'n/a'} durationMs=${step.durationMs} estimatedCostUsd=${step.estimatedCostUsd ?? 'unavailable'}`);
          console.log(`totals=${JSON.stringify(output.totals)}`);
          if (output.pricing) console.log(output.pricing.note);
        }
      } finally { db.close(); }
    });

  flow.command('debt').option('--root <path>', 'project root', '.').option('--persist', 'replace the shortcut ledger after a complete scan').option('--json')
    .action(async (options: { root: string; persist?: boolean; json?: boolean }) => {
      const root = path.resolve(options.root); const rows = await scanShortcuts(root);
      if (options.persist) {
        const db = new ContextDatabase(loadConfig(root));
        try { const project = db.findProjectForPath(root) ?? db.upsertProject(path.basename(root), root); db.reconcileFlowShortcuts(project.id, rows); }
        finally { db.close(); }
      }
      const output = { persisted: !!options.persist, markers: rows.length, noTrigger: rows.filter((row) => row.noTrigger).length, shortcuts: rows };
      if (options.json) console.log(JSON.stringify(output));
      else { for (const row of rows) console.log(`${row.file}:${row.line} ceiling=${JSON.stringify(row.ceiling)} upgrade=${JSON.stringify(row.upgrade)}${row.noTrigger ? ' no-trigger' : ''}`); console.log(`markers=${output.markers} noTrigger=${output.noTrigger} persisted=${output.persisted}`); }
    });

  flow.command('clean').option('--root <path>', 'project root', '.').option('--dry-run', 'preview only (default)').option('--apply', 'preserve patches and remove eligible worktrees/branches').option('--json')
    .action(async (options: { root: string; dryRun?: boolean; apply?: boolean; json?: boolean }) => {
      if (options.apply && options.dryRun) throw new Error('--apply and --dry-run are mutually exclusive');
      const root = path.resolve(options.root); const db = new ContextDatabase(loadConfig(root));
      try {
        const project = db.findProjectForPath(root);
        if (!project) throw new Error(`No registered project contains ${root}`);
        const runs = await cleanFlowRuns(project.root, db, project.id, options.apply);
        const output = { project: project.name, dryRun: !options.apply, runs };
        if (options.json) console.log(JSON.stringify(output));
        else for (const run of runs) console.log(`run=${run.id} status=${run.status} reason=${JSON.stringify(run.reason ?? '')} patch=${JSON.stringify(run.patchPath)}`);
        if (runs.some((run) => run.status === 'failed')) process.exitCode = 1;
      } finally { db.close(); }
    });
}
