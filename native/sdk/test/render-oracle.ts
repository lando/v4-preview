// Feed the actual TypeScript engine and the installed command identical inputs.
import { Effect } from "effect";
import { templateEngines } from "../../../plugins/template-mustache/src/index.ts";

const engine = templateEngines.get("mustache");
if (!engine) throw new Error("No Mustache engine registered");
const source = "service {{label}} {{#parts}}{{.}}{{/parts}}{{missing}}";
const context = {
  bootstrapLevel: "minimal",
  scope: "recipe",
  env: { label: "wrong scope" },
  vars: { label: "receipt", parts: ["A", "&", "B"] },
} as const;
const compiled = await Effect.runPromise(engine.compile({ id: "subject.mustache", source }));
const result = await Effect.runPromise(engine.render(compiled, context));
await Bun.write(Bun.stdout, JSON.stringify({ source, context, result }));
