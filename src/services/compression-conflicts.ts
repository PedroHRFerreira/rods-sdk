import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import fg from 'fast-glob';
import { parse } from 'smol-toml';

type RecordValue = Record<string, unknown>;
async function read(file: string): Promise<RecordValue> {
  try {
    const text = await fs.readFile(file, 'utf8');
    if (!text.trim()) return {};
    return (file.endsWith('.toml') ? parse(text) : JSON.parse(text)) as RecordValue;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot inspect active hooks: invalid or unreadable configuration at ${file}`);
  }
}

function commands(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(commands);
  const record = value as RecordValue;
  if (record.disabled === true || record.enabled === false) return [];
  return [...(typeof record.command === 'string' ? [record.command] : []), ...Object.entries(record).filter(([key]) => key !== 'command').flatMap(([, child]) => commands(child))];
}
const compression = (value: unknown) => commands(value).some(command => /(?:caveman|ponytail)/i.test(command));

async function pluginConflict(folder: string, manifestPath: string): Promise<boolean> {
  const manifest = await read(manifestPath);
  const bundled = manifest.hooks ?? (manifest.extensions as { 'com.openai'?: { hooks?: unknown } } | undefined)?.['com.openai']?.hooks;
  if (compression(bundled)) return true;
  const files = ['hooks/hooks.json', ...(typeof bundled === 'string' ? [bundled] : Array.isArray(bundled) ? bundled.filter((value): value is string => typeof value === 'string') : [])];
  for (const file of files) {
    const absolute = path.resolve(folder, file);
    const relative = path.relative(folder, absolute);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Plugin hook path escapes its install: ${manifestPath}`);
    const hooks = await read(absolute);
    if (compression(hooks.hooks ?? hooks)) return true;
  }
  return false;
}

