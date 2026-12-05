/**
 * pi's npm → managed migration.
 *
 * pi ships two installers and both build the same releases-v1 store
 * (`~/.pi/agent/install`): `install.sh` on macOS/Linux and `install.ps1` on
 * Windows. These are the exact commands pi itself prints after an npm
 * self-update, and they are the only supported migration path — auway hands
 * the terminal over and never writes into the release tree itself.
 */

/** The official installer for `platform`, as a command + arguments. */
export function piInstallerCommand(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    // Windows PowerShell 5.1 ships on every supported Windows, so `powershell`
    // is always resolvable; pi's installer is written to run under it. The URL
    // is quoted as one argument, not handed to cmd.exe, so `|` stays intact.
    return ['powershell', '-NoProfile', '-Command', 'irm https://pi.dev/install.ps1 | iex'];
  }
  // The `$(…) && [ -n "$s" ]` form makes a blocked fetch exit non-zero instead
  // of piping an empty script into sh (which would "succeed" doing nothing).
  return [
    'sh',
    '-c',
    's=$(curl -fsSL https://pi.dev/install.sh) && [ -n "$s" ] && printf "%s" "$s" | sh',
  ];
}

/**
 * `pathEnv` with the managed launcher directory in front.
 *
 * This exists for Windows: `install.ps1` removes the npm shim it migrated from
 * and writes `%USERPROFILE%\.pi\agent\bin` to the *registry* user PATH, which a
 * running process never observes. Without this the post-migration re-detect
 * would report the install it just made as missing.
 */
export function pathWithManagedBin(pathEnv: string, home: string, platform: NodeJS.Platform): string {
  const fileSep = platform === 'win32' ? '\\' : '/';
  const listSep = platform === 'win32' ? ';' : ':';
  const binDir = `${home.replace(/[\\/]+$/, '')}${fileSep}.pi${fileSep}agent${fileSep}bin`;
  const rest = pathEnv.split(listSep).filter((p) => p && p !== binDir);
  return [binDir, ...rest].join(listSep);
}
