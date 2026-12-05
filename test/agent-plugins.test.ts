import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseClaudePlugins,
  parseCodexPlugins,
  parseGrokPlugins,
  parseJsonLoose,
  detectClaudePlugins,
  detectCodexPlugins,
  detectGrokPlugins,
  updateClaudePlugins,
  isClaudePluginUpdatable,
  commandError,
  updateCodexPlugins,
  isCodexPluginUpdatable,
  updateGrokPlugins,
  pluginsStatusLine,
  countUpdated,
} from '../src/agent-plugins.js';
import { runWithEnoentRetry } from '../src/update.js';
import type { AgentPluginsInfo } from '../src/types.js';

// Mock the subprocess runner so detect/update run without spawning anything.
vi.mock('../src/update.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/update.js')>();
  return { ...mod, runWithEnoentRetry: vi.fn() };
});

const ok = (output: string) => ({ code: 0, output });

const CLAUDE_JSON = JSON.stringify([
  { id: 'code-review@claude-plugins-official', version: 'unknown', scope: 'user', enabled: true },
  { id: 'superpowers@claude-plugins-official', version: '6.3.0', scope: 'user', enabled: true },
  { id: 'disabled-one@claude-plugins-official', version: '1.0.0', scope: 'user', enabled: false },
]);

const CODEX_JSON = JSON.stringify({
  installed: [
    {
      pluginId: 'documents@openai-primary-runtime',
      version: '26.905.11957',
      installed: true,
      enabled: true,
      marketplaceSource: {
        sourceType: 'local',
        source:
          '\\\\?\\C:\\Users\\dean\\.cache\\codex-runtimes\\codex-primary-runtime\\plugins\\openai-primary-runtime',
      },
    },
    {
      pluginId: 'chrome@openai-bundled',
      version: '26.901.51231',
      installed: false,
      enabled: false,
    },
  ],
});

const GROK_JSON = JSON.stringify([{ name: 'grok-plugin-x', version: '0.2.0', enabled: true }]);

beforeEach(() => {
  vi.mocked(runWithEnoentRetry).mockReset();
});

describe('parseJsonLoose', () => {
  it('parses plain JSON', () => {
    expect(parseJsonLoose('[]')).toEqual([]);
    expect(parseJsonLoose('  {"a":1}\n')).toEqual({ a: 1 });
  });

  it('slices JSON out of surrounding CLI noise', () => {
    expect(parseJsonLoose('warn: something\n[{"id":"x"}]\n')).toEqual([{ id: 'x' }]);
  });

  it('returns undefined for garbage', () => {
    expect(parseJsonLoose('not json at all')).toBeUndefined();
    expect(parseJsonLoose('')).toBeUndefined();
  });
});

describe('parseClaudePlugins', () => {
  it('parses ids, maps "unknown" versions to null, keeps enabled flag', () => {
    const plugins = parseClaudePlugins(CLAUDE_JSON);
    expect(plugins).toHaveLength(3);
    expect(plugins[0]).toEqual({
      id: 'code-review@claude-plugins-official',
      version: null,
      enabled: true,
    });
    expect(plugins[1]!.version).toBe('6.3.0');
    expect(plugins[2]!.enabled).toBe(false);
  });

  it('returns empty for non-array output', () => {
    expect(parseClaudePlugins('error: not logged in')).toEqual([]);
  });
});

describe('parseCodexPlugins', () => {
  it('keeps installed plugins only', () => {
    const plugins = parseCodexPlugins(CODEX_JSON);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]).toEqual({
      id: 'documents@openai-primary-runtime',
      version: '26.905.11957',
      enabled: true,
      // the Win32 extended-length prefix is stripped
      source: 'C:\\Users\\dean\\.cache\\codex-runtimes\\codex-primary-runtime\\plugins\\openai-primary-runtime',
    });
  });

  it('returns empty when JSON shape is unexpected', () => {
    expect(parseCodexPlugins('[]')).toEqual([]);
  });
});

