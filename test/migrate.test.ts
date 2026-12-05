import { describe, it, expect } from 'vitest';
import { piInstallerCommand, pathWithManagedBin } from '../src/pi-migrate.js';

describe('piInstallerCommand', () => {
  it('uses pi.dev/install.ps1 through PowerShell on win32', () => {
    const [bin, ...args] = piInstallerCommand('win32');
    expect(bin).toBe('powershell');
    expect(args).toContain('irm https://pi.dev/install.ps1 | iex');
  });

  it('uses pi.dev/install.sh through sh on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const [bin, ...args] = piInstallerCommand(platform);
      expect(bin).toBe('sh');
      expect(args.join(' ')).toContain('https://pi.dev/install.sh');
    }
  });

  it('never asks a POSIX shell to run the Windows installer, or vice versa', () => {
    expect(piInstallerCommand('win32').join(' ')).not.toContain('install.sh');
    expect(piInstallerCommand('darwin').join(' ')).not.toContain('install.ps1');
  });
});

describe('pathWithManagedBin', () => {
  it('prepends the managed launcher dir with the Windows separator', () => {
    expect(pathWithManagedBin('C:\\Windows;C:\\bin', 'C:\\Users\\me', 'win32')).toBe(
      'C:\\Users\\me\\.pi\\agent\\bin;C:\\Windows;C:\\bin',
    );
  });

  it('keeps the POSIX separator on POSIX', () => {
    expect(pathWithManagedBin('/usr/bin:/bin', '/home/me', 'linux')).toBe(
      '/home/me/.pi/agent/bin:/usr/bin:/bin',
    );
  });

  it('does not duplicate an entry already on PATH', () => {
    expect(pathWithManagedBin('C:\\Users\\me\\.pi\\agent\\bin;C:\\bin', 'C:\\Users\\me\\', 'win32')).toBe(
      'C:\\Users\\me\\.pi\\agent\\bin;C:\\bin',
    );
  });

  it('handles an empty PATH', () => {
    expect(pathWithManagedBin('', 'C:\\Users\\me', 'win32')).toBe('C:\\Users\\me\\.pi\\agent\\bin');
  });
});
