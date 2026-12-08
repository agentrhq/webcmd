import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliCommand } from './registry.js';

const {
  mockClearSessionHandoff,
  mockReleaseSiteSessionLease,
  mockSetDaemonCommandTimeoutSeconds,
  mockStartSessionHandoff,
} = vi.hoisted(() => ({
  mockClearSessionHandoff: vi.fn().mockResolvedValue(undefined),
  mockReleaseSiteSessionLease: vi.fn().mockResolvedValue(undefined),
  mockSetDaemonCommandTimeoutSeconds: vi.fn(),
  mockStartSessionHandoff: vi.fn().mockResolvedValue({ id: 'session_a' }),
}));

vi.mock('./browser/daemon-client.js', async () => {
  const actual = await vi.importActual<typeof import('./browser/daemon-client.js')>('./browser/daemon-client.js');
  return {
    ...actual,
    clearSessionHandoff: mockClearSessionHandoff,
    releaseSiteSessionLease: mockReleaseSiteSessionLease,
    setDaemonCommandTimeoutSeconds: mockSetDaemonCommandTimeoutSeconds,
    startSessionHandoff: mockStartSessionHandoff,
  };
});

import { executeCommand, prepareCommandArgs } from './execution.js';
import { ArgumentError, AuthRequiredError, TimeoutError, toEnvelope } from './errors.js';
import { cli, Strategy } from './registry.js';
import { withTimeoutMs } from './runtime.js';
import * as runtime from './runtime.js';
import * as capRouting from './capabilityRouting.js';
import { clearDaemonRunContext, getDaemonRunContext } from './session-lease.js';
import { sendCommand } from './browser/daemon-client.js';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('executeCommand — non-browser timeout', () => {
  it('applies the user --timeout arg as the ceiling for non-browser commands', async () => {
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');
    const cmd = cli({
      site: 'test-execution',
      name: 'non-browser-timeout', access: 'read',
      description: 'test non-browser --timeout enforcement',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'timeout', type: 'int', required: false, default: 5, help: 'Max seconds' },
      ],
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(runWithTimeoutSpy).toHaveBeenCalledTimes(1);
    // Ceiling = user-supplied/default timeout + 30s padding (adapter return room).
    expect(runWithTimeoutSpy.mock.calls[0]?.[1]).toMatchObject({
      timeout: 35,
      label: 'test-execution/non-browser-timeout',
    });
    vi.restoreAllMocks();
  });

  it('fires a TimeoutError when the inner adapter exceeds the --timeout ceiling', async () => {
    const cmd = cli({
      site: 'test-execution',
      name: 'non-browser-timeout-fires', access: 'read',
      description: 'test that the ceiling actually cancels the adapter',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'timeout', type: 'int', required: false, default: 1, help: 'Max seconds' },
      ],
      func: () => new Promise(() => {}),
    });

    // Spy on runWithTimeout to intercept and pass a tiny ceiling so the test
    // doesn't have to wait the real (1+30)s. We still verify the TimeoutError
    // surface — code, label, hint — that users see.
    vi.spyOn(runtime, 'runWithTimeout').mockImplementation(async (promise, opts) => {
      return runtime.withTimeoutMs(
        promise as Promise<unknown>,
        50,
        () => new TimeoutError(opts.label ?? 'op', opts.timeout, opts.hint),
      ) as never;
    });

    const error = await executeCommand(cmd, {}).catch((err) => err);

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toMatchObject({
      code: 'TIMEOUT',
      hint: 'Pass a higher --timeout value (currently 1s)',
    });
    vi.restoreAllMocks();
  });

  it('runs non-browser commands without a ceiling when no --timeout arg is declared', async () => {
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');
    const cmd = cli({
      site: 'test-execution',
      name: 'non-browser-no-timeout', access: 'read',
      description: 'test that omitting --timeout means no ceiling',
      browser: false,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(runWithTimeoutSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('rejects invalid --timeout values instead of silently disabling the non-browser ceiling', async () => {
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');
    const cmd = cli({
      site: 'test-execution',
      name: 'non-browser-invalid-timeout', access: 'read',
      description: 'test invalid --timeout fails upfront',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'timeout', type: 'int', required: false, default: 5, help: 'Max seconds' },
      ],
      func: async () => [{ ok: true }],
    });

    await expect(executeCommand(cmd, { timeout: 0 })).rejects.toBeInstanceOf(ArgumentError);
    await expect(executeCommand(cmd, { timeout: -1 })).rejects.toBeInstanceOf(ArgumentError);
    await expect(executeCommand(cmd, { timeout: 1.5 })).rejects.toBeInstanceOf(ArgumentError);
    expect(runWithTimeoutSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('applies the user --timeout arg as the ceiling for browser commands (with +30s padding)', async () => {
    mockSetDaemonCommandTimeoutSeconds.mockClear();
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-with-timeout', access: 'read',
      description: 'test browser --timeout enforcement',
      browser: true,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'timeout', type: 'int', required: false, default: 5, help: 'Max seconds' },
      ],
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(runWithTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(runWithTimeoutSpy.mock.calls[0]?.[1]).toMatchObject({
      timeout: 35,
      label: 'test-execution/browser-with-timeout',
    });
    expect(mockSetDaemonCommandTimeoutSeconds).toHaveBeenCalledWith(5);
    vi.restoreAllMocks();
  });

  it('falls back to DEFAULT_BROWSER_COMMAND_TIMEOUT for browser commands without a --timeout arg', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-no-timeout', access: 'read',
      description: 'test browser fallback to global default',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(runWithTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(runWithTimeoutSpy.mock.calls[0]?.[1]).toMatchObject({
      timeout: runtime.DEFAULT_BROWSER_COMMAND_TIMEOUT,
      label: 'test-execution/browser-no-timeout',
    });
    vi.restoreAllMocks();
  });

  describe('persistent write run ownership', () => {
    afterEach(() => {
      const activeRun = getDaemonRunContext();
      if (activeRun) clearDaemonRunContext(activeRun.runId);
      mockReleaseSiteSessionLease.mockReset().mockResolvedValue(undefined);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('binds a run for every browser-backed command and skips non-browser commands', async () => {
      mockReleaseSiteSessionLease.mockClear();
      const seen = new Map<string, ReturnType<typeof getDaemonRunContext>>();
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;

      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockImplementation(cmd => cmd.browser !== false);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

      const makeCommand = (
        name: string,
        access: 'read' | 'write',
        browser: boolean,
        siteSession: 'ephemeral' | 'persistent',
      ) => cli({
        site: 'test-execution',
        name,
        access,
        description: 'test logical run eligibility',
        browser,
        strategy: Strategy.PUBLIC,
        siteSession,
        func: async () => {
          seen.set(name, getDaemonRunContext());
          return [{ ok: true }];
        },
      } as Parameters<typeof cli>[0]);

      await executeCommand(makeCommand('run-eligible', 'write', true, 'persistent'), {});
      await executeCommand(makeCommand('run-read', 'read', true, 'persistent'), {});
      await executeCommand(makeCommand('run-ephemeral', 'write', true, 'ephemeral'), {});
      await executeCommand(makeCommand('run-non-browser', 'write', false, 'persistent'), {});

      const eligibleRun = seen.get('run-eligible');
      expect(eligibleRun).toMatchObject({
        runId: expect.stringMatching(/^run_/),
        command: 'test-execution/run-eligible',
      });
      expect(seen.get('run-read')).toMatchObject({
        runId: expect.stringMatching(/^run_/),
        command: 'test-execution/run-read',
      });
      expect(seen.get('run-ephemeral')).toMatchObject({
        runId: expect.stringMatching(/^run_/),
        command: 'test-execution/run-ephemeral',
      });
      expect(seen.get('run-non-browser')).toBeUndefined();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledTimes(3);
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(eligibleRun?.runId);
    });

    it('binds one canonical run before session setup, pre-navigation, and adapter execution', async () => {
      const seen: Array<{ stage: string; run: ReturnType<typeof getDaemonRunContext> }> = [];
      const capture = (stage: string) => seen.push({ stage, run: getDaemonRunContext() });
      const mockPage = {
        closeWindow: vi.fn().mockResolvedValue(undefined),
        getCurrentUrl: vi.fn().mockImplementation(async () => {
          capture('current-url');
          return 'about:blank';
        }),
        goto: vi.fn().mockImplementation(async () => capture('pre-navigation')),
      } as any;

      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => {
        capture('session');
        return fn(mockPage);
      });

      const cmd = cli({
        site: 'test-execution',
        name: 'run-bound-before-operations',
        access: 'write',
        description: 'test one run spans the complete adapter execution',
        browser: true,
        strategy: Strategy.COOKIE,
        domain: 'example.com',
        siteSession: 'persistent',
        func: async () => {
          capture('adapter');
          return [{ ok: true }];
        },
      });

      await expect(executeCommand(cmd, {})).resolves.toEqual([{ ok: true }]);

      expect(seen.map(entry => entry.stage)).toEqual([
        'session',
        'current-url',
        'pre-navigation',
        'adapter',
      ]);
      const runId = seen[0]?.run?.runId;
      expect(runId).toMatch(/^run_/);
      for (const entry of seen) {
        expect(entry.run).toEqual({
          runId,
          command: 'test-execution/run-bound-before-operations',
        });
      }
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledOnce();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(runId);
    });

    it('clears and releases the run once after an ordinary adapter error', async () => {
      let runId: string | undefined;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-ordinary-error',
        access: 'write',
        description: 'test ordinary errors release run ownership',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          throw new Error('ordinary adapter failure');
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toThrow('ordinary adapter failure');

      expect(runId).toMatch(/^run_/);
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledOnce();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(runId);
    });

    it('clears but does not release a run when an error cause has unknown outcome', async () => {
      let runId: string | undefined;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

      const unknownOutcome = new Error('wrapped adapter failure') as Error & { cause?: unknown };
      unknownOutcome.cause = { code: 'COMMAND_RESULT_UNKNOWN' };
      const cmd = cli({
        site: 'test-execution',
        name: 'run-unknown-outcome',
        access: 'write',
        description: 'test unknown outcomes retain the daemon lease',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          throw unknownOutcome;
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toBe(unknownOutcome);

      expect(runId).toMatch(/^run_/);
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();
    });

    it('does not release a run when pre-navigation has unknown outcome', async () => {
      let runId: string | undefined;
      const unknownOutcome = new Error('navigation result unknown') as Error & { cause?: unknown };
      unknownOutcome.cause = { errorCode: 'COMMAND_LOST' };
      const mockPage = {
        closeWindow: vi.fn().mockResolvedValue(undefined),
        getCurrentUrl: vi.fn().mockResolvedValue('about:blank'),
        goto: vi.fn().mockImplementation(async () => {
          runId = getDaemonRunContext()?.runId;
          throw unknownOutcome;
        }),
      } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-unknown-prenavigation',
        access: 'write',
        description: 'test unknown pre-navigation retains the daemon lease',
        browser: true,
        strategy: Strategy.COOKIE,
        domain: 'example.com',
        siteSession: 'persistent',
        func: async () => [{ ok: true }],
      });

      await expect(executeCommand(cmd, {})).rejects.toThrow('Pre-navigation');

      expect(runId).toMatch(/^run_/);
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();
    });

    it('releases after a wrapper timeout when the adapter later succeeds', async () => {
      const adapter = deferred<void>();
      let runId: string | undefined;
      let settledRunId: string | undefined;
      let adapterSettled = false;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      vi.spyOn(runtime, 'runWithTimeout').mockRejectedValueOnce(new TimeoutError('logical run', 1));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-timeout',
        access: 'write',
        description: 'test timeout defers local run cleanup',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          await adapter.promise;
          settledRunId = getDaemonRunContext()?.runId;
          adapterSettled = true;
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toBeInstanceOf(TimeoutError);

      expect(runId).toMatch(/^run_/);
      expect(adapterSettled).toBe(false);
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();

      adapter.resolve();
      await vi.waitFor(() => expect(adapterSettled).toBe(true));
      expect(settledRunId).toBe(runId);
      expect(getDaemonRunContext()).toBeUndefined();
      await vi.waitFor(() => expect(mockReleaseSiteSessionLease).toHaveBeenCalledOnce());
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(runId);
    });

    it('releases after a wrapper timeout when the adapter later fails ordinarily', async () => {
      const adapter = deferred<void>();
      let runId: string | undefined;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      vi.spyOn(runtime, 'runWithTimeout').mockRejectedValueOnce(new TimeoutError('logical run', 1));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-timeout-late-ordinary-failure',
        access: 'write',
        description: 'test late ordinary failure releases run ownership',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          await adapter.promise;
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toBeInstanceOf(TimeoutError);
      expect(runId).toMatch(/^run_/);
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();

      adapter.reject(new Error('late ordinary failure'));
      await vi.waitFor(() => expect(mockReleaseSiteSessionLease).toHaveBeenCalledOnce());
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(runId);
      expect(getDaemonRunContext()).toBeUndefined();
    });

    it('retains ownership for TTL after a wrapper timeout when the adapter later has an unknown outcome', async () => {
      const adapter = deferred<void>();
      let runId: string | undefined;
      let adapterSettled = false;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      vi.spyOn(runtime, 'runWithTimeout').mockRejectedValueOnce(new TimeoutError('logical run', 1));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-timeout-late-unknown-failure',
        access: 'write',
        description: 'test late unknown failure retains ownership for TTL',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          try {
            await adapter.promise;
          } finally {
            adapterSettled = true;
          }
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toBeInstanceOf(TimeoutError);
      expect(runId).toMatch(/^run_/);
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();

      const unknownOutcome = new Error('late result unknown') as Error & { cause?: unknown };
      unknownOutcome.cause = { code: 'COMMAND_RESULT_UNKNOWN' };
      adapter.reject(unknownOutcome);
      await vi.waitFor(() => expect(adapterSettled).toBe(true));
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).not.toHaveBeenCalled();
    });

    it('releases normally when the adapter itself rejects with TimeoutError', async () => {
      let runId: string | undefined;
      const adapterTimeout = new TimeoutError('adapter operation', 1);
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

      const cmd = cli({
        site: 'test-execution',
        name: 'run-adapter-timeout',
        access: 'write',
        description: 'test a settled adapter timeout releases normally',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          runId = getDaemonRunContext()?.runId;
          throw adapterTimeout;
        },
      });

      await expect(executeCommand(cmd, {})).rejects.toBe(adapterTimeout);

      expect(runId).toMatch(/^run_/);
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledOnce();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(runId);
    });

    it('does not let deferred timeout cleanup clear a later run', async () => {
      const firstAdapter = deferred<void>();
      const secondAdapter = deferred<void>();
      let firstRunId: string | undefined;
      let secondRunId: string | undefined;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      vi.spyOn(runtime, 'runWithTimeout')
        .mockRejectedValueOnce(new TimeoutError('first logical run', 1))
        .mockImplementationOnce(async promise => promise);

      const firstCommand = cli({
        site: 'test-execution',
        name: 'run-timeout-first',
        access: 'write',
        description: 'test deferred cleanup for an older run',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: () => {
          firstRunId = getDaemonRunContext()?.runId;
          return firstAdapter.promise;
        },
      });
      const secondCommand = cli({
        site: 'test-execution',
        name: 'run-timeout-second',
        access: 'write',
        description: 'test a newer run survives old deferred cleanup',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: () => {
          secondRunId = getDaemonRunContext()?.runId;
          return secondAdapter.promise;
        },
      });

      await expect(executeCommand(firstCommand, {})).rejects.toBeInstanceOf(TimeoutError);
      const secondExecution = executeCommand(secondCommand, {});
      await vi.waitFor(() => expect(secondRunId).toMatch(/^run_/));
      expect(secondRunId).not.toBe(firstRunId);

      firstAdapter.resolve();
      await firstAdapter.promise;
      await vi.waitFor(() => expect(getDaemonRunContext()).toBeUndefined());

      secondAdapter.resolve();
      await expect(secondExecution).resolves.toBeUndefined();
      expect(getDaemonRunContext()).toBeUndefined();
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledTimes(2);
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(firstRunId);
      expect(mockReleaseSiteSessionLease).toHaveBeenCalledWith(secondRunId);
    });

    it('keeps daemon metadata scoped to overlapping timed-out and active runs', async () => {
      const resumeFirst = deferred<void>();
      const firstFinished = deferred<void>();
      const finishSecond = deferred<void>();
      const secondStarted = deferred<void>();
      let firstRunId: string | undefined;
      let secondRunId: string | undefined;
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      vi.spyOn(runtime, 'runWithTimeout')
        .mockRejectedValueOnce(new TimeoutError('first logical run', 1))
        .mockImplementationOnce(async promise => promise);
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_input: unknown, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { id: string };
        return {
          status: 200,
          json: async () => ({ id: request.id, ok: true, data: 'ok' }),
        } as Response;
      }));

      const firstCommand = cli({
        site: 'test-execution',
        name: 'run-overlap-first',
        access: 'write',
        description: 'test timed-out run keeps its daemon metadata',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          firstRunId = getDaemonRunContext()?.runId;
          await resumeFirst.promise;
          await sendCommand('exec', { code: 'first-after-second' });
          firstFinished.resolve();
        },
      });
      const secondCommand = cli({
        site: 'test-execution',
        name: 'run-overlap-second',
        access: 'write',
        description: 'test active run keeps its daemon metadata',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => {
          secondRunId = getDaemonRunContext()?.runId;
          await sendCommand('exec', { code: 'second-active' });
          secondStarted.resolve();
          await finishSecond.promise;
        },
      });

      await expect(executeCommand(firstCommand, {})).rejects.toBeInstanceOf(TimeoutError);
      const secondExecution = executeCommand(secondCommand, {});
      await secondStarted.promise;
      resumeFirst.resolve();
      await firstFinished.promise;

      const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => (
        JSON.parse(String(init?.body)) as { code?: string; runId?: string }
      ));
      expect(bodies.find(body => body.code === 'first-after-second')?.runId).toBe(firstRunId);
      expect(bodies.find(body => body.code === 'second-active')?.runId).toBe(secondRunId);
      expect(firstRunId).not.toBe(secondRunId);

      finishSecond.resolve();
      await expect(secondExecution).resolves.toBeUndefined();
    });
  });

  describe('local authentication handoff', () => {
    afterEach(() => {
      mockClearSessionHandoff.mockReset().mockResolvedValue(undefined);
      mockStartSessionHandoff.mockReset().mockResolvedValue({ id: 'session_a' });
      vi.restoreAllMocks();
    });

    it('starts a Session handoff and returns its immutable verification command', async () => {
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      const cmd = cli({
        site: 'github',
        name: 'login',
        access: 'write',
        description: 'test scoped handoff',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => [{
          status: 'action_required',
          logged_in: false,
          site: 'github',
          action: 'sign in',
          verify_command: 'webcmd github whoami',
        }],
      });

      const result = await executeCommand(cmd, {}, false, {
        profile: 'work',
        session: 'session_a',
      });

      expect(result).toEqual([{
        status: 'action_required',
        logged_in: false,
        site: 'github',
        action: 'sign in',
        verify_command: "webcmd --profile 'work' --session session_a github whoami",
      }]);
      expect(mockStartSessionHandoff).toHaveBeenCalledWith(expect.objectContaining({
        session: 'session_a',
        site: 'github',
        expiresAt: expect.any(String),
      }));
    });

    it('clears the handoff only after successful internal auth verification', async () => {
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      const verified = cli({
        site: 'handoff-test',
        name: 'whoami',
        access: 'read',
        description: 'test handoff verification',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => [{ logged_in: true, site: 'handoff-test' }],
      }) as CliCommand & { _authVerification?: true };
      verified._authVerification = true;

      await executeCommand(verified, {}, false, { profile: 'work', session: 'session_a' });

      expect(mockClearSessionHandoff).toHaveBeenCalledWith(expect.objectContaining({
        session: 'session_a',
        site: 'handoff-test',
      }));

      mockClearSessionHandoff.mockClear();
      verified.func = async () => [{ logged_in: false, site: 'handoff-test' }];
      await executeCommand(verified, {}, false, { profile: 'work', session: 'session_a' });
      expect(mockClearSessionHandoff).not.toHaveBeenCalled();
    });

    it('clears the handoff after a plugin-supplied whoami succeeds', async () => {
      const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
      vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
      vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
      // Shape of a plugin that sets registerWhoami: false and ships its own whoami:
      // no _authVerification marker and no logged_in column.
      const custom = cli({
        site: 'handoff-custom-whoami',
        name: 'whoami',
        access: 'read',
        description: 'test plugin-supplied handoff verification',
        browser: true,
        strategy: Strategy.PUBLIC,
        columns: ['field', 'value'],
        func: async () => [{ field: 'Username', value: 'alice' }],
      });

      await executeCommand(custom, {}, false, { profile: 'work', session: 'session_a' });

      expect(mockClearSessionHandoff).toHaveBeenCalledWith(expect.objectContaining({
        session: 'session_a',
        site: 'handoff-custom-whoami',
      }));

      mockClearSessionHandoff.mockClear();
      custom.func = async () => { throw new AuthRequiredError('example.com'); };
      await expect(executeCommand(custom, {}, false, { profile: 'work', session: 'session_a' })).rejects.toThrow();
      expect(mockClearSessionHandoff).not.toHaveBeenCalled();

      custom.func = async () => [{ logged_in: false }];
      await executeCommand(custom, {}, false, { profile: 'work', session: 'session_a' });
      expect(mockClearSessionHandoff).not.toHaveBeenCalled();

      const other = cli({
        site: 'handoff-custom-whoami',
        name: 'search',
        access: 'read',
        description: 'test non-verifier command',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => [{ title: 'x' }],
      });
      await executeCommand(other, {}, false, { profile: 'work', session: 'session_a' });
      expect(mockClearSessionHandoff).not.toHaveBeenCalled();
    });
  });

  it('reuses a persistent site browser session and keeps the tab lease open', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;
    const sessionOpts: Array<{ session?: string; idleTimeout?: number; windowMode?: string; siteSession?: string; adapterSite?: string }> = [];

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn, opts) => {
      sessionOpts.push(opts ?? {});
      return fn(mockPage);
    });

    const cmd = cli({
      site: 'test-execution',
      name: 'site-session-persistent', access: 'read',
      description: 'test persistent site session',
      browser: true,
      strategy: Strategy.PUBLIC,
      siteSession: 'persistent',
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});
    await executeCommand(cmd, {}, false, { keepTab: 'false' });

    expect(sessionOpts).toHaveLength(2);
    expect(sessionOpts[0]).toMatchObject({ windowMode: 'background', siteSession: 'persistent', adapterSite: 'test-execution' });
    expect(sessionOpts[1]).toMatchObject({ windowMode: 'background', siteSession: 'persistent', adapterSite: 'test-execution' });
    expect(sessionOpts[0]?.session).toBeUndefined();
    expect(sessionOpts[1]?.session).toBeUndefined();
    expect(sessionOpts[0]?.idleTimeout).toBeUndefined();
    expect(sessionOpts[1]?.idleTimeout).toBeUndefined();
    expect(closeWindow).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('keeps default browser commands on one-shot adapter sessions', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;
    const sessionOpts: Array<{ session?: string; idleTimeout?: number; windowMode?: string }> = [];

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn, opts) => {
      sessionOpts.push(opts ?? {});
      return fn(mockPage);
    });

    const cmd = cli({
      site: 'test-execution',
      name: 'site-session-default', access: 'read',
      description: 'test default one-shot browser session',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});
    await executeCommand(cmd, {});

    expect(sessionOpts).toHaveLength(2);
    expect(sessionOpts[0]?.session).toBeUndefined();
    expect(sessionOpts[1]?.session).toBeUndefined();
    expect(sessionOpts[0]?.idleTimeout).toBeUndefined();
    expect(sessionOpts[1]?.idleTimeout).toBeUndefined();
    expect(sessionOpts[0]?.windowMode).toBe('background');
    expect(sessionOpts[1]?.windowMode).toBe('background');
    expect(closeWindow).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('lets user --site-session ephemeral override adapter persistent metadata', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;
    const sessionOpts: Array<{ session?: string; idleTimeout?: number }> = [];

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn, opts) => {
      sessionOpts.push(opts ?? {});
      return fn(mockPage);
    });

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'site-session-override-ephemeral', access: 'read',
        description: 'test user site-session override',
        browser: true,
        strategy: Strategy.PUBLIC,
        siteSession: 'persistent',
        func: async () => [{ ok: true }],
      });

      await executeCommand(cmd, {}, false, { siteSession: 'ephemeral' });

      expect(sessionOpts).toHaveLength(1);
      expect(sessionOpts[0]?.session).toBeUndefined();
      expect(sessionOpts[0]?.idleTimeout).toBeUndefined();
      expect(closeWindow).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips repeated domain pre-navigation for persistent site sessions', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const goto = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      closeWindow,
      goto,
      getCurrentUrl: vi.fn().mockResolvedValue('https://grok.com/chat/abc'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    const cmd = cli({
      site: 'test-execution',
      name: 'site-session-skip-prenav', access: 'read',
      description: 'test reused same-domain tabs do not reset conversation state',
      browser: true,
      strategy: Strategy.COOKIE,
      domain: 'grok.com',
      siteSession: 'persistent',
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(goto).not.toHaveBeenCalled();
    expect(closeWindow).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('keeps explicit path pre-navigation for persistent site sessions', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const goto = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      closeWindow,
      goto,
      getCurrentUrl: vi.fn().mockResolvedValue('https://example.com/other'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    const cmd = cli({
      site: 'test-execution',
      name: 'site-session-path-prenav', access: 'read',
      description: 'test explicit path pre-navigation still runs',
      browser: true,
      strategy: Strategy.COOKIE,
      domain: 'example.com',
      navigateBefore: 'https://example.com/dashboard',
      siteSession: 'persistent',
      func: async () => [{ ok: true }],
    });

    await executeCommand(cmd, {});

    expect(goto).toHaveBeenCalledWith('https://example.com/dashboard');
    expect(closeWindow).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('respects navigateBefore=false so adapter range validation fails before browser navigation', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const goto = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      closeWindow,
      goto,
      getCurrentUrl: vi.fn().mockResolvedValue('about:blank'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-invalid-limit-no-prenav', access: 'read',
      description: 'test adapter range validation can fail before pre-nav',
      browser: true,
      strategy: Strategy.COOKIE,
      domain: 'www.facebook.com',
      navigateBefore: false,
      args: [
        { name: 'limit', type: 'int', required: false, default: 15, help: 'Limit' },
      ],
      func: async (_page, args) => {
        const limit = Number(args.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new ArgumentError('--limit must be a positive integer in [1, 100]');
        }
        return [{ ok: true }];
      },
    });

    await expect(executeCommand(cmd, { limit: 0 })).rejects.toBeInstanceOf(ArgumentError);
    expect(goto).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('rejects invalid --timeout values instead of falling back to the browser default', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
    const runWithTimeoutSpy = vi.spyOn(runtime, 'runWithTimeout');

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-invalid-timeout', access: 'read',
      description: 'test invalid browser --timeout fails upfront',
      browser: true,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'timeout', type: 'int', required: false, default: 5, help: 'Max seconds' },
      ],
      func: async () => [{ ok: true }],
    });

    await expect(executeCommand(cmd, { timeout: 0 })).rejects.toBeInstanceOf(ArgumentError);
    await expect(executeCommand(cmd, { timeout: -1 })).rejects.toBeInstanceOf(ArgumentError);
    await expect(executeCommand(cmd, { timeout: 1.5 })).rejects.toBeInstanceOf(ArgumentError);
    expect(runWithTimeoutSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('rejects invalid browser --timeout before opening a session or pre-navigating', async () => {
    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    const browserSessionSpy = vi.spyOn(runtime, 'browserSession');

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-invalid-timeout-prenav', access: 'read',
      description: 'test invalid browser --timeout fails before session setup',
      browser: true,
      strategy: Strategy.PUBLIC,
      navigateBefore: 'https://example.com/',
      args: [
        { name: 'timeout', type: 'int', required: false, default: 5, help: 'Max seconds' },
      ],
      func: async () => [{ ok: true }],
    });

    await expect(executeCommand(cmd, { timeout: 0 })).rejects.toBeInstanceOf(ArgumentError);
    expect(browserSessionSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('calls closeWindow on browser command failure', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    // Mock shouldUseBrowserSession to return true
    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);

    // Mock browserSession to invoke the callback with our mock page
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => {
      return fn(mockPage);
    });

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-close-on-error', access: 'read',
      description: 'test closeWindow on failure',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => { throw new Error('adapter failure'); },
    });

    await expect(executeCommand(cmd, {})).rejects.toThrow('adapter failure');
    expect(closeWindow).toHaveBeenCalledTimes(1);

    vi.restoreAllMocks();
  });

  it('skips closeWindow when --keep-tab=true (success path)', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'browser-keep-tab-success', access: 'read',
        description: 'test closeWindow skipped with --keep-tab on success',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => [{ ok: true }],
      });

      await executeCommand(cmd, {}, false, { keepTab: 'true' });
      expect(closeWindow).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips closeWindow when --keep-tab=true (failure path)', async () => {
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'browser-keep-tab-failure', access: 'read',
        description: 'test closeWindow skipped with --keep-tab on failure',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => { throw new Error('adapter failure'); },
      });

      await expect(executeCommand(cmd, {}, false, { keepTab: 'true' })).rejects.toThrow('adapter failure');
      expect(closeWindow).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('uses explicit adapter options before WEBCMD_WINDOW', async () => {
    vi.stubEnv('WEBCMD_WINDOW', 'background');
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;
    const sessionOpts: Array<{ windowMode?: string }> = [];

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn, opts) => {
      sessionOpts.push(opts ?? {});
      return fn(mockPage);
    });

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-window-options', access: 'read',
      description: 'test browser common options',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    try {
      await executeCommand(cmd, {}, false, {
        windowMode: 'foreground',
        keepTab: 'true',
      });

      expect(sessionOpts[0]).toMatchObject({ windowMode: 'foreground' });
      expect(closeWindow).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('uses WEBCMD_WINDOW as an explicit adapter override', async () => {
    vi.stubEnv('WEBCMD_WINDOW', 'foreground');
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = { closeWindow } as any;
    const sessionOpts: Array<{ windowMode?: string }> = [];

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn, opts) => {
      sessionOpts.push(opts ?? {});
      return fn(mockPage);
    });

    const cmd = cli({
      site: 'test-execution',
      name: 'browser-env-window-mode', access: 'read',
      description: 'test browser environment window mode',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    try {
      await executeCommand(cmd, {});
      expect(sessionOpts[0]).toMatchObject({ windowMode: 'foreground' });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('rejects an invalid adapter --window value', async () => {
    const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
    const cmd = cli({
      site: 'test-execution',
      name: 'browser-invalid-window-mode', access: 'read',
      description: 'test invalid browser window mode',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    try {
      await expect(executeCommand(cmd, {}, false, {
        windowMode: 'sideways',
      })).rejects.toThrow(
        '--window must be one of: foreground, background. Received: "sideways"',
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects an invalid adapter WEBCMD_WINDOW value', async () => {
    vi.stubEnv('WEBCMD_WINDOW', 'sideways');
    const mockPage = { closeWindow: vi.fn().mockResolvedValue(undefined) } as any;
    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));
    const cmd = cli({
      site: 'test-execution',
      name: 'browser-invalid-env-window-mode', access: 'read',
      description: 'test invalid browser environment window mode',
      browser: true,
      strategy: Strategy.PUBLIC,
      func: async () => [{ ok: true }],
    });

    try {
      await expect(executeCommand(cmd, {})).rejects.toThrow(
        'WEBCMD_WINDOW must be one of: foreground, background. Received: "sideways"',
      );
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('does not re-run custom validation when args are already prepared', async () => {
    const validateArgs = vi.fn();
    const cmd: CliCommand = {
      site: 'test-execution',
      name: 'prepared-validation', access: 'read',
      description: 'test prepared validation path',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [],
      validateArgs,
      func: async () => [],
    };

    const kwargs = prepareCommandArgs(cmd, {});
    await executeCommand(cmd, kwargs, false, { prepared: true });

    expect(validateArgs).toHaveBeenCalledTimes(1);
  });

  it('exports a profile-scoped trace artifact on browser command failure when requested', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcmd-exec-trace-'));
    const prevConfigDir = process.env.WEBCMD_CONFIG_DIR;
    process.env.WEBCMD_CONFIG_DIR = baseDir;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      closeWindow,
      startNetworkCapture: vi.fn().mockResolvedValue(true),
      readNetworkCapture: vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/data?token=secret',
          method: 'GET',
          responseStatus: 500,
          responseContentType: 'application/json',
          responsePreview: JSON.stringify({ password: 'secret', ok: false }),
          requestHeaders: { authorization: 'Bearer secret' },
          timestamp: Date.now(),
        },
      ]),
      consoleMessages: vi.fn().mockResolvedValue([{ type: 'error', text: 'boom password=secret', timestamp: Date.now() }]),
      snapshot: vi.fn().mockResolvedValue({ html: '<input type="password" value="secret">' }),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png').toString('base64')),
      getCurrentUrl: vi.fn().mockResolvedValue('https://api.example.com/app'),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'browser-trace-failure', access: 'read',
        description: 'test trace export',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => { throw new Error('adapter failure'); },
      });

      const thrown = await executeCommand(cmd, {}, false, { trace: 'retain-on-failure' }).catch((err) => err);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('adapter failure');

      const tracesRoot = path.join(baseDir, 'profiles', 'default', 'traces');
      const traceId = fs.readdirSync(tracesRoot)[0];
      const traceDir = path.join(tracesRoot, traceId);
      expect(fs.existsSync(path.join(traceDir, 'trace.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(traceDir, 'receipt.json'))).toBe(true);
      const trace = fs.readFileSync(path.join(traceDir, 'trace.jsonl'), 'utf-8');
      expect(trace).toContain('token=[REDACTED]');
      expect(trace).toContain('"authorization":"[REDACTED]"');
      expect(trace).not.toContain('password=secret');
      expect(stderrSpy.mock.calls.flat().join('\n')).not.toContain(['___OPEN', 'CLI_TRACE___'].join(''));

      expect(toEnvelope(thrown).trace).toMatchObject({
        traceId,
        dir: traceDir,
        summaryPath: path.join(traceDir, 'summary.md'),
        receiptPath: path.join(traceDir, 'receipt.json'),
        status: 'failure',
      });
      expect(closeWindow).toHaveBeenCalledTimes(1);
    } finally {
      if (prevConfigDir === undefined) delete process.env.WEBCMD_CONFIG_DIR;
      else process.env.WEBCMD_CONFIG_DIR = prevConfigDir;
      stderrSpy.mockRestore();
      fs.rmSync(baseDir, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('exports a trace receipt on browser command success when trace is on', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcmd-exec-trace-success-'));
    const prevConfigDir = process.env.WEBCMD_CONFIG_DIR;
    process.env.WEBCMD_CONFIG_DIR = baseDir;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const onTraceExport = vi.fn();
    const closeWindow = vi.fn().mockResolvedValue(undefined);
    const mockPage = {
      closeWindow,
      startNetworkCapture: vi.fn().mockResolvedValue(true),
      readNetworkCapture: vi.fn().mockResolvedValue([]),
      consoleMessages: vi.fn().mockResolvedValue([]),
      snapshot: vi.fn().mockResolvedValue('snapshot'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png').toString('base64')),
      getCurrentUrl: vi.fn().mockResolvedValue('https://example.com'),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'browser-trace-success', access: 'read',
        description: 'test trace export on success',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => [{ ok: true }],
      });

      await expect(executeCommand(cmd, {}, false, { trace: 'on', onTraceExport })).resolves.toEqual([{ ok: true }]);

      const stderr = stderrSpy.mock.calls.flat().join('\n');
      expect(stderr).toContain('Webcmd trace artifact:');
      const tracesRoot = path.join(baseDir, 'profiles', 'default', 'traces');
      const traceId = fs.readdirSync(tracesRoot)[0];
      const receipt = JSON.parse(fs.readFileSync(path.join(tracesRoot, traceId, 'receipt.json'), 'utf-8'));
      expect(receipt.status).toBe('success');
      expect(receipt.traceDir).toContain(path.join(baseDir, 'profiles', 'default', 'traces'));
      expect(receipt.scope).toMatchObject({
        site: 'test-execution',
        command: 'test-execution/browser-trace-success',
      });
      expect(receipt.error).toBeUndefined();
      expect(onTraceExport).toHaveBeenCalledWith(expect.objectContaining({
        traceId,
        receipt: expect.objectContaining({ status: 'success' }),
      }));
      expect(closeWindow).toHaveBeenCalledTimes(1);
    } finally {
      if (prevConfigDir === undefined) delete process.env.WEBCMD_CONFIG_DIR;
      else process.env.WEBCMD_CONFIG_DIR = prevConfigDir;
      stderrSpy.mockRestore();
      fs.rmSync(baseDir, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('keeps the original adapter error when trace export fails', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcmd-exec-trace-fail-'));
    const blockedPath = path.join(baseDir, 'not-a-dir');
    fs.writeFileSync(blockedPath, 'file');
    const prevConfigDir = process.env.WEBCMD_CONFIG_DIR;
    process.env.WEBCMD_CONFIG_DIR = blockedPath;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const mockPage = {
      closeWindow: vi.fn().mockResolvedValue(undefined),
      startNetworkCapture: vi.fn().mockResolvedValue(true),
      readNetworkCapture: vi.fn().mockResolvedValue([]),
      consoleMessages: vi.fn().mockResolvedValue([]),
      snapshot: vi.fn().mockResolvedValue('snapshot'),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png').toString('base64')),
      getCurrentUrl: vi.fn().mockResolvedValue('https://example.com'),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
    } as any;

    vi.spyOn(capRouting, 'shouldUseBrowserSession').mockReturnValue(true);
    vi.spyOn(runtime, 'browserSession').mockImplementation(async (_Factory, fn) => fn(mockPage));

    try {
      const cmd = cli({
        site: 'test-execution',
        name: 'browser-trace-export-fails', access: 'read',
        description: 'test trace export failure handling',
        browser: true,
        strategy: Strategy.PUBLIC,
        func: async () => { throw new Error('adapter failure'); },
      });

      await expect(executeCommand(cmd, {}, false, { trace: 'retain-on-failure' })).rejects.toThrow('adapter failure');
      expect(stderrSpy.mock.calls.flat().join('\n')).toContain('[trace] Failed to export trace artifact');
    } finally {
      if (prevConfigDir === undefined) delete process.env.WEBCMD_CONFIG_DIR;
      else process.env.WEBCMD_CONFIG_DIR = prevConfigDir;
      stderrSpy.mockRestore();
      fs.rmSync(baseDir, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });
});
