#!/usr/bin/env bun
import { readToolboxImagePin, reportToolboxImageUpdate } from "./toolbox-image.ts";

if (import.meta.main) {
  const [baselinePath, candidatePath, ...extra] = process.argv.slice(2);
  if (!baselinePath || !candidatePath || extra.length > 0) {
    throw new TypeError(
      "Usage: bun run scripts/report-toolbox-image.ts <baseline-pin-source> <candidate-pin-source>",
    );
  }
  process.stdout.write(
    reportToolboxImageUpdate(
      await readToolboxImagePin(baselinePath),
      await readToolboxImagePin(candidatePath),
    ),
  );
}
