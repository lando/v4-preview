import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CommandWarnings,
  EventSubscriptionSeed,
  makeCommandWarnings,
} from "@lando/engine/services/command-warnings";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { renderPlain } from "@lando/renderer/runtime";
import {
  type LandoEvent,
  MessageInfoEvent,
  MessageWarnEvent,
  TaskCompleteEvent,
  TaskDetailEvent,
  TaskFailEvent,
  TaskStartEvent,
  TaskTreeCompleteEvent,
  TaskTreeStartEvent,
} from "@lando/sdk/events";
import { EventService, Renderer } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Schema } from "effect";

import { renderLandoLine } from "../src/format.ts";
import {
  landoRendererContribution,
  makeLandoEventConsumer,
  makeLandoService,
} from "../src/renderer-runtime.ts";
import { TaskTreeViewModel } from "../src/task-tree-tail.ts";

class RecordingLiveRegion {
  readonly footers: string[][] = [];
  readonly scrollback: string[] = [];
  setFooter(lines: ReadonlyArray<string>): void {
    this.footers.push([...lines]);
  }
  clearFooter(): void {
    this.setFooter([]);
  }
  commitScrollback(text: string): void {
    this.scrollback.push(text);
  }
  rememberScrollback(text: string): void {
    this.scrollback.push(text);
  }
  requestLive(): void {}
  dropLive(): void {}
  resize(): void {}
  enterFullTail(): void {}
  async exitFullTail(): Promise<void> {}
  reset(): void {}
  async dispose(): Promise<void> {}
}

const substrateIo = (base: ReturnType<typeof createBufferedRendererIO>) => ({
  ...base,
  externalOutputStream: { write: () => true } as unknown as NodeJS.WriteStream,
});

const ts = "2026-06-18T12:00:00.000Z";
const escapeChar = String.fromCharCode(27);
const ansiPattern = new RegExp(`${escapeChar}\\[[0-9;]*[A-Za-z]`, "g");
const repoRoot = resolve(import.meta.dirname, "../../..");

const stripAnsi = (line: string): string => line.replace(ansiPattern, "");

const taskTreeStart = (label: string, children: ReadonlyArray<string>): LandoEvent =>
  Schema.decodeUnknownSync(TaskTreeStartEvent)({
    _tag: "task.tree.start",
    parentId: "visual-fixture",
    label,
    children: children.map((id) => ({ id, label: id })),
    timestamp: ts,
  });

const taskStart = (taskId: string, label: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskStartEvent)({
    _tag: "task.start",
    parentId: "visual-fixture",
    taskId,
    label,
    timestamp: ts,
  });

const detail = (taskId: string, line: string, stream: "stdout" | "stderr" = "stdout"): LandoEvent =>
  Schema.decodeUnknownSync(TaskDetailEvent)({
    _tag: "task.detail",
    taskId,
    stream,
    line,
    timestamp: ts,
  });

const taskComplete = (taskId: string, summary: string, durationMs = 42): LandoEvent =>
  Schema.decodeUnknownSync(TaskCompleteEvent)({
    _tag: "task.complete",
    taskId,
    summary,
    durationMs,
    timestamp: ts,
  });

const taskFail = (taskId: string, summary: string, remediation: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskFailEvent)({
    _tag: "task.fail",
    taskId,
    summary,
    exitCode: 1,
    remediation,
    durationMs: 1310,
    timestamp: ts,
  });

const taskTreeComplete = (summary: string, succeeded: number, failed: number): LandoEvent =>
  Schema.decodeUnknownSync(TaskTreeCompleteEvent)({
    _tag: "task.tree.complete",
    parentId: "visual-fixture",
    summary,
    succeeded,
    failed,
    durationMs: 1520,
    timestamp: ts,
  });

const setupPlanEvents = (): ReadonlyArray<LandoEvent> => [
  taskTreeStart("Setting up Lando runtime", ["bundle", "proxy", "state"]),
  taskStart("bundle", "Verify runtime bundle"),
  detail("bundle", "SHA256 verified from local release manifest"),
  taskComplete("bundle", "Verify runtime bundle"),
  taskStart("proxy", "Probe corporate proxy and custom CA trust"),
  detail(
    "proxy",
    "using LANDO_NETWORK_CA_CERTS=/very/long/path/to/corporate/root/authority.pem with NO_PROXY=github.com,registry.npmjs.org",
  ),
  taskComplete("proxy", "Proxy and CA trust ready"),
  taskStart("state", "Persist setup readiness summary"),
  detail("state", "readiness.json updated without secrets"),
];

