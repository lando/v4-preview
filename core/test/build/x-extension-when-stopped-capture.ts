import { resolve } from "node:path";
import { type JsonValue, isJsonObject } from "../../../scripts/schema-compatibility/model.ts";
import { normalizeJsonSchema } from "../../../scripts/schema-compatibility/normalize.ts";
import { schemaAt } from "./x-extension-closed-record.ts";
import { configOutputLandofile } from "./x-extension-config-output.ts";
import { schemaDigest } from "./x-extension-schema-parity-edit.ts";
import { wireObject } from "./x-extension-wire-proof.ts";

const root = process.argv[2];
if (root === undefined) throw new Error("Pass the generated candidate checkout root");

const load = async (file: string) =>
  normalizeJsonSchema(wireObject(await Bun.file(resolve(root, "dist", file)).json()));

const encode = await load("schemas/config-translate-encode-input.json");
const targets = {
  bare: configOutputLandofile(await load("command-schemas/app-config.json")),
  authoring: schemaAt(encode, "$.context.tooling"),
  wire: await load("schemas/config-translate-input.json"),
};

const isTooling = (value: Record<string, JsonValue>) =>
  value.type === "object" &&
  value.additionalProperties === false &&
  isJsonObject(value.properties) &&
  "cmd" in value.properties &&
  "service" in value.properties &&
  "dir" in value.properties &&
  "whenStopped" in value.properties;

const strip = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) return value.map(strip);
  if (!isJsonObject(value)) return value;
  const next = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, strip(child)]));
  if (isTooling(value)) {
    const { whenStopped: _, ...properties } = wireObject(next.properties);
    return { ...next, properties };
  }
  return next;
};

const deltas = [];
for (const [mode, target] of Object.entries(targets)) {
  const records = new Map<string, ReturnType<typeof wireObject>>();
  const visit = (value: JsonValue): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    } else if (isJsonObject(value)) {
      for (const child of Object.values(value)) visit(child);
      if (isTooling(value)) records.set(schemaDigest(value), value);
    }
  };
  visit(target);
  for (const after of records.values()) {
    const witness = normalizeJsonSchema(wireObject(strip(after)));
    const fields = wireObject(after.properties);
    deltas.push({
      mode,
      kind: "cmds" in fields ? "task" : "step",
      whenStopped: wireObject(fields.whenStopped),
      witnessSha256: schemaDigest(witness),
      afterSha256: schemaDigest(after),
      witnessGzipBase64: Buffer.from(Bun.gzipSync(JSON.stringify(witness))).toString("base64"),
    });
  }
}

await Bun.write(
  resolve(import.meta.dirname, "fixtures/x-extension-when-stopped.delta.json"),
  `${JSON.stringify(
    {
      provenance: {
        note: "Normalized projections from current generated app-config, config-translate-encode-input, and config-translate-input artifacts; each historical witness removes only whenStopped recursively.",
      },
      deltas,
    },
    null,
    2,
  )}\n`,
);
