import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { ComplexityLevel } from '../escalation/types.js';
import type { AgentTarget, IAgentExecutionConfig } from './adapters.js';
import { textMetrics, cachedInputTokens, toolCollector, type AgentTelemetry, type PromptSection } from './flow-telemetry.js';

export const ReviewSchema = z.object({ approved: z.boolean(), summary: z.string(), findings: z.array(z.object({ severity: z.enum(['low','medium','high']), message: z.string(), file: z.string().nullable() })) });
export type ReviewResult = z.infer<typeof ReviewSchema>;
export interface IAgentResult { output: string; exitCode: number; durationMs: number; inputTokens: number | null; outputTokens: number | null; review?: ReviewResult; modelClaimedApproved?: boolean; telemetry?: AgentTelemetry; }

export class AgentExecutionError extends Error {
  constructor(message: string, readonly result: IAgentResult) { super(message); this.name = 'AgentExecutionError'; }
}

const REVIEW_JSON_SCHEMA = { type: 'object', additionalProperties: false, properties: { approved: { type: 'boolean' }, summary: { type: 'string' }, findings: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { severity: { enum: ['low','medium','high'] }, message: { type: 'string' }, file: { type: ['string','null'] } }, required: ['severity','message','file'] } } }, required: ['approved','summary','findings'] };
const BANNED_ARGS = new Set(['--model','-m','--prompt','-p','--dangerously-bypass-approvals-and-sandbox','--dangerously-skip-permissions','--approval-mode','--permission-mode','--yolo','-y','--sandbox','-s']);
const BANNED_ARG_PREFIXES = ['--model=','--prompt=','--approval-mode=','--permission-mode=','--yolo=','--sandbox='];

export function enforceApproval(review: ReviewResult, failOnSeverity: 'high' | 'medium' = 'high'): ReviewResult {
  const blocking = review.findings.some((finding) => finding.severity === 'high' || (failOnSeverity === 'medium' && finding.severity === 'medium'));
  return blocking ? { ...review, approved: false } : review;
}

export type AgentPhase = 'develop' | 'patch' | 'review';

export function validateAgentExecutionConfig(input: { agent: AgentTarget; config: unknown; tier: ComplexityLevel; phase: AgentPhase }): string {
  const prefix = `Invalid execution configuration for ${input.agent} during ${input.phase}`;
  if (!input.config || typeof input.config !== 'object') throw new Error(`${prefix}: execution must be an object`);
  const config = input.config as Partial<IAgentExecutionConfig>;
  if (typeof config.binary !== 'string' || !config.binary.trim()) throw new Error(`${prefix}: binary must be a non-empty string`);
  if (!config.models || typeof config.models !== 'object') throw new Error(`${prefix}: models must be an object`);
  const configuredModel = config.models[input.tier];
  if (typeof configuredModel !== 'string' || !configuredModel.trim()) throw new Error(`${prefix}: model for tier ${input.tier} must be a non-empty string`);
  if (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== 'string')) throw new Error(`${prefix}: args must be an array of strings`);
  if (config.args.some((arg) => BANNED_ARGS.has(arg) || BANNED_ARG_PREFIXES.some((reserved) => arg.startsWith(reserved)) || /^-m\S/.test(arg) || arg.startsWith('--dangerously-'))) throw new Error(`${prefix}: args contain a reserved or unsafe option`);
  if (!Number.isSafeInteger(config.timeoutMs) || (config.timeoutMs ?? 0) < 1000) throw new Error(`${prefix}: timeoutMs must be an integer >= 1000`);
  return configuredModel.trim();
}

