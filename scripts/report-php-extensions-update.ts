#!/usr/bin/env bun
import {
  type PhpExtensionPinChange,
  changedPhpExtensionPins,
  readPhpExtensionPins,
} from "./php-extension-pins.ts";

export const renderPhpExtensionsReport = (changes: ReadonlyArray<PhpExtensionPinChange>): string => {
  const lines = ["# PHP extension pin update", ""];
  if (changes.length === 0) lines.push("No PHP extension pins changed.");
  const byRelease = Map.groupBy(changes, ({ name, after }) => `${name} ${after.version}`);
  for (const [release, moved] of byRelease) {
    const [change] = moved;
    if (change === undefined) continue;
    lines.push(
      `- \`${release}\``,
      ...moved.map(({ php, before }) => `  - PHP ${php}: was ${before?.version ?? "not available"}`),
      `  - Changes: https://pecl.php.net/package/${change.name}/${change.after.version}`,
      `  - Tarball: ${change.after.url}`,
      `  - SHA-256: \`${change.after.sha256}\``,
    );
  }
  if (changes.length > 0) {
    lines.push("", "Every line above built and loaded on `php:<version>-cli-bookworm`, on amd64 and arm64.");
  }
  return `${lines.join("\n")}\n`;
};

if (import.meta.main) {
  const [baselinePath, candidatePath, mode, ...extra] = process.argv.slice(2);
  if (
    !baselinePath ||
    !candidatePath ||
    (mode !== undefined && mode !== "--build-targets") ||
    extra.length > 0
  ) {
    throw new TypeError(
      "Usage: bun run scripts/report-php-extensions-update.ts <baseline-pins> <candidate-pins> [--build-targets]",
    );
  }
  const changes = changedPhpExtensionPins(
    await readPhpExtensionPins(baselinePath),
    await readPhpExtensionPins(candidatePath),
  );
  process.stdout.write(
    mode === "--build-targets"
      ? changes.map(({ php, name }) => `${php}:${name}\n`).join("")
      : renderPhpExtensionsReport(changes),
  );
}
