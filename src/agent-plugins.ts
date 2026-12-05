import { runWithEnoentRetry } from './update.js';
import type { AgentPluginInfo, AgentPluginsInfo } from './types.js';

/**
 * Agent plugin support for Claude Code, OpenAI Codex and Grok Build.
 *
 * All three agents have their own plugin/marketplace system, and each one is
 * updated through its own official mechanism — never by poking at caches on
 * disk:
 *
 * - Claude Code: `claude plugin list --json` for detection;
 *   `claude plugin marketplace update` (refresh all sources) followed by
 *   `claude plugin update <id> -y` per plugin. `-y` is required because
 *   auway runs non-interactively (stdout is not a TTY) — it accepts the
 *   marketplace-declared install command, which is Claude Code's official
 *   non-interactive update path.
 * - Codex: no per-plugin update command exists. `codex plugin list --json`
 *   for detection; `codex plugin marketplace upgrade --json` refreshes
 *   user-configured Git marketplaces, then `codex plugin add <id>` re-installs
 *   each plugin at the marketplace's current version (idempotent, versioned
 *   cache under ~/.codex/plugins/cache, config untouched).
 * - Grok Build: `grok plugin list --json` for detection; `grok plugin update`
 *   (omitting the name updates all installed plugins).
 *
 * All plugin-list mutations run serially per agent (they share config/cache
 * state) and behind the host agent's settle gate (see createSettleGate) —
 * an agent's own update may be swapping its binary while we spawn it.
 */

/** Info for an unreadable plugin list (agent missing or command failed). */
function pluginsUnavailable(summary: string): AgentPluginsInfo {
  return { enabled: false, plugins: [], total: 0, summary };
}

/**
 * Parse JSON that may be surrounded by CLI noise (warnings on stderr are
 * joined into the captured output). Falls back to slicing from the first
 * '['/'{' to the last ']'/'}'; undefined when nothing parses.
 */
