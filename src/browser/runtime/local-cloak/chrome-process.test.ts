import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchChromeProcessCommand } from './chrome-process.js';

describe('matchChromeProcessCommand', () => {
  const identity = {
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir: '/profiles/work profile',
    port: 43123,
  };

  it('requires the configured executable, exact profile, and exact port', () => {
    const command = `${identity.executablePath} --user-data-dir=${identity.userDataDir} --remote-debugging-port=43123 about:blank`;
    expect(matchChromeProcessCommand(command, identity)).toBe(true);
    expect(matchChromeProcessCommand(command, { ...identity, userDataDir: '/profiles/work' })).toBe(false);
    expect(matchChromeProcessCommand(command, { ...identity, port: 43124 })).toBe(false);
    expect(matchChromeProcessCommand(command, { ...identity, executablePath: '/Applications/Chromium' })).toBe(false);
  });

  it('matches only the browser process, not the children that inherit its profile and port', () => {
    const windowsIdentity = {
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      userDataDir: 'C:\\Users\\test\\.webcmd\\chrome\\profiles\\default',
      port: 43123,
    };
    const inherited = `--user-data-dir=${windowsIdentity.userDataDir} --remote-debugging-port=43123`;

    expect(matchChromeProcessCommand(`"${windowsIdentity.executablePath}" ${inherited} about:blank`, windowsIdentity)).toBe(true);
    expect(matchChromeProcessCommand(`"${windowsIdentity.executablePath}" --type=renderer ${inherited} --lang=en-US`, windowsIdentity)).toBe(false);
  });

  it('never matches by Chrome basename alone', () => {
    expect(matchChromeProcessCommand(
      'Google Chrome --user-data-dir=/profiles/work profile --remote-debugging-port=43123',
      identity,
    )).toBe(false);
  });

  it('requires an exact --profile-directory match when the identity specifies one', () => {
    const command = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/test/Chrome --profile-directory=webcmd-work --no-startup-window';
    expect(matchChromeProcessCommand(command, {
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      userDataDir: '/Users/test/Chrome',
      profileDirectory: 'webcmd-work',
    })).toBe(true);
    expect(matchChromeProcessCommand(command, {
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      userDataDir: '/Users/test/Chrome',
      profileDirectory: 'someone-else',
    })).toBe(false);
  });

  it('does not require --profile-directory when the identity omits it', () => {
    const command = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/test/Chrome';
    expect(matchChromeProcessCommand(command, {
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      userDataDir: '/Users/test/Chrome',
    })).toBe(true);
  });
});

describe('Windows process helpers', () => {
  afterEach(() => {
    vi.doUnmock('node:child_process');
    vi.resetModules();
  });

  it('never opens a console window from the detached daemon', async () => {
    const execFile = vi.fn((...args: unknown[]) => {
      (args.at(-1) as (error: null, result: { stdout: string }) => void)(null, { stdout: '[]' });
    });
    vi.resetModules();
    vi.doMock('node:child_process', () => ({ execFile }));
    const helpers = await import('./chrome-process.js');

    await helpers.findExactChromeProcesses({ executablePath: 'C:\\chrome.exe', userDataDir: 'C:\\profile' }, 'win32');
    await helpers.listenerBelongsToProcess(43123, 987, 'win32');
    await helpers.terminateChromeProcessTree(987, 'win32', true);

    expect(execFile.mock.calls.map(call => call[0])).toEqual(['powershell.exe', 'netstat', 'taskkill']);
    for (const call of execFile.mock.calls) expect(call[2]).toMatchObject({ windowsHide: true });
  });
});
