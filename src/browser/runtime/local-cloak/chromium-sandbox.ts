/**
 * Playwright launch options that keep the Chromium sandbox enabled.
 *
 * `--no-sandbox` arrives twice: from Playwright's defaults, which
 * `chromiumSandbox` turns off, and from Cloak's stealth args, which it does not.
 * `ignoreDefaultArgs` filters both. It replaces the list Cloak passes, so the
 * flags Cloak already suppresses are repeated here.
 */
export const SANDBOXED_LAUNCH_OPTIONS = {
  chromiumSandbox: true,
  ignoreDefaultArgs: ['--enable-automation', '--enable-unsafe-swiftshader', '--no-sandbox'],
};
