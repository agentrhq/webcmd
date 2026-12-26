/**
 * CLI entry point: registers built-in commands and wires up Commander.
 *
 * Built-in commands are registered inline here (list, validate, explore, etc.).
 * Dynamic adapter commands are registered via commanderAdapter.ts.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Command, Option } from 'commander';
import { findPackageRoot, getBuiltEntryCandidates } from './package-paths.js';
import { getRegistry } from './registry.js';
// Side-effect import: registers client-owned `web fetch` in the core registry
// so it reaches help, `list`, completions and manifests without a plugin.
import './fetch/command.js';
import { commandListPresentation, filterCommandsByTag, toPresentableCommand } from './command-presentation.js';
import { configureCompletionCommandSurface, configureListCommandSurface, configurePluginInstallSurface, configurePluginListSurface, configurePluginSearchSurface } from './builtin-command-surface.js';
import { formatPluginSearchEmptyCopy, presentPluginSearch } from './plugin-search-presentation.js';
import { addOutputFormatOption, applyUnknownOptionContract, CommanderStructuralError, ensureOutputFormatOptions, JSON_FORMAT_ALIAS_HELP, outputFormatIsExplicit, resolveCommandOutputFormat } from './command-surface.js';
import { render as renderOutput } from './output.js';
import { handleProgramParseError } from './cli-error-report.js';
import { PKG_VERSION } from './version.js';
import { printCompletionScript } from './completion.js';
import { loadExternalClis, executeExternalCli, installExternalCli, registerExternalCli, isBinaryInstalled, formatExternalCliLabel } from './external.js';
import { addWebcmdSkills, listWebcmdSkills, removeWebcmdSkills, updateWebcmdSkill, type WebcmdSkillAddResult, type WebcmdSkillRemoveResult } from './skills.js';
import { registerAllCommands } from './commanderAdapter.js';
import { buildRootHelpPresentation, classifyAdapter, commanderCommandHelpData, installCommanderNamespaceStructuredHelp, installRootPresentationHelp, installStructuredHelp, leadingPositionalFromUsage, rootHelpData, type RootAdapterGroups } from './help.js';
import { EXIT_CODES, getErrorMessage, BrowserConnectError, CliError, ArgumentError } from './errors.js';
import { TargetError, type TargetErrorCode } from './browser/target-errors.js';
import { resolveTargetJs, getTextResolvedJs, getValueResolvedJs, getAttributesResolvedJs, selectResolvedJs, isAutocompleteResolvedJs, type ResolveOptions, type TargetMatchLevel } from './browser/target-resolver.js';
import { buildFindJs, buildSemanticFindJs, isFindError, type FindResult, type FindError, type SemanticFindOptions } from './browser/find.js';
import { inferShape } from './browser/shape.js';
import { assignKeys } from './browser/network-key.js';
import { DEFAULT_TTL_MS, findEntry, loadNetworkCache, saveNetworkCache, type CachedNetworkEntry } from './browser/network-cache.js';
import { NETWORK_INTERCEPTOR_JS } from './browser/network-interceptor.js';
import { parseFilter, shapeMatchesFilter } from './browser/shape-filter.js';
import { buildHtmlTreeJs, type HtmlTreeResult } from './browser/html-tree.js';
import { buildExtractHtmlJs, runExtractFromHtml } from './browser/extract.js';
import { analyzeSite, type PageSignals } from './browser/analyze.js';
import { BROWSER_RUN_HELP_TEXT, browserOptionValueParser } from './browser/command-catalog.js';
import { registerAuthCommands } from './commands/auth.js';
import { daemonRestart, daemonStatus, daemonStop } from './commands/daemon.js';
import { enableVerbose, isVerbose, log } from './logger.js';
import { BrowserCommandError, listExistingBrowserTabs, releaseSiteSessionLease, sendCommand } from './browser/daemon-client.js';
import { fetchDaemonStatus } from './browser/daemon-transport.js';
import { aliasForContextId, commitSlabProfileEnsure, createProviderProfile, loadProfileConfig, normalizeContextId, prepareSlabProfileEnsure, ProfileNotFoundError, profileListRows, profileRouteParams, renameProviderProfile, resolveKnownProfile, resolveProfileSelection, rotateSlabProfileEnsure, setProviderDefaultProfile, type ProfileProvider, type ProfileSelection } from './browser/profile.js';
import { loadWebcmdConfig } from './hosted/config.js';
import { formatDaemonVersion, isDaemonStale } from './browser/daemon-version.js';
import { DEFAULT_BROWSER_CONNECT_TIMEOUT } from './browser/config.js';
import { CLI_COMMAND, PACKAGE_NAME } from './brand.js';
import type { BrowserDownloadWaitResult, IPage, ScreenshotOptions } from './types.js';
import type { BrowserWindowMode } from './runtime.js';
import { configureRootCommandSurface } from './root-command-surface.js';
import { validateRawBrowserSession } from './hosted/browser-args.js';
import { LocalBrowserSessionStore, type BrowserSessionListRow } from './browser/sessions.js';
import { requireSessionIdShape } from './browser/session-identifiers.js';
import { getAdapterLoadFailures, PLUGINS_DIR } from './discovery.js';
import { unknownRootCommandMessage, unknownSubcommandHelp, unknownSubcommandMessage } from './command-suggest.js';
import { loadBrowserRunSource } from './browser/run/input.js';
import { BrowserRunError } from './browser/run/types.js';
import { classifyCommandOrigin, formatCommandOrigin } from './command-origin.js';
import { readOverrideRecords, removeOverrideRecords } from './override-provenance.js';
import { clearDaemonRunContext, generateRunId, isUnknownOutcomeError, runWithDaemonRunContext } from './session-lease.js';
import { createLocalLearningBackend, createLocalSiteMemoryBackend, registerSiteCommands } from './site-memory/commands.js';
import { configuredSitesRoot } from './site-memory/sites-root.js';
import { resolveAdapterSourcePath, splitAdapterCommandKey } from './adapter-source.js';
import { planWithGemini } from './planner/gemini.js';
import { runBrowserWorkflow } from './planner/index.js';

const CLI_FILE = fileURLToPath(import.meta.url);
const FOLLOW_POLL_MS = 1_000;

function selectedProfileProvider(): ProfileProvider {
  const config = loadWebcmdConfig();
  return config.mode === 'local' ? config.browser.kind : 'cloak';
}
function selectedProfileProviderLabel(): string {
  const provider = selectedProfileProvider();
  return provider === 'slab' ? 'SLAB' : provider === 'cloak' ? 'Cloak' : provider === 'chrome' ? 'Chrome' : 'custom browser';
}
const externalRootCommands = new WeakSet<Command>();

function parsePositiveIntOption(value: string | undefined, _label: string, fallback: number): number {
  const parsed = value === undefined ? fallback : Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseSessionListLimit(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new ArgumentError('Session list limit must be an integer from 1 to 100.');
  }
  return parsed;
}

type BrowserNetworkItem = {
  url: string;
  method: string;
  status: number;
  size: number;
  ct: string;
  body: unknown;
  /** Full body size in chars before any capture-layer truncation. */
  bodyFullSize?: number;
  /** True when the capture layer had to cap the stored body to protect memory. */
  bodyTruncated?: boolean;
  /** Epoch milliseconds when the request was observed. */
  timestamp?: number;
};

function parseDurationMs(raw: unknown, flagName: string): number | null | { error: string } {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(str);
  if (!match) return { error: `--${flagName} must be a duration like 500ms, 30s, 2m, got "${str}"` };
  const value = Number.parseFloat(match[1]);
  const unit = match[2] ?? 'ms';
  const multiplier = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1;
  return Math.round(value * multiplier);
}

function timestampFromRaw(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Date.now();
}

type SkillLinkCommandOptions = {
  provider?: string;
  scope?: string;
  path?: string;
  json?: boolean;
};

function isInteractiveSkillCommand(opts: SkillLinkCommandOptions): boolean {
  return !opts.json && process.stdin.isTTY === true && process.stdout.isTTY === true;
}

async function resolveSkillCommandOptions(
  opts: SkillLinkCommandOptions,
  questions: { scope: string; provider: string },
): Promise<SkillLinkCommandOptions> {
  if (!isInteractiveSkillCommand(opts)) return opts;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const scope = opts.scope ?? await choosePrompt(rl, questions.scope, [
      { key: '1', label: 'Global', value: 'user', aliases: ['global', 'user', 'g'] },
      { key: '2', label: 'Local project', value: 'project', aliases: ['local', 'project', 'l'] },
    ], '1');
    const provider = opts.provider ?? (opts.path ? undefined : await choosePrompt(rl, questions.provider, [
      { key: '1', label: 'Agents', value: 'agents', aliases: ['agents', 'agent', 'a'] },
      { key: '2', label: 'Codex', value: 'codex', aliases: ['codex', 'c'] },
      { key: '3', label: 'Claude', value: 'claude', aliases: ['claude', 'claude-code'] },
      { key: '4', label: 'Custom path', value: 'custom', aliases: ['custom', 'path'] },
    ], '1'));
    const customPath = opts.path ?? (provider === 'custom' ? await nonEmptyPrompt(rl, 'Skills directory path: ') : undefined);
    return { ...opts, scope, provider: provider === 'custom' ? undefined : provider, path: customPath };
  } finally {
    rl.close();
  }
}

async function resolveSkillAddOptions(opts: SkillLinkCommandOptions): Promise<SkillLinkCommandOptions> {
  return resolveSkillCommandOptions(opts, {
    scope: 'Where should Webcmd add skills?',
    provider: 'Which coding agent should use them?',
  });
}

async function resolveSkillRemoveOptions(opts: SkillLinkCommandOptions): Promise<SkillLinkCommandOptions> {
  return resolveSkillCommandOptions(opts, {
    scope: 'Where should Webcmd remove skills from?',
    provider: "Which coding agent's skills should be removed?",
  });
}

async function choosePrompt<T extends string>(
  rl: readline.Interface,
  question: string,
  choices: Array<{ key: string; label: string; value: T; aliases: string[] }>,
  defaultKey: string,
): Promise<T> {
  console.log(question);
  for (const choice of choices) console.log(`  ${choice.key}) ${choice.label}`);
  while (true) {
    const answer = (await rl.question(`Choose [${defaultKey}]: `)).trim().toLowerCase() || defaultKey;
    const choice = choices.find((item) => item.key === answer || item.aliases.includes(answer));
    if (choice) return choice.value;
    console.log(`Choose one of: ${choices.map((item) => item.key).join(', ')}`);
  }
}

async function nonEmptyPrompt(rl: readline.Interface, question: string): Promise<string> {
  while (true) {
    const answer = (await rl.question(question)).trim();
    if (answer) return answer;
    console.log('Path is required.');
  }
}

async function handleSkillLinkCommand(action: () => WebcmdSkillAddResult | Promise<WebcmdSkillAddResult>, json: boolean, verb: string): Promise<void> {
  try {
    const result = await action();
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Webcmd skills ${verb}: ${result.skills.length}`);
    for (const skill of result.skills) {
      console.log(`${skill.name}: ${skill.destination ? `${skill.destination} -> ` : ''}${skill.stableLink}`);
    }
  } catch (err) {
    console.error(`Error: ${getErrorMessage(err)}`);
    if (err instanceof CliError && err.hint) console.error(`Hint: ${err.hint}`);
    process.exitCode = err instanceof CliError ? err.exitCode : EXIT_CODES.GENERIC_ERROR;
  }
}

/** The skills commands predate `-f/--format`; honour both spellings. */
function wantsJsonEnvelope(opts: { json?: boolean; format?: string }): boolean {
  return opts.json === true || opts.format === 'json';
}

async function handleSkillRemoveCommand(action: () => WebcmdSkillRemoveResult | Promise<WebcmdSkillRemoveResult>, json: boolean): Promise<void> {
  try {
    const result = await action();
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Webcmd skill links removed: ${result.removed.length}`);
    for (const linkPath of result.removed) console.log(linkPath);
  } catch (err) {
    console.error(`Error: ${getErrorMessage(err)}`);
    if (err instanceof CliError && err.hint) console.error(`Hint: ${err.hint}`);
    process.exitCode = err instanceof CliError ? err.exitCode : EXIT_CODES.GENERIC_ERROR;
  }
}

function toIsoTimestamp(timestamp: unknown): string | undefined {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  return new Date(timestamp).toISOString();
}

function filterByTimeWindow<T extends { timestamp?: number }>(items: T[], opts: { sinceMs?: number | null; untilMs?: number | null }, now: number = Date.now()): T[] {
  const sinceTs = opts.sinceMs != null ? now - opts.sinceMs : undefined;
  const untilTs = opts.untilMs != null ? now - opts.untilMs : undefined;
  return items.filter((item) => {
    const ts = item.timestamp ?? now;
    if (sinceTs !== undefined && ts < sinceTs) return false;
    if (untilTs !== undefined && ts > untilTs) return false;
    return true;
  });
}

export function selectFreshByTimestamp<T extends { timestamp?: unknown }>(
  items: T[],
  lastSeenTs: number,
): { fresh: T[]; lastSeenTs: number } {
  const fresh = items.filter((item) => Number(item.timestamp ?? 0) > lastSeenTs);
  const nextSeenTs = fresh.length > 0
    ? Math.max(lastSeenTs, ...fresh.map((item) => Number(item.timestamp ?? 0)).filter(Number.isFinite))
    : lastSeenTs;
  return { fresh, lastSeenTs: nextSeenTs };
}

