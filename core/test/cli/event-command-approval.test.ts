import { describe, expect, test } from "bun:test";
import { EVENT_COMMAND_APPROVAL } from "@lando/landofile/event-commands";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";

// The event executor refuses unavailable and embedding-exempt commands before they run.
const runnable = [
  ...builtInCommandEntries
    .filter(({ meta }) => meta.unavailable === undefined && meta.embeddingExempt === undefined)
    .map(({ meta }) => meta),
  ...BUNDLED_COMMAND_DESCRIPTORS,
];

describe("event command approval", () => {
  test("every command an event step can run says when it needs host approval", () => {
    expect(
      runnable.map(({ id }) => id).filter((id) => !Object.hasOwn(EVENT_COMMAND_APPROVAL, id)),
      "Add each command to EVENT_COMMAND_APPROVAL; its comment says which ones need approval",
    ).toEqual([]);
  });

  test("the list names only runnable commands and inputs they accept", () => {
    const commands = new Map(runnable.map((command) => [command.id, command]));
    for (const [id, approval] of Object.entries(EVENT_COMMAND_APPROVAL)) {
      const command = commands.get(id);
      expect(command, id).toBeDefined();
      if (typeof approval === "string") continue;
      const flags = "except" in approval ? [] : (approval.flags ?? []);
      const arg = "except" in approval ? "subcommand" : approval.outside;
      expect(Object.keys(command?.flags ?? {}), id).toEqual(expect.arrayContaining([...flags]));
      if (arg !== undefined) expect(Object.keys(command?.args ?? {}), id).toContain(arg);
    }
  });
});
