import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

export interface PromptSection { name: string; text: string }
export function textMetrics(text: string) {
  return { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), estimatedTokens: Math.ceil(text.length / 4), estimator: 'characters/4' };
}

export interface AgentTelemetry {
  version: 1;
  prompt: ReturnType<typeof textMetrics> & { sections: Array<ReturnType<typeof textMetrics> & { name: string }> };
  cachedInputTokens: number | null;
  tools: { available: boolean; counts: Record<string, number>; durationMs: number | null; outputBytes: number | null };
  stdoutBytes: number;
  stderrBytes: number;
}

// Collect only categories, sizes and durations. Commands, arguments and tool
// output stay in memory and are never persisted as diagnostic traces.
export function toolCollector(enabled: boolean) {
  const counts: Record<string, number> = {};
  const started = new Map<string, number>(); const completed = new Set<string>();
  let durationMs = 0, durationKnown = false, missingDuration = false, outputBytes = 0;
  return {
    observe(value: unknown, now = Date.now()) {
      const event = value as { type?: string; item?: { id?: string; type?: string; aggregated_output?: string; duration_ms?: number } } | null;
      const item = event?.item;
      if (!enabled || !item || !['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(item.type ?? '')) return;
      if (event?.type === 'item.started' && item.id) started.set(item.id, now);
      if (event?.type !== 'item.completed' || (item.id && completed.has(item.id))) return;
      if (item.id) completed.add(item.id);
      counts[item.type!] = (counts[item.type!] ?? 0) + 1;
      const elapsed = item.id && started.has(item.id) ? now - started.get(item.id)! : item.duration_ms;
      if (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0) { durationMs += elapsed; durationKnown = true; } else missingDuration = true;
      if (typeof item.aggregated_output === 'string') outputBytes += Buffer.byteLength(item.aggregated_output);
    },
    result() { return { available: enabled, counts, durationMs: durationKnown && !missingDuration ? durationMs : null, outputBytes: enabled ? outputBytes : null }; }
  };
}

export function cachedInputTokens(agent: string, stdout: string): number | null {
  const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const sum = (values: unknown[]): number | null => values.length && values.every(v => count(v) !== null) ? values.reduce<number>((n, v) => n + (v as number), 0) : null;
  const events = stdout.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  if (agent === 'codex') return sum(events.filter(e => ['turn.completed', 'turn.failed'].includes(e?.type)).map(e => e.usage?.cached_input_tokens));
  if (agent === 'claude') {
    let result = events.at(-1);
    try { result = JSON.parse(stdout); } catch { /* JSONL uses its final envelope. */ }
    if (result?.usage) return count(result.usage.cache_read_input_tokens);
    if (result?.modelUsage) return sum(Object.values(result.modelUsage).map(v => (v as { cacheReadInputTokens?: unknown })?.cacheReadInputTokens));
  }
  return null;
}

export async function contextSourceFingerprints(root: string, instructions: string[]) {
  const codex = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
  const claude = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const candidates = [...instructions.map(file => path.join(root, file)),
    ...['AGENTS.md', 'RTK.md', 'config.toml', 'hooks.json'].map(file => path.join(codex, file)),
    ...['CLAUDE.md', 'settings.json', 'settings.local.json', 'plugins/installed_plugins.json'].map(file => path.join(claude, file)),
    ...['.codex/hooks.json', '.codex/config.toml', '.claude/settings.json', '.claude/settings.local.json'].map(file => path.join(root, file))];
  const sources: Array<{ path: string; bytes: number; sha256: string }> = [];
  for (const file of [...new Set(candidates)]) {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const bytes = await fs.readFile(file);
      sources.push({ path: file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return { coverage: 'candidate-files-only', note: 'Fingerprints identify potential host inputs, not proof that the host loaded them; host-private prompts are unavailable.', sources };
}
