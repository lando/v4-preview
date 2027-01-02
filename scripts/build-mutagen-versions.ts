#!/usr/bin/env bun
/** Regenerate the runtime ToolManifest offline from the reviewed Mutagen pin. */
import { manifestPath, parsePin, pinPath, renderManifest } from "./mutagen-pin.ts";

const pin = parsePin(await Bun.file(pinPath).json());
await Bun.write(manifestPath, renderManifest(pin));
console.log(`[build-mutagen-versions] wrote ${manifestPath} (${pin.version})`);
