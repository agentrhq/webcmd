import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConfigPath, makeLocalConfig, saveWebcmdConfig } from './config.js';
import { runHostedSetup } from './setup.js';
import type { SlabSetupStatus } from '../slab/status.js';

let tempDir: string | undefined;
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe('webcmd setup', () => {
  it('writes local mode from interactive answer', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-'));
    const answers = ['cloak'];
    const messages: string[] = [];
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;

    const code = await runHostedSetup({
      env,
      platform: 'linux',
      now: () => new Date('2026-07-08T00:00:00.000Z'),
      question: async () => answers.shift() ?? '',
      fetchDaemonStatus: async () => null,
      write: (message) => { messages.push(message); },
    });

    expect(code).toBe(0);
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toEqual({
      mode: 'local',
      updatedAt: '2026-07-08T00:00:00.000Z',
      browser: { kind: 'cloak' },
    });
    expect(messages.join('')).toContain('local mode');
  });

  it('shows installed Chrome in the interactive browser prompt and reuses its detection', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-interactive-chrome-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const answers = ['chrome'];
    const prompts: string[] = [];
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const resolveGoogleChromeExecutable = vi.fn(async () => executablePath);

    await expect(runHostedSetup({
      env,
      question: async prompt => {
        prompts.push(prompt);
        return answers.shift() ?? '';
      },
      resolveGoogleChromeExecutable,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).toContain('Local browser [cloak/chrome (installed)/slab/absolute path] (cloak): ');
    expect(resolveGoogleChromeExecutable).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      browser: { kind: 'chrome', executablePath },
    });
  });

  it('shows install required and the official link when unavailable Chrome is selected', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-interactive-chrome-missing-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    saveWebcmdConfig(makeLocalConfig(new Date('2026-08-31T00:00:00.000Z')), { env });
    const answers = ['chrome'];
    const prompts: string[] = [];
    const messages: string[] = [];
    const resolveGoogleChromeExecutable = vi.fn(async () => undefined);

    await expect(runHostedSetup({
      env,
      question: async prompt => {
        prompts.push(prompt);
        return answers.shift() ?? '';
      },
      resolveGoogleChromeExecutable,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
    })).resolves.toBe(1);

    expect(prompts).toContain('Local browser [cloak/chrome (install required)/slab/absolute path] (cloak): ');
    expect(resolveGoogleChromeExecutable).toHaveBeenCalledOnce();
    expect(messages.join('')).toContain('https://www.google.com/chrome/');
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({ browser: { kind: 'cloak' } });
  });

  it('writes local mode without prompting', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-flags-'));
    const messages: string[] = [];
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const question = vi.fn(async () => 'hosted');

    const code = await runHostedSetup({
      env,
      platform: 'linux',
      now: () => new Date('2026-07-08T00:00:00.000Z'),
      argv: [],
      isTTY: false,
      question,
      fetchDaemonStatus: async () => null,
      write: (message) => { messages.push(message); },
    });

    expect(code).toBe(0);
    expect(question).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toEqual({
      mode: 'local',
      updatedAt: '2026-07-08T00:00:00.000Z',
      browser: { kind: 'cloak' },
    });
    expect(messages.join('')).toContain('local mode');
  });

  it('validates Cloak before persisting the selection', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-browser-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const events: string[] = [];

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'cloak'],
      isTTY: false,
      now: () => new Date('2026-08-31T00:00:00.000Z'),
      resolveCloakPackage: async () => { events.push('validate'); return 'file:///cloakbrowser/index.js'; },
      fetchDaemonStatus: async () => null,
      saveConfig: (config, configIo) => {
        events.push('save');
        saveWebcmdConfig(config, configIo);
      },
      write: () => undefined,
    })).resolves.toBe(0);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      mode: 'local',
      browser: { kind: 'cloak' },
    });
    expect(events).toEqual(['validate', 'save']);
  });

  it('persists a canonical custom executable path', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-custom-browser-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;

    await expect(runHostedSetup({
      env,
      argv: ['--browser', '/Applications/Chrome.app/Contents/MacOS/Google Chrome'],
      isTTY: false,
      realpath: async () => '/private/Applications/Chrome.app/Contents/MacOS/Google Chrome',
      stat: async () => ({ isFile: () => true }),
      access: async () => undefined,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      mode: 'local',
      browser: { kind: 'custom', executablePath: '/private/Applications/Chrome.app/Contents/MacOS/Google Chrome' },
    });
  });

  it('detects and persists an installed Google Chrome executable', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'chrome'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => executablePath,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      mode: 'local',
      browser: { kind: 'chrome', executablePath },
    });
  });

  it('explains how to install Google Chrome when it is unavailable', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-missing-'));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => undefined,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
    })).resolves.toBe(1);

    expect(messages.join('')).toContain('Google Chrome is not installed');
    expect(messages.join('')).toContain('https://www.google.com/chrome/');
  });

  it('imports Chrome cookies on explicit confirmation with --import-chrome-cookies', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const messages: string[] = [];
    const importChromeCookies = vi.fn(() => ({ imported: true, destPath: '/webcmd/chrome/profiles/default/Default/Cookies' }));

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'chrome', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => executablePath,
      listChromeCookieSources: () => [
        { folder: 'Default', name: 'Person 1', cookiesPath: '/real-chrome/Default/Cookies' },
        { folder: 'Profile 1', name: 'Work', cookiesPath: '/real-chrome/Profile 1/Cookies' },
      ],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
    })).resolves.toBe(0);

    expect(importChromeCookies).toHaveBeenNthCalledWith(
      1,
      { folder: 'Default', name: 'Person 1', cookiesPath: '/real-chrome/Default/Cookies' },
      expect.stringContaining(join('chrome', 'profiles', 'default')),
    );
    expect(importChromeCookies).toHaveBeenNthCalledWith(
      2,
      { folder: 'Profile 1', name: 'Work', cookiesPath: '/real-chrome/Profile 1/Cookies' },
      expect.stringContaining(join('chrome', 'profiles', 'work')),
    );
    expect(messages.join('')).toContain('Chrome "Person 1" (Default) -> webcmd --profile default');
    expect(messages.join('')).toContain('Chrome "Work" (Profile 1) -> webcmd --profile work');
  });

  it('skips Chrome cookie import with --no-import-chrome-cookies', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-skip-'));
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const listChromeCookieSources = vi.fn();
    const importChromeCookies = vi.fn();

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--no-import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => executablePath,
      listChromeCookieSources,
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(listChromeCookieSources).not.toHaveBeenCalled();
    expect(importChromeCookies).not.toHaveBeenCalled();
  });

  it('warns instead of importing when --import-chrome-cookies finds no cookies', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-missing-'));
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const messages: string[] = [];
    const importChromeCookies = vi.fn();

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => executablePath,
      listChromeCookieSources: () => [],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
    })).resolves.toBe(0);

    expect(importChromeCookies).not.toHaveBeenCalled();
    expect(messages.join('')).toContain('No Chrome profiles with cookies found; skipping import.');
  });

  it('prompts to import Chrome cookies interactively and honors a "no" answer', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-prompt-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const answers = ['chrome', '', 'n'];
    const prompts: string[] = [];
    const importChromeCookies = vi.fn();

    await expect(runHostedSetup({
      env,
      question: async prompt => {
        prompts.push(prompt);
        return answers.shift() ?? '';
      },
      resolveGoogleChromeExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      listChromeCookieSources: () => [
        { folder: 'Default', name: 'Person 1', cookiesPath: '/real-chrome/Default/Cookies' },
        { folder: 'Profile 1', name: 'Work', cookiesPath: '/real-chrome/Profile 1/Cookies' },
      ],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).toContain('Import cookies from 2 Chrome profiles so webcmd starts signed in? [Y/n] ');
    expect(importChromeCookies).not.toHaveBeenCalled();
  });

  it('imports a named --chrome-profile', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-named-'));
    const listChromeCookieSources = vi.fn(() => [
      { folder: 'Default', name: 'Personal', cookiesPath: '/real-chrome/Default/Cookies' },
      { folder: 'Profile 1', name: 'Work', cookiesPath: '/real-chrome/Profile 1/Cookies' },
    ]);
    const importChromeCookies = vi.fn((_source: unknown, target: string) => ({ imported: true, destPath: target }));

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--chrome-profile', 'Work', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      listChromeCookieSources,
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(listChromeCookieSources).toHaveBeenCalledOnce();
    expect(importChromeCookies).toHaveBeenCalledWith(
      { folder: 'Profile 1', name: 'Work', cookiesPath: '/real-chrome/Profile 1/Cookies' },
      expect.stringContaining(join('chrome', 'profiles', 'work')),
    );
  });

  it('keeps a colliding profile slug stable when importing that Chrome folder by name', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-named-collision-'));
    const importChromeCookies = vi.fn((_source: unknown, target: string) => ({ imported: true, destPath: target }));

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--chrome-profile', 'Profile 2', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      listChromeCookieSources: () => [
        { folder: 'Default', name: 'Personal', cookiesPath: '/real-chrome/Default/Cookies' },
        { folder: 'Profile 1', name: 'Work!', cookiesPath: '/real-chrome/Profile 1/Cookies' },
        { folder: 'Profile 2', name: 'Work', cookiesPath: '/real-chrome/Profile 2/Cookies' },
      ],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(importChromeCookies).toHaveBeenCalledWith(
      { folder: 'Profile 2', name: 'Work', cookiesPath: '/real-chrome/Profile 2/Cookies' },
      expect.stringContaining(join('chrome', 'profiles', 'work-2')),
    );
  });

  it('creates deterministic unique webcmd profile slugs when Chrome display names collide', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-collisions-'));
    const importChromeCookies = vi.fn((_source: unknown, target: string) => ({ imported: true, destPath: target }));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      listChromeCookieSources: () => [
        { folder: 'Default', name: 'Your Chrome', cookiesPath: '/real-chrome/Default/Cookies' },
        { folder: 'Profile 1', name: 'Work!', cookiesPath: '/real-chrome/Profile 1/Cookies' },
        { folder: 'Profile 2', name: 'Work', cookiesPath: '/real-chrome/Profile 2/Cookies' },
        { folder: 'Profile 3', name: '仕事', cookiesPath: '/real-chrome/Profile 3/Cookies' },
      ],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
    })).resolves.toBe(0);

    const targets = importChromeCookies.mock.calls.map(([, target]) => target);
    expect(targets[0]).toContain(join('chrome', 'profiles', 'default'));
    expect(targets[1]).toContain(join('chrome', 'profiles', 'work'));
    expect(targets[2]).toContain(join('chrome', 'profiles', 'work-2'));
    expect(targets[3]).toContain(join('chrome', 'profiles', 'profile-3'));
    expect(messages.join('')).toContain('Chrome "仕事" (Profile 3) -> webcmd --profile profile-3');
  });

  it('skips Chrome people without a cookie database during an all-profile import', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-cookies-partial-'));
    const importChromeCookies = vi.fn(() => ({ imported: true }));

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'chrome', '--import-chrome-cookies'],
      isTTY: false,
      resolveGoogleChromeExecutable: async () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      listChromeCookieSources: () => [
        { folder: 'Default', name: 'Your Chrome', cookiesPath: '/real-chrome/Default/Cookies' },
        { folder: 'Profile 1', name: 'Empty' },
      ],
      importChromeCookies,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(importChromeCookies).toHaveBeenCalledOnce();
  });

  it('rejects --chrome-profile without --browser chrome', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-profile-invalid-'));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'cloak', '--chrome-profile', 'Work'],
      isTTY: false,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
      stderr: new Writable({ write: (chunk, _enc, cb) => { messages.push(chunk.toString()); cb(); } }),
    })).resolves.not.toBe(0);

    expect(messages.join('')).toContain('--chrome-profile, --import-chrome-cookies, and --sync-to-chrome are only valid with --browser chrome');
  });

  it('prompts for sync-to-chrome interactively and persists on y', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-sync-prompt-yes-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const answers = ['chrome', 'y'];
    const prompts: string[] = [];
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    await expect(runHostedSetup({
      env,
      question: async prompt => {
        prompts.push(prompt);
        return answers.shift() ?? '';
      },
      resolveGoogleChromeExecutable: async () => executablePath,
      listChromeCookieSources: () => [],
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).toContain('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ');
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      browser: { kind: 'chrome', executablePath, syncToChrome: true },
    });
  });

  it('omits syncToChrome when the interactive prompt is declined or left default', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-sync-prompt-no-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const answers = ['chrome', ''];
    const prompts: string[] = [];
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    await expect(runHostedSetup({
      env,
      question: async prompt => {
        prompts.push(prompt);
        return answers.shift() ?? '';
      },
      resolveGoogleChromeExecutable: async () => executablePath,
      listChromeCookieSources: () => [],
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).toContain('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ');
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8')).browser).toEqual({
      kind: 'chrome',
      executablePath,
    });
  });

  it('does not prompt for sync-to-chrome when --sync-to-chrome is already set', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-sync-flag-no-prompt-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const prompts: string[] = [];
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'chrome', '--sync-to-chrome', '--no-import-chrome-cookies'],
      question: async prompt => {
        prompts.push(prompt);
        return '';
      },
      resolveGoogleChromeExecutable: async () => executablePath,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).not.toContain('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ');
    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      browser: { kind: 'chrome', executablePath, syncToChrome: true },
    });
  });

  it('does not prompt for sync-to-chrome when selecting cloak interactively', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-cloak-no-sync-prompt-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const prompts: string[] = [];

    await expect(runHostedSetup({
      env,
      platform: 'linux',
      question: async prompt => {
        prompts.push(prompt);
        return 'cloak';
      },
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).not.toContain('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ');
  });

  it('does not prompt for sync-to-chrome when selecting slab interactively', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-no-sync-prompt-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const prompts: string[] = [];

    await expect(runHostedSetup({
      env,
      platform: 'darwin',
      homeDir: '/Users/me',
      question: async prompt => {
        prompts.push(prompt);
        return 'slab';
      },
      existsSync: candidate => candidate === '/Applications/SLAB.app/Contents/MacOS/SLAB',
      verifySlabApp: async () => undefined,
      launchSlabApp: async () => undefined,
      inspectSlabStatus: async () => 'installed-running',
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(prompts).not.toContain('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ');
  });

  it('persists sync-to-chrome mode with --browser chrome --sync-to-chrome', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-chrome-sync-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const executablePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'chrome', '--sync-to-chrome', '--no-import-chrome-cookies'],
      resolveGoogleChromeExecutable: async () => executablePath,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({
      browser: { kind: 'chrome', executablePath, syncToChrome: true },
    });
  });

  it('rejects --sync-to-chrome without --browser chrome', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-sync-invalid-'));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'cloak', '--sync-to-chrome'],
      isTTY: false,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
      stderr: new Writable({ write: (chunk, _enc, cb) => { messages.push(chunk.toString()); cb(); } }),
    })).resolves.not.toBe(0);

    expect(messages.join('')).toContain('--chrome-profile, --import-chrome-cookies, and --sync-to-chrome are only valid with --browser chrome');
  });

  it('persists --chromium-sandbox for Chrome and custom browsers', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-sandbox-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    for (const [argv, browser] of [
      [['--browser', 'chrome', '--no-import-chrome-cookies'], { kind: 'chrome', executablePath: chromePath }],
      [['--browser', '/opt/chromium/chrome'], { kind: 'custom', executablePath: '/opt/chromium/chrome' }],
    ] as const) {
      await expect(runHostedSetup({
        env,
        argv: [...argv, '--chromium-sandbox'],
        isTTY: false,
        resolveGoogleChromeExecutable: async () => chromePath,
        realpath: async value => value,
        stat: async () => ({ isFile: () => true }),
        access: async () => undefined,
        fetchDaemonStatus: async () => null,
        write: () => undefined,
      })).resolves.toBe(0);

      expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8')).browser).toEqual({ ...browser, chromiumSandbox: true });
    }
  });

  it.each([
    ['cloak', ['--browser', 'cloak', '--chromium-sandbox']],
    ['slab', ['--browser', 'slab', '--chromium-sandbox']],
    ['the default browser', ['--chromium-sandbox']],
  ])('rejects --chromium-sandbox with %s instead of ignoring it', async (_label, argv) => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-sandbox-invalid-'));
    const messages: string[] = [];
    const saveConfig = vi.fn();

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv,
      isTTY: false,
      fetchDaemonStatus: async () => null,
      saveConfig,
      write: message => { messages.push(message); },
      stderr: new Writable({ write: (chunk, _enc, cb) => { messages.push(chunk.toString()); cb(); } }),
    })).resolves.not.toBe(0);

    expect(messages.join('')).toContain('--chromium-sandbox is only valid with --browser chrome or an absolute browser path');
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['--mode local', ['--mode', 'local', '--browser', 'cloak'], '--mode'],
    ['--mode=local', ['--mode=local'], '--mode'],
    ['--api-key', ['--api-key', 'sk-test'], '--api-key'],
  ])('names the removed %s flag instead of listing every valid flag', async (_label, argv, flag) => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-removed-flag-'));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv,
      isTTY: false,
      fetchDaemonStatus: async () => null,
      write: message => { messages.push(message); },
      stderr: new Writable({ write: (chunk, _enc, cb) => { messages.push(chunk.toString()); cb(); } }),
    })).resolves.not.toBe(0);

    const output = messages.join('');
    expect(output).toContain(`\`setup\` no longer accepts ${flag}`);
    expect(output).not.toContain(`unknown flag ${flag}`);
  });

  it('reuses an existing SLAB app without downloading it again', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-reuse-'));
    const events: string[] = [];
    const installSlabMacos = vi.fn();

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      homeDir: '/Users/me',
      existsSync: candidate => candidate === '/Applications/SLAB.app/Contents/MacOS/SLAB',
      installSlabMacos,
      verifySlabApp: async () => { events.push('verify'); },
      launchSlabApp: async () => { events.push('launch'); },
      inspectSlabStatus: async () => { events.push('hello'); return 'installed-running'; },
      fetchDaemonStatus: async () => null,
      saveConfig: (config, configIo) => { events.push('save'); saveWebcmdConfig(config, configIo); },
      write: () => undefined,
    })).resolves.toBe(0);

    expect(installSlabMacos).not.toHaveBeenCalled();
    expect(events).toEqual(['verify', 'launch', 'hello', 'save']);
  });

  it('rejects SLAB when it does not answer its control protocol after install', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-reuse-not-ready-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    saveWebcmdConfig(makeLocalConfig(new Date('2026-08-30T00:00:00.000Z')), { env });

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      existsSync: () => false,
      installSlabMacos: async () => ({ platform: 'darwin', appPath: '/Applications/SLAB.app', executablePath: '/Applications/SLAB.app/Contents/MacOS/SLAB' }),
      inspectSlabStatus: async () => 'installed-not-running',
      wait: async () => undefined,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(1);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({ browser: { kind: 'cloak' } });
  });

  it('installs SLAB and probes its control protocol before persisting', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-install-'));
    const events: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      existsSync: () => false,
      installSlabMacos: async () => { events.push('install'); return { platform: 'darwin', appPath: '/Applications/SLAB.app', executablePath: '/Applications/SLAB.app/Contents/MacOS/SLAB' }; },
      inspectSlabStatus: async () => { events.push('hello'); return 'installed-running'; },
      fetchDaemonStatus: async () => null,
      saveConfig: (config, configIo) => { events.push('save'); saveWebcmdConfig(config, configIo); },
      write: () => undefined,
    })).resolves.toBe(0);

    expect(events).toEqual(['install', 'hello', 'save']);
  });

  it('polls for SLAB control readiness before persisting', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-ready-poll-'));
    const events: string[] = [];
    const statuses: SlabSetupStatus[] = ['installed-not-running', 'installed-running'];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      existsSync: () => false,
      installSlabMacos: async () => { events.push('install'); return { platform: 'darwin', appPath: '/Applications/SLAB.app', executablePath: '/Applications/SLAB.app/Contents/MacOS/SLAB' }; },
      inspectSlabStatus: async () => { events.push('hello'); return statuses.shift() ?? 'installed-running'; },
      wait: async () => { events.push('wait'); },
      fetchDaemonStatus: async () => null,
      saveConfig: (config, configIo) => { events.push('save'); saveWebcmdConfig(config, configIo); },
      write: () => undefined,
    })).resolves.toBe(0);

    expect(events).toEqual(['install', 'hello', 'wait', 'hello', 'save']);
  });

  it('allows slow first SLAB launch before persisting', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-slow-ready-'));
    const statuses: SlabSetupStatus[] = [
      ...Array.from<SlabSetupStatus>({ length: 41 }).fill('installed-not-running'),
      'installed-running',
    ];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      existsSync: () => false,
      installSlabMacos: async () => ({ platform: 'darwin', appPath: '/Applications/SLAB.app', executablePath: '/Applications/SLAB.app/Contents/MacOS/SLAB' }),
      inspectSlabStatus: async () => statuses.shift() ?? 'installed-running',
      wait: async () => undefined,
      fetchDaemonStatus: async () => null,
      write: () => undefined,
    })).resolves.toBe(0);
  });

  it('leaves config and daemon unchanged when SLAB installation fails', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slab-failure-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    saveWebcmdConfig(makeLocalConfig(new Date('2026-08-30T00:00:00.000Z')), { env });
    const restartDaemon = vi.fn();

    await expect(runHostedSetup({
      env,
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'darwin',
      existsSync: () => false,
      installSlabMacos: async () => { throw new Error('download failed'); },
      fetchDaemonStatus: async () => daemonStatus('cloak'),
      restartDaemon,
      write: () => undefined,
    })).resolves.toBe(1);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({ browser: { kind: 'cloak' } });
    expect(restartDaemon).not.toHaveBeenCalled();
  });

  it('does not restart a daemon when config persistence fails', async () => {
    const restartDaemon = vi.fn();

    await expect(runHostedSetup({
      argv: [],
      isTTY: false,
      resolveCloakPackage: async () => 'file:///cloakbrowser/index.js',
      fetchDaemonStatus: async () => daemonStatus('cloak'),
      saveConfig: () => { throw new Error('disk full'); },
      restartDaemon,
      write: () => undefined,
    })).resolves.toBe(1);

    expect(restartDaemon).not.toHaveBeenCalled();
  });

  it('restarts a running daemon and requires the selected runtime', async () => {
    const restartDaemon = vi.fn(async () => ({ previousStatus: daemonStatus('cloak'), status: daemonStatus('custom'), stopped: true, spawned: true }));

    await expect(runHostedSetup({
      argv: ['--browser', '/custom/browser'],
      isTTY: false,
      realpath: async () => '/custom/browser',
      stat: async () => ({ isFile: () => true }),
      access: async () => undefined,
      fetchDaemonStatus: async () => daemonStatus('cloak'),
      restartDaemon,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(restartDaemon).toHaveBeenCalledOnce();
  });

  it('does not start a stopped daemon during setup', async () => {
    const restartDaemon = vi.fn();

    await expect(runHostedSetup({
      argv: [],
      isTTY: false,
      resolveCloakPackage: async () => 'file:///cloakbrowser/index.js',
      fetchDaemonStatus: async () => null,
      restartDaemon,
      write: () => undefined,
    })).resolves.toBe(0);

    expect(restartDaemon).not.toHaveBeenCalled();
  });

  it('keeps a valid selection when the restarted daemon reports the wrong runtime', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-runtime-mismatch-'));
    const messages: string[] = [];

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      argv: [],
      isTTY: false,
      resolveCloakPackage: async () => 'file:///cloakbrowser/index.js',
      fetchDaemonStatus: async () => daemonStatus('custom'),
      restartDaemon: async () => ({ previousStatus: daemonStatus('custom'), status: daemonStatus('custom'), stopped: true, spawned: true }),
      write: message => { messages.push(message); },
    })).resolves.toBe(1);

    expect(JSON.parse(await readFile(getConfigPath({ env: { WEBCMD_CONFIG_DIR: tempDir } }), 'utf8'))).toMatchObject({ browser: { kind: 'cloak' } });
    expect(messages.join('')).toContain('webcmd daemon restart');
  });

  it('keeps a valid selection and prints restart guidance when daemon restart fails', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-restart-failure-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const messages: string[] = [];

    await expect(runHostedSetup({
      env,
      argv: [],
      isTTY: false,
      resolveCloakPackage: async () => 'file:///cloakbrowser/index.js',
      fetchDaemonStatus: async () => daemonStatus('custom'),
      restartDaemon: async () => { throw new Error('port still busy'); },
      write: message => { messages.push(message); },
    })).resolves.toBe(1);

    expect(JSON.parse(await readFile(getConfigPath({ env }), 'utf8'))).toMatchObject({ browser: { kind: 'cloak' } });
    expect(messages.join('')).toContain('webcmd daemon restart');
  });

  it('rejects SLAB setup off macOS before changing config', async () => {
    const installSlabMacos = vi.fn();

    await expect(runHostedSetup({
      argv: ['--browser', 'slab'],
      isTTY: false,
      platform: 'linux',
      installSlabMacos,
      write: () => undefined,
    })).resolves.toBe(1);

    expect(installSlabMacos).not.toHaveBeenCalled();
  });

  it.each([
    [['--browser'], '--browser requires a value.'],
    [['--browser', 'relative/browser'], '--browser must be cloak, chrome, slab, or an absolute path'],
  ])('rejects invalid browser arguments from %j', async (argv, message) => {
    const stderr = collectStderr();

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: join(tmpdir(), `webcmd-setup-browser-error-${Date.now()}`) },
      argv,
      isTTY: false,
      stderr: stderr.stream,
      write: () => undefined,
    })).resolves.toBe(2);

    expect(stderr.text()).toContain(message);
  });

  it('shows browser usage in setup help', async () => {
    const messages: string[] = [];

    await expect(runHostedSetup({
      argv: ['--help'],
      write: message => { messages.push(message); },
    })).resolves.toBe(0);

    const help = messages.join('');
    expect(help).toContain('Configure local browser mode.');
    expect(help).toContain('--browser <cloak|chrome|slab|absolute-path>');
    expect(help).toContain('Cloak is default, Chrome reuses an installed Google Chrome');
    expect(help).toContain('Import only this Chrome profile');
    expect(help).toContain('import all Chrome profiles without prompting');
    expect(help).not.toContain('--mode');
    expect(help).not.toContain('--api-key');
  });

  it('reports the configured custom browser without probing SLAB', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-status-custom-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const inspectSlabStatus = vi.fn();
    saveWebcmdConfig(makeLocalConfig(new Date('2026-08-31T00:00:00.000Z'), { kind: 'custom', executablePath: '/custom/browser' }), { env });
    const messages: string[] = [];

    await expect(runHostedSetup({ env, argv: ['--status'], inspectSlabStatus, write: message => { messages.push(message); } })).resolves.toBe(0);

    expect(JSON.parse(messages.join(''))).toEqual({
      configured: true,
      mode: 'local',
      browser: { kind: 'custom', executablePath: '/custom/browser' },
    });
    expect(inspectSlabStatus).not.toHaveBeenCalled();
  });

  it('reports SLAB runtime status without installing or launching it', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-status-slab-'));
    const env = { WEBCMD_CONFIG_DIR: tempDir } as NodeJS.ProcessEnv;
    const installSlabMacos = vi.fn();
    saveWebcmdConfig(makeLocalConfig(new Date('2026-08-31T00:00:00.000Z'), { kind: 'slab' }), { env });
    const messages: string[] = [];

    await expect(runHostedSetup({
      env,
      argv: ['--status'],
      inspectSlabStatus: async () => 'installed-not-running',
      installSlabMacos,
      write: message => { messages.push(message); },
    })).resolves.toBe(0);

    expect(JSON.parse(messages.join(''))).toEqual({
      configured: true,
      mode: 'local',
      browser: { kind: 'slab' },
      runtime: 'installed-not-running',
    });
    expect(installSlabMacos).not.toHaveBeenCalled();
  });

  it('persists flag-driven local setup before the real CLI process completes', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-process-'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'setup'], {
      cwd: packageRoot,
      env: { ...process.env, WEBCMD_CONFIG_DIR: tempDir, WEBCMD_NO_UPDATE_CHECK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)));

    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });

    expect(status).toBe(0);
    expect(Buffer.concat(stderr).toString('utf8')).toBe('');
    expect(Buffer.concat(stdout).toString('utf8')).toContain('Webcmd is now configured for local mode.');
    expect(JSON.parse(await readFile(getConfigPath({ env: { WEBCMD_CONFIG_DIR: tempDir } }), 'utf8')))
      .toMatchObject({ mode: 'local' });
  }, 20_000);

  it('exits immediately when setup is run with stdin detached', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-hang-'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', 'setup'], {
      cwd: packageRoot,
      env: { ...process.env, WEBCMD_CONFIG_DIR: tempDir, WEBCMD_NO_UPDATE_CHECK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)));

    const status = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('setup hung waiting for input'));
      }, 8_000);
      child.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('close', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(status).toBe(0);
    expect(Buffer.concat(stderr).toString('utf8')).toBe('');
    expect(Buffer.concat(stdout).toString('utf8')).toContain('Webcmd is now configured for local mode.');
  }, 12_000);

  it('does not resolve until all caller-owned output writes complete', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-slow-output-'));
    const output = new SetupControlledWritable();
    let settled = false;
    const answers = ['cloak'];

    const run = runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      output,
      question: async () => answers.shift() ?? '',
      fetchDaemonStatus: async () => null,
      resolveCloakPackage: async () => 'file:///cloakbrowser/index.js',
      resolveGoogleChromeExecutable: async () => undefined,
    }).then(code => {
      settled = true;
      return code;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(output.pendingCount()).toBe(1);
    output.release();
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(output.pendingCount()).toBe(1);
    output.release();

    await expect(run).resolves.toBe(0);
    expect(output.text()).toBe('Webcmd setup\nWebcmd is now configured for local mode.\n');
  });

  it('rejects caller-owned stream errors without ending the stream', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-output-error-'));
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('setup output failed'));
      },
    });
    const end = vi.spyOn(output, 'end');

    await expect(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      output,
      question: async () => 'local',
    })).rejects.toThrow('setup output failed');
    expect(end).not.toHaveBeenCalled();
  });

  it('rejects within a bound when caller-owned output closes before its callback', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'webcmd-setup-output-close-'));
    const output = new SetupCloseBeforeCallbackWritable();
    const end = vi.spyOn(output, 'end');

    await expect(within(runHostedSetup({
      env: { WEBCMD_CONFIG_DIR: tempDir },
      output,
      question: async () => 'local',
    }))).rejects.toThrow('closed before the write completed');
    expect(end).not.toHaveBeenCalled();
  });
});

function collectStderr(): { stream: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
}

function daemonStatus(runtimeName: string) {
  return {
    ok: true,
    pid: 1234,
    uptime: 1,
    runtimeConnected: true,
    runtimeName,
    pending: 0,
    memoryMB: 1,
    port: 9777,
  };
}

async function within<T>(promise: Promise<T>, milliseconds = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`promise did not settle within ${milliseconds}ms`)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class SetupCloseBeforeCallbackWritable extends Writable {
  override _write(
    _chunk: Buffer,
    _encoding: BufferEncoding,
    _callback: (error?: Error | null) => void,
  ): void {
    this.destroy();
  }
}

class SetupControlledWritable extends Writable {
  private readonly chunks: Buffer[] = [];
  private readonly releases: Array<(error?: Error | null) => void> = [];

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk));
    this.releases.push(callback);
  }

  pendingCount(): number {
    return this.releases.length;
  }

  release(): void {
    const callback = this.releases.shift();
    if (!callback) throw new Error('No setup write is pending');
    callback();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}
