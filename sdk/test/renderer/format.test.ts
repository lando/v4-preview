import { describe, expect, test } from "bun:test";

import { MessageInfoEvent, MessageWarnEvent, TaskCompleteEvent } from "@lando/sdk/events";
import { renderJsonLine, renderPlainLine, renderVerboseLine, warningNoticeText } from "@lando/sdk/renderer";
import type { LandoEvent } from "@lando/sdk/services";
import { DateTime, Schema } from "effect";

const logLine = (fields: Record<string, unknown>): LandoEvent =>
  ({ _tag: "log.line", timestamp: "2026-05-19T12:00:00.000Z", ...fields }) as unknown as LandoEvent;

describe("renderPlainLine — defensive log.line passthrough", () => {
  test("renders the line field when a log.line event supplies it", () => {
    // Given
    const event = logLine({ line: "listening on :3000" });

    // When
    const rendered = renderPlainLine(event);

    // Then
    expect(rendered).toBe("listening on :3000");
  });

  test("falls back to the message field when line is absent", () => {
    // Given
    const event = logLine({ message: "server booted" });

    // When
    const rendered = renderPlainLine(event);

    // Then
    expect(rendered).toBe("server booted");
  });

  test("returns an empty passthrough line when both fields are absent", () => {
    // Given
    const event = logLine({});

    // When
    const rendered = renderPlainLine(event);

    // Then
    expect(rendered).toBe("");
  });
});

describe("plain task tree header", () => {
  test("uses singular step for one-child task trees", () => {
    expect(
      renderPlainLine({
        _tag: "task.tree.start",
        label: "Global services",
        children: [{}],
      } as unknown as LandoEvent),
    ).toBe("▼ Global services (1 step)");
  });
});

describe("neutral task completion", () => {
  const event = Schema.decodeUnknownSync(TaskCompleteEvent)({
    _tag: "task.complete",
    taskId: "web",
    outcome: "info",
    summary: "HTTP 500",
    durationMs: 12,
    timestamp: "2026-05-19T12:00:00.000Z",
  });

  test("uses a neutral glyph when plain output formats an info result", () => {
    // Given / When
    const line = renderPlainLine(event);
    // Then
    expect(line).toBe("[web] • complete: HTTP 500 (12ms)");
  });

  test("rounds sub-second durations to whole milliseconds", () => {
    // Given
    const fractional = { ...event, durationMs: 214.142611 };

    // When
    const line = renderPlainLine(fractional);

    // Then
    expect(line).toBe("[web] • complete: HTTP 500 (214ms)");
  });

  test("reuses the neutral plain line when verbose output formats an info result", () => {
    // Given / When
    const line = renderVerboseLine(event);
    // Then
    expect(line.split("\n")[0]).toBe("[web] • complete: HTTP 500 (12ms)");
  });

  test("preserves the event payload when JSON output formats an info result", () => {
    // Given / When
    const line = renderJsonLine(event);
    // Then
    expect(JSON.parse(line ?? "").payload).toEqual(Schema.encodeSync(TaskCompleteEvent)(event));
  });
});

describe("image pull progress presentation", () => {
  const pull = (stream: string, progress: Record<string, unknown> = {}): LandoEvent =>
    ({
      _tag: "image-pull-progress",
      reference: "traefik:v3.3",
      stream,
      ...progress,
    }) as unknown as LandoEvent;

  test("omits routine per-blob and artifact frames from human output", () => {
    for (const stream of [
      "Copying blob sha256:abc123\n",
      "Copying config sha256:ABC123",
      "Starting to pull artifact",
      "Pulling artifact",
      "Artifact pulled successfully\n",
      "Artifact already exists",
    ]) {
      expect(renderPlainLine(pull(stream))).toBeNull();
      expect(renderPlainLine(pull(stream, { current: 1, total: 3 }))).toBeNull();
    }
  });

  test("keeps unexpected status and failure details visible", () => {
    expect(renderPlainLine(pull("Writing manifest to image destination\n"))).toBe(
      "↓ Pulling traefik:v3.3: Writing manifest to image destination",
    );
    expect(renderPlainLine(pull("Error copying blob sha256:abc123: disk full"))).toContain(
      "Error copying blob sha256:abc123: disk full",
    );
    expect(renderPlainLine(pull("Copying blob sha256:abc123 failed"))).toContain("failed");
  });

  test("keeps the full routine event in JSON and verbose output", () => {
    const event = pull("Copying blob sha256:abc123\n", { current: 1, total: 3 });
    const json = renderJsonLine(event);
    expect(json).not.toBeNull();
    expect(JSON.parse(json ?? "").payload).toMatchObject({
      reference: "traefik:v3.3",
      stream: "Copying blob sha256:abc123\n",
      current: 1,
      total: 3,
    });
    const verbose = renderVerboseLine(event);
    expect(verbose).toContain("Copying blob sha256:abc123\\n");
    expect(verbose).toContain('"current":1');
  });
});

