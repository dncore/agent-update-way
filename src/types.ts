/** How a detected agent binary is installed on the machine. */
export type InstallManager =
  | 'npm' // global npm install (incl. fnm/nvm node roots)
  | 'pnpm' // pnpm global store
  | 'bun' // bun global
  | 'brew' // Homebrew formula
  | 'choco' // Chocolatey package (Windows)
  | 'user' // user-level install under ~/node_modules (npm --prefix ~)
  | 'native' // official installer / standalone binary (claude native, opencode binary, ...)
  | 'managed' // vendor-managed release store that updates itself (pi: ~/.pi/agent/install)
  | 'local'; // project-local dependency (node_modules/.bin) - never touch these

/** A known AI coding agent that we can detect and update. */
export interface AgentDef {
  /** Binary name used for PATH detection, e.g. "claude". */
  name: string;
  /** Display name, e.g. "Claude Code". */
  label: string;
  /** Official self-update command for native installations. */
  nativeUpdate: string[];
  /** Version command. */
  versionCmd: string[];
  /** npm package name used when installed via npm/pnpm/bun (e.g. "@earendil-works/pi-coding-agent"). */
  npmPackage?: string;
  /** Homebrew formula name (e.g. "codex"). */
  brewFormula?: string;
  /** Chocolatey package id when it differs from the binary name. Detection
   *  normally reads it from the shim; this is only a fallback. */
  chocoPackage?: string;
  /** GitHub repo whose latest release tag is the latest version for native
   *  installs (e.g. "openai/codex" → tag "rust-v0.161.0"). Used to detect
   *  available updates and no-op self-updates on networks where the vendor's
   *  update endpoints are unreachable. */
  githubReleaseRepo?: string;
  /** Fallback update command for native installs, used when the official
   *  self-update fails or silently no-ops (e.g. bootstrap domains like
   *  chatgpt.com blocked). Platform-specific: unix (sh) / windows (powershell). */
  nativeUpdateFallback?: { unix: string[]; windows: string[] };
  /** Whether `npm update -g <pkg>` is a reliable path (true if npmPackage is set). */
}

/** Everything we know about one detected installation. */
export interface DetectedAgent {
  def: AgentDef;
  /** PATH entry that resolves to the binary. */
  binPath: string;
  /** Real path after symlink resolution. */
  realPath: string;
  manager: InstallManager;
  /** For npm/pnpm/bun: the global package name; for brew: the formula name. */
  managerTarget?: string;
  /** For npm: the node installation root that owns the package (e.g. .../fnm/node-versions/v24/installation). */
  nodeRoot?: string;
  /** For brew: installed via `brew install --cask` (path under Caskroom). */
  brewCask?: boolean;
  /** For managed: the install root owning the release store (e.g. ~/.pi/agent/install). */
  managedRoot?: string;
  /** Parsed version, may be null if unknown. */
  version: string | null;
  /** Human-readable reason when manager is 'local' (skipped). */
  skipReason?: string;
}

/** Result of running one agent's update. */
export interface UpdateResult {
  agent: DetectedAgent;
  status: 'updated' | 'up-to-date' | 'skipped' | 'failed';
  before: string | null;
  after: string | null;
  error?: string;
}

/** Progress event emitted as each agent's update progresses. */
export interface TaskUpdate {
  state: 'running' | 'success' | 'failed' | 'skipped';
  before?: string | null;
  after?: string | null;
  error?: string;
  /**
   * Terminal report-only flag: the task found nothing to do (no plugins, no
   * extensions) and must not be rendered or counted — an absent category is
   * not a result worth printing.
   */
  silent?: boolean;
}

/** A pi extension/skill package installed via `pi install` (npm / git / local). */
export interface PiPackageInfo {
  /** Original source string from settings, e.g. "npm:pi-subagents" or "git:github.com/user/repo@v1". */
  source: string;
  /** Package name (npm) or repo id (git), e.g. "pi-subagents", "gitee.com/Onelap/pi-agent-dispenser". */
  name: string;
  type: 'npm' | 'git' | 'local';
  /** True when the source pins an explicit version/ref (pi skips pinned npm versions on update). */
  pinned: boolean;
  /** Installed version (npm) or short HEAD rev (git); null if unknown. */
  installed: string | null;
  /** Latest registry version (npm only); null if the check failed or not applicable. */
  latest: string | null;
  /** True when an npm update is available (installed < latest, not pinned). */
  outdated: boolean;
  /** Install directory on disk. */
  path: string;
}

/** Aggregate info about a pi installation's extension packages. */
export interface PiExtensionsInfo {
  /** True when settings.json was found and listed at least one package. */
  enabled: boolean;
  packages: PiPackageInfo[];
  total: number;
  npmCount: number;
  gitCount: number;
  /** Names of npm packages that have an available update. */
  outdated: string[];
  outdatedCount: number;
  /** Short human summary, e.g. "8 packages · 2 updates available". */
  summary: string;
}

/** One installed plugin of an agent (claude / codex / grok). */
export interface AgentPluginInfo {
  /** Unique id, e.g. "code-review@claude-plugins-official". */
  id: string;
  /** Version as reported by the agent; null if unknown. */
  version: string | null;
  enabled: boolean;
  /** Where the plugin comes from. Codex reports the marketplace source path,
   *  which is how marketplaces the host generates itself are recognized. */
  source?: string;
}

/** Aggregate info about one agent's installed plugins. */
export interface AgentPluginsInfo {
  /** True when the agent is installed and its plugin list was readable. */
  enabled: boolean;
  plugins: AgentPluginInfo[];
  total: number;
  /** Short human summary, e.g. "19 plugins". */
  summary: string;
}

/** One locally installed skill directory. */
export interface SkillInfo {
  /** Directory name, e.g. "docx". */
  name: string;
  /** Real path after symlink resolution. */
  path: string;
  /** git = a git clone (updatable via git pull); plain = no update source. */
  source: 'git' | 'plain';
  /** Short HEAD rev for git skills; null otherwise/unknown. */
  rev: string | null;
}

/** Aggregate info about locally installed skills. */
export interface SkillsInfo {
  skills: SkillInfo[];
  total: number;
  gitCount: number;
  /** Plain copies have no recorded origin — they cannot be updated reliably. */
  plainCount: number;
  /** Short human summary, e.g. "52 skills (0 git, 52 no update source)". */
  summary: string;
}