describe('parseGrokPlugins', () => {
  it('accepts name or id, empty array means none installed', () => {
    expect(parseGrokPlugins('[]')).toEqual([]);
    const plugins = parseGrokPlugins(GROK_JSON);
    expect(plugins).toEqual([{ id: 'grok-plugin-x', version: '0.2.0', enabled: true }]);
  });
});

describe('detectors', () => {
  it('claude: builds info from list --json', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok(CLAUDE_JSON));
    const info = await detectClaudePlugins();
    expect(vi.mocked(runWithEnoentRetry).mock.calls[0]![0]).toEqual([
      'claude',
      'plugin',
      'list',
      '--json',
    ]);
    expect(info.total).toBe(3);
    expect(info.summary).toBe('3 plugins');
  });

  it('claude: marks info disabled when the list command fails', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue({ code: 1, output: 'boom' });
    const info = await detectClaudePlugins();
    expect(info.enabled).toBe(false);
    expect(info.total).toBe(0);
  });

  it('codex: builds info from list --json (installed only)', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok(CODEX_JSON));
    const info = await detectCodexPlugins();
    expect(info.total).toBe(1);
  });

  it('grok: empty list is a valid zero-plugin state', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok('[]'));
    const info = await detectGrokPlugins();
    expect(info.enabled).toBe(true);
    expect(info.total).toBe(0);
  });
});

describe('isClaudePluginUpdatable', () => {
  it('rejects the two pseudo-marketplaces with no update source', () => {
    expect(isClaudePluginUpdatable('humanizer@skills-dir')).toBe(false);
    expect(isClaudePluginUpdatable('cc-plugin-privacy@builtin')).toBe(false);
  });

  it('accepts marketplace plugins (and ids without a marketplace suffix)', () => {
    expect(isClaudePluginUpdatable('code-review@claude-plugins-official')).toBe(true);
    expect(isClaudePluginUpdatable('bare-id')).toBe(true);
  });
});

describe('commandError', () => {
  it('takes the JSON message and failureCode, not the stdout progress line', () => {
    const err = commandError({
      code: 1,
      output: 'Checking for updates for plugin "humanizer@skills-dir"…\n' + "This plugin is loaded from ~/.claude/skills/",
      stdout:
        '{"command":"update","outcome":"failed","message":"This plugin is loaded from ~/.claude/skills/","failureCode":"directory_loaded"}',
      stderr: "This plugin is loaded from ~/.claude/skills/\n",
    });
    expect(err).toBe('This plugin is loaded from ~/.claude/skills/ [directory_loaded]');
  });

  it('falls back to stderr when the CLI has no --json', () => {
    const err = commandError({
      code: 1,
      output: 'Updating marketplace: mkt...\n⏳ something',
      stdout: 'Updating marketplace: mkt...\n',
      stderr: '✘ Failed to update marketplace(s): Marketplace \'mkt\' not found\n',
    });
    expect(err).toBe("Failed to update marketplace(s): Marketplace 'mkt' not found");
  });
});

