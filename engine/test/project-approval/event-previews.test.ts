import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventStep } from "@lando/sdk/schema";
import { makeMachine } from "./machine.ts";

const runCheck = async (steps: readonly EventStep[]) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), "lando-event-preview-")));
  try {
    const app = {
      name: "event-preview",
      services: { web: { type: "compose", image: "alpine" } },
      tooling: {
        check: { service: "web", cmd: "echo check" },
        cleanup: { service: "web", cmd: "echo cleanup", flags: { "dry-run": { boolean: true } } },
      },
      events: {
        "pre-check": steps,
        "pre-cleanup": [{ lando: "app:destroy", flags: { yes: true } }],
        "pre-stop": [{ service: ":host", cmd: "echo stopping" }],
        "post-destroy": [{ service: ":host", cmd: "echo removed" }],
      },
    };
    await Bun.write(join(project, ".lando.yml"), Bun.YAML.stringify(app, null, 2));
    return await makeMachine(project).start(["check"], { events: false });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
};

test.each(["app:destroy", "app:start", "app:restart", "app:rebuild"])(
  "a noninteractive task reaches the %s preview without asking about teardown hooks",
  async (lando) => {
    const { asked, host, containers } = await runCheck([{ lando, flags: { "dry-run": true } }]);
    expect({ asked, host, containers }).toEqual({ asked: [], host: [lando], containers: ["web"] });
  },
);

test.each<[string, readonly EventStep[]]>([
  ["explicit execution", [{ lando: "app:destroy", flags: { "dry-run": false, yes: true } }]],
  [
    "a flag resolved at run time",
    [{ lando: "app:destroy", for: [false], flags: { "dry-run": "{{ item }}", yes: true } }],
  ],
  [
    "a task whose own dry-run flag does not prevent its hook from destroying the app",
    [{ lando: "app:{{ item }}", for: ["destroy", "cleanup"], flags: { "dry-run": true } }],
  ],
])("a noninteractive task still needs teardown approval for %s", async (_name, steps) => {
  const { asked, host } = await runCheck(steps);
  expect({ asked, host }).toEqual({ asked: ["events.post-destroy.0", "events.pre-stop.0"], host: [] });
});

test("a dry-run flag alone does not make an unresolved command a preview", async () => {
  const { asked } = await runCheck([{ lando: "app:{{ event.x }}", flags: { "dry-run": true } }]);
  expect(asked).toEqual(["events.post-destroy.0", "events.pre-check.0", "events.pre-stop.0"]);
});

test("a destroy preview with --root still needs approval for the step itself", async () => {
  const { asked, host } = await runCheck([{ lando: "app:destroy", flags: { "dry-run": true, root: "." } }]);
  expect({ asked, host }).toEqual({ asked: ["events.pre-check.0"], host: [] });
});