function validate(agent: AgentTarget, config: IAgentExecutionConfig, tier: ComplexityLevel, phase: AgentPhase): string {
  return validateAgentExecutionConfig({ agent, config, tier, phase });
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sumKnown(values: Array<number | null>): number | null {
  return values.length && values.every((value) => value !== null) ? values.reduce<number>((sum, value) => sum + value!, 0) : null;
}

function usageFromCodex(values: unknown[]): { input: number | null; output: number | null } {
  // Only terminal turn usage is authoritative. Cached input is already included;
  // item usage and nested details are not additional consumption.
  const turns = values.filter((value) => value && typeof value === 'object' && ['turn.completed', 'turn.failed'].includes((value as { type: string }).type)) as Array<{ usage?: { input_tokens?: unknown; output_tokens?: unknown } }>;
  return { input: sumKnown(turns.map((turn) => count(turn.usage?.input_tokens))), output: sumKnown(turns.map((turn) => count(turn.usage?.output_tokens))) };
}

function usageFromClaude(value: unknown): { input: number | null; output: number | null } {
  if (!value || typeof value !== 'object') return { input: null, output: null };
  const envelope = value as Record<string, unknown>;
  if (envelope.usage && typeof envelope.usage === 'object') {
    const usage = envelope.usage as Record<string, unknown>;
    const input = count(usage.input_tokens);
    const cached = ['cache_read_input_tokens', 'cache_creation_input_tokens'].filter((key) => key in usage).map((key) => count(usage[key]));
    return { input: input === null ? null : sumKnown([input, ...cached]), output: count(usage.output_tokens) };
  }
  const models = envelope.modelUsage;
  if (!models || typeof models !== 'object') return { input: null, output: null };
  const records = Object.values(models).filter((model): model is Record<string, unknown> => !!model && typeof model === 'object');
  return { input: sumKnown(records.map((model) => sumKnown([count(model.inputTokens), ...['cacheReadInputTokens', 'cacheCreationInputTokens'].filter((key) => key in model).map((key) => count(model[key]))]))), output: sumKnown(records.map((model) => count(model.outputTokens))) };
}

function usageFromGemini(value: unknown): { input: number | null; output: number | null } {
  if (!value || typeof value !== 'object') return { input: null, output: null };
  const stats = (value as Record<string, unknown>).stats;
  if (!stats || typeof stats !== 'object') return { input: null, output: null };
  const models = (stats as Record<string, unknown>).models;
  if (!models || typeof models !== 'object') return { input: null, output: null };
  const inputs: Array<number | null> = [], outputs: Array<number | null> = [];
  for (const model of Object.values(models as Record<string, unknown>)) {
    if (!model || typeof model !== 'object') continue;
    const tokens = (model as Record<string, unknown>).tokens;
    if (!tokens || typeof tokens !== 'object') continue;
    const prompt = (tokens as Record<string, unknown>).prompt;
    const candidates = (tokens as Record<string, unknown>).candidates;
    inputs.push(count(prompt)); outputs.push(count(candidates));
  }
  return { input: sumKnown(inputs), output: sumKnown(outputs) };
}

export function extractOutput(agent: AgentTarget, stdout: string): { output: string; usage: { input: number | null; output: number | null } } {
  if (agent === 'gemini') {
    try {
      const envelope = JSON.parse(stdout) as Record<string, unknown>;
      return { output: typeof envelope.response === 'string' ? envelope.response : stdout.trim(), usage: usageFromGemini(envelope) };
    } catch {
      return { output: stdout.trim(), usage: { input: null, output: null } };
    }
  }
  const values = stdout.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line) as unknown; } catch { return null; } }).filter((value) => value !== null);
  if (agent === 'claude') {
    let envelope = values.at(-1) as Record<string, unknown> | undefined;
    try { envelope = JSON.parse(stdout) as Record<string, unknown>; } catch { /* JSONL stream: use its final result envelope. */ }
    const output = envelope?.structured_output !== undefined ? JSON.stringify(envelope.structured_output) : typeof envelope?.result === 'string' ? envelope.result : stdout.trim();
    return { output, usage: usageFromClaude(envelope) };
  }
  const usage = usageFromCodex(values);
  const messages: string[] = [];
  const visit = (node: unknown) => { if (!node || typeof node !== 'object') return; const record = node as Record<string, unknown>; if (record.type === 'agent_message' && typeof record.text === 'string') messages.push(record.text); for (const val of Object.values(record)) if (typeof val === 'object') visit(val); };
  for (const value of values) visit(value);
  return { output: messages.at(-1) ?? stdout.trim(), usage };
}

async function readGeminiSettings(file: string): Promise<Record<string, unknown>> {
  const contents = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  // Gemini accepts comments in settings. Match quoted strings before stripping comments.
  return JSON.parse(contents.replace(/^\uFEFF/, '').replace(
    /"(?:\\[\s\S]|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (token) => token.startsWith('/') ? '' : token
  ));
}