const failureEvents = (): ReadonlyArray<LandoEvent> => [
  taskTreeStart("Building app dependencies", ["appserver", "node", "queue"]),
  taskStart("appserver", "composer install"),
  taskStart("node", "npm ci"),
  detail("node", "npm warn deprecated foo@1.0.0", "stderr"),
  taskComplete("appserver", "composer install", 12400),
  taskFail("node", "npm ci", "see lando logs node --build"),
  taskTreeComplete("Build blocked", 1, 1),
];

const uninstallEvents = (): ReadonlyArray<LandoEvent> => [
  taskTreeStart("Preview uninstall plan", ["runtime", "data"]),
  taskStart("runtime", "Remove managed provider runtime"),
  taskComplete("runtime", "Managed runtime removable"),
  taskStart("data", "Preserve user data roots in keep-data mode"),
  detail("data", "manual: rerun with --purge to remove owned caches"),
  taskComplete("data", "User data preserved"),
  taskTreeComplete("Uninstall plan ready", 2, 0),
];

const longLabelEvents = (): ReadonlyArray<LandoEvent> => [
  taskTreeStart(
    "Setting up Lando runtime with an intentionally long mission-control heading that must stay inside the panel",
    ["proxy"],
  ),
  taskStart("proxy", "Probe corporate proxy and custom CA trust with a long operational label"),
  detail(
    "proxy",
    "using LANDO_NETWORK_CA_CERTS=/very/long/path/to/corporate/root/authority.pem with NO_PROXY=github.com,registry.npmjs.org,packages.example.internal",
  ),
  taskTreeComplete("Lando runtime ready after validating proxy and CA configuration", 1, 0),
];

const messageInfo = (body: string): LandoEvent =>
  Schema.decodeUnknownSync(MessageInfoEvent)({ _tag: "message.info", body, timestamp: ts });

const messageWarn = (body: string): LandoEvent =>
  Schema.decodeUnknownSync(MessageWarnEvent)({ _tag: "message.warn", body, timestamp: ts });

const successEvents = (): ReadonlyArray<LandoEvent> => [
  taskTreeStart("Starting app", ["appserver", "database"]),
  taskStart("appserver", "appserver"),
  taskComplete("appserver", "appserver online", 820),
  taskStart("database", "database"),
  taskComplete("database", "database online", 540),
  taskTreeComplete("App online", 2, 0),
];

const drivePainter = (events: ReadonlyArray<LandoEvent>, columns: number): ReadonlyArray<string> => {
  const vm = new TaskTreeViewModel({ color: true, terminalColumns: columns });
  for (const event of events) vm.apply(event);
  expect(vm.frameLines().map(stripAnsi)).toEqual([...vm.snapshot().frameLines]);
  return vm.snapshot().frameLines;
};

const maxFrameWidth = (lines: ReadonlyArray<string>): number =>
  lines.reduce((max, line) => Math.max(max, stripAnsi(line).length), 0);