export function parseJsonLoose(raw: string): unknown {
  const s = raw.trim();
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    const start = Math.min(
      ...[s.indexOf('['), s.indexOf('{')].filter((i) => i !== -1).concat([Number.MAX_SAFE_INTEGER]),
    );
    const end = Math.max(s.lastIndexOf(']'), s.lastIndexOf('}'));
    if (start === Number.MAX_SAFE_INTEGER || end <= start) return undefined;
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

/** Build an AgentPluginsInfo from generic id/version/enabled records. */
function infoFrom(records: AgentPluginInfo[]): AgentPluginsInfo {
  return {
    enabled: true,
    plugins: records,
    total: records.length,
    summary: `${records.length} plugin${records.length === 1 ? '' : 's'}`,
  };
}

/** One-line status for the aggregate renderer row. */
export function pluginsStatusLine(info: AgentPluginsInfo, updated?: number): string {
  if (!info.total) return '0 plugins';
  const base = `${info.total} plugin${info.total === 1 ? '' : 's'}`;
  return updated && updated > 0 ? `${base} · ${updated} updated` : base;
}

/** Count plugins whose version changed between two detections. */
export function countUpdated(before: AgentPluginsInfo, after: AgentPluginsInfo): number {
  const beforeById = new Map(before.plugins.map((p) => [p.id, p.version]));
  let updated = 0;
  for (const p of after.plugins) {
    const was = beforeById.get(p.id);
    if (was === undefined) continue; // newly appeared/removed — not a version bump
    if ((was ?? null) !== (p.version ?? null)) updated++;
  }
  return updated;
}

interface RunOptions {
  timeoutMs?: number;
  /** How many times to retry after a spawn ENOENT (default 3). */
  retries?: number;
  /** Base backoff between ENOENT retries in ms (default 400, linear growth). */
  retryDelayMs?: number;
}

/* ---------- Claude Code ---------- */

/** Parse `claude plugin list --json` output (array of plugin records). */
export function parseClaudePlugins(raw: string): AgentPluginInfo[] {
  const arr = parseJsonLoose(raw);
  if (!Array.isArray(arr)) return [];
  return arr.flatMap((e): AgentPluginInfo[] => {
    if (typeof e !== 'object' || e === null) return [];
    const rec = e as { id?: unknown; version?: unknown; enabled?: unknown };
    if (typeof rec.id !== 'string' || !rec.id) return [];
    return [
      {
        id: rec.id,
        version: rec.version === 'unknown' || typeof rec.version !== 'string' ? null : rec.version,
        enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      },
    ];
  });
}

export async function detectClaudePlugins(opts: RunOptions = {}): Promise<AgentPluginsInfo> {
  const r = await runWithEnoentRetry(['claude', 'plugin', 'list', '--json'], opts);
  if (r.code !== 0) return pluginsUnavailable('claude plugin list failed');
  return infoFrom(parseClaudePlugins(r.output));
}

/**
 * Whether Claude Code can update a plugin id.
 *
 * Two pseudo-marketplaces appear in `plugin list` but are not backed by an
 * updatable source, so `plugin update` fails for them on every run:
 * `@skills-dir` (a plugin loaded straight from ~/.claude/skills/ — exits 1
 * with failureCode "directory_loaded") and `@builtin` (ships inside the CLI
 * itself — "not_found"). Skipping them is what "no update source" means for
 * skills as well; asking anyway only paints the row red forever.
 */
export function isClaudePluginUpdatable(id: string): boolean {
  const at = id.lastIndexOf('@');
  const marketplace = at === -1 ? '' : id.slice(at + 1);
  return marketplace !== 'skills-dir' && marketplace !== 'builtin';
}

/** One subprocess result, joined output plus the separated streams. */
interface CmdResult {
  code: number;
  output: string;
  stdout?: string;
  stderr?: string;
}

/** First non-empty line, with CLI markers (✘/❯/✖) and indentation stripped. */
function firstErrorLine(raw: string | undefined): string {
  for (const line of (raw ?? '').split('\n')) {
    const s = line.replace(/^\s*[✘❯✖]\s*/, '').trim();
    if (s) return s;
  }
  return '';
}

/**
 * Real error text from a failed agent-plugin command.
 *
 * A CLI's joined `output` is stdout followed by stderr, so if the tool writes
 * progress on stdout (`Checking for updates for plugin …`, `Updating
 * marketplace: …`) the first line is a progress message, never the error.
 * Prefer the `--json` result line (Claude Code: message + failureCode), then
 * stderr, then any stdout line that is not progress chatter.
 *
 * Verified stream shapes: Claude Code (progress→stdout, error→stderr, with
 * `--json` also on stdout) and Codex (error→stderr only, stdout empty).
 * Grok is assumed to follow the same error→stderr convention.
 */
export function commandError(r: CmdResult): string {
  const json = parseJsonLoose(r.stdout ?? '');
  if (typeof json === 'object' && json !== null) {
    const rec = json as { outcome?: unknown; message?: unknown; failureCode?: unknown };
    if (rec.outcome === 'failed' && typeof rec.message === 'string' && rec.message) {
      return typeof rec.failureCode === 'string' && rec.failureCode
        ? `${rec.message} [${rec.failureCode}]`
        : rec.message;
    }
  }
  const fromStderr = firstErrorLine(r.stderr);
  if (fromStderr) return fromStderr;
  const noise = /^(Checking for updates|Updating marketplace)/;
  const fromStdout = (r.stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !noise.test(l));
  return fromStdout ?? firstErrorLine(r.output) ?? `exit code ${r.code}`;
}

/** Result of updating one agent's plugins; `note` is a non-failure aside. */
export interface PluginsUpdateResult {
  code: number;
  output: string;
  note?: string;
}

/** Whether this Claude Code exposes `plugin update --json` (one result line on stdout). */
async function claudePluginUpdateHasJson(opts: RunOptions): Promise<boolean> {
  const r = await runWithEnoentRetry(['claude', 'plugin', 'update', '--help'], opts);
  return r.code === 0 && r.output.includes('--json');
}

/**
 * Update all Claude Code plugins: refresh every marketplace, then update each
 * updatable plugin serially. `-y` is required for non-TTY runs (official
 * non-interactive flag accepting the marketplace-declared command).
 *
 * `--json` is used when the installed CLI supports it: it yields the failure
 * reason and failureCode, which the human output only writes to stderr behind
 * a stdout progress line.
 */
export async function updateClaudePlugins(
  plugins: AgentPluginInfo[],
  opts: RunOptions = {},
): Promise<PluginsUpdateResult> {
  const errors: string[] = [];
  const updatable = plugins.filter((p) => isClaudePluginUpdatable(p.id));
  const skipped = plugins.length - updatable.length;
  const note = skipped ? `${skipped} not updatable` : undefined;

  const mkt = await runWithEnoentRetry(['claude', 'plugin', 'marketplace', 'update'], opts);
  if (mkt.code !== 0) {
    errors.push(`claude plugin marketplace update: ${commandError(mkt)}`);
  }
  const json = updatable.length > 0 && (await claudePluginUpdateHasJson(opts));
  for (const p of updatable) {
    const cmd = ['claude', 'plugin', 'update', p.id, '-y'];
    if (json) cmd.push('--json');
    const r = await runWithEnoentRetry(cmd, opts);
    if (r.code !== 0) errors.push(`${p.id}: ${commandError(r)}`);
  }
  return errors.length
    ? { code: 1, output: errors.join('\n'), note }
    : { code: 0, output: `${updatable.length} plugin(s) processed`, note };
}

/* ---------- OpenAI Codex ---------- */

/** Parse `codex plugin list --json` output ({installed: [...]}) — installed only. */
export function parseCodexPlugins(raw: string): AgentPluginInfo[] {
  const obj = parseJsonLoose(raw);
  const installed = (obj as { installed?: unknown } | undefined)?.installed;
  if (!Array.isArray(installed)) return [];
  return installed.flatMap((e): AgentPluginInfo[] => {
    if (typeof e !== 'object' || e === null) return [];
    const rec = e as {
      pluginId?: unknown;
      version?: unknown;
      installed?: unknown;
      enabled?: unknown;
      marketplaceSource?: { source?: unknown };
    };
    if (typeof rec.pluginId !== 'string' || !rec.pluginId) return [];
    if (rec.installed === false) return [];
    const rawSource = rec.marketplaceSource?.source;
    return [
      {
        id: rec.pluginId,
        version: typeof rec.version === 'string' && rec.version ? rec.version : null,
        enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
        // Strip the Win32 extended-length prefix so paths compare as written.
        source:
          typeof rawSource === 'string' && rawSource ? rawSource.replace(/^\\\\\?\\/, '') : undefined,
      },
    ];
  });
}

/**
 * Codex ships some plugins inside itself, from marketplaces it regenerates on
 * its own (`~/.cache/codex-runtimes/...` and `~/.codex/.tmp/bundled-marketplaces/...`).
 * Their content only changes when codex does, and re-adding them through
 * `codex plugin add` fails while a codex session is running, because the cache
 * entry is in use — "failed to back up plugin cache entry ... (os error 5)".
 * Skip them the way Claude's `@builtin` is skipped.
 */
export function isCodexPluginUpdatable(p: AgentPluginInfo): boolean {
  if (!p.source) return true;
  const s = p.source.toLowerCase().replace(/\\/g, '/');
  return !s.includes('/codex-runtimes/') && !s.includes('/bundled-marketplaces/');
}

export async function detectCodexPlugins(opts: RunOptions = {}): Promise<AgentPluginsInfo> {
  const r = await runWithEnoentRetry(['codex', 'plugin', 'list', '--json'], opts);
  if (r.code !== 0) return pluginsUnavailable('codex plugin list failed');
  return infoFrom(parseCodexPlugins(r.output));
}

/**
 * Update Codex plugins. There is no per-plugin update command, so: refresh all
 * configured Git marketplaces (official `codex plugin marketplace upgrade`),
 * then re-install each installed plugin via `codex plugin add <id>` which
 * pulls the marketplace's current version into the versioned plugin cache.
 */
export async function updateCodexPlugins(
  plugins: AgentPluginInfo[],
  opts: RunOptions = {},
): Promise<{ code: number; output: string; note?: string }> {
  const errors: string[] = [];
  const mkt = await runWithEnoentRetry(['codex', 'plugin', 'marketplace', 'upgrade', '--json'], opts);
  if (mkt.code !== 0) {
    errors.push(`codex plugin marketplace upgrade: ${commandError(mkt)}`);
  }
  const updatable = plugins.filter(isCodexPluginUpdatable);
  const skipped = plugins.length - updatable.length;
  const note = skipped ? `${skipped} not updatable` : undefined;
  for (const p of updatable) {
    const r = await runWithEnoentRetry(['codex', 'plugin', 'add', p.id], opts);
    if (r.code !== 0) errors.push(`${p.id}: ${commandError(r)}`);
  }
  return errors.length
    ? { code: 1, output: errors.join('\n'), note }
    : { code: 0, output: `${updatable.length} plugin(s) processed`, note };
}

/* ---------- Grok Build ---------- */

/** Parse `grok plugin list --json` output (array; [] when none installed). */
export function parseGrokPlugins(raw: string): AgentPluginInfo[] {
  const arr = parseJsonLoose(raw);
  if (!Array.isArray(arr)) return [];
  return arr.flatMap((e): AgentPluginInfo[] => {
    if (typeof e !== 'object' || e === null) return [];
    const rec = e as { name?: unknown; id?: unknown; version?: unknown; enabled?: unknown };
    const id = typeof rec.id === 'string' && rec.id ? rec.id : rec.name;
    if (typeof id !== 'string' || !id) return [];
    return [
      {
        id,
        version: typeof rec.version === 'string' && rec.version ? rec.version : null,
        enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      },
    ];
  });
}

export async function detectGrokPlugins(opts: RunOptions = {}): Promise<AgentPluginsInfo> {
  const r = await runWithEnoentRetry(['grok', 'plugin', 'list', '--json'], opts);
  if (r.code !== 0) return pluginsUnavailable('grok plugin list failed');
  return infoFrom(parseGrokPlugins(r.output));
}

/** Update all Grok plugins via the official bulk command `grok plugin update`. */
export async function updateGrokPlugins(opts: RunOptions = {}): Promise<{ code: number; output: string }> {
  const r = await runWithEnoentRetry(['grok', 'plugin', 'update'], opts);
  return { code: r.code, output: r.code === 0 ? r.output : commandError(r) };
}
