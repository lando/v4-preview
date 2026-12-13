#!/usr/bin/env bun
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { writeSdkDeclarationReceipt } from "../core/src/plugins/authoring-kit/sdk-package.ts";

const root = resolve(import.meta.dirname, "..");
const sdkDirectory = resolve(root, "sdk");

// Declaration output is an authoring-kit input. Removed source files must not leave
// obsolete declarations in that kit, even on an incrementally built checkout.
await rm(resolve(sdkDirectory, "dist"), { recursive: true, force: true });
await rm(resolve(sdkDirectory, ".tsbuildinfo"), { force: true });
const compiler = Bun.spawn({
  cmd: [process.execPath, "run", "--filter=@lando/sdk", "build"],
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
});
const exitCode = await compiler.exited;
if (exitCode !== 0) throw new Error(`SDK declaration build failed with exit code ${exitCode}.`);
await writeSdkDeclarationReceipt(sdkDirectory);
