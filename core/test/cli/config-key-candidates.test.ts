import { expect, test } from "bun:test";
import { describeConfigKey } from "@lando/engine/config-write/key-schema";
import { Effect } from "effect";
import { configKeyCandidates } from "../../src/cli/config-key-candidates.ts";

const contexts = [
  ["installation", ""],
  ["installation", "services.web."],
  ["app", ""],
  ["app", "services.web."],
  ["global", ""],
  ["global", "services.web."],
] as const;

test.each(contexts)("matches the %s describe keys at prefix %j", (document, prefix) => {
  const values = configKeyCandidates(document, prefix, ["web"]).map(({ value }) => value);
  if (document === "installation" && prefix !== "") {
    expect(values).toEqual([]);
    return;
  }
  const parent = prefix.slice(0, -1);
  const described = Effect.runSync(describeConfigKey(document, parent));
  // The trailing dot is a shell continuation marker, not part of the submitted selector.
  const selectors = values.map((value) => value.replace(/\.$/u, ""));
  expect(selectors).not.toEqual([]);
  expect(selectors.toSorted()).toEqual((described.keys ?? []).map(({ key }) => key).toSorted());
  for (const selector of selectors)
    expect(Effect.runSync(describeConfigKey(document, selector)).key).toBe(selector);
});

const examples = [
  ["na", [], ["name"]],
  ["services.", ["web", "worker", "mail.local", "web", "bad name"], ["services.web.", "services.worker."]],
  ['services["mail.', ["mail.local"], ['services["mail.local"].']],
  [
    'services["mail.local"].po',
    ["mail.local"],
    ['services["mail.local"].port', 'services["mail.local"].ports'],
  ],
  ["services.web.build.artifact.ru", ["web"], ["services.web.build.artifact.run"]],
  ["services.web.ports[2].pro", ["web"], ["services.web.ports[2].protocol"]],
  ["variants[0].config.pri", [], ["variants[0].config.primary"]],
  ["tooling.", ["web"], []],
  ["proxy.", ["web"], []],
  ["services.web.notAField", ["web"], []],
  ["services..we", ["web"], []],
] as const;

test.each(examples)("offers only the next app key segment at %j", (prefix, services, expected) => {
  const values = configKeyCandidates("app", prefix, services).map(({ value }) => value);
  expect(values.toSorted()).toEqual(expected.toSorted());
  for (const value of values) {
    expect(value.startsWith(prefix)).toBe(true);
    const key = value.replace(/\.$/u, "");
    expect(() => Effect.runSync(describeConfigKey("app", key))).not.toThrow();
  }
});

test("describes fields of an explicitly typed global service with no service inventory", () => {
  expect(configKeyCandidates("global", 'services["mail.local"].por', []).map(({ value }) => value)).toEqual([
    'services["mail.local"].port',
    'services["mail.local"].ports',
  ]);
});
