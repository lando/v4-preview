import { expect } from "bun:test";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

interface HostShellTerminal {
  readonly send: (text: string) => void;
  readonly waitFor: (marker: string) => Promise<Buffer>;
}

const lando = resolve(import.meta.dirname, "../../../core/bin/lando.ts");
const prompt = "lando> ";
const fakeToken = "testonly-prefix-and-suffix";

const withHostShell = async (
  cwd: string,
  exercise: (terminal: HostShellTerminal) => Promise<void>,
  extraEnv: Readonly<Record<string, string>> = {},
) => {
  await Bun.write(join(cwd, ".lando.yml"), "name: shell-guide\nservices:\n  web:\n    type: node:22\n");
  let output = Buffer.alloc(0);
  let offset = 0;
  let changed = Promise.withResolvers<void>();
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", lando, "shell", "--no-history"],
    cwd,
    env: {
      PATH: process.env.PATH,
      TERM: "xterm",
      LANDO_USER_CONF_ROOT: join(cwd, "config"),
      LANDO_USER_DATA_ROOT: join(cwd, "data"),
      LANDO_USER_CACHE_ROOT: join(cwd, "cache"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(cwd, "plugins"),
      ...extraEnv,
    },
    terminal: {
      cols: 160,
      rows: 30,
      data: (_terminal, chunk) => {
        output = Buffer.concat([output, chunk]);
        changed.resolve();
        changed = Promise.withResolvers<void>();
      },
    },
  });
  const terminal = child.terminal;
  const exited = child.exited.then((code) => ({ code }));
  const timedOut = Promise.withResolvers<"timeout">();
  const deadline = setTimeout(() => timedOut.resolve("timeout"), 20_000);
  try {
    if (terminal === undefined) throw new Error("Lando shell did not start with a PTY.");
    const waitFor = async (marker: string) => {
      while (true) {
        const match = output.indexOf(marker, offset);
        if (match !== -1) {
          const previous = offset;
          offset = match + Buffer.byteLength(marker);
          return output.subarray(previous, offset);
        }
        const stop = await Promise.race([changed.promise, exited, timedOut.promise]);
        if (stop !== undefined) {
          const reason = stop === "timeout" ? "timed out" : `exited with ${stop.code}`;
          throw new Error(`Lando shell ${reason} waiting for ${JSON.stringify(marker)}.`);
        }
      }
    };
    await waitFor(prompt);
    await exercise({ send: (text) => terminal.write(text), waitFor });
    terminal.write("exit 0\r");
    expect(await Promise.race([exited, timedOut.promise])).toEqual({ code: 0 });
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      await child.exited;
    } finally {
      clearTimeout(force);
      terminal?.close();
    }
  }
};

export const cases: readonly GuideCase[] = [
  {
    id: "host-shell-masks-split-values",
    reason: "Mask a registered value across writes to stdout and across stdout and stderr.",
    tags: ["shell"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(() =>
        withHostShell(
          testDir,
          async ({ send, waitFor }) => {
            const lines: string[] = [];
            for (const { gate, redirect } of [
              { gate: "same-stream", redirect: "" },
              { gate: "cross-stream", redirect: " >&2" },
            ]) {
              send(
                `/bin/sh -c 'printf "split: %.9s" "$MY_API_TOKEN"; while [ ! -f ${gate} ]; do sleep 0.01; done; ` +
                  'printf "%s\\n" "${MY_API_TOKEN#?????????}"' +
                  `${redirect}'\r`,
              );
              // The marker precedes the first secret fragment in the same write. Only release
              // the second write after Lando has started forwarding that first chunk.
              await waitFor("\nsplit: ");
              await Bun.write(join(testDir, gate), "");
              const output = (await waitFor(prompt)).toString();
              lines.push(output.slice(0, output.indexOf("\n") + 1));
            }
            expect(lines).toEqual(["[redacted]\r\n", "[redacted]\r\n"]);
          },
          { MY_API_TOKEN: fakeToken },
        ),
      ),
  },
  {
    id: "host-shell-preserves-credential-shaped-text",
    reason: "Leave credential-shaped output alone when its value is not registered.",
    tags: ["shell"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(() =>
        withHostShell(testDir, async ({ send, waitFor }) => {
          send(`/bin/sh -c 'printf "PASSWORD=%s\\n" example-unregistered-value'\r`);
          expect((await waitFor(prompt)).toString()).toContain("\nPASSWORD=example-unregistered-value\r\n");
        }),
      ),
  },
  {
    id: "host-shell-displays-partial-line",
    reason: "Show a prompt without a newline while the command is still running, then interrupt it.",
    tags: ["shell"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(() =>
        withHostShell(testDir, async ({ send, waitFor }) => {
          send(`/bin/sh -c 'printf "Enter: "; exec sleep 30'\r`);
          await waitFor("\nEnter: ");
          send("\x03");
          await waitFor(prompt);
        }),
      ),
  },
  {
    id: "host-shell-preserves-output-bytes",
    reason: "Preserve invalid UTF-8 and ANSI escape bytes on the terminal.",
    tags: ["shell"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(() =>
        withHostShell(testDir, async ({ send, waitFor }) => {
          send(`/bin/sh -c 'printf "\\377\\376A\\033[31mR\\033[0m\\n"'\r`);
          // The PTY translates the output newline to CRLF.
          const bytes = Buffer.from([
            0xff, 0xfe, 0x41, 0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x52, 0x1b, 0x5b, 0x30, 0x6d, 0x0d, 0x0a,
          ]);
          expect((await waitFor(prompt)).includes(bytes)).toBe(true);
        }),
      ),
  },
];
