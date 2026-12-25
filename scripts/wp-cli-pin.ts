import { Schema } from "effect";

export const WP_CLI_PIN_PATH = "plugins/service-lando/src/services/php-wp-cli.ts";
export const wpCliPharUrl = (version: string): string =>
  `https://github.com/wp-cli/wp-cli/releases/download/v${version}/wp-cli-${version}.phar`;

const versionPattern = /^\d+\.\d+\.\d+$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
export const isStableWpCliVersion = (version: string): boolean => versionPattern.test(version);

export class WpCliUpdateError extends Error {
  override readonly name = "WpCliUpdateError";
}

const WpCliPin = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(versionPattern)),
  sha256: Schema.String.check(Schema.isPattern(sha256Pattern)),
  url: Schema.String,
});
export type WpCliPin = typeof WpCliPin.Type;

const pinBlockPattern =
  /export const PHP_WP_CLI = \{\n {2}version: "([^"]+)",\n {2}sha256: "([^"]+)",\n {2}url: "([^"]+)",\n\} as const;/u;

export const parseWpCliPin = (source: string): WpCliPin => {
  const match = pinBlockPattern.exec(source);
  if (match === null) throw new WpCliUpdateError("php-wp-cli.ts has no recognizable PHP_WP_CLI pin block.");
  const pin = Schema.decodeUnknownSync(WpCliPin)({
    version: match[1],
    sha256: match[2],
    url: match[3],
  });
  if (pin.url !== wpCliPharUrl(pin.version)) {
    throw new WpCliUpdateError(`WP-CLI pin URL ${pin.url} is not the official PHAR URL for ${pin.version}.`);
  }
  return pin;
};

export const readWpCliPin = async (path: string): Promise<WpCliPin> =>
  parseWpCliPin(await Bun.file(path).text());

/** Rewrites only the pin block, leaving the rest of the reviewed source untouched. */
export const renderWpCliPin = (source: string, pin: WpCliPin): string => {
  parseWpCliPin(source);
  if (
    pin.url !== wpCliPharUrl(pin.version) ||
    !isStableWpCliVersion(pin.version) ||
    !sha256Pattern.test(pin.sha256)
  ) {
    throw new WpCliUpdateError(`Refusing to write an inconsistent WP-CLI pin for ${pin.version}.`);
  }
  return source.replace(
    pinBlockPattern,
    [
      "export const PHP_WP_CLI = {",
      `  version: "${pin.version}",`,
      `  sha256: "${pin.sha256}",`,
      `  url: "${pin.url}",`,
      "} as const;",
    ].join("\n"),
  );
};

const parsePhpVersion = (version: string): readonly [number, number, number] | undefined => {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(version);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
};

const comparePhp = (a: readonly number[], b: readonly number[]): number => {
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
};

/**
 * Evaluates the Composer `require.php` subset WP-CLI publishes (`>=`, `>`, `<=`, `<`,
 * `^`, `~`, exact, `x.*` wildcards, space/comma conjunctions, `||` alternatives).
 * Anything outside that subset fails closed instead of guessing compatibility.
 */
export const phpSatisfiesRange = (phpLine: string, range: string): boolean => {
  const php = parsePhpVersion(`${phpLine}.0`);
  if (php === undefined) throw new WpCliUpdateError(`Unrecognized supported PHP line: ${phpLine}`);
  const alternatives = range.split("||").map((part) => part.trim());
  if (alternatives.some((part) => part === "")) {
    throw new WpCliUpdateError(`Unrecognized WP-CLI PHP requirement: ${range}`);
  }
  return alternatives.some((alternative) =>
    alternative
      .split(/[\s,]+/u)
      .filter((token) => token !== "")
      .every((token) => {
        if (token === "*") return true;
        const match = /^(>=|<=|>|<|\^|~|=)?(.+)$/u.exec(token);
        const operator = match?.[1] ?? "";
        const operand = match?.[2] ?? "";
        const wildcard = /^(\d+)(?:\.(\d+))?\.\*$/u.exec(operand);
        if (wildcard !== null && operator === "") {
          const floor: readonly [number, number, number] = [Number(wildcard[1]), Number(wildcard[2] ?? 0), 0];
          const ceiling: readonly [number, number, number] =
            wildcard[2] === undefined ? [floor[0] + 1, 0, 0] : [floor[0], floor[1] + 1, 0];
          return comparePhp(php, floor) >= 0 && comparePhp(php, ceiling) < 0;
        }
        const bound = parsePhpVersion(operand);
        if (bound === undefined) {
          throw new WpCliUpdateError(`Unrecognized WP-CLI PHP requirement: ${range}`);
        }
        const order = comparePhp(php, bound);
        switch (operator) {
          case ">=":
            return order >= 0;
          case ">":
            return order > 0;
          case "<=":
            return order <= 0;
          case "<":
            return order < 0;
          case "^": {
            // Composer caret: below the next release that changes the leftmost non-zero part.
            const ceiling: readonly [number, number, number] =
              bound[0] > 0
                ? [bound[0] + 1, 0, 0]
                : bound[1] > 0
                  ? [0, bound[1] + 1, 0]
                  : [0, 0, bound[2] + 1];
            return order >= 0 && comparePhp(php, ceiling) < 0;
          }
          case "~": {
            const specified = operand.split(".").length;
            const ceiling: readonly [number, number, number] =
              specified >= 3 ? [bound[0], bound[1] + 1, 0] : [bound[0] + 1, 0, 0];
            return order >= 0 && comparePhp(php, ceiling) < 0;
          }
          default:
            return order === 0;
        }
      }),
  );
};

export const reportWpCliUpdate = (baseline: WpCliPin, candidate: WpCliPin): string => {
  const lines = ["# WP-CLI pin update", ""];
  if (Bun.deepEquals(baseline, candidate)) {
    lines.push(`WP-CLI ${candidate.version} is unchanged; the pinned PHAR was re-verified.`);
  } else {
    const major = (version: string) => version.split(".")[0];
    lines.push(
      `- WP-CLI: ${baseline.version} -> ${candidate.version}${major(baseline.version) === major(candidate.version) ? "" : " (major version change; review upstream breaking changes)"}`,
      `- PHAR: ${candidate.url}`,
      `- SHA-256: \`${candidate.sha256}\` (matches the upstream published \`wp-cli-${candidate.version}.phar.sha256\`)`,
      "- Verified the PHAR identity and that upstream `composer.json` (`wp-cli/wp-cli`) admits every supported PHP version before proposing this pin.",
      `- Release notes: https://github.com/wp-cli/wp-cli/releases/tag/v${candidate.version}`,
    );
  }
  lines.push("");
  return lines.join("\n");
};