describe('updateClaudePlugins', () => {
  it('refreshes marketplaces first, then updates every plugin with -y, serially', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok('done'));
    const r = await updateClaudePlugins([
      { id: 'a@mkt', version: '1.0.0', enabled: true },
      { id: 'b@mkt', version: '1.0.0', enabled: true },
    ]);
    expect(r.code).toBe(0);
    const cmds = vi.mocked(runWithEnoentRetry).mock.calls.map((c) => c[0]);
    // `--help` probes for --json support; 'done' does not mention it → legacy path.
    expect(cmds).toEqual([
      ['claude', 'plugin', 'marketplace', 'update'],
      ['claude', 'plugin', 'update', '--help'],
      ['claude', 'plugin', 'update', 'a@mkt', '-y'],
      ['claude', 'plugin', 'update', 'b@mkt', '-y'],
    ]);
  });

  it('uses --json when the CLI supports it', async () => {
    vi.mocked(runWithEnoentRetry)
      .mockResolvedValueOnce(ok('refreshed'))
      .mockResolvedValueOnce(ok('Usage: claude plugin update [options] <plugin>\n  --json  Print one machine-readable result line'))
      .mockResolvedValueOnce(ok('{"outcome":"ok"}'));
    const r = await updateClaudePlugins([{ id: 'a@mkt', version: '1.0.0', enabled: true }]);
    expect(r.code).toBe(0);
    const cmds = vi.mocked(runWithEnoentRetry).mock.calls.map((c) => c[0]);
    expect(cmds).toContainEqual(['claude', 'plugin', 'update', 'a@mkt', '-y', '--json']);
  });

  it('skips skills-dir and builtin plugins instead of failing the run', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok('done'));
    const r = await updateClaudePlugins([
      { id: 'humanizer@skills-dir', version: '4.0.0', enabled: true },
      { id: 'cc-plugin-privacy@builtin', version: null, enabled: true },
      { id: 'a@mkt', version: '1.0.0', enabled: true },
    ]);
    expect(r.code).toBe(0);
    expect(r.note).toBe('2 not updatable');
    const cmds = vi.mocked(runWithEnoentRetry).mock.calls.map((c) => c[0]);
    expect(cmds.filter((c) => c[2] === 'update' && c[3] !== '--help')).toEqual([
      ['claude', 'plugin', 'update', 'a@mkt', '-y'],
    ]);
  });

  it('aggregates per-plugin failures instead of aborting the loop', async () => {
    vi.mocked(runWithEnoentRetry)
      .mockResolvedValueOnce(ok('refreshed'))
      .mockResolvedValueOnce(ok('--json'))
      .mockResolvedValueOnce({
        code: 1,
        output: 'Checking for updates for plugin "a@mkt"…\n✘ Failed to update plugin "a@mkt": boom',
        stdout: '{"outcome":"failed","message":"boom","failureCode":"not_found"}',
        stderr: '✘ Failed to update plugin "a@mkt": boom\n',
      })
      .mockResolvedValueOnce(ok('updated'));
    const r = await updateClaudePlugins([
      { id: 'a@mkt', version: null, enabled: true },
      { id: 'b@mkt', version: null, enabled: true },
    ]);
    expect(r.code).toBe(1);
    expect(r.output).toContain('a@mkt: boom [not_found]');
    expect(r.output).not.toContain('Checking for updates');
    expect(vi.mocked(runWithEnoentRetry)).toHaveBeenCalledTimes(4);
  });
});

describe('updateCodexPlugins', () => {
  it('upgrades marketplaces then re-adds each installed plugin', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok('{}'));
    const r = await updateCodexPlugins([{ id: 'documents@openai-primary-runtime', version: '1', enabled: true }]);
    expect(r.code).toBe(0);
    const cmds = vi.mocked(runWithEnoentRetry).mock.calls.map((c) => c[0]);
    expect(cmds).toEqual([
      ['codex', 'plugin', 'marketplace', 'upgrade', '--json'],
      ['codex', 'plugin', 'add', 'documents@openai-primary-runtime'],
    ]);
  });

  it('reports the stderr error, not stdout chatter, for a failed add', async () => {
    vi.mocked(runWithEnoentRetry)
      .mockResolvedValueOnce(ok('{"selectedMarketplaces":[],"errors":[]}'))
      .mockResolvedValueOnce({
        code: 1,
        // Codex writes errors to stderr only; a future progress line on
        // stdout must not shadow it.
        output: 'Resolving marketplace…\nError: plugin `a` was not found in marketplace `m`',
        stdout: 'Resolving marketplace…\n',
        stderr: 'Error: plugin `a` was not found in marketplace `m`\n',
      });
    const r = await updateCodexPlugins([{ id: 'a@m', version: '1', enabled: true }]);
    expect(r.code).toBe(1);
    expect(r.output).toBe('a@m: Error: plugin `a` was not found in marketplace `m`');
  });
});

