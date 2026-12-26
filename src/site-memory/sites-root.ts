import { resolve } from 'node:path';

/** `WEBCMD_SITES_DIR` replaces `~/.webcmd/sites`; undefined when unset or blank. */
export function configuredSitesRoot(): string | undefined {
  const configured = process.env.WEBCMD_SITES_DIR?.trim();
  return configured ? resolve(configured) : undefined;
}