async function geminiRunTrust(root: string, workspace: string, temporaryDirectory: string) {
  const source = process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH ??
    path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini', 'trustedFolders.json');
  const rules = await readGeminiSettings(source);
  const candidates: Array<{ folder: string; resolved: string; trusted: boolean }> = [];
  for (const [folder, rule] of Object.entries(rules)) {
    if (rule !== 'TRUST_FOLDER' && rule !== 'TRUST_PARENT' && rule !== 'DO_NOT_TRUST') continue;
    const base = rule === 'TRUST_PARENT' ? path.dirname(folder) : folder;
    const resolved = await fs.realpath(base).catch(() => path.resolve(base));
    candidates.push({ folder, resolved, trusted: rule !== 'DO_NOT_TRUST' });
  }
  candidates.sort((left, right) => right.folder.length - left.folder.length);
  const trustFor = (directory: string) => candidates.find(({ resolved }) => {
    const relative = path.relative(resolved, directory);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  })?.trusted;
  if (!trustFor(root) || trustFor(workspace) !== undefined) return undefined;
  const manifest = path.join(temporaryDirectory, 'trusted-folders.json');
  await fs.writeFile(manifest, JSON.stringify({ ...rules, [workspace]: 'TRUST_FOLDER' }), { mode: 0o600 });
  return manifest;
}

