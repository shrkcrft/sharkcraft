import type { IDiscoveredPack } from '@shrkcrft/packs';
import type { IUntrustedTestCommandsRejection } from './i-untrusted-test-commands-rejection.ts';

/** The reason every plane gives for refusing `testCommands`. */
export const TEST_COMMANDS_LOCAL_ONLY_REASON =
  'testCommands is local configuration only: a pack cannot contribute test commands (it would choose what the repository runs)';

/** The one diagnostic line for a refused pack `testCommands` (the plane notes and `tests impact` print it). */
export function formatUntrustedTestCommandsDiagnostic(u: IUntrustedTestCommandsRejection): string {
  return `pack ${u.packageName}: ${u.where} ignored — ${u.reason}`;
}

const TEST_COMMANDS_KEY = /^test[-_]?commands?(-?files?)?$/i;

/**
 * Every `testCommands` a pack manifest offers: a manifest key or a
 * `contributions` slot named `testCommands`, `testCommand`, `testCommandFiles`
 * (any case), in VALID packs only (a pack whose manifest failed to load or
 * validate is not scanned, and is reported elsewhere). No slot reads any of them, so they never reach the config; this
 * makes the refusal visible instead of silent.
 */
export function collectUntrustedTestCommands(
  packs: readonly IDiscoveredPack[],
): readonly IUntrustedTestCommandsRejection[] {
  const out: IUntrustedTestCommandsRejection[] = [];
  for (const pack of packs) {
    const manifest = pack.manifest as unknown as Record<string, unknown> | undefined;
    if (!manifest) continue;
    for (const key of Object.keys(manifest)) {
      if (TEST_COMMANDS_KEY.test(key)) {
        out.push({ packageName: pack.packageName, where: `manifest.${key}`, reason: TEST_COMMANDS_LOCAL_ONLY_REASON });
      }
    }
    const contributions = manifest['contributions'];
    if (contributions && typeof contributions === 'object') {
      for (const key of Object.keys(contributions)) {
        if (TEST_COMMANDS_KEY.test(key)) {
          out.push({ packageName: pack.packageName, where: `contributions.${key}`, reason: TEST_COMMANDS_LOCAL_ONLY_REASON });
        }
      }
    }
  }
  return out;
}
