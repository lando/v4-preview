#!/usr/bin/env bun
import { check, prepare } from "./ci-maintenance-pr-bump.ts";
import { apply, publish } from "./ci-maintenance-pr-publish.ts";

const main = async (): Promise<void> => {
  const mode = process.argv[2];
  if (mode === "prepare") {
    await prepare();
  } else if (mode === "check") {
    await check();
  } else if (mode === "apply") {
    await apply();
  } else if (mode === "publish") {
    await publish();
  } else {
    throw new Error(
      `Usage: bun run scripts/ci-maintenance-pr.ts <prepare|check|apply|publish> (got: ${mode ?? "<none>"})`,
    );
  }
};

if (import.meta.main) await main();
