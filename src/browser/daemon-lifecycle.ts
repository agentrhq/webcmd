import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_DAEMON_PORT } from '../constants.js';
import { BrowserConnectError } from '../errors.js';
import { PKG_VERSION } from '../version.js';
import { isVerbose } from '../logger.js';
import { loadWebcmdConfig } from '../hosted/config.js';
import { waitForBridgeReady } from './bridge-readiness.js';
import { fetchDaemonStatus, getDaemonHealth, requestDaemonShutdown, type DaemonHealth, type DaemonStatus } from './daemon-transport.js';

export interface DaemonLaunchSpec {
  binary: string;
  args: string[];
  scriptPath: string;
}

export interface DaemonRestartResult {
  previousStatus: DaemonStatus | null;
  status: DaemonStatus | null;
  stopped: boolean;
  spawned: boolean;
}

export interface EnsureBrowserBridgeReadyResult {
  health: DaemonHealth;
  spawnedProcess: ChildProcess | null;
}

export function resolveDaemonLaunchSpec(): DaemonLaunchSpec {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const parentDir = path.resolve(__dirname, '..');
  const daemonTs = path.join(parentDir, 'daemon.ts');
  const daemonJs = path.join(parentDir, 'daemon.js');
  const isTs = fs.existsSync(daemonTs);
  const scriptPath = isTs ? daemonTs : daemonJs;
  return {
    binary: process.execPath,
    args: isTs ? ['--import', 'tsx/esm', scriptPath] : [scriptPath],
    scriptPath,
  };
}

export function spawnDaemonProcess(): ChildProcess {
  const launch = resolveDaemonLaunchSpec();
  const env = { ...process.env };
  delete env.TMPDIR;
  delete env.TMP;
  delete env.TEMP;
  const proc = spawn(launch.binary, launch.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  proc.unref();
  return proc;
}

export async function waitForDaemonStop(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(200);
    const h = await getDaemonHealth();
    if (h.state === 'stopped') return true;
  }
  return false;
}

export async function waitForDaemonStatus(timeoutMs: number): Promise<DaemonStatus | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await fetchDaemonStatus({ timeout: Math.min(1000, Math.max(100, deadline - Date.now())) });
    if (status) return status;
    await sleep(200);
  }
  return null;
}

export const daemonLifecycleHooks = {
  requestDaemonShutdown,
  spawnDaemonProcess,
  signalDaemonProcessTree,
  waitForDaemonStop,
};

export function signalDaemonProcessTree(pid: number, signal: NodeJS.Signals): boolean {
  let signaled = false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      signaled = true;
    } catch {
      // Fall back to the daemon PID below.
    }
  }
  if (!signaled) {
    try {
      process.kill(pid, signal);
      signaled = true;
    } catch {
      // The process may have already exited; the caller polls the daemon port.
    }
  }
  return signaled;
}

export async function restartDaemon(opts: { stopTimeoutMs?: number; startTimeoutMs?: number } = {}): Promise<DaemonRestartResult> {
  const previousStatus = await fetchDaemonStatus();
  let stopped = previousStatus === null;
  if (previousStatus) {
    const shutdownAccepted = await requestDaemonShutdown();
    stopped = shutdownAccepted && await waitForDaemonStop(opts.stopTimeoutMs ?? 3000);
    if (!stopped) {
      return { previousStatus, status: previousStatus, stopped: false, spawned: false };
    }
  }

  spawnDaemonProcess();
  const status = await waitForDaemonStatus(opts.startTimeoutMs ?? 5000);
  return { previousStatus, status, stopped, spawned: true };
}

