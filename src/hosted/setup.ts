import { createInterface } from 'node:readline/promises';
import { stdin as defaultInput, stdout as defaultOutput } from 'node:process';
import { constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { CLI_COMMAND, ENV_PREFIX } from '../brand.js';
import { ArgumentError, getErrorMessage, toEnvelope } from '../errors.js';
import { formatErrorEnvelope } from '../output.js';
import { writeToStream } from '../stream-write.js';
import { fetchDaemonStatus, type DaemonStatus } from '../browser/daemon-transport.js';
import { restartDaemon, type DaemonRestartResult } from '../browser/daemon-lifecycle.js';
import {
  findInstalledGoogleChrome,
  importChromeCookies,
  listChromeCookieSources,
  type ChromeCookieSource,
} from '../browser/google-chrome.js';
import { resolveCloakProfileDir } from '../browser/runtime/local-cloak/profiles.js';
import { createSlabInstallerIo, installSlabMacos, verifySlabApp } from '../slab/install.js';
import { findSlabInstallation, type SlabInstallation } from '../slab/installation.js';
import { createSlabLaunchIo } from '../slab/launch.js';
import { inspectSlabStatus, slabStatusHasHello, type SlabSetupStatus } from '../slab/status.js';
import {
  getConfigPath,
  loadWebcmdConfig,
  makeLocalConfig,
  saveWebcmdConfig,
  type ConfigIo,
  type LocalBrowserConfig,
  type WebcmdConfig,
} from './config.js';

export interface SetupIo extends ConfigIo {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  platform?: NodeJS.Platform;
  question?: (prompt: string) => Promise<string>;
  write?: (message: string) => void | Promise<void>;
  argv?: readonly string[];
  isTTY?: boolean;
  resolveCloakPackage?: () => string | Promise<string>;
  resolveGoogleChromeExecutable?: () => Promise<string | undefined>;
  listChromeCookieSources?: () => ChromeCookieSource[];
  importChromeCookies?: typeof importChromeCookies;
  realpath?: (path: string) => Promise<string>;
  stat?: (path: string) => Promise<{ isFile(): boolean }>;
  access?: (path: string, mode: number) => Promise<void>;
  installSlabMacos?: () => Promise<SlabInstallation>;
  verifySlabApp?: (appPath: string) => Promise<void>;
  launchSlabApp?: (appPath: string) => Promise<void>;
  inspectSlabStatus?: () => Promise<SlabSetupStatus>;
  wait?: (ms: number) => Promise<void>;
  fetchDaemonStatus?: () => Promise<DaemonStatus | null>;
  restartDaemon?: () => Promise<DaemonRestartResult>;
  saveConfig?: (config: WebcmdConfig, io: ConfigIo) => void;
}

type SetupMode = 'local' | 'hosted';
type LocalBrowserSelection = LocalBrowserConfig | { kind: 'chrome' };

const SETUP_USAGE = `usage: ${CLI_COMMAND} setup [--browser <cloak|chrome|slab|absolute-path>] [--chrome-profile <name>] [--import-chrome-cookies|--no-import-chrome-cookies] [--sync-to-chrome] [--chromium-sandbox]`;
const SETUP_EXAMPLE = `example: ${CLI_COMMAND} setup`;
const SETUP_HELP = [
  `${CLI_COMMAND} setup`,
  '',
  'Configure local browser mode.',
  '',
  '  --browser <cloak|chrome|slab|absolute-path>  Local browser; Cloak is default, Chrome reuses an installed Google Chrome, SLAB is macOS alpha',
  '  --chrome-profile <name>          Import only this Chrome profile (folder or display name)',
  '  --import-chrome-cookies          With --browser chrome, import all Chrome profiles without prompting',
  '  --no-import-chrome-cookies       With --browser chrome, skip cookie import without prompting',
  '  --sync-to-chrome                 With --browser chrome, export profile cookies to native Chrome automatically so webcmd profiles open directly in native Chrome',
  '  --chromium-sandbox               With --browser chrome or an absolute path, keep the Chromium sandbox enabled',
  '  --status                Show the configured mode and local browser',
  '  -h, --help',
  '',
  SETUP_EXAMPLE,
  '',
].join('\n');

/**
 * Flags `setup` used to accept before it stopped configuring hosted mode. They
 * still appear in older docs and in muscle memory, so name them instead of
 * letting them fall through to the generic unknown-flag list.
 */
const REMOVED_SETUP_FLAGS: readonly { name: string; remediation: string }[] = [
  {
    name: '--mode',
    remediation: `setup always configures local mode, so drop the flag and pick a browser with \`${CLI_COMMAND} setup --browser <cloak|chrome|slab|absolute-path>\``,
  },
  {
    name: '--api-key',
    remediation: 'setup no longer stores a Webcmd Cloud API key',
  },
];

export async function runHostedSetup(io: SetupIo = {}): Promise<number> {
  const write = io.write
    ? async (message: string) => { await io.write!(message); }
    : async (message: string) => writeToStream(io.output ?? defaultOutput, message);
  let ownedReadline: ReturnType<typeof createInterface> | undefined;
  const ask = io.question ?? (async (prompt: string) => {
    ownedReadline ??= createInterface({
      input: io.input ?? defaultInput,
      output: io.output ?? defaultOutput,
    });
    return ownedReadline.question(prompt);
  });

  try {
    const parsed = parseSetupArgs(io.argv ?? []);
    if (parsed.help) {
      await write(SETUP_HELP);
      return 0;
    }
    if (parsed.status) {
      await write(`${JSON.stringify(await getSetupStatus(io))}\n`);
      return 0;
    }

    const interactive = canPrompt(io);
    await write('Webcmd setup\n');

    if ((parsed.chromeProfile || parsed.importChromeCookies !== undefined || parsed.syncToChrome) && parsed.browser && parsed.browser.kind !== 'chrome') {
      throw new ArgumentError(
        '--chrome-profile, --import-chrome-cookies, and --sync-to-chrome are only valid with --browser chrome.',
        `${SETUP_USAGE}\n${SETUP_EXAMPLE}`,
      );
    }
    let chromeDiscovery: { executablePath: string | undefined } | undefined;
    let browser = parsed.browser;
    if (!browser && interactive) {
      chromeDiscovery = { executablePath: await resolveGoogleChromeExecutable(io) };
      const chromeStatus = chromeDiscovery.executablePath ? 'installed' : 'install required';
      browser = parseLocalBrowser(
        (await ask(`Local browser [cloak/chrome (${chromeStatus})/slab/absolute path] (cloak): `)).trim() || 'cloak',
      );
    }
    browser ??= { kind: 'cloak' };
    if (parsed.chromiumSandbox && browser.kind !== 'chrome' && browser.kind !== 'custom') {
      throw new ArgumentError(
        '--chromium-sandbox is only valid with --browser chrome or an absolute browser path.',
        `${SETUP_USAGE}\n${SETUP_EXAMPLE}`,
      );
    }
    let syncToChrome = parsed.syncToChrome;
    if (browser.kind === 'chrome' && syncToChrome === undefined && interactive) {
      const answer = (await ask('Export webcmd profiles to native Chrome automatically so they open directly in Chrome? [y/N] ')).trim().toLowerCase();
      syncToChrome = answer.startsWith('y');
    }
    const before = await (io.fetchDaemonStatus ?? fetchDaemonStatus)();
    try {
      const selected = await validateLocalBrowser(browser, io, chromeDiscovery, syncToChrome, parsed.chromiumSandbox);
      if (selected.kind === 'chrome') await maybeImportChromeCookies(parsed, io, interactive, ask, write);
      (io.saveConfig ?? saveWebcmdConfig)(makeLocalConfig(io.now?.() ?? new Date(), selected), io);
      if (before) await restartConfiguredDaemon(selected, io);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await write(`Local browser setup failed: ${message}\n`);
      if (err instanceof DaemonRestartError) await write('Run `webcmd daemon restart` to apply the selected browser.\n');
      return 1;
    }
    await write('Webcmd is now configured for local mode.\n');
    return 0;
  } catch (err) {
    if (err instanceof ArgumentError) {
      await writeToStream(io.stderr ?? process.stderr, formatErrorEnvelope(toEnvelope(err)));
      return err.exitCode;
    }
    throw err;
  } finally {
    ownedReadline?.close();
  }
}

function canPrompt(io: SetupIo): boolean {
  if (io.isTTY !== undefined) return io.isTTY;
  if (io.question) return true;
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

async function validateLocalBrowser(
  browser: LocalBrowserSelection,
  io: SetupIo,
  chromeDiscovery?: { executablePath: string | undefined },
  syncToChrome?: boolean,
  chromiumSandbox?: boolean,
): Promise<LocalBrowserConfig> {
  const sandbox = chromiumSandbox ? { chromiumSandbox: true } : {};
  if (browser.kind === 'cloak') {
    await (io.resolveCloakPackage ?? (() => import.meta.resolve('cloakbrowser')))();
    return browser;
  }
  if (browser.kind === 'custom') {
    const executablePath = await (io.realpath ?? realpath)(browser.executablePath);
    if (!(await (io.stat ?? stat)(executablePath)).isFile()) throw new Error(`Browser executable is not a file: ${executablePath}`);
    await (io.access ?? access)(executablePath, constants.X_OK);
    return { kind: 'custom', executablePath, ...sandbox };
  }
  if (browser.kind === 'chrome') {
    const executablePath = 'executablePath' in browser
      ? browser.executablePath
      : chromeDiscovery
        ? chromeDiscovery.executablePath
        : await resolveGoogleChromeExecutable(io);
    if (!executablePath) {
      throw new Error(
        `Google Chrome is not installed. Install it from https://www.google.com/chrome/, then rerun ${CLI_COMMAND} setup --browser chrome.`,
      );
    }
    return { kind: 'chrome', executablePath, ...(syncToChrome ? { syncToChrome: true } : {}), ...sandbox };
  }
  if ((io.platform ?? process.platform) !== 'darwin') throw new Error('SLAB setup is only supported on macOS.');
  const installation = findSlabInstallation({
    platform: io.platform ?? process.platform,
    homeDir: io.homeDir ?? homedir(),
    existsSync: io.existsSync ?? existsSync,
  });
  if (installation) {
    await (io.verifySlabApp ?? (appPath => verifySlabApp(createSlabInstallerIo(), appPath)))(installation.appPath);
    await (io.launchSlabApp ?? createSlabLaunchIo().launch)(installation.appPath);
  } else {
    await (io.installSlabMacos ?? (() => installSlabMacos(createSlabInstallerIo(), { launchAfterInstall: true })))();
  }
  if (!await waitForSlabHello(io)) throw new Error('SLAB did not report its control protocol after launch.');
  return browser;
}

function resolveGoogleChromeExecutable(io: SetupIo): Promise<string | undefined> {
  return (io.resolveGoogleChromeExecutable ?? (() => findInstalledGoogleChrome({
    platform: io.platform ?? process.platform,
    env: io.env ?? process.env,
    homeDir: io.homeDir,
  })))();
}

/**
 * Offers to copy cookies from installed Chrome profiles into separate,
 * webcmd-managed profiles that `--browser chrome` launches with (so `chrome`
 * reuses the Chrome binary but starts from blank profiles otherwise).
 * Best-effort: any failure here is reported but never fails setup, since the
 * chrome browser selection itself already succeeded.
 */
async function maybeImportChromeCookies(
  parsed: { chromeProfile?: string; importChromeCookies?: boolean },
  io: SetupIo,
  interactive: boolean,
  ask: (prompt: string) => Promise<string>,
  write: (message: string) => Promise<void>,
): Promise<void> {
  if (parsed.importChromeCookies === false) return;

  let mappings: Array<{ source: ChromeCookieSource; profileId: string }>;
  try {
    const discovered = (io.listChromeCookieSources ?? (() => listChromeCookieSources(chromeCookieImportOptions(io))))();
    const discoveredMappings = mapChromeSourcesToWebcmdProfiles(discovered);
    if (parsed.chromeProfile) {
      const target = parsed.chromeProfile.trim();
      const selected = discoveredMappings.find(({ source }) => source.folder === target || source.name === target);
      mappings = selected?.source.cookiesPath ? [selected] : [];
    } else {
      mappings = discoveredMappings.filter(({ source }) => source.cookiesPath);
    }
  } catch (err) {
    await write(`Could not look for Chrome profiles to import cookies from: ${getErrorMessage(err)}\n`);
    return;
  }

  if (mappings.length === 0) {
    if (parsed.importChromeCookies === true) {
      await write(parsed.chromeProfile
        ? `No cookies found for Chrome profile "${parsed.chromeProfile}"; skipping import.\n`
        : 'No Chrome profiles with cookies found; skipping import.\n');
    }
    return;
  }

  if (parsed.importChromeCookies !== true) {
    if (!interactive) return;
    const prompt = parsed.chromeProfile
      ? `Import cookies from Chrome profile "${mappings[0].source.name}" so webcmd starts signed in? [Y/n] `
      : `Import cookies from ${mappings.length} Chrome ${mappings.length === 1 ? 'profile' : 'profiles'} so webcmd starts signed in? [Y/n] `;
    const answer = (await ask(prompt)).trim().toLowerCase();
    if (answer.startsWith('n')) return;
  }

  for (const { source, profileId } of mappings) {
    try {
      const targetUserDataDir = resolveCloakProfileDir(profileId, {
        baseDir: io.env?.[`${ENV_PREFIX}_CONFIG_DIR`],
        profileNamespace: 'chrome',
      });
      const result = (io.importChromeCookies ?? importChromeCookies)(source, targetUserDataDir);
      if (result.imported) {
        await write(`Chrome "${source.name}" (${source.folder}) -> webcmd --profile ${profileId}\n`);
      }
    } catch (err) {
      await write(`Could not import cookies from Chrome profile "${source.name}": ${getErrorMessage(err)}\n`);
    }
  }
}

function chromeCookieImportOptions(io: SetupIo) {
  return {
    platform: io.platform ?? process.platform,
    env: io.env ?? process.env,
    homeDir: io.homeDir,
  };
}

function mapChromeSourcesToWebcmdProfiles(sources: ChromeCookieSource[]): Array<{ source: ChromeCookieSource; profileId: string }> {
  const used = new Set<string>(['default']);
  return sources.map(source => {
    if (source.folder === 'Default') return { source, profileId: 'default' };
    const base = chromeProfileSlug(source.name) || chromeProfileSlug(source.folder) || 'chrome-profile';
    let profileId = base;
    for (let suffix = 2; used.has(profileId); suffix += 1) profileId = `${base}-${suffix}`;
    used.add(profileId);
    return { source, profileId };
  });
}

function chromeProfileSlug(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function waitForSlabHello(io: SetupIo, timeoutMs = 60_000): Promise<boolean> {
  const inspect = io.inspectSlabStatus ?? inspectSlabStatus;
  const wait = io.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const intervalMs = 250;
  const attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    if (slabStatusHasHello(await inspect())) return true;
    if (attempt === attempts) return false;
    await wait(intervalMs);
  }
  return false;
}

async function restartConfiguredDaemon(browser: LocalBrowserConfig, io: SetupIo): Promise<void> {
  let result: DaemonRestartResult;
  try {
    result = await (io.restartDaemon ?? restartDaemon)();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new DaemonRestartError(message);
  }
  const expected = browser.kind === 'slab' ? 'SLAB' : browser.kind;
  if (!result.stopped || result.status?.runtimeName !== expected) {
    throw new DaemonRestartError(`Daemon restarted without the selected ${expected} runtime.`);
  }
}

class DaemonRestartError extends Error {}

export interface SetupStatus {
  configured: boolean;
  mode: SetupMode;
  browser: LocalBrowserConfig | null;
  runtime?: SlabSetupStatus;
}

export async function getSetupStatus(io: SetupIo = {}): Promise<SetupStatus> {
  const config = loadWebcmdConfig(io);
  const browser = config.mode === 'local' ? config.browser : null;
  const status: SetupStatus = {
    configured: (io.existsSync ?? existsSync)(getConfigPath(io)),
    mode: config.mode,
    browser,
  };
  if (browser?.kind === 'slab') status.runtime = await (io.inspectSlabStatus ?? inspectSlabStatus)();
  return status;
}

function parseSetupArgs(argv: readonly string[]): {
  help?: true;
  status?: true;
  browser?: LocalBrowserSelection;
  chromeProfile?: string;
  importChromeCookies?: boolean;
  syncToChrome?: boolean;
  chromiumSandbox?: boolean;
} {
  let browser: LocalBrowserSelection | undefined;
  let status: true | undefined;
  let chromeProfile: string | undefined;
  let importChromeCookies: boolean | undefined;
  let syncToChrome: boolean | undefined;
  let chromiumSandbox: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--help' || token === '-h') return { help: true };
    if (token === '--status') {
      status = true;
      continue;
    }
    if (token === '--import-chrome-cookies') {
      importChromeCookies = true;
      continue;
    }
    if (token === '--no-import-chrome-cookies') {
      importChromeCookies = false;
      continue;
    }
    if (token === '--sync-to-chrome') {
      syncToChrome = true;
      continue;
    }
    if (token === '--chromium-sandbox') {
      chromiumSandbox = true;
      continue;
    }
    if (token === '--chrome-profile' || token.startsWith('--chrome-profile=')) {
      const value = token.startsWith('--chrome-profile=') ? token.slice('--chrome-profile='.length) : argv[++i];
      if (!value || value.startsWith('-')) {
        throw new ArgumentError('--chrome-profile requires a value.', `${SETUP_USAGE}\n${SETUP_EXAMPLE}`);
      }
      chromeProfile = value;
      continue;
    }
    if (token === '--browser' || token.startsWith('--browser=')) {
      const value = token.startsWith('--browser=') ? token.slice('--browser='.length) : argv[++i];
      browser = parseLocalBrowser(value);
      continue;
    }
    const removed = REMOVED_SETUP_FLAGS.find(
      flag => token === flag.name || token.startsWith(`${flag.name}=`),
    );
    if (removed) {
      throw new ArgumentError(
        `\`setup\` no longer accepts ${removed.name}; ${removed.remediation}.`,
        `${SETUP_USAGE}\n${SETUP_EXAMPLE}`,
      );
    }

    throw new ArgumentError(
      `unknown flag ${token} for \`setup\``,
      `valid flags for \`setup\`: --browser, --chrome-profile, --import-chrome-cookies, --no-import-chrome-cookies, --sync-to-chrome, --chromium-sandbox, --status, --help\n${SETUP_USAGE}`,
    );
  }
  return { ...(status ? { status } : {}), browser, chromeProfile, importChromeCookies, syncToChrome, chromiumSandbox };
}

function parseLocalBrowser(value: string | undefined): LocalBrowserSelection {
  if (!value || value.startsWith('-')) {
    throw new ArgumentError('--browser requires a value.', `${SETUP_USAGE}\n${SETUP_EXAMPLE}`);
  }
  if (value === 'cloak') return { kind: 'cloak' };
  if (value === 'chrome') return { kind: 'chrome' };
  if (value === 'slab') return { kind: 'slab' };
  if (isAbsolute(value)) return { kind: 'custom', executablePath: value };
  throw new ArgumentError(
    `--browser must be cloak, chrome, slab, or an absolute path (got: "${value}").`,
    `${SETUP_USAGE}\n${SETUP_EXAMPLE}`,
  );
}


