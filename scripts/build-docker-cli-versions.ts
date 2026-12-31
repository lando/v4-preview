#!/usr/bin/env bun
import { writeFormattedOutput } from "./_codegen-output.ts";
import { manifestPath, parsePin, pinPath, renderManifest } from "./docker-cli-pin.ts";

await writeFormattedOutput(manifestPath, renderManifest(parsePin(await Bun.file(pinPath).json())));