describe("lando renderer visual language", () => {
  test("renders spaceship-console status text and panel separators for setup, failure, uninstall, and active work", () => {
    for (const events of [setupPlanEvents(), failureEvents(), uninstallEvents()]) {
      for (const columns of [80, 100, 120]) {
        const frame = drivePainter(events, columns).join("\n");
        expect(frame).toContain("╭─");
        expect(frame).toContain("╰─");
        expect(frame).toContain("│");
        expect(frame).toMatch(/[✓✗◌·]/);
      }
    }
  });

  test("keeps narrow 80-column frames readable and never communicates status by color alone", () => {
    const frame = drivePainter(setupPlanEvents(), 80);
    expect(maxFrameWidth(frame)).toBeLessThanOrEqual(80);
    expect(frame.join("\n")).toContain("✓");
    expect(frame.join("\n")).toContain("·");
  });

  test("keeps all golden fixtures within their target terminal width", () => {
    for (const events of [setupPlanEvents(), failureEvents(), uninstallEvents(), longLabelEvents()]) {
      for (const columns of [80, 100, 120]) {
        const frame = drivePainter(events, columns);
        expect(maxFrameWidth(frame), `${columns} columns\n${frame.join("\n")}`).toBeLessThanOrEqual(columns);
      }
    }
  });

  test("preserves hanging indentation for wrapped detail rows", () => {
    const frame = drivePainter(longLabelEvents(), 80);
    const detailRows = frame.filter(
      (line) => line.includes("LANDO_NETWORK_CA_CERTS") || line.includes("NO_PROXY"),
    );
    expect(detailRows.map((line) => line.trimEnd())).toEqual([
      "│   using LANDO_NETWORK_CA_CERTS=/very/long/path/to/corporate/root/authority.pem",
      "│   with NO_PROXY=github.com,registry.npmjs.org,packages.example.internal",
    ]);
  });

  test("TTY lando output includes ANSI accents while non-TTY fallback remains plain", async () => {
    const events = failureEvents();

    const controller = new RecordingLiveRegion();
    const tty = substrateIo(createBufferedRendererIO({ isTTY: true, terminalColumns: 100 }));
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      for (const event of events) yield* service.publish(event);
      yield* Effect.sleep("20 millis");
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(
            Layer.provideMerge(
              makeLandoEventConsumer(tty, { createLiveRegion: () => Promise.resolve(controller) }),
              LandoEventService.layer,
            ),
          ),
        ),
      ),
    );
    const substrateOutput = [...controller.footers.flat(), ...controller.scrollback].join("\n");
    expect(substrateOutput).toContain(`${escapeChar}[`);
    expect(stripAnsi(substrateOutput)).toContain("╭─ Building app dependencies");

    const plain = createBufferedRendererIO();
    renderPlain(plain, events);
    expect(plain.stderr()).not.toContain("LANDO OPS");
    expect(plain.stderr()).not.toContain(`${escapeChar}[`);
    expect(plain.stdout()).toBe("");
  });

  test("renders an all-online success summary with text status, never color alone", () => {
    for (const columns of [80, 100, 120]) {
      const frame = drivePainter(successEvents(), columns);
      const joined = frame.join("\n");
      expect(joined).toContain("╭─ App online");
      expect(joined).toContain("│ ✓");
      expect(joined).toContain("╰─ done");
      expect(joined).not.toContain("failed");
      expect(maxFrameWidth(frame)).toBeLessThanOrEqual(columns);
    }
  });

  test("a coded warning painted inside a live task tree carries its remediation", async () => {
    const noticePainted = Promise.withResolvers<void>();
    const controller = new (class extends RecordingLiveRegion {
      override commitScrollback(text: string): void {
        super.commitScrollback(text);
        noticePainted.resolve();
      }
    })();
    const tty = substrateIo(createBufferedRendererIO({ isTTY: true, terminalColumns: 100 }));
    const warning = Schema.decodeUnknownSync(MessageWarnEvent)({
      _tag: "message.warn",
      body: "Quota is nearly used.",
      code: "FIXTURE_QUOTA_LOW",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
      timestamp: ts,
    });
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      yield* service.publish(taskTreeStart("Starting app", ["appserver"]));
      yield* service.publish(taskStart("appserver", "appserver"));
      yield* service.publish(warning);
      yield* Effect.promise(() => noticePainted.promise).pipe(Effect.timeout("1 second"));
      yield* service.publish(taskComplete("appserver", "appserver online"));
      yield* service.publish(taskTreeComplete("App online", 1, 0));
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(
            Layer.provideMerge(
              makeLandoEventConsumer(tty, { createLiveRegion: () => Promise.resolve(controller) }),
              LandoEventService.layer,
            ),
          ),
        ),
      ),
    );
    expect(controller.footers.some((lines) => stripAnsi(lines.join("\n")).includes("appserver"))).toBe(true);
    const scrollback = controller.scrollback.map(stripAnsi).join("");
    expect(scrollback).toContain("╭─ WARNING");
    expect(scrollback).toContain("│ Quota is nearly used. Run `lando quota:raise`.");
    expect(stripAnsi(tty.stderr())).not.toContain("Quota is nearly used.");
  });

  test("a warning published between subscriptions reaches the live tree once, in order", async () => {
    const collector = makeCommandWarnings();
    const controller = new RecordingLiveRegion();
    const tty = substrateIo(createBufferedRendererIO({ isTTY: true, terminalColumns: 100 }));
    const warning = MessageWarnEvent.make({
      code: "FIXTURE_QUOTA_LOW",
      body: "Quota is nearly used.",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
      timestamp: DateTime.makeUnsafe(ts),
    });
    const program = Effect.gen(function* () {
      const events = yield* EventService;
      const scope = yield* Effect.scope;
      // Force the notification subscription to be first, independently of Layer.merge scheduling.
      const notifications = landoRendererContribution.makeNotificationConsumer?.(tty);
      if (notifications === undefined) throw new Error("Expected the Lando notification consumer.");
      yield* Layer.buildWithScope(notifications, scope);
      yield* events.publish(messageInfo("before the tree"));
      yield* events.publish(warning);
      yield* Layer.buildWithScope(
        makeLandoEventConsumer(tty, { createLiveRegion: () => Promise.resolve(controller) }),
        scope,
      );
      yield* events.publish(messageInfo("after the warning"));
    });
    await Effect.runPromise(
      Effect.scoped(program).pipe(
        Effect.provide(LandoEventService.layer),
        Effect.provideService(CommandWarnings, collector),
        Effect.provideService(EventSubscriptionSeed, {
          owner: collector,
          events: () => collector.ledger.eventsBetween(0, collector.ledger.count()),
        }),
      ),
    );
    const output = stripAnsi(tty.stderr());
    expect(output.split("Quota is nearly used. Run `lando quota:raise`.").length - 1).toBe(1);
    expect(output).not.toContain("before the tree");
    expect(output.indexOf("after the warning")).toBeGreaterThan(output.indexOf("Quota is nearly used."));
    expect(controller.scrollback.join("")).not.toContain("Quota is nearly used.");
  });

  test.each([
    ["info", messageInfo, "INFO", "ℹ"],
    ["warn", messageWarn, "WARNING", "⚠"],
  ] as const)(
    "%s messages keep labeled panels before and after live acquisition",
    async (_severity, message, ttyPrefix, plainPrefix) => {
      const events = [message("before the tree"), ...successEvents(), message("after the tree")];

      const controller = new RecordingLiveRegion();
      const tty = substrateIo(createBufferedRendererIO({ isTTY: true, terminalColumns: 100 }));
      const program = Effect.gen(function* () {
        const service = yield* EventService;
        for (const event of events) yield* service.publish(event);
        yield* Effect.sleep("20 millis");
      });
      await Effect.runPromise(
        Effect.scoped(
          program.pipe(
            Effect.provide(
              Layer.provideMerge(
                makeLandoEventConsumer(tty, { createLiveRegion: () => Promise.resolve(controller) }),
                LandoEventService.layer,
              ),
            ),
          ),
        ),
      );
      expect(controller.scrollback.map(stripAnsi).join("\n")).toContain(`╭─ ${ttyPrefix}`);
      expect(controller.scrollback.map(stripAnsi).join("\n")).toContain("│ after the tree");
      expect(stripAnsi(tty.stderr())).toContain(`╭─ ${ttyPrefix}`);
      expect(stripAnsi(tty.stderr())).toContain("│ before the tree");

      const plain = createBufferedRendererIO();
      renderPlain(plain, events);
      expect(plain.stderr()).toContain(`${plainPrefix} before the tree`);
      expect(plain.stderr()).toContain(`${plainPrefix} after the tree`);
      expect(plain.stderr()).not.toContain(`${escapeChar}[`);
      expect(plain.stdout()).toBe("");
    },
  );

  test.each([
    ["info", "INFO", "ℹ"],
    ["warn", "WARNING", "⚠"],
  ] as const)(
    "imperative %s renders a labeled TTY panel and plain piped output",
    async (severity, ttyPrefix, plainPrefix) => {
      for (const isTTY of [true, false]) {
        const io = createBufferedRendererIO({ isTTY });
        await Effect.runPromise(
          Effect.gen(function* () {
            const renderer = yield* Renderer;
            yield* renderer.message[severity]("Installing local certificate trust");
          }).pipe(Effect.provide(makeLandoService(io))),
        );
        if (isTTY) {
          const lines = stripAnsi(io.stderr()).trimEnd().split("\n");
          expect(lines[0]).toContain(`╭─ ${ttyPrefix}`);
          expect(lines[1]).toContain("│ Installing local certificate trust");
          expect(lines[2]).toStartWith("╰");
          expect(lines.every((line) => Bun.stringWidth(line) < 80)).toBe(true);
        } else {
          expect(io.stderr()).toBe(`${plainPrefix} Installing local certificate trust\n`);
        }
        expect(io.stdout()).toBe("");
      }
    },
  );

  test("wraps multiline notices within the terminal width while retaining semantic lines", () => {
    const event = messageInfo(
      "Installing local certificate trust.\nWindows may open a Security Warning. Approve it to continue.\n--yes cannot answer Windows security prompts.",
    );
    const io = createBufferedRendererIO({ isTTY: true, terminalColumns: 38 });
    const line = renderLandoLine(event, true, io.terminalColumns, true);
    expect(line).not.toBeNull();
    const lines = stripAnsi(line ?? "").split("\n");
    expect(lines[0]).toContain("INFO");
    expect(lines.some((part) => part.includes("Security"))).toBe(true);
    expect(lines.some((part) => part.includes("Warning"))).toBe(true);
    expect(lines.some((part) => part === "│ ")).toBe(false);
    expect(lines.join("\n")).toContain("--yes cannot answer");
    expect(lines.every((part) => Bun.stringWidth(part) < 38)).toBe(true);
  });

  test("keeps warning rows clear of the right edge on narrow terminals", () => {
    const body =
      "Port 80 is in use; using 8000.\nPort 443 is in use; using 4443.\n\nRun lando info to see the alternate URL.";
    for (const columns of [3, 8, 12, 38, 80]) {
      const output = renderLandoLine(messageWarn(body), true, columns, true);
      const lines = stripAnsi(output ?? "").split("\n");
      expect(lines.every((line) => Bun.stringWidth(line) < columns)).toBe(true);
      if (columns >= 12) {
        expect(lines[0]).toContain("WARNING");
        expect(lines).toContain("│ ");
      }
    }

    const unicode = renderLandoLine(messageWarn("占用端口 🐉 測試 443 → 4443"), true, 12, true);
    const unicodeLines = stripAnsi(unicode ?? "").split("\n");
    expect(unicodeLines.every((line) => Bun.stringWidth(line) < 12)).toBe(true);
    expect(unicodeLines.join("\n")).toContain("占用端口");
    expect(unicodeLines.join("\n")).toContain("🐉");
    expect(unicodeLines.join("\n")).not.toContain("�");
  });

  test("decorated warnings show the structured issue line and remediation", () => {
    const event = {
      ...messageWarn("Issues remain."),
      remediation: "Fix the setting.",
      issues: [{ path: ["services", "web", "environment", "API_TOKEN"], message: "Expected string." }],
    };
    const output = stripAnsi(renderLandoLine(event, true, 100, true) ?? "");
    expect(output).toContain("services.web.environment.API_TOKEN: Expected string.");
    expect(output).toContain("Fix the setting.");
  });

  test("json renderer stays undecorated NDJSON with no spaceship styling", async () => {
    const events = [
      ...failureEvents(),
      messageInfo("Certificate trust\nmay need approval"),
      messageWarn("Port 80 is in use"),
    ];
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      for (const event of events) yield* service.publish(event);
      yield* Effect.sleep("20 millis");
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(Layer.provideMerge(RendererRuntime.layerJson(io), LandoEventService.layer)),
        ),
      ),
    );
    const lines = io.stderrLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
      expect(line).not.toContain("LANDO OPS");
      expect(line).not.toContain("╭─ INFO");
      expect(line).not.toContain("╭─ WARNING");
      expect(line).not.toContain("╭─");
      expect(line).not.toContain(escapeChar);
    }
    expect(io.stdout()).toBe("");
  });
});