/**
 * Normalize raw capture entries (from daemon/CDP `readNetworkCapture` or
 * the JS interceptor's `window.__webcmd_net`) into a consistent shape.
 * Response preview is parsed as JSON when possible, otherwise kept as string.
 * `bodyFullSize` / `bodyTruncated` surface capture-layer truncation so the
 * agent-facing envelope can warn when the body isn't whole.
 */
async function captureNetworkItems(page: import('./types.js').IPage): Promise<BrowserNetworkItem[]> {
  if (page.readNetworkCapture) {
    const raw = await page.readNetworkCapture();
    if (Array.isArray(raw) && raw.length > 0) {
      return (raw as Array<Record<string, unknown>>).map((e) => {
        const preview = (e.responsePreview as string) ?? null;
        let body: unknown = null;
        if (preview) {
          try { body = JSON.parse(preview); } catch { body = preview; }
        }
        const fullSize = typeof e.responseBodyFullSize === 'number'
          ? (e.responseBodyFullSize as number)
          : (preview ? preview.length : 0);
        const truncated = e.responseBodyTruncated === true;
        return {
          url: (e.url as string) || '',
          method: (e.method as string) || 'GET',
          status: (e.responseStatus as number) || 0,
          size: fullSize,
          ct: (e.responseContentType as string) || '',
          body,
          bodyFullSize: fullSize,
          bodyTruncated: truncated,
          timestamp: timestampFromRaw(e.timestamp),
        };
      });
    }
  }
  const raw = await page.evaluate(`(function(){ var out = window.__webcmd_net || []; window.__webcmd_net = []; return JSON.stringify(out); })()`) as string;
  try {
    const parsed = JSON.parse(raw) as BrowserNetworkItem[];
    return parsed.map((item) => ({ ...item, timestamp: timestampFromRaw(item.timestamp) }));
  } catch {
    if (isVerbose()) log.warn(`[network] Failed to parse interceptor buffer: ${typeof raw === 'string' ? raw.slice(0, 200) : String(raw)}`);
    return [];
  }
}

/** Drop static-resource / telemetry noise so agents see only API-shaped traffic. */
function filterNetworkItems(items: BrowserNetworkItem[]): BrowserNetworkItem[] {
  return items.filter((r) => {
    const ct = r.ct?.toLowerCase() ?? '';
    return (
      (ct.includes('json') || ct.includes('xml') || ct.includes('text/plain') || ct.includes('javascript')) &&
      !/\.(js|css|png|jpg|gif|svg|woff|ico|map)(\?|$)/i.test(r.url) &&
      !/analytics|tracking|telemetry|beacon|pixel|gtag|fbevents/i.test(r.url)
    );
  });
}

/** Exit codes by network error code — usage errors vs runtime failures. */
const NETWORK_ERROR_EXIT: Record<string, number> = {
  invalid_args: EXIT_CODES.USAGE_ERROR,
  invalid_filter: EXIT_CODES.USAGE_ERROR,
  invalid_max_body: EXIT_CODES.USAGE_ERROR,
};

/** Emit a structured error JSON so agents can branch on `error.code` without regex. */
function emitNetworkError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ error: { code, message, ...extra } }, null, 2));
  process.exitCode = NETWORK_ERROR_EXIT[code] ?? EXIT_CODES.GENERIC_ERROR;
}

/**
 * Check whether the site-memory scaffolding exists under
 * ~/.webcmd/sites/<site>/. Agents have a strong tendency to forget to write
 * endpoints.json / notes.md after a successful verify, which dooms the next
 * agent to redo recon from scratch. Surfacing the current state as part of
 * verify's final report converts that "silent skip" into a visible nudge;
 * `--strict-memory` escalates it to a failure so agents driving a hardened
 * workflow can't forget.
 */
export type SiteMemoryReport = {
  ok: boolean;
  siteDir: string;
  endpoints: { present: boolean; count: number; path: string };
  notes: { present: boolean; path: string };
};

export function checkSiteMemory(site: string): SiteMemoryReport {
  const siteDir = path.join(configuredSitesRoot() ?? path.join(os.homedir(), '.webcmd', 'sites'), site);
  const endpointsPath = path.join(siteDir, 'endpoints.json');
  const notesPath = path.join(siteDir, 'notes.md');
  let endpointsCount = 0;
  let endpointsPresent = fs.existsSync(endpointsPath);
  if (endpointsPresent) {
    try {
      const parsed = JSON.parse(fs.readFileSync(endpointsPath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        endpointsCount = Object.keys(parsed).length;
      } else if (Array.isArray(parsed)) {
        endpointsCount = parsed.length;
      }
    } catch {
      endpointsPresent = false;
    }
  }
  const notesPresent = fs.existsSync(notesPath);
  return {
    ok: endpointsPresent && endpointsCount > 0 && notesPresent,
    siteDir,
    endpoints: { present: endpointsPresent, count: endpointsCount, path: endpointsPath },
    notes: { present: notesPresent, path: notesPath },
  };
}

export function printSiteMemoryReport(report: SiteMemoryReport, strict: boolean | undefined): void {
  if (report.ok) {
    console.log(`  ✓ Memory: endpoints.json (${report.endpoints.count}), notes.md present at ${report.siteDir}`);
    return;
  }
  const marker = strict ? '✗' : '⚠';
  const missing: string[] = [];
  if (!report.endpoints.present) missing.push('endpoints.json');
  else if (report.endpoints.count === 0) missing.push('endpoints.json (empty)');
  if (!report.notes.present) missing.push('notes.md');
  console.log(`  ${marker} Memory: missing ${missing.join(', ')} under ${report.siteDir}`);
  console.log(`    Write the endpoint you just verified + a 1-line session note so the next agent starts from minute 0, not minute 95.`);
  if (!strict) {
    console.log(`    (Re-run with --strict-memory to fail instead of warn.)`);
  }
}

/** Coerce adapter JSON output into a row array. Accepts `[{...}]`, single `{}`, or `{items:[...]}`-style envelopes. */
export function normalizeVerifyRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map((r) => (r && typeof r === 'object' ? r as Record<string, unknown> : { value: r }));
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const k of ['rows', 'items', 'data', 'results']) {
      if (Array.isArray(obj[k])) {
        return (obj[k] as unknown[]).map((r) => (r && typeof r === 'object' ? r as Record<string, unknown> : { value: r }));
      }
    }
    return [obj];
  }
  return [];
}

/** Render up to 10 rows as a compact padded table for eyeball inspection during verify. */
export function renderVerifyPreview(
  rows: Record<string, unknown>[],
  opts: { maxRows?: number; maxCols?: number; cellMax?: number } = {},
): string {
  const maxRows = opts.maxRows ?? 10;
  const maxCols = opts.maxCols ?? 6;
  const cellMax = opts.cellMax ?? 40;
  if (rows.length === 0) return '  (no rows)';

  const allCols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const cols = allCols.slice(0, maxCols);
  const shown = rows.slice(0, maxRows);
  const cellOf = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return s.replace(/\s+/g, ' ').slice(0, cellMax);
  };
  const widths = cols.map((c) => Math.max(c.length, ...shown.map((r) => cellOf(r[c]).length)));
  const fmtRow = (vals: string[]): string => vals.map((v, i) => v.padEnd(widths[i])).join('  ');

  const out: string[] = [];
  out.push(`  ${fmtRow(cols)}`);
  out.push(`  ${widths.map((w) => '-'.repeat(w)).join('  ')}`);
  for (const r of shown) out.push(`  ${fmtRow(cols.map((c) => cellOf(r[c])))}`);
  if (rows.length > maxRows) out.push(`  ... and ${rows.length - maxRows} more row(s)`);
  if (allCols.length > maxCols) out.push(`  (${allCols.length - maxCols} more column(s) hidden)`);
  return out.join('\n');
}

function getCommandOption(command: Command | undefined, option: string): unknown {
  let current: Command | undefined = command;
  while (current) {
    const opts = current.opts();
    if (Object.prototype.hasOwnProperty.call(opts, option) && opts[option] !== undefined) return opts[option];
    current = current.parent as Command | undefined;
  }
  return undefined;
}

function getBrowserSession(command?: Command): string {
  return validateRawBrowserSession(getCommandOption(command, 'session'), getCommandOption(command, 'profile') as string | undefined);
}

function getBrowserProfileSelection(command?: Command): ProfileSelection | undefined {
  const raw = getCommandOption(command, 'profile');
  return resolveProfileSelection(typeof raw === 'string' && raw.trim() ? raw.trim() : undefined);
}

function getSelectedProfileId(command?: Command): string {
  return getBrowserProfileSelection(command)?.contextId ?? 'default';
}

function explicitProfileName(command?: Command): string | undefined {
  const flag = getCommandOption(command, 'profile');
  if (typeof flag === 'string' && flag.trim()) return flag.trim();
  return normalizeContextId(process.env.WEBCMD_PROFILE);
}

async function requireKnownProfileId(command?: Command): Promise<string> {
  const profileId = getSelectedProfileId(command);
  const requested = explicitProfileName(command);
  if (!requested) return profileId;
  const status = await fetchDaemonStatus();
  const connected = status && !isDaemonStale(status, PKG_VERSION) && Array.isArray(status.profiles)
    ? status.profiles
    : [];
  const rows = profileListRows(loadProfileConfig(), connected);
  if (!resolveKnownProfile(requested, rows) && !resolveKnownProfile(profileId, rows)) {
    throw new ProfileNotFoundError(requested, rows);
  }
  return profileId;
}

function formatHandoff(row: BrowserSessionListRow): string {
  return row.rowKind !== 'discovered' && row.handoff ? `${row.handoff.site} until ${row.handoff.expiresAt}` : '';
}

function sessionCreateOutput(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const row = data as Record<string, unknown>;
  return { id: row.id, kind: row.kind, runtimeState: row.runtimeState };
}

function applyVerbose(opts: { verbose?: boolean }): void {
  enableVerbose(opts.verbose === true);
}

/**
 * Add `-v` to a browser leaf that performs bridge/CDP I/O.
 *
 * The CDP client already gates diagnostics on `isVerbose()`
 * (`src/browser/cdp.ts`), but the raw browser leaves rejected the flag, so those
 * diagnostics were only reachable by setting `WEBCMD_VERBOSE` by hand (#174).
 * Filesystem-only leaves (`init`, `fork`) are deliberately left out: a flag
 * there would advertise diagnostics that do not exist.
 */
function withBrowserVerbose(command: Command): Command {
  // These leaves have always emitted JSON, so `json` stays their default format.
  return addOutputFormatOption(command.option('-v, --verbose', 'Debug output', false), 'json');
}

function formatChildCommandSummary(command: Command): string {
  return [...new Set(command.commands.map(child => child.name()))]
    .sort((a, b) => a.localeCompare(b))
    .join(', ');
}

function applyRootSubcommandSummaries(program: Command): void {
  for (const command of program.commands) {
    if (command.commands.length === 0) continue;
    const summary = formatChildCommandSummary(command);
    if (summary) command.description(summary);
  }
}

/**
 * Emit an action command's result in the requested format.
 *
 * With no `-f/--format`/`--json` the human lines are printed unchanged; with one,
 * the command renders a structured payload instead so agents get a parseable
 * result from `install`, `create`, `use`, … not just prose.
 */
async function emitActionResult(
  command: Command,
  payload: Record<string, unknown>,
  human: () => void,
): Promise<void> {
  if (!outputFormatIsExplicit(command)) {
    human();
    return;
  }
  const fmt = resolveCommandOutputFormat(command, (command.opts() as { format?: string }).format);
  if (fmt === null) return;
  await renderOutput(payload, { fmt, fmtExplicit: true });
}

async function handleAdapterOverride(commandKey: string, _opts: unknown, command: Command): Promise<void> {
  const { createAdapterOverride } = await import('./adapter-override.js');
  try {
    const result = createAdapterOverride(commandKey);
    await emitActionResult(command, {
      ok: true,
      action: 'override',
      command: result.commandKey,
      plugin: result.plugin,
      overridePath: result.overridePath,
      basePath: result.basePath,
    }, () => {
      console.log(`✅ Override created for ${result.commandKey}`);
      console.log(`     yours: ${result.overridePath}`);
      console.log(`     base:  ${result.basePath}`);
      console.log();
      console.log(`  Your copy now takes precedence over plugin "${result.plugin}".`);
      console.log(`  "${CLI_COMMAND} plugin update" keeps updating the plugin copy, not your override,`);
      console.log('  and will tell you when the upstream file changes so you can merge.');
    });
  } catch (err) {
    console.error(`Error: ${getErrorMessage(err)}`);
    process.exitCode = EXIT_CODES.GENERIC_ERROR;
  }
}

