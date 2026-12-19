#!/usr/bin/env bun
import { check, prepare } from "./ci-maintenance-pr-bump.ts";
import { publish } from "./ci-maintenance-pr-publish.ts";

const main = async (): Promise<void> => {
  const mode = process.argv[2];
  if (mode === "prepare") {
    await prepare();
  } else if (mode === "check") {
    await check();
  } else if (mode === "publish") {
    await publish();
  } else {
    throw new Error(
      `Usage: bun run scripts/ci-maintenance-pr.ts <prepare|check|publish> (got: ${mode ?? "<none>"})`,
    );
  }
};

if (import.meta.main) await main();