export async function ensureBrowserBridgeReady(
  opts: { timeoutSeconds?: number; contextId?: string; verbose?: boolean } = {},
): Promise<EnsureBrowserBridgeReadyResult> {
  const timeoutSeconds = opts.timeoutSeconds && opts.timeoutSeconds > 0 ? opts.timeoutSeconds : 10;
  const timeoutMs = timeoutSeconds * 1000;
  const verbose = opts.verbose ?? true;
  const contextId = opts.contextId;

  const health = await getDaemonHealth({ contextId });
  const daemonVersion = health.status?.daemonVersion;
  const isStale = !!health.status && (!daemonVersion || daemonVersion !== PKG_VERSION);
  const selectedSlab = selectedLocalBrowserKind() === 'slab';
  let staleDaemonReplaced = false;
  let spawnedProcess: ChildProcess | null = null;

  if (isStale) {
    const reason = daemonVersion
      ? `v${daemonVersion} ≠ v${PKG_VERSION}`
      : `pre-version daemon, CLI is v${PKG_VERSION}`;
    if (verbose && (isVerbose() || process.stderr.isTTY)) {
      process.stderr.write(`⚠️  Stale daemon detected (${reason}). Restarting...\n`);
    }
    const shutdownAccepted = await daemonLifecycleHooks.requestDaemonShutdown();
    let portReleased = shutdownAccepted && await daemonLifecycleHooks.waitForDaemonStop(3000);

    if (!portReleased) {
      const stalePid = health.status?.pid;
      if (typeof stalePid === 'number' && Number.isInteger(stalePid) && stalePid > 0) {
        daemonLifecycleHooks.signalDaemonProcessTree(stalePid, 'SIGTERM');
        portReleased = await daemonLifecycleHooks.waitForDaemonStop(1000);
        if (!portReleased) {
          daemonLifecycleHooks.signalDaemonProcessTree(stalePid, 'SIGKILL');
          portReleased = await daemonLifecycleHooks.waitForDaemonStop(2000);
        }
      }
    }

    if (!portReleased) {
      throw new BrowserConnectError(
        'Stale daemon could not be replaced',
        `A stale daemon (${reason}) is running but did not shut down (graceful + SIGKILL both failed).\n` +
        '  Run manually: webcmd daemon stop',
        'daemon-not-running',
      );
    }
    staleDaemonReplaced = true;
  }

  if (!staleDaemonReplaced && health.state === 'ready') {
    return { health, spawnedProcess };
  }

  if (!staleDaemonReplaced && health.state === 'profile-required') {
    throw browserConnectErrorFromHealth(health, contextId);
  }

  if (!staleDaemonReplaced && selectedSlab && health.state !== 'stopped') {
    return { health, spawnedProcess };
  }

  if (staleDaemonReplaced || health.state === 'stopped') {
    if (verbose && (isVerbose() || process.stderr.isTTY)) {
      process.stderr.write('⏳ Starting daemon...\n');
    }
    spawnedProcess = daemonLifecycleHooks.spawnDaemonProcess();
  } else if (verbose && (isVerbose() || process.stderr.isTTY)) {
    const kind = selectedLocalBrowserKind();
    process.stderr.write(`⏳ Waiting for ${runtimeLabel(kind)} to connect...\n`);
    process.stderr.write(`   ${runtimeReadinessHint(kind)}\n`);
  }

  if (selectedSlab) {
    const status = await waitForDaemonStatus(timeoutMs);
    if (status) {
      const finalHealth = await getDaemonHealth({ contextId });
      if (finalHealth.state !== 'profile-required' && finalHealth.state !== 'stopped') {
        return { health: finalHealth, spawnedProcess };
      }
      throw browserConnectErrorFromHealth(finalHealth, contextId);
    }
  }

  const finalHealth = await waitForBridgeReady(getDaemonHealth, { timeoutMs, contextId });
  if (finalHealth.state === 'ready') return { health: finalHealth, spawnedProcess };
  throw browserConnectErrorFromHealth(finalHealth, contextId);
}

function selectedLocalBrowserKind(): 'cloak' | 'chrome' | 'slab' | 'custom' {
  const config = loadWebcmdConfig();
  return config.mode === 'local' ? config.browser.kind : 'cloak';
}

type LocalBrowserKind = 'cloak' | 'chrome' | 'slab' | 'custom';

function runtimeLabel(kind: LocalBrowserKind): string {
  return kind === 'slab' ? 'SLAB' : kind === 'cloak' ? 'Cloak' : kind === 'chrome' ? 'Chrome' : 'the custom browser runtime';
}

function runtimeReadinessHint(kind: LocalBrowserKind): string {
  if (kind === 'slab') return 'Open SLAB and retry the browser command.';
  if (kind === 'cloak') return 'Make sure Chrome/Chromium is open and Cloak is enabled.';
  if (kind === 'chrome') return 'Make sure the configured Chrome runtime is open and reachable.';
  return 'Make sure the configured custom browser runtime is running and reachable.';
}

export function browserConnectErrorFromHealth(
  health: DaemonHealth,
  contextId?: string,
  kind: LocalBrowserKind = selectedLocalBrowserKind(),
): BrowserConnectError {
  if (health.state === 'profile-required') {
    return new BrowserConnectError(
      'Multiple browser profiles are connected',
      'Select one with --profile <name>, WEBCMD_PROFILE=<name>, or webcmd profile use <name>.\n' +
      'Run webcmd profile list to see connected profiles.',
      'profile-required',
    );
  }
  if (health.state === 'profile-disconnected') {
    const label = contextId ?? health.status.contextId ?? 'unknown';
    return new BrowserConnectError(
      `Browser profile "${label}" is not connected`,
      `${kind === 'slab' ? 'Open SLAB and verify that Profile' : `Open the matching ${runtimeLabel(kind)} profile`} "${label}" is available, or choose another profile with webcmd profile use <name>.`,
      'profile-disconnected',
    );
  }
  if (health.state === 'no-runtime') {
    return new BrowserConnectError(
      'Browser runtime is not ready',
      `${runtimeReadinessHint(kind)} Run \`webcmd doctor\` for local status.`,
      'runtime-not-ready',
    );
  }
  return new BrowserConnectError(
    'Failed to start webcmd daemon',
    `Try running manually:\n  node ${resolveDaemonLaunchSpec().scriptPath}\nMake sure port ${DEFAULT_DAEMON_PORT} is available.`,
    'daemon-not-running',
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { DEFAULT_DAEMON_PORT };