export function createProgram(BUILTIN_CLIS: string, USER_CLIS: string, pluginsDir: string = PLUGINS_DIR): Command {
  const program = new Command();
  // enablePositionalOptions: prevents parent from consuming flags meant for subcommands;
  // prerequisite for passThroughOptions to forward --help/--version to external binaries
  program
    .name('webcmd')
    .description('Make any website your CLI. Zero setup. AI-powered.');
  configureRootCommandSurface(program);
  registerSiteCommands(program, createLocalSiteMemoryBackend(), undefined, {}, createLocalLearningBackend());
  const siteCmd = program.commands.find(command => command.name() === 'site')!;
  // Snapshot before applyRootSubcommandSummaries() rewrites .description() to a child-name listing.
  const originalSiteDescription = siteCmd.description();

  // ── Built-in: list ────────────────────────────────────────────────────────

  const listCmd = configureListCommandSurface(program.command('list'))
    .action((opts) => {
      const fmt = resolveCommandOutputFormat(listCmd, opts.format);
      if (fmt === null) return;
      const externalClis = fmt === 'table' ? loadExternalClis() : [];
      const overrides = readOverrideRecords();
      const presentation = commandListPresentation(
        filterCommandsByTag([...new Set(getRegistry().values())].map((command) => {
          const commandKey = `${command.site}/${command.name}`;
          const classified = classifyCommandOrigin(command, {
            pluginsDir,
            userClisDir: USER_CLIS,
          });
          const origin = classified.kind === 'local' && overrides[commandKey]
            ? { kind: 'override' as const, plugin: overrides[commandKey].plugin }
            : classified;
          return { ...toPresentableCommand(command), origin: formatCommandOrigin(origin) };
        }), opts.tag),
        fmt,
        {
          externalClis: externalClis.map((external) => ({
            label: formatExternalCliLabel(external),
            installed: isBinaryInstalled(external.binary),
            ...(external.description ? { description: external.description } : {}),
          })),
        },
      );
      if (presentation.displayLines) {
        for (const line of presentation.displayLines) console.log(line);
        return;
      }
      renderOutput(presentation.rows, {
        fmt,
        fmtExplicit: outputFormatIsExplicit(listCmd),
        columns: presentation.columns,
        title: 'webcmd/list',
        source: 'webcmd list',
      });
    });

  // ── Built-in: validate / verify ───────────────────────────────────────────

  const validateCmd = addOutputFormatOption(program
    .command('validate')
    .description('Validate CLI definitions')
    .argument('[target]', 'site or site/name'));
  validateCmd.action(async (target, opts) => {
    const fmt = resolveCommandOutputFormat(validateCmd, opts.format);
    if (fmt === null) return;
    const fmtExplicit = outputFormatIsExplicit(validateCmd);
    const { validateClisWithTarget, renderValidationReport } = await import('./validate.js');
    const report = validateClisWithTarget([BUILTIN_CLIS, USER_CLIS], target);
    if (fmt === 'table') console.log(renderValidationReport(report));
    else await renderOutput(report, { fmt, fmtExplicit });
    process.exitCode = report.ok ? EXIT_CODES.SUCCESS : EXIT_CODES.GENERIC_ERROR;
  });

  const verifyCmd = addOutputFormatOption(program
    .command('verify')
    .description('Validate + smoke test')
    .argument('[target]')
    .option('--smoke', 'Run smoke tests', false));
  verifyCmd.action(async (target, opts) => {
    const fmt = resolveCommandOutputFormat(verifyCmd, opts.format);
    if (fmt === null) return;
    const fmtExplicit = outputFormatIsExplicit(verifyCmd);
    const { verifyClis, renderVerifyReport } = await import('./verify.js');
    const r = await verifyClis({ builtinClis: BUILTIN_CLIS, userClis: USER_CLIS, target, smoke: opts.smoke });
    if (fmt === 'table') console.log(renderVerifyReport(r));
    else await renderOutput(r, { fmt, fmtExplicit });
    process.exitCode = r.ok ? EXIT_CODES.SUCCESS : EXIT_CODES.GENERIC_ERROR;
  });

  const workflowRunCmd = addOutputFormatOption(program
    .command('workflow')
    .description('Plan and execute a natural-language browser workflow')
    .command('run')
    .description('Ask Gemini to plan a workflow and run it in a browser Session')
    .requiredOption('--goal <text>', 'Natural-language task to perform')
    .option('--session <id>', 'Existing browser Session ID; created automatically when omitted')
    .option('--profile <name>', 'Browser profile to use', 'default')
    .option('--model <name>', 'Gemini model name')
    .option('--plan-only', 'Print the validated plan without opening a browser')
    .option('--keep-session', 'Keep an automatically created Session open after completion'));
  workflowRunCmd.action(async (opts) => {
    const fmt = resolveCommandOutputFormat(workflowRunCmd, opts.format);
    if (fmt === null) return;
    try {
      const workflow = await planWithGemini(opts.goal, { model: opts.model });
      if (opts.planOnly) {
        await renderOutput(workflow, { fmt, fmtExplicit: outputFormatIsExplicit(workflowRunCmd), title: 'webcmd/workflow/plan', source: 'webcmd workflow run' });
        return;
      }
      const profile = resolveProfileSelection(opts.profile);
      const profileId = profile?.contextId ?? 'default';
      let session = opts.session?.trim();
      let created = false;
      if (!session) {
        const createdData = await sendCommand('session-create', { contextId: profileId, sessionName: 'workflow' });
        if (!createdData || typeof createdData !== 'object' || typeof (createdData as { id?: unknown }).id !== 'string') {
          throw new CliError('SESSION_CREATE_FAILED', 'The browser daemon did not return a usable workflow Session ID.');
        }
        session = (createdData as { id: string }).id;
        created = true;
      }
      try {
        const result = await runBrowserWorkflow(workflow, { session, profile: opts.profile, context: {} });
        await renderOutput({ session, ...result }, { fmt, fmtExplicit: outputFormatIsExplicit(workflowRunCmd), title: 'webcmd/workflow/result', source: 'webcmd workflow run' });
      } finally {
        if (created && !opts.keepSession) {
          try {
            await sendCommand('session-close', { contextId: profileId, session, force: true, discard: true });
          } catch {
            // Browser runtime cleanup is best effort after a workflow failure.
          }
        }
      }
    } catch (error) {
      const message = error instanceof CliError ? `${error.code}: ${error.message}` : getErrorMessage(error);
      if (error instanceof CliError && error.hint) console.error(`${message}\n${error.hint}`);
      else console.error(message);
      process.exitCode = error instanceof CliError ? error.exitCode : EXIT_CODES.GENERIC_ERROR;
    }
  });

  // Bare `skills` and `skills list` render the same rows; the only difference is
  // the invocation reported in the table footer.
  const renderSkillsList = (fmt: string, fmtExplicit: boolean, source: string): Promise<void> =>
    renderOutput(listWebcmdSkills(), {
      fmt,
      fmtExplicit,
      columns: ['name', 'description', 'version', 'path'],
      title: 'webcmd/skills/list',
      source,
    });

  const skillsCmd = addOutputFormatOption(program
    .command('skills')
    .description('List, add, update, and remove bundled Webcmd skills'));
  skillsCmd.action(async (opts) => {
    const fmt = resolveCommandOutputFormat(skillsCmd, opts.format);
    if (fmt === null) return;
    await renderSkillsList(fmt, outputFormatIsExplicit(skillsCmd), 'webcmd skills');
  });

  const skillsListCmd = addOutputFormatOption(skillsCmd
    .command('list')
    .description('List bundled Webcmd skills'));
  skillsListCmd.action(async (opts) => {
    const fmt = resolveCommandOutputFormat(skillsListCmd, opts.format);
    if (fmt === null) return;
    await renderSkillsList(fmt, outputFormatIsExplicit(skillsListCmd), 'webcmd skills list');
  });

  skillsCmd
    .command('add')
    .description('Add bundled Webcmd skills to an agent skills folder')
    .option('-p, --provider <provider>', 'Agent provider: agents, codex, claude')
    .option('-s, --scope <scope>', 'Add scope: user/global or project/local')
    .option('--path <path>', 'Custom agent skills directory')
    .option('--json', 'Output a JSON envelope', false)
    .action(async (opts) => {
      await handleSkillLinkCommand(async () => {
        const resolved = await resolveSkillAddOptions(opts);
        if (resolved.provider === 'custom' && !resolved.path) {
          throw new ArgumentError('Custom skill provider requires --path.', 'Pass --path <skills-dir> or run interactively.');
        }
        return addWebcmdSkills({
          provider: resolved.provider,
          scope: resolved.scope,
          customPath: resolved.path,
        });
      }, wantsJsonEnvelope(opts), 'added');
    });

  skillsCmd
    .command('update')
    .description('Refresh bundled Webcmd skill symlinks after updating the package')
    .option('-p, --provider <provider>', 'Also repair provider link: agents, codex, claude')
    .option('-s, --scope <scope>', 'Also repair scoped link: user/global or project/local')
    .option('--path <path>', 'Also repair a custom agent skills directory')
    .option('--json', 'Output a JSON envelope', false)
    .action(async (opts) => {
      await handleSkillLinkCommand(() => updateWebcmdSkill({
        provider: opts.provider,
        scope: opts.scope,
        customPath: opts.path,
      }), wantsJsonEnvelope(opts), 'updated');
    });

  skillsCmd
    .command('remove')
    .description('Remove bundled Webcmd skill symlinks from an agent skills folder')
    .option('-p, --provider <provider>', 'Agent provider: agents, codex, claude')
    .option('-s, --scope <scope>', 'Remove scope: user/global or project/local')
    .option('--path <path>', 'Custom agent skills directory')
    .option('--json', 'Output a JSON envelope', false)
    .action(async (opts) => {
      await handleSkillRemoveCommand(async () => {
        const resolved = await resolveSkillRemoveOptions(opts);
        if (resolved.provider === 'custom' && !resolved.path) {
          throw new ArgumentError('Custom skill provider requires --path.', 'Pass --path <skills-dir> or run interactively.');
        }
        return removeWebcmdSkills({
          provider: resolved.provider,
          scope: resolved.scope,
          customPath: resolved.path,
        });
      }, wantsJsonEnvelope(opts));
    });

  program
    .command('update')
    .description('Update webcmd to the latest version and refresh bundled skills')
    .option('--skip-skills', 'Skip refreshing bundled skill links after updating', false)
    .action(async (opts) => {
      const { buildUpgradeCommand, upgradePackage, getRuntimeUpdateNotice } = await import('./update.js');
      const { cmd, args } = buildUpgradeCommand();
      console.log(`Updating ${PACKAGE_NAME}: ${cmd} ${args.join(' ')}`);
      try {
        upgradePackage();
      } catch (err) {
        console.error(`Error: package update failed: ${getErrorMessage(err)}`);
        console.error(`Hint: check your network connection and that ${cmd} is on PATH.`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
        return;
      }
      if (!opts.skipSkills) {
        try {
          const { skills } = updateWebcmdSkill();
          console.log(`Bundled skills refreshed: ${skills.length}`);
        } catch (err) {
          console.error(`Warning: skill refresh failed: ${getErrorMessage(err)}`);
          console.error('Hint: run "webcmd skills update" once the new version is active.');
        }
      }
  // The Cloak runtime/extension ships separately from npm; surface it if stale.
      const runtimeNotice = getRuntimeUpdateNotice();
      if (runtimeNotice) process.stdout.write(runtimeNotice);
      console.log('Update complete.');
    });

  const authCmd = registerAuthCommands(program);

  const conventionAuditCmd = program
    .command('convention-audit')
    .description('Scan adapters for agent-native convention violations')
    .argument('[target]', 'site or site/name')
    .option('--site <site>', 'Limit audit to one site')
    .option('--strict', 'Exit non-zero when violations are found', false);
  addOutputFormatOption(conventionAuditCmd);
  conventionAuditCmd.action(async (target, opts) => {
    const fmt = resolveCommandOutputFormat(conventionAuditCmd, opts.format);
    if (fmt === null) return;
    const { runConventionAudit, renderConventionAuditText } = await import('./convention-audit.js');
    const report = runConventionAudit({
      projectRoot: findPackageRoot(CLI_FILE),
      target,
      site: opts.site,
    });
    if (fmt === 'table') console.log(renderConventionAuditText(report));
    else renderOutput(report, { fmt });
    if (opts.strict && !report.ok) process.exitCode = EXIT_CODES.GENERIC_ERROR;
  });

  const sessionCmd = program.command('session').description('Create, list, and close browser Sessions');

  const sessionCreateCmd = addOutputFormatOption(sessionCmd
    .command('create')
    .description('Create a readable browser Session ID for the selected Profile')
    .argument('<name>', 'Human-readable Session base name'), 'yaml');
  sessionCreateCmd.action(async (name: string, opts, command) => {
      const fmt = resolveCommandOutputFormat(command, opts.format);
      if (fmt === null) return;
      const profileId = await requireKnownProfileId(command);
      const data = await sendCommand('session-create', { contextId: profileId, sessionName: name });
      await renderOutput(sessionCreateOutput(data), { fmt, fmtExplicit: outputFormatIsExplicit(command), columns: ['id', 'kind', 'runtimeState'] });
    });

  const sessionListCmd = addOutputFormatOption(sessionCmd
    .command('list')
    .description('List browser Sessions for the selected Profile')
    .option('--limit <number>', 'Maximum Sessions to return (1-100)', parseSessionListLimit, 20));
  sessionListCmd.action(async (opts, command) => {
      const fmt = resolveCommandOutputFormat(command, opts.format);
      if (fmt === null) return;
      const profileId = getSelectedProfileId(command);
      let rows: BrowserSessionListRow[];
      const status = await fetchDaemonStatus({ contextId: profileId });
      if (status?.runtimeConnected && !isDaemonStale(status, PKG_VERSION)) {
        rows = await sendCommand('session-list', { contextId: profileId, limit: opts.limit }) as BrowserSessionListRow[];
      } else {
        rows = new LocalBrowserSessionStore().list(profileId, opts.limit);
      }
      const output = rows.map((row) => ({ ...row, handoff: formatHandoff(row) }));
      if (output.length === 0 && fmt === 'table' && !outputFormatIsExplicit(command)) {
        console.log(`No browser Sessions found for Profile ${profileId}.`);
        return;
      }
      // `profileId` is a column because these rows are scoped to the selected
      // Profile. Without it the table reads as every Session on the machine,
      // which is what led agents to act on Sessions from unrelated Profiles.
      await renderOutput(output, {
        fmt,
        fmtExplicit: outputFormatIsExplicit(command),
        columns: ['rowKind', 'id', 'profileId', 'kind', 'runtimeState', 'window', 'page', 'tabCount', 'ownership', 'title', 'url', 'handoff'],
      });
    });

  const sessionCloseCmd = addOutputFormatOption(sessionCmd
    .command('close')
    .description('Close a browser Session runtime and discard its durable record')
    .argument('[session-id]', 'Existing readable Session ID from `webcmd session create <name>` (or pass the root `--session <id>` selector)')
    .option('--force', 'Close even while the Session is busy or paused for handoff'), 'yaml');
  sessionCloseCmd.action(async (positionalSessionId: string | undefined, opts: { format?: string; force?: boolean }, command) => {
      const fmt = resolveCommandOutputFormat(command, opts.format);
      if (fmt === null) return;
      const profileId = getSelectedProfileId(command);
      const rootSelector = getCommandOption(command, 'session');
      const sessionId = positionalSessionId ?? (typeof rootSelector === 'string' ? rootSelector : undefined);
      if (!sessionId) {
        throw new ArgumentError(
          'Missing Session ID.',
          `Use \`${CLI_COMMAND} session close <session-id>\` or \`${CLI_COMMAND} --session <session-id> session close\` with a readable Session ID.`,
        );
      }
      requireSessionIdShape(sessionId);
      const status = await fetchDaemonStatus({ contextId: profileId });
      if (!status || (status.runtimeConnected && !isDaemonStale(status, PKG_VERSION))) {
        try {
          const data = await sendCommand('session-close', {
            contextId: profileId,
            session: sessionId,
            force: opts.force === true,
            discard: true,
          });
          await renderOutput(data, { fmt, fmtExplicit: outputFormatIsExplicit(command) });
          return;
        } catch (error) {
          if (status || opts.force === true) throw error;
        }
      }
      if (opts.force === true) {
        const data = await sendCommand('session-close', { contextId: profileId, session: sessionId, force: true, discard: true });
        await renderOutput(data, { fmt, fmtExplicit: outputFormatIsExplicit(command) });
        return;
      }
      new LocalBrowserSessionStore().require(profileId, sessionId);
      await renderOutput({ closed: false, alreadyIdle: true, session: sessionId }, { fmt, fmtExplicit: outputFormatIsExplicit(command) });
    });

  // ── Built-in: browser (browser control for Claude Code skill) ───────────────
  //
  // Make websites accessible for AI agents.
  // All commands wrapped in browserAction() for consistent error handling.

  const browser = program
    .command('browser')
    .description('Run Playwright programs against an explicit browser Session');
  const originalBrowserDescription = browser.description();

  // Unknown `browser` subcommands (including the retired `fork`) are handled by
  // the shared namespace handler installed at the end of createProgram.

  // ── Init (adapter scaffolding) ──

  browser.command('init')
    .argument('<name>', 'Adapter name in site/command format (e.g. hn/top)')
    .description(`Generate adapter scaffold in ~/.webcmd/clis/

Create a new private adapter: ${CLI_COMMAND} browser init <site>/<command>
Override an installed command: ${CLI_COMMAND} adapter override <site>/<command>
Test either local adapter: ${CLI_COMMAND} browser verify <site>/<command>`)
    .action(async (name: string, _opts: unknown, initCmd: Command) => {
      try {
        const parts = name.split('/');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          console.error('Name must be site/command format (e.g. hn/top)');
          process.exitCode = EXIT_CODES.USAGE_ERROR;
          return;
        }
        const [site, command] = parts;
        if (!/^[a-zA-Z0-9_-]+$/.test(site) || !/^[a-zA-Z0-9_-]+$/.test(command)) {
          console.error('Name parts must be alphanumeric/dash/underscore only');
          process.exitCode = EXIT_CODES.USAGE_ERROR;
          return;
        }

        const os = await import('node:os');
        const fs = await import('node:fs');
        const path = await import('node:path');
        const dir = path.join(os.homedir(), '.webcmd', 'clis', site);
        const filePath = path.join(dir, `${command}.js`);

        if (fs.existsSync(filePath)) {
          await emitActionResult(initCmd, {
            ok: true, action: 'init', adapter: name, path: filePath, created: false,
          }, () => console.log(`Adapter already exists: ${filePath}`));
          return;
        }

        let domain = site;

        const template = `import { cli, Strategy } from '@agentrhq/webcmd/registry';

cli({
  site: '${site}',
  name: '${command}',
  description: '', // TODO: describe what this command does
  access: 'read',  // TODO: 'read' for queries, 'write' for remote/account state changes
  example: 'webcmd ${site} ${command} -f yaml',
  domain: '${domain}',
  strategy: Strategy.PUBLIC, // TODO: PUBLIC (no auth), COOKIE (needs login), UI (DOM interaction)
  browser: false,            // TODO: set true if needs browser
  args: [
    { name: 'limit', type: 'int', default: 10, help: 'Number of items' },
  ],
  columns: [], // TODO: field names for table output (e.g. ['title', 'score', 'url'])
  func: async (kwargs) => {
    // TODO: implement data fetching
    // Prefer API calls (fetch) over browser automation
    // If you set browser: true, change this to: async (page, kwargs) => { ... }
    return [];
  },
});
`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, template, 'utf-8');
        await emitActionResult(initCmd, {
          ok: true, action: 'init', adapter: name, path: filePath, created: true,
        }, () => {
          console.log(`Created: ${filePath}`);
          console.log('First time on this site? Run: webcmd session create <name>, then webcmd --session <session-id> browser run --stdin');
          console.log(`Edit the file to implement your adapter, then run: webcmd browser verify ${name}`);
        });
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  // ── Verify (test adapter) ──

  const browserVerifyCmd = browser.command('verify')
    .argument('<name>', 'Adapter name in site/command format (e.g. hn/top)')
    .option('--write-fixture', 'Write a starter fixture to ~/.webcmd/sites/<site>/verify/<command>.json if none exists')
    .option('--update-fixture', 'Overwrite an existing fixture with one derived from current output')
    .option('--no-fixture', 'Ignore any fixture file for this run (no value-level validation)')
    .option('--strict-memory', 'Fail (not just warn) when ~/.webcmd/sites/<site>/endpoints.json or notes.md is missing')
    .option('--seed-args <value>', 'Seed args when no fixture exists; use JSON array/object for multiple args or flags')
    .option('--trace <mode>', 'Trace capture for the adapter subprocess: off, on, retain-on-failure', 'off')
    .option('--max-top-level-keys <n>', 'Override the row-shape top-level key cap (default: 12) for adapters whose rows are wide by design')
    .description('Execute an adapter and validate output; uses fixture at ~/.webcmd/sites/<site>/verify/<cmd>.json when present');
  addOutputFormatOption(browserVerifyCmd);
  browserVerifyCmd.action(async (name: string, opts: { fixture?: boolean; writeFixture?: boolean; updateFixture?: boolean; strictMemory?: boolean; seedArgs?: string; trace?: string; maxTopLevelKeys?: string; format?: string } = {}) => {
      const fmt = resolveCommandOutputFormat(browserVerifyCmd, opts.format);
      if (fmt === null) return;
      const fmtExplicit = outputFormatIsExplicit(browserVerifyCmd);
      const asTable = fmt === 'table';
      // Prose-only progress/detail lines. The structured report below carries the
      // same facts as data; -f json/yaml callers get the report, not this text.
      const notice = (...lines: string[]) => { if (asTable) for (const line of lines) console.log(line); };

      try {
        const parts = name.split('/');
        if (parts.length !== 2) { console.error('Name must be site/command format'); process.exitCode = EXIT_CODES.USAGE_ERROR; return; }
        const [site, command] = parts;
        if (!/^[a-zA-Z0-9_-]+$/.test(site) || !/^[a-zA-Z0-9_-]+$/.test(command)) {
          console.error('Name parts must be alphanumeric/dash/underscore only');
          process.exitCode = EXIT_CODES.USAGE_ERROR;
          return;
        }

        let maxTopLevelKeys: number | undefined;
        if (opts.maxTopLevelKeys !== undefined) {
          maxTopLevelKeys = Number(opts.maxTopLevelKeys);
          if (!Number.isInteger(maxTopLevelKeys) || maxTopLevelKeys <= 0) {
            console.error('--max-top-level-keys must be a positive integer');
            process.exitCode = EXIT_CODES.USAGE_ERROR;
            return;
          }
        }

        const { execFileSync } = await import('node:child_process');
        const { loadFixture, writeFixture, deriveFixture, validateRows, validateRowShape, fixturePath, expandFixtureArgs, parseSeedArgs } = await import('./browser/verify-fixture.js');
        const filePath = path.join(os.homedir(), '.webcmd', 'clis', site, `${command}.js`);
        if (!fs.existsSync(filePath)) {
          const message = `Adapter not found: ${filePath}`;
          const hint = `Run "webcmd browser init ${name}" to create it.`;
          if (asTable) { console.error(message); console.error(hint); }
          else await renderOutput({ ok: false, site, command, error: { code: 'ADAPTER_NOT_FOUND', message, hint } }, { fmt, fmtExplicit });
          process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        notice(`🔍 Verifying ${name}...\n`, `  Loading: ${filePath}`);

        const useFixture = opts.fixture !== false;
        let fixture = useFixture ? loadFixture(site, command) : null;
        const declaredFixturePath = fixturePath(site, command);

        // Build adapter args: fixture.args override the legacy --limit 3 heuristic.
        //   - object form   { "limit": 3 }            → `--limit 3`
        //   - array form    ["123", "--limit", "3"]   → verbatim (for positional subjects)
        const adapterSrc = fs.readFileSync(filePath, 'utf-8');
        const hasLimitArg = /['"]limit['"]/.test(adapterSrc);
        const seedArgs = parseSeedArgs(opts.seedArgs);
        const explicitArgs = fixture?.args ?? seedArgs;
        const cliArgs: string[] = expandFixtureArgs(explicitArgs);
        if (explicitArgs === undefined && cliArgs.length === 0 && hasLimitArg) cliArgs.push('--limit', '3');

        const traceArgs = opts.trace && opts.trace !== 'off' ? ['--trace', opts.trace] : [];
        const argDisplay = [...cliArgs, ...traceArgs].join(' ');
        const invocation = resolveBrowserVerifyInvocation();

        // Always request JSON so we can validate structurally.
        const execArgs = [...invocation.args, site, command, ...cliArgs, ...traceArgs, '--format', 'json'];

        let rawJson: string;
        try {
          rawJson = execFileSync(invocation.binary, execArgs, {
            cwd: invocation.cwd,
            timeout: 30000,
            encoding: 'utf-8',
            env: process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            ...(invocation.shell ? { shell: true } : {}),
          });
        } catch (err) {
          notice(`  Executing: webcmd ${site} ${command} ${argDisplay}\n`);
          const execErr = err as { stdout?: string | Buffer; stderr?: string | Buffer };
          if (asTable) {
            if (execErr.stdout) console.log(String(execErr.stdout));
            if (execErr.stderr) console.error(String(execErr.stderr).slice(0, 500));
            console.log(`\n  ✗ Adapter failed. Fix the code and try again.`);
          } else {
            await renderOutput({
              ok: false,
              site,
              command,
              error: {
                code: 'ADAPTER_EXEC_FAILED',
                message: 'Adapter failed to execute.',
                ...(execErr.stderr ? { stderr: String(execErr.stderr).slice(0, 500) } : {}),
              },
            }, { fmt, fmtExplicit });
          }
          process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        notice(`  Executing: webcmd ${site} ${command} ${argDisplay}\n`);

        let rows: Record<string, unknown>[];
        try {
          rows = normalizeVerifyRows(JSON.parse(rawJson));
        } catch {
          if (asTable) {
            console.log(rawJson);
            console.log('\n  ✗ Could not parse adapter output as JSON. Is `--format json` broken?');
          } else {
            await renderOutput({
              ok: false,
              site,
              command,
              error: { code: 'ADAPTER_OUTPUT_NOT_JSON', message: 'Could not parse adapter output as JSON.' },
            }, { fmt, fmtExplicit });
          }
          process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        notice(renderVerifyPreview(rows), `\n  → ${rows.length} row${rows.length === 1 ? '' : 's'}`);

        const shapeFailures = validateRowShape(rows, { maxTopLevelKeys });
        if (shapeFailures.length > 0) {
          if (asTable) {
            console.log(`\n  ✗ Adapter output violates row shape conventions:`);
            for (const f of shapeFailures.slice(0, 20)) {
              const where = f.rowIndex !== undefined ? `row[${f.rowIndex}] ` : '';
              console.log(`    - [${f.rule}] ${where}${f.detail}`);
            }
            if (shapeFailures.length > 20) {
              console.log(`    ... and ${shapeFailures.length - 20} more failure(s)`);
            }
            console.log(`\n  Keep rows agent-native: <=${maxTopLevelKeys ?? 12} top-level keys, nesting depth <=1, and id-shaped fields at top level.`);
            console.log(`  If this adapter's rows are wide by design, rerun with --max-top-level-keys <n>.`);
          } else {
            await renderOutput({ ok: false, site, command, rowCount: rows.length, shapeFailures }, { fmt, fmtExplicit });
          }
          process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        // ── Fixture handling ───────────────────────────────────────────
        let fixtureAction: 'none' | 'written' | 'updated' | 'skipped-exists' = 'none';
        if (opts.writeFixture || opts.updateFixture) {
          if (fixture && !opts.updateFixture) {
            notice(`\n  Fixture already exists at ${declaredFixturePath}.`, `  Use --update-fixture to overwrite.`);
            fixtureAction = 'skipped-exists';
          } else {
            const fixtureArgs = explicitArgs !== undefined
              ? explicitArgs
              : (hasLimitArg ? { limit: 3 } : undefined);
            const derived = deriveFixture(rows, fixtureArgs);
            const p = writeFixture(site, command, derived);
            notice(`\n  ${fixture ? '↻ Updated' : '✎ Wrote'} fixture: ${p}`, `  Review and hand-tune the derived expectations (add patterns / notEmpty, tighten rowCount).`);
            fixtureAction = fixture ? 'updated' : 'written';
            fixture = derived;
          }
        }

        if (!fixture) {
          notice(`\n  ✓ Adapter runs. (No fixture at ${declaredFixturePath} — consider --write-fixture to seed one.)`);
          const memoryReport = checkSiteMemory(site);
          if (asTable) printSiteMemoryReport(memoryReport, opts.strictMemory);
          const ok = !(!memoryReport.ok && opts.strictMemory);
          if (!asTable) {
            await renderOutput({
              ok,
              site,
              command,
              rowCount: rows.length,
              fixture: { path: declaredFixturePath, exists: false, action: fixtureAction },
              memory: memoryReport,
            }, { fmt, fmtExplicit });
          }
          if (!ok) process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        const failures = validateRows(rows, fixture);
        if (failures.length === 0) {
          notice(`\n  ✓ Adapter matches fixture (${declaredFixturePath}).`);
          const memoryReport = checkSiteMemory(site);
          if (asTable) printSiteMemoryReport(memoryReport, opts.strictMemory);
          const ok = !(!memoryReport.ok && opts.strictMemory);
          if (!asTable) {
            await renderOutput({
              ok,
              site,
              command,
              rowCount: rows.length,
              fixture: { path: declaredFixturePath, exists: true, action: fixtureAction },
              memory: memoryReport,
            }, { fmt, fmtExplicit });
          }
          if (!ok) process.exitCode = EXIT_CODES.GENERIC_ERROR;
          return;
        }

        if (asTable) {
          console.log(`\n  ✗ Adapter output does not match fixture:`);
          for (const f of failures.slice(0, 20)) {
            const where = f.rowIndex !== undefined ? `row[${f.rowIndex}] ` : '';
            console.log(`    - [${f.rule}] ${where}${f.detail}`);
          }
          if (failures.length > 20) {
            console.log(`    ... and ${failures.length - 20} more failure(s)`);
          }
        } else {
          await renderOutput({
            ok: false,
            site,
            command,
            rowCount: rows.length,
            fixture: { path: declaredFixturePath, exists: true, action: fixtureAction },
            matchFailures: failures,
          }, { fmt, fmtExplicit });
        }
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  function rawBrowserAction(fn: (session: string, routing: { contextId?: string; preferredContextId?: string }, opts: Record<string, unknown>) => Promise<unknown>) {
    return async (opts: Record<string, unknown>, command: Command) => {
      applyVerbose(opts as { verbose?: boolean });
      const runId = generateRunId();
      const commandName = `browser/${command.name()}`;
      let releaseRun = true;
      const fmt = resolveCommandOutputFormat(command, (opts as { format?: string }).format);
      if (fmt === null) return;
      const emit = (payload: unknown) => renderOutput(payload, { fmt, fmtExplicit: true });
      try {
        const session = getBrowserSession(command);
        const routing = profileRouteParams(getBrowserProfileSelection(command));
        const result = await runWithDaemonRunContext({ runId, command: commandName }, () => fn(session, routing, opts));
        await emit(result);
      } catch (error) {
        if (isUnknownOutcomeError(error)) releaseRun = false;
        if (error instanceof BrowserCommandError && error.code) {
          await emit({
            error: {
              code: error.code,
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          });
        } else if (error instanceof CliError) {
          const payload = { error: { code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}) } };
          await emit(payload);
          process.stderr.write(`${error.code}: ${error.message}\n`);
          if (error.hint) process.stderr.write(`${error.hint}\n`);
          process.exitCode = error.exitCode;
          return;
        }
        log.error(error instanceof CliError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error));
        if (error instanceof CliError && error.hint) log.error(error.hint);
        process.exitCode = error instanceof CliError ? error.exitCode : EXIT_CODES.GENERIC_ERROR;
      } finally {
        clearDaemonRunContext(runId);
        if (releaseRun) await releaseSiteSessionLease(runId);
      }
    };
  }

  browser.addCommand(withBrowserVerbose(new Command('tabs')
    .description('List pages in the existing browser session')
    .action(rawBrowserAction((session, routing) => listExistingBrowserTabs(session, routing)))));

  browser.addCommand(withBrowserVerbose(new Command('bind')
    .description('Bind this session to an existing page')
    .addOption(new Option('--page <id>', 'Stable page id returned by tabs')
      .argParser(browserOptionValueParser('bind', 'page')!))
    .addOption(new Option('--target-id <id>', 'Native CDP target id for an explicitly acquired page')
      .argParser(browserOptionValueParser('bind', 'targetId')!))
    .action(rawBrowserAction((session, routing, opts) => {
      const page = typeof opts.page === 'string' ? opts.page.trim() : '';
      const targetId = typeof opts.targetId === 'string' ? opts.targetId.trim() : '';
      if (page && targetId) throw new BrowserCommandError('Use either --page or --target-id, not both', 'invalid_request');
      if (!page && !targetId) throw new BrowserCommandError('Bind requires a non-empty --page or --target-id', 'invalid_request');
      return sendCommand('bind', {
        session,
        surface: 'browser',
        ...routing,
        ...(page ? { page } : { targetId }),
      });
    }))));

  const runCommand = withBrowserVerbose(new Command('run')
    .description('Run JavaScript with Playwright. A second overlapping run returns SESSION_BUSY; wait and retry.')
    .option('--stdin', 'Read the program from stdin')
    .option('--file <path>', 'Read the program from a file')
    .addOption(new Option('--timeout <seconds>', 'Execution timeout in seconds').argParser(browserOptionValueParser('run', 'timeout')!))
    .addOption(new Option('--max-output <characters>', 'Maximum returned characters').argParser(browserOptionValueParser('run', 'maxOutput')!))
    .addOption(new Option('--snapshot-mode <mode>', 'Snapshot mode for automatic diff: act or tree').default('act').argParser(browserOptionValueParser('run', 'snapshotMode')!))
    .option('--no-snapshot-diff', 'Skip the automatic before/after snapshot diff'));
  runCommand.action(rawBrowserAction(async (session, routing, opts) => {
    let source: string;
    try {
      source = await loadBrowserRunSource({ stdin: opts.stdin === true, file: typeof opts.file === 'string' ? opts.file : undefined });
    } catch (error) {
      if (error instanceof BrowserRunError) throw new BrowserCommandError(error.message, error.code, error.hint);
      throw error;
    }
    const timeout = typeof opts.timeout === 'number' ? opts.timeout : undefined;
    const maxOutput = typeof opts.maxOutput === 'number' ? opts.maxOutput : undefined;
    return sendCommand('run', {
      session,
      surface: 'browser',
      ...routing,
      source,
      ...(timeout !== undefined ? { timeoutMs: timeout * 1000, timeout: timeout + 5 } : {}),
      ...(maxOutput !== undefined ? { maxOutputChars: maxOutput } : {}),
      snapshotMode: opts.snapshotMode === 'tree' ? 'tree' : 'act',
      ...(opts.snapshotDiff === false ? { noSnapshotDiff: true } : {}),
    });
  }));
  browser.addCommand(runCommand);

  browser.addCommand(withBrowserVerbose(new Command('snapshot')
    .description('Inspect the current page with a compact accessibility snapshot')
    .addOption(new Option('--snapshot-mode <mode>', 'Snapshot mode: act, tree, or read').default('act').argParser(browserOptionValueParser('snapshot', 'snapshotMode')!))
    .option('--ref <ref>', 'Render only the subtree rooted at this snapshot ref')
    .addOption(new Option('--max-output <characters>', 'Maximum returned characters').argParser(browserOptionValueParser('snapshot', 'maxOutput')!))
    .action(rawBrowserAction((session, routing, opts) => sendCommand('snapshot', {
      session,
      surface: 'browser',
      ...routing,
      snapshotMode: opts.snapshotMode === 'tree' || opts.snapshotMode === 'read' ? opts.snapshotMode : 'act',
      ...(typeof opts.ref === 'string' ? { ref: opts.ref } : {}),
      ...(typeof opts.maxOutput === 'number' ? { maxOutputChars: opts.maxOutput } : {}),
    })))));

  browser.addCommand(withBrowserVerbose(new Command('close')
    .description('Close or detach this browser session')
    .addOption(new Option('--page <id>', 'Stable page id to close exactly').argParser(browserOptionValueParser('close', 'page')!))
    .option('--force', 'Allow destructive closure of a human-adopted tab')
    .action(rawBrowserAction((session, routing, opts) => sendCommand('close-window', {
      session,
      surface: 'browser',
      ...routing,
      ...(typeof opts.page === 'string' && opts.page.trim() ? { page: opts.page.trim() } : {}),
      ...(opts.force === true ? { force: true } : {}),
    })))));
  // ── Built-in: doctor / completion ──────────────────────────────────────────

  const doctorCmd = program
    .command('doctor')
    .description('Diagnose webcmd browser bridge connectivity')
    .option('-v, --verbose', 'Debug output');
  addOutputFormatOption(doctorCmd);
  doctorCmd.action(async (opts) => {
    applyVerbose(opts);
    const fmt = resolveCommandOutputFormat(doctorCmd, opts.format);
    if (fmt === null) return;
    const fmtExplicit = outputFormatIsExplicit(doctorCmd);
    const { runBrowserDoctor, renderBrowserDoctorReport, doctorRequiredChecksFailed } = await import('./doctor.js');
    const report = await runBrowserDoctor({ cliVersion: PKG_VERSION });
    if (fmt === 'table') console.log(renderBrowserDoctorReport(report));
    else await renderOutput(report, { fmt, fmtExplicit });
    // The structured report is the payload and always reaches stdout; the exit
    // code is what lets an agent gate its next step on the outcome.
    if (doctorRequiredChecksFailed(report)) process.exitCode = EXIT_CODES.CONFIG_ERROR;
  });

  configureCompletionCommandSurface(program.command('completion'))
    .action((shell: string) => {
      printCompletionScript(shell);
    });

  // ── Plugin management ──────────────────────────────────────────────────────

  /** Print the "N overrides need reconciliation" report after `plugin update`. Prints nothing when empty. */
  function printReconcileReport(needs: import('./plugin.js').OverrideReconcileNeed[]): void {
    if (needs.length === 0) return;
    console.log();
    console.log(`⚠  ${needs.length} override${needs.length === 1 ? '' : 's'} need${needs.length === 1 ? 's' : ''} reconciliation:`);
    for (const need of needs) {
      console.log(`     ${need.commandKey}`);
      console.log(`       yours:    ${need.yours}`);
      console.log(`       upstream: ${need.upstream}`);
      if (need.base) {
        console.log(`       base:     ${need.base}`);
      } else {
        console.log(`       base:     unavailable (merge base was deleted)`);
      }
    }
    console.log(`     Your override still takes precedence. Merge the upstream change, or run`);
    console.log(`     ${CLI_COMMAND} adapter reset <plugin> to drop the override.`);
  }

  const pluginCmd = program.command('plugin').description(`Manage ${CLI_COMMAND} plugins`);
  // Snapshot before applyRootSubcommandSummaries() rewrites .description() to a child-name listing.
  const originalPluginDescription = pluginCmd.description();

  configurePluginInstallSurface(pluginCmd.command('install'))
    .action(async (source: string, opts: { all?: boolean }, command: Command) => {
      const { installPlugin } = await import('./plugin.js');
      const { discoverPlugins } = await import('./discovery.js');
      try {
        const result = installPlugin(source, { all: opts.all === true });
        await discoverPlugins();
        const plugins = Array.isArray(result) ? result : [result];
        await emitActionResult(command, { ok: true, action: 'install', source, plugins }, () => {
          if (Array.isArray(result)) {
            if (result.length === 0) {
              console.log('No plugins were installed (all skipped or incompatible).');
            } else {
              console.log(`\u2705 Installed ${result.length} plugin(s) from monorepo: ${result.join(', ')}`);
            }
          } else {
            console.log(`\u2705 Plugin "${result}" installed successfully. Commands are ready to use.`);
          }
        });
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        const resolved = await installSourceSuggestion(err, source);
        if (resolved) console.error(resolved);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  pluginCmd
    .command('uninstall')
    .description('Uninstall a plugin')
    .argument('<name>', 'Plugin name')
    .action(async (name: string, _opts: unknown, command: Command) => {
      const { uninstallPlugin } = await import('./plugin.js');
      try {
        uninstallPlugin(name);
        await emitActionResult(command, { ok: true, action: 'uninstall', plugin: name }, () => {
          console.log(`✅ Plugin "${name}" uninstalled.`);
        });
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  pluginCmd
    .command('update')
    .description('Update a plugin (or all plugins) to the latest version')
    .argument('[name]', 'Plugin name (required unless --all is passed)')
    .option('--all', 'Update all installed plugins')
    .option('--force', 'Discard uncommitted changes in this plugin\'s files')
    .action(async (name: string | undefined, opts: { all?: boolean; force?: boolean }, command: Command) => {
      if (!name && !opts.all) {
        console.error('Error: Please specify a plugin name or use the --all flag.');
        process.exitCode = EXIT_CODES.USAGE_ERROR;
        return;
      }
      if (name && opts.all) {
        console.error('Error: Cannot specify both a plugin name and --all.');
        process.exitCode = EXIT_CODES.USAGE_ERROR;
        return;
      }

      const { updatePlugin, updateAllPlugins, findOverridesNeedingReconcile } = await import('./plugin.js');
      const { discoverPlugins } = await import('./discovery.js');
      if (opts.all) {
        const results = updateAllPlugins({ force: opts.force === true });
        if (results.length > 0) {
          await discoverPlugins();
        }

        if (outputFormatIsExplicit(command)) {
          const failed = results.filter((result) => !result.success);
          if (failed.length > 0) process.exitCode = EXIT_CODES.GENERIC_ERROR;
          await emitActionResult(command, {
            ok: failed.length === 0,
            action: 'update',
            plugins: results.map((result) => ({
              name: result.name,
              ok: result.success,
              ...(result.success ? {} : { error: String(result.error) }),
            })),
          }, () => undefined);
          return;
        }

        let hasErrors = false;
        console.log('  Update Results:');
        for (const result of results) {
          if (result.success) {
            console.log(`  ✓ ${result.name}`);
            continue;
          }
          hasErrors = true;
          console.log(`  ✗ ${result.name} — ${String(result.error)}`);
        }

        if (results.length === 0) {
          console.log('  No plugins installed.');
          return;
        }

        console.log();
        if (hasErrors) {
          console.error('Completed with some errors.');
          process.exitCode = EXIT_CODES.GENERIC_ERROR;
        } else {
          console.log('✅ All plugins updated successfully.');
        }

        printReconcileReport(findOverridesNeedingReconcile([
          ...new Set(results.flatMap((result) => result.success ? result.updatedPlugins ?? [result.name] : [])),
        ]));
        return;
      }

      try {
        const updatedPlugins = updatePlugin(name!, { force: opts.force === true });
        await discoverPlugins();
        await emitActionResult(command, {
          ok: true,
          action: 'update',
          plugins: updatedPlugins.map((plugin) => ({ name: plugin, ok: true })),
        }, () => {
          console.log(`✅ Plugin "${name}" updated successfully.`);
          printReconcileReport(findOverridesNeedingReconcile(updatedPlugins));
        });
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });


  const pluginListCmd = configurePluginListSurface(pluginCmd.command('list'));
  pluginListCmd.action(async (opts) => {
    const fmt = resolveCommandOutputFormat(pluginListCmd, opts.format);
    if (fmt === null) return;
    const { listPlugins } = await import('./plugin.js');
    const plugins = listPlugins();
    if (fmt !== 'table') {
      renderOutput(plugins, {
        fmt,
        fmtExplicit: outputFormatIsExplicit(pluginListCmd),
        columns: ['name', 'commands', 'source', 'overrides', 'updateAvailable'],
        title: `${CLI_COMMAND}/plugins`,
        source: `${CLI_COMMAND} plugin list`,
      });
      return;
    }
    if (plugins.length === 0) {
      console.log('  No plugins installed.');
      console.log(`  Install one with: ${CLI_COMMAND} plugin install github:user/repo/<plugin>`);
      return;
    }
      console.log();
      console.log('  Installed plugins');
      console.log();

      // Group by monorepo
      const standalone = plugins.filter((p) => !p.monorepoName);
      const monoGroups = new Map<string, typeof plugins>();
      for (const p of plugins) {
        if (!p.monorepoName) continue;
        const g = monoGroups.get(p.monorepoName) ?? [];
        g.push(p);
        monoGroups.set(p.monorepoName, g);
      }

      for (const p of standalone) {
        const version = p.version ? ` @${p.version}` : '';
        const desc = p.description ? ` — ${p.description}` : '';
        const cmds = p.commands.length > 0 ? ` (${p.commands.join(', ')})` : '';
        const src = p.source ? ` ← ${p.source}` : '';
        console.log(`  ${p.name}${version}${desc}${cmds}${src}`);
        if (p.overrides.length > 0) {
          console.log(`    ⚠ ${p.overrides.length} override${p.overrides.length === 1 ? '' : 's'}: ${p.overrides.join(', ')}${p.updateAvailable ? ' (upstream changed since fork)' : ''}`);
        }
      }

      for (const [mono, group] of monoGroups) {
        console.log();
        console.log(`  📦 ${mono}` + ' (monorepo)');
        for (const p of group) {
          const version = p.version ? ` @${p.version}` : '';
          const desc = p.description ? ` — ${p.description}` : '';
          const cmds = p.commands.length > 0 ? ` (${p.commands.join(', ')})` : '';
          console.log(`    ${p.name}${version}${desc}${cmds}`);
          if (p.overrides.length > 0) {
            console.log(`      ⚠ ${p.overrides.length} override${p.overrides.length === 1 ? '' : 's'}: ${p.overrides.join(', ')}${p.updateAvailable ? ' (upstream changed since fork)' : ''}`);
          }
        }
      }

      console.log();
      console.log(`  ${plugins.length} plugin(s) installed`);
      console.log();
  });


  const catalogCmd = pluginCmd
    .command('catalog')
    .description('Manage plugin marketplace sources');

  const catalogListCmd = addOutputFormatOption(catalogCmd
    .command('list')
    .description('List configured plugin marketplace sources'));
  catalogListCmd.action(async (opts: { format?: string }) => {
    const fmt = resolveCommandOutputFormat(catalogListCmd, opts.format);
    if (fmt === null) return;
    const { readCatalog } = await import('./plugin-catalog.js');
    try {
      const catalog = readCatalog();
      if (fmt === 'json') {
        renderOutput(catalog, { fmt });
        return;
      }
      renderOutput(catalog.sources, {
        fmt,
        fmtExplicit: outputFormatIsExplicit(catalogListCmd),
        columns: ['id', 'source', 'manifestUrl'],
        title: `${CLI_COMMAND}/plugin-catalog`,
        source: `${CLI_COMMAND} plugin catalog list`,
      });
    } catch (err) {
      console.error(`Error: ${getErrorMessage(err)}`);
      process.exitCode = EXIT_CODES.GENERIC_ERROR;
    }
  });

  const catalogAddCmd = addOutputFormatOption(catalogCmd
    .command('add')
    .description('Add a plugin marketplace source')
    .argument('<source>', 'Marketplace source, e.g. github:owner/repo'));
  catalogAddCmd.action(async (source: string, opts: { format?: string }) => {
    const fmt = resolveCommandOutputFormat(catalogAddCmd, opts.format);
    if (fmt === null) return;
    const { addCatalogSource } = await import('./plugin-catalog.js');
    try {
      const added = await addCatalogSource(source);
      renderOutput(fmt === 'json' ? added : [added], {
        fmt,
        fmtExplicit: outputFormatIsExplicit(catalogAddCmd),
        columns: ['id', 'source', 'manifestUrl'],
        title: `${CLI_COMMAND}/plugin-catalog`,
        source: `${CLI_COMMAND} plugin catalog add`,
      });
    } catch (err) {
      console.error(`Error: ${getErrorMessage(err)}`);
      process.exitCode = EXIT_CODES.GENERIC_ERROR;
    }
  });

  catalogCmd
    .command('remove')
    .description('Remove a plugin marketplace source')
    .argument('<id>', 'Catalog source id')
    .action(async (id: string) => {
      const { removeCatalogSource } = await import('./plugin-catalog.js');
      try {
        removeCatalogSource(id);
        console.log(`✅ Catalog source "${id}" removed.`);
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  const pluginSearchCmd = configurePluginSearchSurface(pluginCmd.command('search'));
  pluginSearchCmd.action(async (query: string | undefined, opts: { format?: string }) => {
    const fmt = resolveCommandOutputFormat(pluginSearchCmd, opts.format);
    if (fmt === null) return;
    const { readCatalog, searchCatalogPlugins } = await import('./plugin-catalog.js');
    try {
      const catalog = readCatalog();
      const result = await searchCatalogPlugins(catalog, { query });
      const fmtExplicit = outputFormatIsExplicit(pluginSearchCmd);
      const presented = presentPluginSearch(result, query);
      if (fmt === 'json') {
        renderOutput(presented, { fmt });
      } else {
        for (const err of result.errors) console.error(`Warning: ${err.sourceId}: ${err.message}`);
        if (presented.total === 0) {
          console.log(formatPluginSearchEmptyCopy(presented.query));
        } else {
          renderOutput(result.plugins, {
            fmt,
            fmtExplicit,
            columns: ['installSource', 'name', 'description', 'version', 'sourceId', 'webcmd'],
            title: `${CLI_COMMAND}/plugin-search`,
            source: `${CLI_COMMAND} plugin search`,
          });
        }
      }
      if (catalog.sources.length > 0 && result.errors.length === catalog.sources.length) {
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    } catch (err) {
      console.error(`Error: ${getErrorMessage(err)}`);
      process.exitCode = EXIT_CODES.GENERIC_ERROR;
    }
  });

  pluginCmd
    .command('create')
    .description('Create a new plugin scaffold')
    .argument('<name>', 'Plugin name (lowercase, hyphens allowed)')
    .option('-d, --dir <path>', 'Output directory (default: ./<name>)')
    .option('--description <text>', 'Plugin description')
    .option('--author-name <name>', 'Author display name')
    .option('--author-handle <handle>', 'Author GitHub handle')
    .action(async (name: string, opts: {
      dir?: string;
      description?: string;
      authorName?: string;
      authorHandle?: string;
    }, command: Command) => {
      const { createPluginScaffold } = await import('./plugin-scaffold.js');
      try {
        let authorName = opts.authorName?.trim();
        let authorHandle = opts.authorHandle?.trim();
        if ((!authorName || !authorHandle) && process.stdin.isTTY && process.stdout.isTTY) {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try {
            if (!authorName) authorName = (await rl.question('Author name: ')).trim();
            if (!authorHandle) authorHandle = (await rl.question('GitHub handle: ')).trim();
          } finally {
            rl.close();
          }
        }

        const result = createPluginScaffold(name, {
          dir: opts.dir,
          description: opts.description,
          author: {
            name: authorName ?? '',
            handle: authorHandle ?? '',
          },
        });
        await emitActionResult(command, {
          ok: true,
          action: 'create',
          plugin: name,
          dir: result.dir,
          files: result.files,
        }, () => {
          console.log(`✅ Plugin scaffold created at ${result.dir}`);
          console.log();
          console.log('  Files created:');
          for (const f of result.files) {
            console.log(`    ${f}`);
          }
          console.log();
          console.log('  Next steps:');
          console.log(`    cd ${result.dir}`);
          console.log(`    ${CLI_COMMAND} plugin install file://${result.dir}`);
          console.log(`    ${CLI_COMMAND} ${name} hello`);
        });
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
    });

  // ── Built-in: adapter management ─────────────────────────────────────────
  const adapterCmd = program.command('adapter')
    .description('Manage CLI adapters');
  // Snapshot before applyRootSubcommandSummaries() rewrites .description() to a child-name listing.
  const originalAdapterDescription = adapterCmd.description();

  const adapterStatusCmd = addOutputFormatOption(adapterCmd
    .command('status')
    .description('List local adapters in ~/.webcmd/clis/'));
  adapterStatusCmd.action(async (opts: { format?: string }) => {
      const fmt = resolveCommandOutputFormat(adapterStatusCmd, opts.format);
      if (fmt === null) return;
      let userClisListed = false;
      try {
        const userEntries = await fs.promises.readdir(USER_CLIS, { withFileTypes: true });
        userClisListed = true;
        const userSites = userEntries.filter(e => e.isDirectory() && e.name !== '.base').map(e => e.name).sort();
        if (userSites.length === 0) {
          if (fmt !== 'table') {
            renderOutput([], { fmt, fmtExplicit: outputFormatIsExplicit(adapterStatusCmd) });
            return;
          }
          console.log('No local adapters installed.');
          return;
        }

        const records = readOverrideRecords();
        const reconcile = new Set((await import('./plugin.js')).findOverridesNeedingReconcile().map(({ commandKey }) => commandKey));
        const failures = new Map(getAdapterLoadFailures().map(failure => [failure.file, failure.error]));
        const adapters: Array<{
          command: string;
          kind: 'user' | 'override';
          plugin: string | null;
          reconciliationNeeded: boolean;
          orphaned: boolean;
          loadError: string | null;
        }> = [];
        for (const site of userSites) {
          const files = await fs.promises.readdir(path.join(USER_CLIS, site));
          for (const file of files.filter((entry) => entry.endsWith('.js')).sort()) {
            const command = `${site}/${file.slice(0, -3)}`;
            const record = records[command];
            const loadError = failures.get(path.join(USER_CLIS, site, file)) ?? null;
            adapters.push(record
              ? {
                  command,
                  kind: 'override',
                  plugin: record.plugin,
                  reconciliationNeeded: reconcile.has(command),
                  orphaned: !fs.existsSync(path.join(pluginsDir, record.plugin)),
                  loadError,
                }
              : { command, kind: 'user', plugin: null, reconciliationNeeded: false, orphaned: false, loadError });
          }
        }
        if (fmt !== 'table') {
          renderOutput(adapters, {
            fmt,
            fmtExplicit: outputFormatIsExplicit(adapterStatusCmd),
            columns: ['command', 'kind', 'plugin', 'reconciliationNeeded', 'orphaned', 'loadError'],
            title: `${CLI_COMMAND}/adapter-status`,
            source: `${CLI_COMMAND} adapter status`,
          });
          return;
        }
        console.log(`Local adapters in ~/.webcmd/clis/ (${userSites.length} sites):\n`);
        for (const site of userSites) {
          console.log(`  ${site}`);
          for (const adapter of adapters.filter((item) => item.command.startsWith(`${site}/`))) {
            const failure = adapter.loadError ? ` (failed to load: ${adapter.loadError})` : '';
            if (adapter.kind === 'user') {
              console.log(`    user adapter: ${adapter.command}${failure}`);
            } else if (adapter.orphaned) {
              console.log(`    orphaned override: ${adapter.command} (plugin ${adapter.plugin} is not installed)${failure}`);
            } else {
              console.log(`    override: ${adapter.command} (plugin ${adapter.plugin}${adapter.reconciliationNeeded ? ', upstream changed since fork' : ''})${failure}`);
            }
          }
        }
      } catch (err) {
        if (!userClisListed && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          if (fmt !== 'table') renderOutput([], { fmt, fmtExplicit: outputFormatIsExplicit(adapterStatusCmd) });
          else console.log('No local adapters installed.');
          return;
        }
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.GENERIC_ERROR;
      }
  });

  adapterCmd
    .command('reset')
    .description('Remove a local adapter override')
    .argument('[site]', 'Site name (e.g. twitter, youtube)')
    .option('--all', 'Reset all local overrides')
    .action(async (site: string | undefined, opts: { all?: boolean }, command: Command) => {
      if (opts.all) {
        let userClisListed = false;
        try {
          const userEntries = await fs.promises.readdir(USER_CLIS, { withFileTypes: true });
          userClisListed = true;
          const dirs = userEntries.filter(e => e.isDirectory() && e.name !== '.base');
          readOverrideRecords();
          if (dirs.length === 0) {
            await emitActionResult(command, { ok: true, action: 'reset', all: true, sites: [], records: 0 }, () => {
              console.log('No local sites to reset.');
            });
            return;
          }
          let removedRecords = 0;
          for (const dir of dirs) {
            fs.rmSync(path.join(USER_CLIS, dir.name), { recursive: true, force: true });
            removedRecords += removeOverrideRecords(dir.name).length;
          }
          await emitActionResult(command, {
            ok: true,
            action: 'reset',
            all: true,
            sites: dirs.map((dir) => dir.name),
            records: removedRecords,
          }, () => {
            console.log(`✅ Removed ${dirs.length} local adapter override(s) and ${removedRecords} provenance record(s).`);
          });
        } catch (err) {
          if (!userClisListed && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            await emitActionResult(command, { ok: true, action: 'reset', all: true, sites: [], records: 0 }, () => {
              console.log('No local sites to reset.');
            });
          } else {
            console.error(`Error: ${getErrorMessage(err)}`);
            process.exitCode = EXIT_CODES.GENERIC_ERROR;
          }
        }
        return;
      }

      if (!site) {
        console.error('Error: Please specify a site name or use --all.');
        process.exitCode = EXIT_CODES.USAGE_ERROR;
        return;
      }

      const userSiteDir = path.join(USER_CLIS, site);
      try {
        await fs.promises.access(userSiteDir);
      } catch {
        console.error(`Site "${site}" has no local override.`);
        return;
      }

      fs.rmSync(userSiteDir, { recursive: true, force: true });
      const removedRecords = removeOverrideRecords(site).length;
      await emitActionResult(command, {
        ok: true,
        action: 'reset',
        all: false,
        sites: [site],
        records: removedRecords,
      }, () => {
        console.log(`✅ Removed local adapter override "${site}" and ${removedRecords} provenance record(s).`);
      });
    });

  adapterCmd
    .command('override')
    .description(`Override installed command: ${CLI_COMMAND} adapter override <site>/<command>`)
    .argument('<command>', 'Command to override, as <site>/<command>')
    .action(handleAdapterOverride);

  const localAdapterPath = (commandKey: string, commandName?: string): string => {
    const parsed = splitAdapterCommandKey(commandKey, commandName);
    if (!parsed) {
      throw new ArgumentError(
        'Adapter command must use site/command format.',
        'Example: webcmd adapter path quotes/list  (also accepts: webcmd adapter path quotes list)',
      );
    }
    const key = `${parsed.site}/${parsed.command}`;
    const registered = getRegistry().get(key) as import('./registry.js').InternalCliCommand | undefined;
    const source = registered && resolveAdapterSourcePath(registered);
    if (!source) throw new ArgumentError(`Adapter source is unavailable for ${key}.`);
    return source;
  };
  const reportLocalAdapterPath = async (command: Command, commandKey: string, commandName?: string): Promise<void> => {
    const parsed = splitAdapterCommandKey(commandKey, commandName);
    const source = localAdapterPath(commandKey, commandName);
    await emitActionResult(command, {
      ok: true,
      command: parsed ? `${parsed.site}/${parsed.command}` : commandKey,
      path: source,
    }, () => console.log(source));
  };
  const adapterSourceCmd = adapterCmd.command('source').description('Inspect local adapter source paths; hosted mode reads or writes source');
  adapterSourceCmd.command('get').description('Print local source path; --output is hosted-only').argument('<command>').argument('[name]').option('-o, --output <path>').action(async (commandKey: string, commandName: string | undefined, options: { output?: string }, command: Command) => {
    const parsed = splitAdapterCommandKey(commandKey, commandName);
    const key = parsed ? `${parsed.site}/${parsed.command}` : commandKey;
    if (options.output) throw new ArgumentError(`Local adapter source get does not support --output. Use webcmd adapter path ${key} and edit that file.`);
    await reportLocalAdapterPath(command, commandKey, commandName);
  });
  adapterSourceCmd.command('put').description('Hosted-only source write; local users edit the adapter path').argument('<command>').argument('<path>').action((commandKey: string) => {
    throw new ArgumentError(`Local adapter source put is unavailable. Use webcmd adapter path ${commandKey} and edit that file.`);
  });
  adapterCmd.command('path')
    .description(`Locate local source: ${CLI_COMMAND} adapter path <site>/<command>`)
    .argument('<command>', 'site/command, or site when followed by the command name')
    .argument('[name]', 'command name when passed as a second token')
    .action((commandKey: string, commandName: string | undefined, _opts: unknown, command: Command) => reportLocalAdapterPath(command, commandKey, commandName));

  // ── Built-in: browser profile selection ──────────────────────────────────
  const PROFILE_LIST_COLUMNS = ['contextId', 'alias', 'default', 'connected', 'runtimeVersion'];

  const profileCmd = program.command('profile').description('Manage webcmd browser runtime profiles');
  // Snapshot before applyRootSubcommandSummaries() rewrites .description() to a child-name listing.
  const originalProfileDescription = profileCmd.description();

  const profileListCmd = addOutputFormatOption(profileCmd
    .command('list')
    .description(`List profiles available through the ${selectedProfileProviderLabel()} runtime`));
  profileListCmd.action(async (opts: { format?: string }, command: Command) => {
      const fmt = resolveCommandOutputFormat(command, opts.format);
      if (fmt === null) return;
      const status = await fetchDaemonStatus();
      const config = loadProfileConfig();
      const profiles = status?.profiles ?? [];
      const daemonUsable = Boolean(status)
        && !isDaemonStale(status!, PKG_VERSION)
        && Array.isArray(status!.profiles);
      if (fmt !== 'table') {
        // An empty list and an unreadable runtime are different facts. Emitting `[]` for a
        // stale or absent daemon reads as "no profiles exist" and sends callers looking for
        // profile state elsewhere, so structured mode fails loudly instead.
        if (!daemonUsable) {
          const error = new CliError(
            'DAEMON_UNAVAILABLE',
            status
              ? `Daemon ${formatDaemonVersion(status)} is stale for CLI v${PKG_VERSION}; profile list is incomplete.`
              : 'Daemon is not running; profile list is incomplete.',
            status ? 'Run: webcmd daemon restart' : 'Run webcmd doctor after opening Chrome.',
          );
          console.error(`Error: ${error.message}`);
          console.error(`Hint: ${error.hint}`);
          process.exitCode = error.exitCode;
          return;
        }
        // Saved-but-disconnected profiles are included: they exist, they are just not live.
        await renderOutput(profileListRows(config, profiles), {
          fmt,
          fmtExplicit: outputFormatIsExplicit(command),
          columns: ['contextId', 'alias', 'default', 'connected', 'runtimeVersion'],
        });
        return;
      }
      if (!status) {
        console.log('Daemon is not running. Run webcmd doctor after opening Chrome.');
        return;
      }
      if (isDaemonStale(status, PKG_VERSION) || !Array.isArray(status.profiles)) {
        console.log(`Daemon ${formatDaemonVersion(status)} is stale for CLI v${PKG_VERSION}.`);
        console.log('Run: webcmd daemon restart');
        return;
      }
      if (profiles.length === 0 && Object.keys(config.aliases).length === 0 && !config.defaultContextId) {
        console.log(`No ${selectedProfileProviderLabel()} runtime profiles are active.`);
        console.log('Run a browser-backed command or webcmd <site> login to create one.');
        return;
      }

      const knownContextIds = new Set(profiles.map((profile) => profile.contextId));
      console.log(`Available ${selectedProfileProviderLabel()} profiles`);
      console.log();
      for (const profile of profiles) {
        const alias = aliasForContextId(config, profile.contextId);
        const defaultMark = config.defaultContextId === profile.contextId ? ' default' : '';
        const aliasText = alias ? ` ${alias}` : '';
        const version = profile.runtimeVersion ? ` v${profile.runtimeVersion}` : ' version unknown';
        console.log(`  ${profile.contextId}${aliasText}${defaultMark} — connected${version}`);
      }

      const disconnectedAliases = Object.entries(config.aliases)
        .filter(([, contextId]) => !knownContextIds.has(contextId));
      if (disconnectedAliases.length > 0 || (config.defaultContextId && !knownContextIds.has(config.defaultContextId))) {
        console.log();
        console.log('Disconnected saved profiles:');
        const shown = new Set<string>();
        for (const [alias, contextId] of disconnectedAliases) {
          shown.add(contextId);
          console.log(`  ${contextId} ${alias} — not connected`);
        }
        if (config.defaultContextId && !shown.has(config.defaultContextId) && !knownContextIds.has(config.defaultContextId)) {
          console.log(`  ${config.defaultContextId} — default, not connected`);
        }
      }
    });

  profileCmd
    .command('create')
    .description(`Create a ${selectedProfileProviderLabel()} profile alias`)
    .argument('<alias>', 'Local alias, e.g. work or personal')
    .action(async (alias: string, _opts: unknown, command: Command) => {
      const provider = selectedProfileProvider();
      if (provider === 'slab') {
        let pending = await prepareSlabProfileEnsure(alias);
        let ensured: { profile: { id: string; displayName: string }; created: boolean };
        try {
          ensured = await sendCommand('profile-ensure', pending) as typeof ensured;
        } catch (error) {
          if (!(error instanceof BrowserCommandError) || error.code !== 'PROFILE_REPAIR_REQUIRED') throw error;
          pending = await rotateSlabProfileEnsure(pending.alias, pending.idempotencyKey);
          ensured = await sendCommand('profile-ensure', pending) as typeof ensured;
        }
        await commitSlabProfileEnsure(pending.alias, pending.idempotencyKey, ensured.profile.id);
        await emitActionResult(command, { ok: true, action: 'create', alias: pending.alias, contextId: ensured.profile.id, created: ensured.created }, () => {
          console.log(ensured.created
            ? `Profile ${pending.alias} created (contextId: ${ensured.profile.id}).`
            : `Profile ${pending.alias} already exists (contextId: ${ensured.profile.id}).`);
        });
        return;
      }
      const result = await createProviderProfile(provider, alias);
      await emitActionResult(command, {
        ok: true,
        action: 'create',
        alias: result.alias,
        contextId: result.contextId,
        created: result.created,
      }, () => {
        console.log(result.created
          ? `Profile ${result.alias} created (contextId: ${result.contextId}).`
          : `Profile ${result.alias} already exists (contextId: ${result.contextId}).`);
      });
    });

  profileCmd
    .command('rename')
    .description(`Assign a local alias to an available ${selectedProfileProviderLabel()} profile`)
    .argument('<contextId>', 'Profile contextId from webcmd profile list')
    .argument('<alias>', 'Local alias, e.g. work or personal')
    .action(async (contextId: string, alias: string, _opts: unknown, command: Command) => {
      try {
        await renameProviderProfile(selectedProfileProvider(), contextId, alias);
        await emitActionResult(command, { ok: true, action: 'rename', contextId, alias }, () => {
          console.log(`Profile ${contextId} is now aliased as ${alias}.`);
        });
      } catch (err) {
        console.error(`Error: ${getErrorMessage(err)}`);
        process.exitCode = EXIT_CODES.USAGE_ERROR;
      }
    });

  profileCmd
    .command('use')
    .description(`Set the default ${selectedProfileProviderLabel()} profile for future commands`)
    .argument('<profile>', 'Profile alias or contextId from webcmd profile list')
    .action(async (profile: string, _opts: unknown, command: Command) => {
      const status = await fetchDaemonStatus();
      const config = loadProfileConfig();
      const connected = status && !isDaemonStale(status, PKG_VERSION) && Array.isArray(status.profiles)
        ? status.profiles
        : [];
      const defaultContextId = await setProviderDefaultProfile(selectedProfileProvider(), profile, profileListRows(config, connected));
      await emitActionResult(command, {
        ok: true,
        action: 'use',
        profile,
        defaultContextId,
      }, () => {
        console.log(`Default ${selectedProfileProviderLabel()} profile: ${defaultContextId}`);
      });
    });

  // ── Built-in: daemon ──────────────────────────────────────────────────────
  const daemonCmd = program.command('daemon').description('Manage the webcmd daemon');
  // Snapshot before applyRootSubcommandSummaries() rewrites .description() to a child-name listing.
  const originalDaemonDescription = daemonCmd.description();
  const daemonStatusCmd = addOutputFormatOption(daemonCmd
    .command('status')
    .description('Show daemon status'));
  daemonStatusCmd.action(async (opts) => {
    const fmt = resolveCommandOutputFormat(daemonStatusCmd, opts.format);
    if (fmt === null) return;
    await daemonStatus({ fmt, fmtExplicit: outputFormatIsExplicit(daemonStatusCmd) });
  });
  daemonCmd
    .command('stop')
    .description('Stop the daemon')
    .action(async (_opts: unknown, command: Command) => {
      await daemonStop();
      // daemonStop/daemonRestart report progress on stderr, so the structured
      // envelope is additive: stdout stays empty without a format flag.
      await emitActionResult(command, { ok: !process.exitCode, action: 'stop' }, () => undefined);
    });
  daemonCmd
    .command('restart')
    .description('Restart the daemon')
    .action(async (_opts: unknown, command: Command) => {
      await daemonRestart();
      await emitActionResult(command, { ok: !process.exitCode, action: 'restart' }, () => undefined);
    });

  // ── External CLIs ─────────────────────────────────────────────────────────

  const externalClis = loadExternalClis();

  const externalCmd = program
    .command('external')
    .description('Manage external CLI passthrough commands');

  externalCmd
    .command('install')
    .description('Install an external CLI')
    .argument('<name>', 'Name of the external CLI')
    .action(async (name: string, _opts: unknown, command: Command) => {
      const ext = externalClis.find(e => e.name === name);
      if (!ext) {
        console.error(`External CLI '${name}' not found in registry.`);
        process.exitCode = EXIT_CODES.USAGE_ERROR;
        return;
      }
      const installed = installExternalCli(ext);
      if (!installed) process.exitCode = EXIT_CODES.SERVICE_UNAVAIL;
      await emitActionResult(command, {
        ok: installed,
        action: 'install',
        cli: ext.name,
        binary: ext.binary,
      }, () => undefined);
    });

  externalCmd
    .command('register')
    .description('Register an external CLI')
    .argument('<name>', 'Name of the CLI')
    .option('--binary <bin>', 'Binary name if different from name')
    .option('--install <cmd>', 'Auto-install command')
    .option('--desc <text>', 'Description')
    .action(async (name: string, opts: { binary?: string; install?: string; desc?: string }, command: Command) => {
      registerExternalCli(name, { binary: opts.binary, install: opts.install, description: opts.desc });
      await emitActionResult(command, {
        ok: true,
        action: 'register',
        cli: name,
        binary: opts.binary ?? name,
      }, () => undefined);
    });

  const externalListCmd = addOutputFormatOption(externalCmd
    .command('list')
    .description('List registered external CLIs'));
  externalListCmd.action((opts) => {
    const fmt = resolveCommandOutputFormat(externalListCmd, opts.format);
    if (fmt === null) return;
    const rows = loadExternalClis().map((ext) => ({
      name: ext.name,
      package: ext.package ?? '',
      binary: ext.binary,
      installed: isBinaryInstalled(ext.binary),
      description: ext.description ?? '',
      homepage: ext.homepage ?? '',
      tags: ext.tags?.join(', ') ?? '',
    }));
    renderOutput(rows, {
      fmt,
      fmtExplicit: outputFormatIsExplicit(externalListCmd),
      columns: ['name', 'package', 'binary', 'installed', 'description', 'homepage', 'tags'],
      title: 'webcmd/external/list',
      source: 'webcmd external list',
    });
  });

  function passthroughExternal(name: string, parsedArgs?: string[]) {
    const args = parsedArgs ?? (() => {
      const idx = process.argv.indexOf(name);
      return process.argv.slice(idx + 1);
    })();
    try {
      process.exitCode = executeExternalCli(name, args, externalClis);
    } catch (err) {
      console.error(`Error: ${getErrorMessage(err)}`);
      process.exitCode = EXIT_CODES.GENERIC_ERROR;
    }
  }

  for (const ext of externalClis) {
    if (program.commands.some(c => c.name() === ext.name)) continue;
    const command = program
      .command(ext.name)
      .description(`(External) ${ext.description || ext.name}`)
      .argument('[args...]')
      .allowUnknownOption()
      .passThroughOptions()
      .helpOption(false)
      .action((args: string[]) => passthroughExternal(ext.name, args));
    externalRootCommands.add(command);
  }

  // ── Antigravity serve (long-running, special case) ────────────────────────

  const siteGroups = new Map<string, Command>();
  if (fs.existsSync(path.join(pluginsDir, 'antigravity', 'serve.js'))) {
    const antigravityCmd = program.command('antigravity').description('antigravity commands');
    antigravityCmd
      .command('serve')
      .description('Start Anthropic-compatible API proxy for Antigravity')
      .option('--port <port>', 'Server port (default: 8082)', '8082')
      .option('--timeout <seconds>', 'Maximum time to wait for a reply (default: 120s)')
      .action(async (opts) => {
        const { startServe } = await loadAntigravityServe(pluginsDir);
        await startServe({
          port: parseInt(opts.port, 10),
          timeout: opts.timeout ? parsePositiveIntOption(opts.timeout, '--timeout', 120) : undefined,
        });
      });
    siteGroups.set('antigravity', antigravityCmd);
  }

  // ── Dynamic adapter commands ──────────────────────────────────────────────

  const siteNames = registerAllCommands(program, siteGroups);
  applyRootSubcommandSummaries(program);

  // Every leaf in the finished tree speaks the same output-format grammar,
  // whether or not its own registration remembered to ask for it. Must run
  // before help presentation is captured below.
  ensureOutputFormatOptions(program);

  // ── Help-text grouping: External CLIs / App adapters / Site adapters ──
  // Classification derives from each adapter's `domain` field — see classifyAdapter.
  // External CLIs are taken from the externalClis registry (passthrough binaries).
  const externalNames = externalClis.map(ext => ext.name);
  const externalHelpEntries = externalClis.map(ext => ({
    name: ext.name,
    label: formatExternalCliLabel(ext),
  }));
  const siteDomains = new Map<string, string | undefined>();
  for (const [, cmd] of getRegistry()) {
    if (!siteDomains.has(cmd.site)) siteDomains.set(cmd.site, cmd.domain);
  }
  const apps: string[] = [];
  const sites: string[] = [];
  for (const site of siteNames) {
    if (classifyAdapter(siteDomains.get(site)) === 'app') apps.push(site);
    else sites.push(site);
  }
  const adapterGroups: RootAdapterGroups = { external: externalHelpEntries, apps, sites };
  const adapterNameSet = new Set<string>([...externalNames, ...siteNames]);
  installCommanderNamespaceStructuredHelp(browser, { globalCommand: program, description: originalBrowserDescription });
  installStructuredHelp(
    runCommand,
    () => commanderCommandHelpData(browser, runCommand, { globalCommand: program }),
    BROWSER_RUN_HELP_TEXT,
  );
  installCommanderNamespaceStructuredHelp(authCmd, { globalCommand: program, description: 'Inspect website login status' });
  installCommanderNamespaceStructuredHelp(daemonCmd, { globalCommand: program, description: originalDaemonDescription });
  installCommanderNamespaceStructuredHelp(pluginCmd, { globalCommand: program, description: originalPluginDescription });
  installCommanderNamespaceStructuredHelp(adapterCmd, { globalCommand: program, description: originalAdapterDescription });
  installCommanderNamespaceStructuredHelp(profileCmd, { globalCommand: program, description: originalProfileDescription });
  installCommanderNamespaceStructuredHelp(siteCmd, { globalCommand: program, description: originalSiteDescription });
  program.configureHelp({
    visibleCommands: (command) => command.commands.filter(child => command !== program || !adapterNameSet.has(child.name())),
  });
  installRootPresentationHelp(
    program,
    () => rootHelpData(program, adapterGroups),
    buildRootHelpPresentation(program, adapterGroups),
  );

  // ── Unknown command fallback ──────────────────────────────────────────────
  // Security: do NOT auto-discover and register arbitrary system binaries.
  // Only explicitly registered external CLIs are allowed.

  // Error output goes to stderr only. `outputHelp()` used to dump the whole root
  // help to stdout here, which with `--json` in argv looked like a successful
  // JSON response to anything parsing stdout.
  program.on('command:*', (operands: string[]) => {
    console.error(unknownRootCommandMessage(program, operands[0]!));
    process.exitCode = EXIT_CODES.USAGE_ERROR;
  });

  // Same treatment one level down, for the built-in namespaces. Site adapter
  // groups are left on Commander's own suggestion path so hosted mode, which
  // has no Command tree to match against, stays byte-compatible with local.
  const SUGGEST_NAMESPACES = new Set([
    'adapter', 'plugin', 'session', 'profile', 'daemon', 'external', 'browser', 'site', 'auth', 'skills',
  ]);
  for (const namespace of program.commands) {
    if (namespace.commands.length === 0 || !SUGGEST_NAMESPACES.has(namespace.name())) continue;
    namespace.on('command:*', (operands: string[]) => {
      // Throw rather than print: handleProgramParseError owns the choice between
      // human bytes and the machine envelope, so `--json` / `-f yaml` reach this
      // failure the same way they reach every other usage error.
      const name = operands[0]!;
      const output = `${unknownSubcommandMessage(namespace, name)}\n`;
      const help = unknownSubcommandHelp(namespace);
      throw new CommanderStructuralError(output, EXIT_CODES.USAGE_ERROR, false, {
        ok: false,
        error: {
          code: 'UNKNOWN_COMMAND',
          message: `unknown command '${name}'`,
          ...(help ? { help } : {}),
          exitCode: EXIT_CODES.USAGE_ERROR,
        },
      });
    });
  }

  return program;
}

/**
 * Turn "Invalid plugin source" into the command that actually installs it.
 *
 * `plugin search` reports a name and an installSource; agents pass the name,
 * because that is the memorable half. Rather than reprint the format list and
 * leave them to guess, look the name up and hand back the exact source. A
 * catalog lookup needs the network, so any failure degrades to the search hint
 * — never to a worse error than the one already printed.
 */
async function installSourceSuggestion(err: unknown, source: string): Promise<string | undefined> {
  const { InvalidPluginSourceError, looksLikePluginName } = await import('./plugin.js');
  if (!(err instanceof InvalidPluginSourceError) || !looksLikePluginName(source)) return undefined;
  try {
    const { readCatalog, searchCatalogPlugins } = await import('./plugin-catalog.js');
    const { plugins } = await searchCatalogPlugins(readCatalog(), { query: source });
    const exact = plugins.filter(plugin => plugin.name.toLowerCase() === source.toLowerCase());
    if (exact.length === 1 && exact[0]!.installSource) {
      return `help: "${source}" is in the catalog. Install it with:\n  ${CLI_COMMAND} plugin install ${exact[0]!.installSource}`;
    }
  } catch {
    // Catalog unreachable: fall through to the generic hint.
  }
  return `help: "${source}" looks like a plugin name, not a source. Find its installSource with:\n  ${CLI_COMMAND} plugin search ${source}`;
}

export async function loadAntigravityServe(pluginsDir: string = PLUGINS_DIR): Promise<{
  startServe(options: { port: number; timeout?: number }): Promise<void>;
}> {
  return import(pathToFileURL(path.join(pluginsDir, 'antigravity', 'serve.js')).href);
}

/**
 * Run the local CLI, reporting anything a built-in command throws as the same
 * error envelope adapter commands already emit.
 *
 * Built-in actions used to have no handler at all: `parse()` does not await
 * async actions, so a throw either crashed with a raw Node stack trace or
 * surfaced as an unhandled rejection, and the `exitCode` the error carried was
 * lost. `parseAsync` lets the rejection reach this catch.
 */
export function isExternalRootCommand(program: Command, name: string | undefined): boolean {
  const command = program.commands.find(candidate => candidate.name() === name);
  return command !== undefined && externalRootCommands.has(command);
}

export async function runCli(BUILTIN_CLIS: string, USER_CLIS: string, program = createProgram(BUILTIN_CLIS, USER_CLIS)): Promise<void> {
  applyUnknownOptionContract(program);
  try {
    await program.parseAsync();
  } catch (err) {
    handleProgramParseError(err);
  }
}

export { handleProgramParseError, reportCliError } from './cli-error-report.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

export interface BrowserVerifyInvocation {
  binary: string;
  args: string[];
  cwd: string;
  shell?: boolean;
}

export { findPackageRoot };

export function resolveBrowserVerifyInvocation(opts: {
  projectRoot?: string;
  platform?: NodeJS.Platform;
  fileExists?: (path: string) => boolean;
  readFile?: (path: string) => string;
} = {}): BrowserVerifyInvocation {
  const platform = opts.platform ?? process.platform;
  const fileExists = opts.fileExists ?? fs.existsSync;
  const readFile = opts.readFile ?? ((filePath: string) => fs.readFileSync(filePath, 'utf-8'));
  const projectRoot = opts.projectRoot ?? findPackageRoot(CLI_FILE, fileExists);

  for (const builtEntry of getBuiltEntryCandidates(projectRoot, readFile)) {
    if (fileExists(builtEntry)) {
      return {
        binary: process.execPath,
        args: [builtEntry],
        cwd: projectRoot,
      };
    }
  }

  const sourceEntry = path.join(projectRoot, 'src', 'main.ts');
  if (!fileExists(sourceEntry)) {
    throw new Error(`Could not find webcmd entrypoint under ${projectRoot}. Expected built entry from package.json or src/main.ts.`);
  }

  const localTsxBin = path.join(projectRoot, 'node_modules', '.bin', platform === 'win32' ? 'tsx.cmd' : 'tsx');
  if (fileExists(localTsxBin)) {
    return {
      binary: localTsxBin,
      args: [sourceEntry],
      cwd: projectRoot,
      ...(platform === 'win32' ? { shell: true } : {}),
    };
  }

  return {
    binary: platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['tsx', sourceEntry],
    cwd: projectRoot,
    ...(platform === 'win32' ? { shell: true } : {}),
  };
}
