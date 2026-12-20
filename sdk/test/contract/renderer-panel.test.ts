import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  PANEL_RESPONSE_MAX_BYTES,
  type RendererPanelContractInput,
  decodePanelView,
  encodePanelView,
  runRendererPanelContract,
} from "@lando/sdk/test";
import { Effect } from "effect";

const fixturesDir = join(import.meta.dir, "../fixtures/panels");

// Allow for worker startup on busy CI runners, even when testing the default render deadline.
const readyDeadlineMs = 20_000;
const renderDeadlineMs = 1_000;

const context = {
  size: { columns: 80, rows: 1 },
  event: {
    _tag: "message.info",
    body: "panel-fixture",
    timestamp: "2026-07-17T00:00:00.000Z",
  },
} as const;

const runPanel = (
  manifestId: string,
  options: Partial<Pick<RendererPanelContractInput, "renderDeadlineMs" | "contexts">> = {},
) =>
  Effect.runPromise(
    runRendererPanelContract({
      modulePath: join(fixturesDir, `${manifestId}.ts`),
      manifestId,
      readyDeadlineMs,
      contexts: [context],
      ...options,
    }),
  );

describe("Renderer panel contract suite", () => {
  test("isolated worker returns the final view after two render requests", async () => {
    const result = await runPanel("status-ok", {
      renderDeadlineMs,
      contexts: [context, { ...context, size: { ...context.size, columns: 100 } }],
    });
    expect(result.dropped, result.dropReason).toBe(false);
    expect(result.lastGood?.[0]?.[0]?.text).toBe("ok:100x1:message.info");
    expect(result.lastGood?.[0]?.[0]?.tone).toBe("success");
  }, 30_000);

  test("normative render deadline still drops a late panel", async () => {
    const result = await runPanel("status-delayed");
    expect(result.dropReason).toBe("timeout after 8ms");
    expect(result.dropped).toBe(true);
    expect(result.lastGood).toBeUndefined();
  }, 30_000);

  test("test-scoped render deadline allows a timely panel response", async () => {
    const result = await runPanel("status-delayed", { renderDeadlineMs });
    expect(result.dropped, result.dropReason).toBe(false);
    expect(result.lastGood?.[0]?.[0]?.text).toBe("delayed");
  }, 30_000);

  test("invalid oversize PanelView drops the panel (never clips)", async () => {
    const result = await runPanel("status-oversize", { renderDeadlineMs });
    expect(result.dropReason).toBe("PanelView row count exceeds 8");
    expect(result.dropped).toBe(true);
    expect(result.lastGood).toBeUndefined();
  }, 30_000);

  test("thrown render drops the panel", async () => {
    const result = await runPanel("status-throw", { renderDeadlineMs });
    expect(result.dropReason).toBe("intentional panel throw");
    expect(result.dropped).toBe(true);
    expect(result.lastGood).toBeUndefined();
  }, 30_000);

  test("binary PanelView encoding stays within the 5129-byte response ceiling", () => {
    const view = [
      [{ text: "hello", tone: "default" as const, bold: false, dim: false, italic: false, underline: false }],
    ];
    const encoded = encodePanelView(view);
    expect(encoded.byteLength).toBeLessThanOrEqual(PANEL_RESPONSE_MAX_BYTES);
    expect(decodePanelView(encoded)).toEqual(view);
  });
});
