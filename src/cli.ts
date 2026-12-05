#!/usr/bin/env node
import { detectAllAsync, managerLabel } from './detect.js';
import { updateAgents, createSettleGate } from './update.js';
import { detectPiExtensions, updatePiExtensions, extensionsStatusLine } from './pi-extensions.js';
import {
  detectClaudePlugins,
  detectCodexPlugins,
  detectGrokPlugins,
  updateClaudePlugins,
  updateCodexPlugins,
  updateGrokPlugins,
  pluginsStatusLine,
  countUpdated,
} from './agent-plugins.js';
import { detectSkills, updateSkills, skillsStatusLine } from './skills.js';
import type { AgentPluginsInfo, PiExtensionsInfo } from './types.js';
import { createRenderer, createSpinner, color } from './render.js';
import type { Renderer } from './render.js';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { piInstallerCommand, pathWithManagedBin } from './pi-migrate.js';
import { resolveBin, needsShell, shellCommand } from './shell.js';

const VERSION = getVersion();

function getVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(join(fileURLToPath(import.meta.url), '..', '..', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const isTTY = process.stdout.isTTY && !process.env.CI;

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

/* ---------- ecosystem tasks (extensions / plugins / skills) ---------- */

/** Is the named agent among the detected agents? */
function agentInstalled(agents: { def: { name: string } }[], name: string): boolean {
  return agents.some((a) => a.def.name === name);
}

function printPiExtensions(ext: PiExtensionsInfo): void {
  if (!ext.total) {
    console.log(color.dim('Pi Extensions: none installed'));
    return;
  }
  console.log(
    color.bold(
      `Pi Extensions (${ext.total} package${ext.total === 1 ? '' : 's'}, ` +
        (ext.outdatedCount
          ? `${ext.outdatedCount} update${ext.outdatedCount === 1 ? '' : 's'} available):`
          : 'all up to date):'),
    ),
  );
  for (const p of ext.packages) {
    let ver: string;
    let tag: string;
    if (p.type === 'npm') {
      ver = p.outdated ? `${p.installed ?? '?'} → ${p.latest ?? '?'}` : (p.installed ?? '?');
      tag = p.pinned ? color.dim('pinned') : p.outdated ? color.yellow('update') : color.green('ok');
    } else {
      ver = p.installed ?? '?';
      tag = color.dim(p.type === 'git' ? `git${p.pinned ? ' (pinned)' : ''}` : 'local');
    }
    console.log(`  ${pad(p.name, 32)} ${pad(ver, 16)}${tag}`);
  }
}

function printAgentPlugins(title: string, info: AgentPluginsInfo): void {
  if (!info.total) {
    console.log(color.dim(`${title}: none installed`));
    return;
  }
  console.log(color.bold(`${title} (${info.total}):`));
  for (const p of info.plugins) {
    console.log(`  ${pad(p.id, 44)} ${pad(p.version ?? '?', 16)}${p.enabled ? '' : color.dim(' (disabled)')}`);
  }
}

/**
 * Run the aggregate "Pi Extensions" task inside the update panel: detect,
 * run `pi update --extensions`, re-detect, report. Even when pi itself is up
 * to date, extensions are checked and updated (git refs are reconciled too).
 */
async function runPiExtensionsTask(renderer: Renderer, index: number): Promise<void> {
  const before = await detectPiExtensions();
  if (!before.total) {
    // Nothing installed → no row at all (an empty category is not a result).
    renderer.update(index, {
      state: 'skipped',
      before: null,
      after: null,
      error: 'no pi extensions installed',
      silent: true,
    });
    return;
  }
  renderer.update(index, { state: 'running', before: extensionsStatusLine(before) });
  const { code, output } = await updatePiExtensions();
  if (code !== 0) {
    renderer.update(index, {
      state: 'failed',
      before: extensionsStatusLine(before),
      after: extensionsStatusLine(before),
      error: output.split('\n').slice(0, 8).join('\n') || `exit code ${code}`,
    });
    return;
  }
  const after = await detectPiExtensions();
  renderer.update(index, {
    state: 'success',
    before: extensionsStatusLine(before),
    after: extensionsStatusLine(after),
  });
}

/** Generic plugin-task runner: detect → update via the agent's own flow → re-detect. */
async function runPluginsTask(
  renderer: Renderer,
  index: number,
  label: string,
  detect: () => Promise<AgentPluginsInfo>,
  update: (plugins: AgentPluginsInfo['plugins']) => Promise<{ code: number; output: string; note?: string }>,
): Promise<void> {
  const before = await detect();
  if (!before.total) {
    // Nothing installed → no row at all (an empty category is not a result).
    // A failed listing (`enabled: false`) is a different thing: that is a real
    // problem, so it stays visible instead of masquerading as "none installed".
    renderer.update(index, {
      state: 'skipped',
      before: null,
      after: null,
      error: before.enabled ? `no ${label.toLowerCase()} installed` : before.summary,
      silent: before.enabled,
    });
    return;
  }
  renderer.update(index, { state: 'running', before: pluginsStatusLine(before) });
  const { code, output, note } = await update(before.plugins);
  if (code !== 0) {
    const lines = output.split('\n').slice(0, 8);
    if (note) lines.push(note);
    renderer.update(index, {
      state: 'failed',
      before: pluginsStatusLine(before),
      after: pluginsStatusLine(before),
      error: lines.join('\n') || `exit code ${code}`,
    });
    return;
  }
  const after = await detect();
  const status = pluginsStatusLine(after, countUpdated(before, after));
  renderer.update(index, {
    state: 'success',
    before: pluginsStatusLine(before),
    after: note ? `${status} · ${note}` : status,
  });
}

/** Skills task: git-backed skills are pulled; source-less copies are reported. */
async function runSkillsTask(renderer: Renderer, index: number): Promise<void> {
  const before = detectSkills();
  if (!before.total) {
    // Nothing to do → no row (same rule as the plugin/extension tasks).
    renderer.update(index, {
      state: 'skipped',
      before: null,
      after: null,
      error: 'no skills found',
      silent: true,
    });
    return;
  }
  renderer.update(index, { state: 'running', before: skillsStatusLine(before) });
  const { code, output, updated } = await updateSkills(before);
  if (code !== 0) {
    renderer.update(index, {
      state: 'failed',
      before: skillsStatusLine(before),
      after: skillsStatusLine(before),
      error: output.split('\n').slice(0, 8).join('\n') || `exit code ${code}`,
    });
    return;
  }
  const after = detectSkills();
  renderer.update(index, {
    state: 'success',
    before: skillsStatusLine(before),
    after: skillsStatusLine(after, updated),
  });
}

/* ---------- migration ---------- */

/** Run a command with the terminal attached, resolving to its exit code. */
function runInteractive(cmd: string[]): Promise<number> {
  const [bin, ...args] = cmd;
  return new Promise((resolve) => {
    if (!bin) {
      resolve(1);
      return;
    }
    // Resolving avoids a PATHEXT miss being why a spawn fails; on Windows the
    // targets are powershell.exe (a real executable) and npm.cmd / choco.exe,
    // where only the .cmd shim needs to go through the shell.
    const target = resolveBin(bin);
    const child = needsShell(process.platform, target)
      ? spawn(shellCommand(target, args), { stdio: 'inherit', shell: true })
      : spawn(target, args, { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function cmdMigrate(target?: string): Promise<void> {
  const name = target ?? 'pi';
  if (name === 'pi') {
    await migratePi();
    return;
  }
  if (name === 'opencode') {
    await migrateOpencode();
    return;
  }
  console.log(
    color.yellow(`nothing to migrate for ${name}: migratable installs are pi (npm → managed) and opencode (chocolatey → npm)`),
  );
  process.exitCode = 1;
}

/**
 * opencode deliberately ships no Windows package manager ("Windows package
 * managers are not supported") and its self-updater has no Chocolatey method,
 * so a choco-owned binary can never update itself. Moving to the official npm
 * package keeps it updatable: auway then owns it through the npm manager.
 *
 * The official channel is installed *before* the choco package is removed, so
 * a failed download leaves the working install in place.
 */
async function migrateOpencode(): Promise<void> {
  const spinner = createSpinner('Detecting opencode');
  const agents = await detectAllAsync();
  spinner.done();
  const oc = agents.find((a) => a.def.name === 'opencode');
  if (!oc) {
    console.log(color.yellow('opencode is not installed (nothing on PATH).'));
    process.exitCode = 1;
    return;
  }
  if (oc.manager !== 'choco') {
    if (oc.manager === 'npm' || oc.manager === 'native') {
      console.log(
        color.green(
          `opencode ${oc.version ?? '?'} is a ${managerLabel(oc.manager)} install; it does not need migrating.`,
        ),
      );
      return;
    }
    console.log(
      color.yellow(`opencode is a ${managerLabel(oc.manager)} install; only Chocolatey installs are migrated.`),
    );
    process.exitCode = 1;
    return;
  }

  const pkg = oc.def.npmPackage;
  if (!pkg) {
    console.log(color.yellow('no npm package name for opencode; cannot migrate.'));
    process.exitCode = 1;
    return;
  }
  const chocoPkg = oc.managerTarget ?? oc.def.chocoPackage ?? 'opencode';
  console.log(`opencode ${oc.version ?? '?'} comes from the Chocolatey package "${chocoPkg}".`);
  console.log(color.dim(`Installing the official package ${pkg} from npm, then removing the Chocolatey shim.\n`));

  const code = await runInteractive(['npm', 'install', '-g', `${pkg}@latest`]);
  if (code !== 0) {
    console.log(color.red(`\nnpm exited with code ${code}; the Chocolatey install is untouched.`));
    process.exitCode = 1;
    return;
  }

  const uninstall = await runInteractive(['choco', 'uninstall', chocoPkg, '-y']);
  if (uninstall !== 0) {
    console.log(
      color.yellow(
        `\nThe npm package is installed, but removing the Chocolatey package failed (code ${uninstall}).` +
          `\nChocolatey needs an elevated shell - run this in an Administrator terminal, then re-check with 'auway list':` +
          `\n  choco uninstall ${chocoPkg} -y`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const after = (await detectAllAsync()).find((a) => a.def.name === 'opencode');
  if (after?.manager === 'npm') {
    console.log(color.green(`\n✔ opencode ${after.version ?? '?'} migrated to the npm package ${pkg}`));
  } else {
    console.log(
      color.yellow(
        `\nchoco uninstall finished, but opencode still resolves as a ${after ? managerLabel(after.manager) : 'missing'} install.`,
      ),
    );
  }
}

async function migratePi(): Promise<void> {
  const spinner = createSpinner('Detecting pi');
  const agents = await detectAllAsync();
  spinner.done();
  const pi = agents.find((a) => a.def.name === 'pi');
  if (!pi) {
    console.log(color.yellow('pi is not installed (nothing on PATH).'));
    process.exitCode = 1;
    return;
  }
  if (pi.manager === 'managed') {
    console.log(
      color.green(`pi ${pi.version ?? '?'} already uses the managed install at ${pi.managedRoot ?? '?'}`),
    );
    return;
  }
  if (pi.manager !== 'npm') {
    console.log(
      color.yellow(
        `pi is a ${managerLabel(pi.manager)} install; the pi.dev installer only migrates npm installs.`,
      ),
    );
    return;
  }

  // install.sh reads its prompts from /dev/tty, so a redirected stdio still gets
  // the menu. install.ps1 instead checks [Console]::IsOutputRedirected and, with
  // no console, continues with the default action - which for an npm install is
  // "migrate". Uninstalling the npm package and rewriting PATH on an unconfirmed
  // default is not something a piped run should be able to trigger.
  if (process.platform === 'win32' && !process.stdout.isTTY) {
    console.log(
      color.yellow(
        'the Windows installer skips its menu when output is not a terminal and migrates without asking; run this directly in a terminal.',
      ),
    );
    process.exitCode = 1;
    return;
  }

  console.log(`pi ${pi.version ?? '?'} is an npm install (no pinned transitive deps).`);
  console.log(color.dim('Handing the terminal to the official installer - confirm the migration there.'));
  console.log(
    color.dim(
      process.platform === 'win32'
        ? // install.ps1 shows a key menu (y = migrate, the default) and never launches pi.
          'Answer y at its menu; it may also offer to install Node.js or Git for Windows.\n'
        : 'Answer n to "Start pi now?" at the end if you do not want pi to launch.\n',
    ),
  );
  const code = await runInteractive(piInstallerCommand(process.platform));
  if (code !== 0) {
    console.log(color.red(`\ninstaller exited with code ${code}; pi is unchanged.`));
    process.exitCode = 1;
    return;
  }

  // Windows: install.ps1 deletes the npm shim this process was launched from
  // and puts the launcher dir in the registry PATH only, so re-detecting on the
  // inherited PATH would call the migration it just performed "missing".
  if (process.platform === 'win32') {
    process.env.PATH = pathWithManagedBin(process.env.PATH ?? '', homedir(), 'win32');
  }
  const after = (await detectAllAsync()).find((a) => a.def.name === 'pi');
  if (after?.manager === 'managed') {
    console.log(color.green(`\n✔ pi ${after.version ?? '?'} migrated to the managed install at ${after.managedRoot}`));
    if (process.platform === 'win32') {
      console.log(color.dim('Open a new terminal to pick up the launcher directory the installer added to PATH.'));
    }
  } else {
    console.log(
      color.yellow(
        `\ninstaller finished, but pi still resolves as a ${after ? managerLabel(after.manager) : 'missing'} install.`,
      ),
    );
  }
}

/* ---------- commands ---------- */

async function cmdList(): Promise<void> {
  const spinner = createSpinner('Detecting AI agents');
  const agents = await detectAllAsync();
  spinner.done(`Detected ${agents.length} agent(s)`);
  if (!agents.length) {
    console.log(color.yellow('No known AI agents found in PATH.'));
    console.log(
      color.dim(
        'Known agents: ' +
          ['pi', 'claude', 'opencode', 'codex', 'copilot', 'cursor-agent', 'agy', 'grok'].join(', '),
      ),
    );
    return;
  }

  console.log(color.bold(`${agents.length} agent(s) detected:\n`));
  console.log(color.dim(pad('AGENT', 22) + pad('VERSION', 14) + pad('MANAGER', 14) + 'PATH'));
  for (const a of agents) {
    const name = a.manager === 'local' ? color.yellow(`${a.def.label} (skip)`) : a.def.label;
    const ver = a.version ?? '?';
    const mgr =
      a.manager === 'local' ? color.yellow(managerLabel(a.manager)) : color.cyan(managerLabel(a.manager));
    const path = a.manager === 'local' ? color.dim(a.realPath) : a.realPath;
    console.log(pad(name, 22) + pad(ver, 14) + pad(mgr, 14) + path);
    if (a.manager === 'local') {
      console.log('  ' + color.yellow(`  ${a.skipReason ?? ''}`));
    }
  }

  if (agentInstalled(agents, 'pi')) {
    console.log('');
    printPiExtensions(await detectPiExtensions());
  }
  if (agentInstalled(agents, 'claude')) {
    console.log('');
    printAgentPlugins('Claude Plugins', await detectClaudePlugins());
  }
  if (agentInstalled(agents, 'codex')) {
    console.log('');
    printAgentPlugins('Codex Plugins', await detectCodexPlugins());
  }
  if (agentInstalled(agents, 'grok')) {
    console.log('');
    printAgentPlugins('Grok Plugins', await detectGrokPlugins());
  }

  const skills = detectSkills();
  if (skills.total) {
    console.log('');
    console.log(color.bold(`Skills (${skills.summary}):`));
    const gitSkills = skills.skills.filter((s) => s.source === 'git');
    for (const s of gitSkills) {
      console.log(`  ${pad(s.name, 32)} ${pad(s.rev ?? '?', 12)}${color.green('ok')}`);
    }
    if (!gitSkills.length) {
      console.log(color.dim('  (no git-backed skills; plain copies have no update source)'));
    }
  }
}

async function cmdUpdate(targets: string[]): Promise<void> {
  const spinner = createSpinner('Detecting AI agents');
  const t0 = Date.now();
  const allDetected = await detectAllAsync();
  spinner.done(`Detected ${allDetected.length} agent(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  let agents = allDetected;
  if (targets.length) {
    const names = new Set(targets);
    const unknown = targets.filter((t) => !agents.some((a) => a.def.name === t));
    if (unknown.length) {
      console.log(color.yellow(`not installed: ${unknown.join(', ')}`));
    }
    agents = agents.filter((a) => names.has(a.def.name));
    if (!agents.length) {
      console.log(color.yellow('Nothing to update.'));
      return;
    }
  }

  // Ecosystem tasks run alongside their host agent — always on a full run
  // (even when the agent itself is up to date), and on scoped runs only when
  // the scope includes the host (pi precedent). Skills are host-less and only
  // run on full updates.
  interface ExtraTask {
    label: string;
    /** Host agent whose own update must settle before this task spawns it. */
    host?: string;
    run: (renderer: Renderer, index: number) => Promise<void>;
  }
  const inScope = (host: string): boolean =>
    targets.length === 0 || targets.includes(host);
  const extraTasks: ExtraTask[] = [];
  if (agentInstalled(allDetected, 'pi') && inScope('pi')) {
    extraTasks.push({ label: 'Pi Extensions', host: 'pi', run: runPiExtensionsTask });
  }
  if (agentInstalled(allDetected, 'claude') && inScope('claude')) {
    extraTasks.push({
      label: 'Claude Plugins',
      host: 'claude',
      run: (r, i) => runPluginsTask(r, i, 'Claude Plugins', detectClaudePlugins, updateClaudePlugins),
    });
  }
  if (agentInstalled(allDetected, 'codex') && inScope('codex')) {
    extraTasks.push({
      label: 'Codex Plugins',
      host: 'codex',
      run: (r, i) => runPluginsTask(r, i, 'Codex Plugins', detectCodexPlugins, updateCodexPlugins),
    });
  }
  if (agentInstalled(allDetected, 'grok') && inScope('grok')) {
    extraTasks.push({
      label: 'Grok Plugins',
      host: 'grok',
      run: (r, i) =>
        runPluginsTask(r, i, 'Grok Plugins', detectGrokPlugins, () => updateGrokPlugins()),
    });
  }
  if (targets.length === 0 && detectSkills().total > 0) {
    extraTasks.push({ label: 'Skills', run: runSkillsTask });
  }

  const itemCount = agents.length + extraTasks.length;

  console.log(color.bold(`Updating ${itemCount} item(s) concurrently...\n`));
  const renderer = createRenderer({ tty: isTTY });
  agents.forEach((a) => renderer.add(a.def.label));
  const taskIndices = extraTasks.map((t) => renderer.add(t.label));

  // Race fix: an ecosystem task spawns its host agent's CLI while the host's
  // own update (npm update -g / native self-update) may be swapping the bin
  // symlink — spawning inside that window fails with ENOENT. Each task's
  // settle gate holds it until the host's terminal event, which fires only
  // after the post-update version re-check, so the binary is verifiably back
  // on PATH before we spawn it.
  const gates = extraTasks.map((t) => createSettleGate(t.host && agentInstalled(agents, t.host) ? t.host : undefined));

  // Agent self-updates download large binaries (claude ~150MB+); 300s was
  // observed killing `claude update` mid-install behind a proxy, so the
  // default budget is 10min. Override: AUWAY_TIMEOUT_MS=900000 auway
  const timeoutMs = Number(process.env.AUWAY_TIMEOUT_MS) || 600_000;

  await Promise.all([
    updateAgents(agents, {
      onProgress: (index, update) => {
        renderer.update(index, update);
        for (const g of gates) g.observe(index, agents[index]?.def.name, update);
      },
      timeoutMs,
    }),
    ...extraTasks.map((t, i) => (async () => {
      await gates[i]!.settled;
      await t.run(renderer, taskIndices[i]!);
    })()),
  ]);

  const summary = renderer.stop();
  console.log('\n' + summary);

  // pi's npm install works but no longer pins transitive deps; pi itself
  // recommends migrating to the managed install on every self-update.
  const piAgent = allDetected.find((a) => a.def.name === 'pi');
  if (piAgent?.manager === 'npm' && inScope('pi')) {
    console.log(
      color.yellow('\npi runs from an npm install (no pinned transitive deps). Migrate: auway migrate pi'),
    );
  }
}

function cmdHelp(): void {
  console.log(`auway v${VERSION} - update all your AI coding agents

Usage:
  auway                      update all detected agents
  auway update [agents...]   update all, or only the named agents
  auway list                 list detected agents (version, manager, path)
  auway migrate pi           move an npm-installed pi to pi's managed install
                             (hands the terminal to pi.dev's installer:
                             install.sh on macOS/Linux, install.ps1 on Windows)
  auway migrate opencode     move a Chocolatey-installed opencode to the
                             official npm package, then remove the choco shim
  auway --version            print version
  auway --help               print this help

Agents: pi, claude, opencode, codex, copilot, cursor-agent, agy, grok

auway updates each agent via the install manager that provides it:
  npm global → npm install -g <pkg>@latest   brew → brew upgrade <formula>
  pnpm/bun   → add -g <pkg>                  native/managed → <agent> update
  (if npm rejects the global tree, auway installs the package in isolation)
  managed = vendor-owned release store (pi: ~/.pi/agent/install), updated by
  pi itself: staged, version-verified, atomic

Ecosystem tasks (run alongside their host agent, every full update):
  Pi Extensions    pi update --extensions
  Claude Plugins   claude plugin marketplace update + claude plugin update <id> -y
  Codex Plugins    codex plugin marketplace upgrade + codex plugin add <id> (no
                   per-plugin update command exists; re-add pulls the latest)
  Grok Plugins     grok plugin update (all installed)
  Skills           git-backed skill dirs get git pull --ff-only; plain copies
                   have no recorded source and are reported, never guessed

Scoped updates like 'auway update claude' cover that agent's ecosystem tasks
only (claude → its plugins); skills run on full updates.

Environment:
  AUWAY_TIMEOUT_MS   per-command timeout in ms (default 600000). Raise it for
                     slow networks: AUWAY_TIMEOUT_MS=900000 auway

Project-local node_modules installs are always skipped.`);
}

/* ---------- entry ---------- */

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    await cmdUpdate([]);
    return;
  }
  switch (args[0]) {
    case 'list':
    case 'ls':
      await cmdList();
      return;
    case 'update':
    case 'up':
      await cmdUpdate(args.slice(1));
      return;
    case 'migrate':
      await cmdMigrate(args[1]);
      return;
    case '--version':
    case '-v':
      console.log(VERSION);
      return;
    case '--help':
    case '-h':
    case 'help':
      cmdHelp();
      return;
    default:
      console.log(color.red(`Unknown command: ${args[0]}`));
      cmdHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(color.red(`auway error: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
});
