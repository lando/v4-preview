import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { DecideProjectApproval } from "../../src/project-approval/authorize.ts";
import { itemsForDecision } from "../../src/project-approval/masking.ts";
import { itemPath, makeMachine } from "./machine.ts";

let temp: string;
let project: string;
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-ask-once-")));
  project = join(temp, "app");
  await mkdir(join(project, ".lando/scripts"), { recursive: true });
  await mkdir(join(temp, "outside"));
});
afterEach(() => rm(temp, { recursive: true, force: true }));

/** Answers every question the same, and keeps what each one listed. */
const person = (answer = true) => {
  const questions: { readonly paths: readonly string[]; readonly text: string }[] = [];
  const decide: DecideProjectApproval = ({ items }) =>
    Effect.map(itemsForDecision(items), (written) => {
      questions.push({
        paths: written.map(itemPath),
        text: written.flatMap((item) => ("detail" in item ? (item.detail ?? []) : [])).join("\n"),
      });
      return answer;
    });
  return { questions, decide };
};

const app = (web: object, top: object = {}) =>
  Bun.YAML.stringify(
    {
      name: "ask-once",
      services: { web: { type: "compose", image: "alpine", home: false, ...web } },
      ...top,
    },
    null,
    2,
  );
const mount = (rest: object) => app({ mounts: [{ type: "bind", target: "/outside", ...rest }] });
const secret = (file: string) => app({ secrets: ["key"] }, { secrets: { key: { file } } });
const readiness = (...command: string[]) =>
  app({ readiness: { kind: "command", target: "host", command, intervalSeconds: 0 } });
const agent = (socket: string) => app({ type: "lando" }, { sshAgent: { sidecar: false, socket } });
const step = (cmd: string) => app({}, { events: { "pre-stop": [{ cmd, service: ":host" }] } });

test.each<[string, before: string, after: string]>([
  ["a mount", mount({ source: "../outside" }), mount({ source: "../other" })],
  [
    "a mount that becomes writable",
    mount({ source: "../outside", readOnly: true }),
    mount({ source: "../outside" }),
  ],
  [
    "what a mount leaves out",
    mount({ source: "../outside", excludes: ["keys"] }),
    mount({ source: "../outside" }),
  ],
  ["a capability", app({ cap_add: ["NET_ADMIN"] }), app({ cap_add: ["SYS_ADMIN"] })],
  ["a device", app({ devices: ["/dev/null:/dev/one"] }), app({ devices: ["/dev/zero:/dev/one"] })],
  ["a secret file", secret("../outside/key"), secret("../other/key")],
  ["a host readiness command", readiness("test", "one"), readiness("test", "two")],
  ["an agent socket", agent("/run/one.sock"), agent("/run/two.sock")],
  ["a host step", step("echo one"), step("echo two")],
])("changing %s asks again, and an edit beside it does not", async (_what, before, after) => {
  await mkdir(join(temp, "other"));
  for (const folder of ["outside", "other"]) await Bun.write(join(temp, folder, "key"), folder);
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  const start = async (landofile: string) => {
    await Bun.write(join(project, ".lando.yml"), landofile);
    await machine.start();
    return questions.splice(0).map(({ paths }) => paths.length);
  };
  expect(await start(before)).toEqual([1]);
  expect(await start(before)).toEqual([]);
  expect(await start(`# A note.\n${before.replace("alpine", "alpine:3.22")}`)).toEqual([]);
  expect(await start(after)).toEqual([1]);
  // Both are approved now, so going back asks nothing.
  expect(await start(before)).toEqual([]);
});

test("a link behind a device or a mount that leads somewhere else asks again", async () => {
  const link = join(temp, "device");
  await Bun.write(
    join(project, ".lando.yml"),
    app({ devices: [`${link}:/dev/one`], mounts: [`${join(temp, "folder")}:/folder`] }),
  );
  const { questions, decide } = person();
  const machine = makeMachine(project, { decide });
  await mkdir(join(temp, "other"));
  for (const [device, folder, asks] of [
    ["/dev/null", "outside", [["services.web.devices", "services.web.mounts.0"]]],
    ["/dev/null", "other", [["services.web.mounts.0"]]],
    ["/dev/zero", "other", [["services.web.devices"]]],
  ] as const) {
    for (const [at, target] of [
      [link, device],
      [join(temp, "folder"), join(temp, folder)],
    ] as const) {
      await rm(at, { force: true });
      await symlink(target, at);
    }
    await machine.start();
    expect(questions.splice(0).map(({ paths }) => [...paths].sort())).toEqual(
      asks.map((paths) => [...paths]),
    );
  }
});
