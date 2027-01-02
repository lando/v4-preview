import {
  PHP_STOCK_DEBIAN_SUITE,
  type PhpDebianSuite,
  type SupportedPhpVersion,
  phpImageFor,
} from "../plugins/service-lando/src/services/default-images.ts";
import { phpXdebugBuildStep } from "../plugins/service-lando/src/services/php-xdebug.ts";
import pins from "../plugins/service-lando/src/services/php-xdebug-pins.json" with { type: "json" };
import { type PhpBuildCheck, parseSupportedPhpVersion, runPhpBuildChecks } from "./php-build-check.ts";

export const xdebugBuildCheck = (php: SupportedPhpVersion, suite: PhpDebianSuite): PhpBuildCheck => {
  const { version } = pins.releases[php];
  return {
    subject: `Xdebug ${version}`,
    image: phpImageFor(php, "cli", suite),
    step: phpXdebugBuildStep(php, { mode: "debug" }),
    verify: `$loaded = phpversion("xdebug"); if ($loaded !== "${version}") { echo "Xdebug is ", var_export($loaded, true), "\\n"; exit(1); }`,
  };
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) throw new TypeError("Usage: bun run scripts/check-xdebug-build.ts <php-version>...");
  await runPhpBuildChecks(
    args.map(parseSupportedPhpVersion).map((php) => xdebugBuildCheck(php, PHP_STOCK_DEBIAN_SUITE[php])),
  );
}