export async function activeCompressionConflict(root: string, target: 'codex' | 'claude', codexHome?: string, args: string[] = []): Promise<string> {
  const home = target === 'codex' ? codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex') : process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const option = (name: string) => { const index = args.indexOf(name); return index === -1 ? args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) : args[index + 1]; };
  let files = target === 'claude'
    ? [path.join(home, 'settings.json'), path.join(root, '.claude/settings.json'), path.join(root, '.claude/settings.local.json')]
    : [path.join('/etc/codex', 'config.toml'), path.join('/etc/codex', 'hooks.json'), path.join(home, 'config.toml'), path.join(home, 'hooks.json'), path.join(root, '.codex/config.toml'), path.join(root, '.codex/hooks.json')];
  if (target === 'claude' && option('--setting-sources') !== undefined) {
    const sources = option('--setting-sources')!.split(',');
    files = files.filter((_, index) => sources.includes(['user', 'project', 'local'][index]!));
  }
  if (target === 'codex') {
    if (args.includes('--ignore-user-config')) files = files.filter(file => file !== path.join(home, 'config.toml'));
    const profile = option('--profile') ?? option('-p');
    // Project configuration overrides the selected user profile; CLI wins last.
    if (profile) files.splice(files.indexOf(path.join(root, '.codex/config.toml')), 0, path.join(home, `${profile}.config.toml`));
  }
  const loaded = await Promise.all(files.map(read));
  if (target === 'codex') {
    for (let index = 0; index < args.length; index++) {
      const value = ['--config', '-c'].includes(args[index]!) ? args[++index] : args[index]?.startsWith('--config=') ? args[index]!.slice(9) : undefined;
      if (value) {
        try { loaded.push(parse(value) as RecordValue); }
        catch {
          // The CLI accepts an unquoted raw string when the value is not TOML.
          const separator = value.indexOf('=');
          if (separator < 1) throw new Error('Cannot inspect invalid CLI config override');
          try { loaded.push(parse(`${value.slice(0, separator)}=${JSON.stringify(value.slice(separator + 1))}`) as RecordValue); }
          catch { throw new Error('Cannot inspect invalid CLI config override'); }
        }
        files.push('CLI config override');
      }
    }
    for (let index = 0; index < args.length; index++) {
      const match = args[index]?.match(/^--(enable|disable)=(hooks|plugins)$/);
      const feature = match?.[2] ?? (['--enable', '--disable'].includes(args[index]!) ? args[index + 1] : undefined);
      if (feature === 'hooks' || feature === 'plugins') { loaded.push({ features: { [feature]: match ? match[1] === 'enable' : args[index] === '--enable' } }); files.push('CLI feature'); }
    }
  } else {
    const settings = option('--settings');
    if (settings) {
      let extra: RecordValue;
      try { extra = settings.trim().startsWith('{') ? JSON.parse(settings) : await read(path.resolve(root, settings)); } catch { throw new Error('Cannot inspect Claude CLI settings'); }
      loaded.push(extra); files.push('Claude CLI settings');
    }
  }
  const plugins: RecordValue = {};
  for (const settings of loaded) {
    for (const [id, value] of Object.entries((target === 'claude' ? settings.enabledPlugins : settings.plugins) as RecordValue ?? {})) {
      plugins[id] = target === 'codex' && value && typeof value === 'object' ? { ...(plugins[id] as RecordValue ?? {}), ...value } : value;
    }
  }
  // Hooks merge across settings layers; plugin activation uses the final value.
  if (loaded.reduce((disabled, settings) => typeof settings.disableAllHooks === 'boolean' ? settings.disableAllHooks : disabled, false)) return 'none';
  if (target === 'codex' && !loaded.reduce((enabled, settings) => typeof (settings.features as RecordValue)?.hooks === 'boolean' ? (settings.features as RecordValue).hooks as boolean : enabled, true)) return 'none';
  for (const [index, settings] of loaded.entries()) if (compression(settings.hooks)) return `ponytail overlaps with active compression hook in ${files[index]}`;
  if (target === 'claude') {
    for (let index = 0; index < args.length; index++) if (args[index] === '--plugin-dir' && args[index + 1]) {
      const folder = path.resolve(root, args[++index]!);
      if (await pluginConflict(folder, path.join(folder, '.claude-plugin/plugin.json'))) return 'ponytail overlaps with active compression plugin from --plugin-dir';
    }
    const installed = await read(path.join(home, 'plugins/installed_plugins.json'));
    for (const [id, value] of Object.entries(installed.plugins ?? {})) {
      if (plugins[id] !== true || !Array.isArray(value)) continue;
      for (const entry of value as Array<{ installPath?: string; projectPath?: string; scope?: string }>) {
        if (entry.projectPath && path.resolve(entry.projectPath) !== path.resolve(root)) continue;
        if (!entry.installPath) continue;
        if (await pluginConflict(entry.installPath, path.join(entry.installPath, '.claude-plugin/plugin.json'))) return `ponytail overlaps with active compression plugin ${id}`;
      }
    }
  } else {
    if (!loaded.reduce((enabled, settings) => typeof (settings.features as RecordValue)?.plugins === 'boolean' ? (settings.features as RecordValue).plugins as boolean : enabled, true)) return 'none';
    const activeNames = Object.entries(plugins).filter(([, value]) => value && typeof value === 'object' && (value as { enabled?: boolean }).enabled === true).map(([id]) => id.split('@')[0]);
    if (!activeNames.length) return 'none';
    const manifests = await fg(['**/.codex-plugin/plugin.json', '**/plugin.json'], { cwd: path.join(home, 'plugins/cache'), absolute: true, dot: true, followSymbolicLinks: false, ignore: ['**/node_modules/**'] });
    for (const file of manifests) {
      const manifest = await read(file);
      if (!activeNames.includes(manifest.name as string)) continue;
      const folder = path.basename(path.dirname(file)) === '.codex-plugin' ? path.dirname(path.dirname(file)) : path.dirname(file);
      if (await pluginConflict(folder, file)) return `ponytail overlaps with active compression plugin ${manifest.name}`;
    }
  }
  return 'none';
}
