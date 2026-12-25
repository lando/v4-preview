#!/usr/bin/env bun
import { readWpCliPin, reportWpCliUpdate } from "./wp-cli-pin.ts";

if (import.meta.main) {
  const [baselinePath, candidatePath, ...extra] = process.argv.slice(2);
  if (!baselinePath || !candidatePath || extra.length > 0) {
    throw new TypeError(
      "Usage: bun run scripts/report-wp-cli-update.ts <baseline-pin-source> <candidate-pin-source>",
    );
  }
  process.stdout.write(
    reportWpCliUpdate(await readWpCliPin(baselinePath), await readWpCliPin(candidatePath)),
  );
}
