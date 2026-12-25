import { describe, expect, test } from "bun:test";
import {
  type EventCommandInputDefinition,
  type EventCommandInputSpec,
  eventCommandInputErrors,
} from "@lando/engine/commands/event-command-input";
import { Effect, Result } from "effect";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { validateEventCommandInput } from "../../src/cli/event-command-input.ts";
import { loadPluginSpec } from "../../src/cli/event-command-target.ts";
import { recordedCommandInputs } from "../../src/cli/recorded-command-inputs.ts";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";

type Values = Readonly<Record<string, unknown>>;
type Input = { readonly flags: Values; readonly args: Values; readonly raw: readonly string[] };

const bundled = BUNDLED_PLUGIN_MODULES.flatMap((plugin) =>
  (plugin.manifest.contributes?.commands ?? []).map((descriptor) => ({
    id: descriptor.id,
    pluginName: plugin.name as string,
    load: async (): Promise<EventCommandInputSpec> => {
      const load = plugin.commands?.get(descriptor.id);
      if (load === undefined) throw new Error(`${descriptor.id} has no loader`);
      return Effect.runPromise(loadPluginSpec(descriptor.id, plugin.name, load, descriptor));
    },
  })),
);
const commands = [
  ...builtInCommandEntries.map(({ id, load }) => ({ id, pluginName: undefined, load })),
  ...bundled,
];

const recorded = async (id: string, pluginName: string | undefined) => {
  const specs = await recordedCommandInputs({
    ids: [id],
    plugins: new Map(pluginName === undefined ? [] : [[id, { pluginName, bundled: true }]]),
    cacheRoot: undefined,
  });
  const spec = specs.get(id);
  if (spec === undefined) throw new Error(`${id} has no recorded inputs`);
  return spec;
};

const good = ({ type, valueType, multiple, options, parse }: EventCommandInputDefinition): unknown => {
  const value =
    type === "boolean"
      ? true
      : type === "number" || valueType === "integer"
        ? 3
        : (options?.[0] ?? (parse === undefined ? "text" : "3"));
  return multiple === true ? [value] : value;
};
/** A value no declaration takes, whatever its type. */
const BAD = { not: "a value" };

const without = (values: Values, name: string): Values =>
  Object.fromEntries(Object.entries(values).filter(([key]) => key !== name));

/** Every way to get one field wrong, starting from input that sets every declared field. */
const casesFor = (spec: EventCommandInputSpec): ReadonlyArray<readonly [string, Input]> => {
  const values = (definitions: EventCommandInputSpec["flags"] = {}, only = false) =>
    Object.fromEntries(
      Object.entries(definitions)
        .filter(([, definition]) => !only || definition.required === true)
        .map(([name, definition]) => [name, good(definition)]),
    );
  const full: Input = { flags: values(spec.flags), args: values(spec.args), raw: [] };
  const least: Input = { flags: values(spec.flags, true), args: values(spec.args, true), raw: [] };
  return [
    ["every field", full],
    ["required fields only", least],
    ["nothing", { flags: {}, args: {}, raw: [] }],
    ["raw arguments", { ...least, raw: ["extra"] }],
    ...(["flags", "args"] as const).flatMap((part) => [
      [`unknown ${part}`, { ...least, [part]: { ...least[part], "no-such-input": "x" } }] as const,
      ...Object.entries(spec[part] ?? {}).flatMap(([name, definition]) => {
        const set = (value: unknown): Input => ({ ...full, [part]: { ...full[part], [name]: value } });
        return [
          [`${part}.${name} missing`, { ...full, [part]: without(full[part], name) }],
          [`${part}.${name} of the wrong type`, set(definition.multiple === true ? [BAD] : BAD)],
          [
            `${part}.${name} as ${definition.multiple === true ? "one value" : "a list"}`,
            set(definition.multiple === true ? "x" : ["x"]),
          ],
          [
            `${part}.${name} outside its options`,
            set(definition.multiple === true ? ["no-such"] : "no-such"),
          ],
        ] as const;
      }),
    ]),
  ];
};

const facts = (error: {
  reason: string;
  kind: string;
  field: string;
  message: string;
  remediation: string;
}) => ({
  reason: error.reason,
  kind: error.kind,
  field: error.field,
  message: error.message,
  remediation: error.remediation,
});

describe("lint's recorded inputs give the answer a run gives", () => {
  test("covers the built-in and bundled commands", () => {
    expect(builtInCommandEntries.length).toBeGreaterThan(50);
    expect(bundled.map(({ id }) => id)).toContain("db:import");
  });

  test.each(commands.map((command) => [command.id, command] as const))("%s", async (_id, command) => {
    const [spec, record] = await Promise.all([command.load(), recorded(command.id, command.pluginName)]);
    for (const [label, input] of casesFor(spec)) {
      const [finding] = eventCommandInputErrors(record, input);
      const outcome = await Effect.runPromise(Effect.result(validateEventCommandInput(spec, input)));
      const refusal = Result.isFailure(outcome) ? outcome.failure : undefined;
      // Only the command's own parser knows this, so lint leaves it alone.
      const parsed =
        refusal !== undefined &&
        (refusal.reason === "parse" ||
          (refusal.kind === "flag" &&
            spec.flags?.[refusal.field]?.parse !== undefined &&
            finding === undefined));
      if (label === "every field") expect(refusal).toBeUndefined();
      if (label.startsWith("unknown")) expect(refusal?.reason).toBe("unknown");
      if (label.endsWith("of the wrong type")) expect(refusal?.reason).toBe("type");
      expect({ label, finding: finding === undefined ? undefined : facts(finding) }).toEqual({
        label,
        finding: refusal === undefined || parsed ? undefined : facts(refusal),
      });
    }
  });
});