describe('updateGrokPlugins', () => {
  it('runs the official bulk update command', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue(ok('updated'));
    const r = await updateGrokPlugins();
    expect(r.code).toBe(0);
    expect(vi.mocked(runWithEnoentRetry).mock.calls[0]![0]).toEqual(['grok', 'plugin', 'update']);
  });

  it('reports the stderr error when the bulk update fails', async () => {
    vi.mocked(runWithEnoentRetry).mockResolvedValue({
      code: 1,
      output: 'Updating plugins…\nError: marketplace unreachable',
      stdout: 'Updating plugins…\n',
      stderr: 'Error: marketplace unreachable\n',
    });
    const r = await updateGrokPlugins();
    expect(r.code).toBe(1);
    expect(r.output).toBe('Error: marketplace unreachable');
  });
});

describe('countUpdated / pluginsStatusLine', () => {
  const info = (vers: (string | null)[]): AgentPluginsInfo => ({
    enabled: true,
    total: vers.length,
    summary: '',
    plugins: vers.map((v, i) => ({ id: `p${i}@m`, version: v, enabled: true })),
  });

  it('counts version changes, ignores new/removed plugins', () => {
    expect(countUpdated(info(['1.0.0', '2.0.0']), info(['1.0.1', '2.0.0']))).toBe(1);
    expect(countUpdated(info(['1.0.0']), info(['1.0.0', '2.0.0']))).toBe(0);
    expect(countUpdated(info([null]), info(['1.0.0']))).toBe(1);
  });

  it('formats the status line', () => {
    expect(pluginsStatusLine(info([]))).toBe('0 plugins');
    expect(pluginsStatusLine(info(['1.0.0']))).toBe('1 plugin');
    expect(pluginsStatusLine(info(['1.0.0', '1.0.0']), 1)).toBe('2 plugins · 1 updated');
  });
});

describe('codex bundled marketplaces', () => {
  const mk = (id: string, source?: string) => ({ id, version: '1.0.0', enabled: true, source });

  it('skips plugins from marketplaces codex generates itself', () => {
    expect(isCodexPluginUpdatable(mk('a@openai-bundled', 'C:\\Users\\d\\.codex\\.tmp\\bundled-marketplaces\\openai-bundled'))).toBe(false);
    expect(isCodexPluginUpdatable(mk('b@openai-primary-runtime', 'C:\\Users\\d\\.cache\\codex-runtimes\\codex-primary-runtime\\plugins\\openai-primary-runtime'))).toBe(false);
  });

  it('keeps user marketplaces and plugins with no source', () => {
    expect(isCodexPluginUpdatable(mk('c@claude-hud', 'C:\\Users\\d\\.codex\\.tmp\\marketplaces\\claude-hud'))).toBe(true);
    expect(isCodexPluginUpdatable(mk('d@unknown'))).toBe(true);
  });

  it('does not re-add bundled plugins, and says how many were skipped', async () => {
    const addCalls: string[] = [];
    vi.mocked(runWithEnoentRetry).mockImplementation((async (cmd: string[]) => {
      if (cmd[2] === 'add') addCalls.push(cmd[3]!);
      return ok('{}');
    }) as never);

    const r = await updateCodexPlugins([
      mk('codex-app-tools@openai-bundled', 'C:\\Users\\d\\.codex\\.tmp\\bundled-marketplaces\\openai-bundled'),
      mk('claude-hud@claude-hud', 'C:\\Users\\d\\.codex\\.tmp\\marketplaces\\claude-hud'),
    ]);

    expect(r.code).toBe(0);
    expect(addCalls).toEqual(['claude-hud@claude-hud']);
    expect(r.note).toBe('1 not updatable');
  });
});