export async function runAgent(input: { agent: AgentTarget; config: IAgentExecutionConfig; tier: ComplexityLevel; cwd: string; prompt: string; promptSections?: PromptSection[]; review?: boolean; phase?: AgentPhase; failOnSeverity?: 'high' | 'medium'; browserMcpUrl?: string; browserProjectRoot?: string }): Promise<IAgentResult> {
  const model = validate(input.agent, input.config, input.tier, input.phase ?? (input.review ? 'review' : 'develop')); const started = Date.now();
  const schemaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-schema-')); const schemaPath = path.join(schemaDir, 'review.json');
  if (input.review) await fs.writeFile(schemaPath, JSON.stringify(REVIEW_JSON_SCHEMA));
  const prompt = input.agent === 'gemini' && input.review
    ? `${input.prompt}\nReturn only valid JSON matching this schema, with no markdown fences or additional text: ${JSON.stringify(REVIEW_JSON_SCHEMA)}`
    : input.prompt;
  const browserConfig: string[] = [];
  let env = process.env;
  if (input.browserMcpUrl) {
    const url = input.browserMcpUrl;
    const tools = ['list_tabs', 'read_tab', 'follow_link'];
    const alias = `rods_browser_${randomUUID().replaceAll('-', '')}`;
    const configPath = path.join(schemaDir, 'browser-mcp.json');
    try {
      if (input.agent === 'codex') {
        browserConfig.push('-c', `mcp_servers.rods_browser.url=${JSON.stringify(url)}`);
      } else if (input.agent === 'claude') {
        await fs.writeFile(configPath, JSON.stringify({ mcpServers: { [alias]: { type: 'http', url } } }), { mode: 0o600 });
        browserConfig.push('--mcp-config', configPath, '--allowedTools', ...tools.map((tool) => `mcp__${alias}__${tool}`));
      } else if (input.agent === 'gemini') {
        const systemPath = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? (process.platform === 'win32'
          ? 'C:\\ProgramData\\gemini-cli\\settings.json'
          : process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json' : '/etc/gemini-cli/settings.json');
        const defaultsPath = process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ?? path.join(path.dirname(systemPath), 'system-defaults.json');
        const defaults = await readGeminiSettings(defaultsPath);
        const existingServers = z.record(z.string(), z.unknown()).parse(defaults.mcpServers ?? {});
        await fs.writeFile(configPath, JSON.stringify({
          ...defaults,
          mcpServers: { ...existingServers, [alias]: { httpUrl: url, trust: true, includeTools: tools } }
        }), { mode: 0o600 });
        env = { ...process.env, GEMINI_CLI_SYSTEM_DEFAULTS_PATH: configPath };
        if (input.browserProjectRoot) {
          const trustPath = await geminiRunTrust(input.browserProjectRoot, input.cwd, schemaDir);
          if (trustPath) env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = trustPath;
        }
      }
    } catch (error) {
      await fs.rm(schemaDir, { recursive: true, force: true });
      throw error;
    }
  }
  const args = input.agent === 'codex'
    ? ['exec','--model',model,'--json','--ephemeral','--sandbox', input.review ? 'read-only' : 'workspace-write', ...(input.review ? ['--output-schema',schemaPath] : []), ...input.config.args, ...browserConfig, '-']
    : input.agent === 'gemini'
      ? ['--model',model,'--output-format','json','--approval-mode', input.review ? 'plan' : 'auto_edit', ...input.config.args, '--prompt', prompt]
      : [...browserConfig,'--print','--model',model,'--output-format','json','--no-session-persistence','--permission-mode', input.review ? 'plan' : 'acceptEdits', ...(input.review ? ['--json-schema',JSON.stringify(REVIEW_JSON_SCHEMA)] : []), ...input.config.args, input.prompt];
  return await new Promise((resolve, reject) => {
    const tools = toolCollector(input.agent === 'codex');
    let eventBuffer = '', stdoutBytes = 0, stderrBytes = 0;
    const child = spawn(input.config.binary, args, { cwd: input.cwd, env, detached: process.platform !== 'win32', stdio: ['pipe','pipe','pipe'] }); let stdout = '', stderr = '', settled = false;
    let executionError: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal); }
    };
    const finish = (error?: Error, code = -1) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer); void fs.rm(schemaDir, { recursive: true, force: true });
      const parsed = extractOutput(input.agent, stdout);
      if (eventBuffer.trim()) { try { tools.observe(JSON.parse(eventBuffer)); } catch { /* incomplete final event */ } }
      const sections = input.promptSections ?? [{ name: 'request', text: input.prompt }];
      const result: IAgentResult = { output: parsed.output, exitCode: code, durationMs: Date.now() - started, inputTokens: parsed.usage.input, outputTokens: parsed.usage.output,
        telemetry: { version: 1, prompt: { ...textMetrics(prompt), sections: [...sections, ...(prompt === input.prompt ? [] : [{ name: 'review-schema', text: prompt.slice(input.prompt.length) }])].map(section => ({ name: section.name, ...textMetrics(section.text) })) }, cachedInputTokens: cachedInputTokens(input.agent, stdout), tools: tools.result(), stdoutBytes, stderrBytes } };
      if (error || code !== 0) { reject(new AgentExecutionError(error?.message ?? `${input.agent} exited ${code}: ${(stderr.trim() || parsed.output).slice(0, 4000)}`, result)); return; }
      try {
        const claimed = input.review ? ReviewSchema.parse(JSON.parse(parsed.output)) : undefined;
        resolve({ ...result, review: claimed ? enforceApproval(claimed, input.failOnSeverity) : undefined, modelClaimedApproved: claimed?.approved });
      } catch (cause) {
        reject(new AgentExecutionError(`Invalid structured review from ${input.agent}: ${cause instanceof Error ? cause.message : String(cause)}; output=${JSON.stringify(parsed.output.slice(0, 4000))}`, result));
      }
    };
    const stop = (error: Error) => {
      if (executionError) return;
      executionError = error;
      clearTimeout(timer);
      terminate('SIGTERM'); killTimer = setTimeout(() => terminate('SIGKILL'), 1000);
    };
    const timer = setTimeout(() => stop(new Error(`${input.agent} timed out after ${input.config.timeoutMs}ms`)), input.config.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (executionError) return;
      stdout += chunk.toString();
      eventBuffer += chunk.toString();
      let end: number;
      while ((end = eventBuffer.indexOf('\n')) !== -1) {
        const line = eventBuffer.slice(0, end); eventBuffer = eventBuffer.slice(end + 1);
        try { tools.observe(JSON.parse(line)); } catch { /* non-JSON CLI diagnostics */ }
      }
      if (stdout.length > 2_000_000) {
        stdout = stdout.slice(0, 2_000_000);
        stop(new Error(`${input.agent} output exceeded 2 MB`));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length; stderr = (stderr + chunk.toString()).slice(-16_000); });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') stop(error); });
    child.on('error', (error) => finish(error)); child.on('close', (code) => finish(executionError, code ?? -1));
    if (input.agent === 'codex') child.stdin.end(input.prompt); else child.stdin.end();
  });
}