describe("warning notice composition", () => {
  const warn = (fields: Omit<MessageWarnEvent, "_tag" | "timestamp">) =>
    MessageWarnEvent.make({
      ...fields,
      timestamp: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
    });

  test("prints the remediation after the body on one line", () => {
    const line = renderPlainLine(warn({ body: "Port busy.", remediation: "Run `lando info`." }));
    expect(line).toBe("⚠ Port busy. Run `lando info`.");
  });

  test("puts the remediation on its own line when the body spans lines", () => {
    const line = renderPlainLine(
      warn({ body: "First line.\nSecond line.", remediation: "Run `lando info`." }),
    );
    expect(line).toBe("⚠ First line.\nSecond line.\nRun `lando info`.");
  });

  test("prints only the body when the warning has no remediation", () => {
    expect(renderPlainLine(warn({ body: "Free-form notice." }))).toBe("⚠ Free-form notice.");
  });

  test("JSON lines carry the code and context of a coded warning", () => {
    const line = renderJsonLine(
      warn({
        code: "FIXTURE_QUOTA_LOW",
        body: "Quota is nearly used.",
        remediation: "Run `lando quota:raise`.",
        context: { used: "95" },
      }),
    );
    expect(JSON.parse(line ?? "")).toMatchObject({
      _tag: "event",
      event: "message.warn",
      payload: {
        code: "FIXTURE_QUOTA_LOW",
        body: "Quota is nearly used.",
        remediation: "Run `lando quota:raise`.",
        context: { used: "95" },
      },
    });
  });

  test("warningNoticeText composes a warning event's body and remediation", () => {
    const event = warn({ body: "Port busy.", remediation: "Run `lando info`." });
    expect(warningNoticeText(event)).toBe("Port busy. Run `lando info`.");
  });

  test("warning text includes structured issues after the body and before remediation", () => {
    const event = warn({
      body: "Issues remain.",
      remediation: "Repair them.",
      issues: [
        {
          path: ["services", "web", "environment", "API_TOKEN"],
          message: "Supply a concrete value.",
          related: [
            {
              path: ["services", "web", "environment", "API_TOKEN"],
              source: {
                layer: "local",
                file: "/app/.lando.local.yml",
                path: ["services", "web", "environment", "API_TOKEN"],
              },
            },
          ],
        },
        {
          path: ["services", "web", "image"],
          message: "Expected string.",
          source: { layer: "canonical", file: "/app/.lando.yml", path: ["services", "web", "image"] },
          line: 4,
        },
      ],
    });
    expect(warningNoticeText(event)).toBe(
      "Issues remain.\nservices.web.environment.API_TOKEN: Supply a concrete value. (related services.web.environment.API_TOKEN at /app/.lando.local.yml)\n/app/.lando.yml:4: services.web.image: Expected string.\nRepair them.",
    );
  });

  test("warningNoticeText ignores an event that is not a warning", () => {
    const info: LandoEvent = MessageInfoEvent.make({
      body: "Pulling image.",
      timestamp: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
    });
    expect(warningNoticeText(info)).toBeUndefined();
  });
});