describe("renderer visual language docs", () => {
  test("terminal UI polish guide publishes the spaceship-console tokens", () => {
    const guide = readFileSync(resolve(repoRoot, "docs/guides/cli/terminal-ui-polish.mdx"), "utf8");
    for (const token of [
      "terminal default",
      "pink left rail",
      "bold in the default color",
      "standard terminal palette",
      "semantic glyphs",
      "done",
      "ok",
      "failed",
      "cached",
      "skipped",
      "40 columns",
      "identity-only titles",
      "two-space row rhythm",
      "glyph plus compact optional metadata",
      "dimmed detail tails",
      "progress rails stay semantic",
      "no undifferentiated rainbow logs",
      "no SaaS-purple gradients",
      "no dense ASCII art",
      "no decorative motion",
    ]) {
      expect(guide).toContain(token);
    }
  });

  test("terminal UI polish guide publishes desktop notification policy", () => {
    // Given: the guide owned by the renderer and notification stories.
    const guide = readFileSync(resolve(repoRoot, "docs/guides/cli/terminal-ui-polish.mdx"), "utf8");

    // When/Then: the stable policy boundaries remain documented for users and plugin authors.
    for (const token of [
      "@lando/notify-lando",
      "notify.commands",
      "notify.enabled",
      "notify.thresholdMs",
      "LANDO_NOTIFY_COMMANDS",
      "parentInvocationId",
      "renderer.capabilities.notifications",
      "cwd-independent global built-in/global-plugin command registry",
      "declared bootstrap",
    ]) {
      expect(guide).toContain(token);
    }
  });

  test("plugin authoring guide points renderer authors at @lando/renderer-lando", () => {
    const guide = readFileSync(resolve(repoRoot, "docs/guides/plugins/authoring-new-plugin.mdx"), "utf8");
    expect(guide).toContain("@lando/renderer-lando");
    expect(guide).toContain("contributes.renderers");
  });
});
