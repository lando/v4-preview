/** `lando share` result rendering. */
import type { ShareStopAppResult, TunnelSession as TunnelSessionType } from "@lando/sdk/schema";
import { type UiKvItem, type UiTone, uiDocument, uiTable, uiVerdict } from "@lando/sdk/ui";

import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { appendTerminalQr } from "../terminal-qr";

const tunnelStatusTone = (status: TunnelSessionType["status"]): UiTone => {
  if (status === "ready") return "ok";
  if (status === "starting") return "pending";
  if (status === "failed") return "error";
  if (status === "unknown") return "warn";
  return "info";
};

export const renderShareResult = (
  result: TunnelSessionType,
  format: "text" | "json" = "text",
  ctx?: RenderContext,
): string => {
  const target =
    result.target._tag === "service" ? `${result.target.service}:${result.target.port}` : result.target._tag;
  const kv: UiKvItem[] = [
    { label: "Session", value: result.id },
    { label: "Provider", value: result.provider },
    { label: "Status", value: result.status, tone: tunnelStatusTone(result.status) },
    { label: "Target", value: target },
    ...(result.publicUrl === undefined
      ? []
      : [{ label: "URL", value: result.publicUrl, href: result.publicUrl }]),
  ];
  const body = renderUiResult(
    uiVerdict({
      title: "Tunnel shared",
      tone: tunnelStatusTone(result.status),
      kv,
    }),
    ctx,
    () =>
      `Tunnel ${result.id} ${result.status} via ${result.provider} (${target})${
        result.publicUrl === undefined ? "" : ` at ${result.publicUrl}`
      }\n`,
  );
  return appendTerminalQr(body, {
    url: result.publicUrl,
    isTTY: ctx?.isTTY === true,
    format,
    ...(ctx?.routerDefaultDomain === undefined ? {} : { routerDefaultDomain: ctx.routerDefaultDomain }),
  });
};

export const renderShareListResult = (
  result: ReadonlyArray<TunnelSessionType>,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiDocument({
      title: "Active tunnels",
      tone: "info",
      blocks: [
        uiTable(
          ["Session", "Provider", "Status", "URL"],
          result.map((session) => [
            session.id,
            session.provider,
            { text: session.status, tone: tunnelStatusTone(session.status), glyph: true },
            session.publicUrl === undefined
              ? { text: "—", muted: true }
              : { text: session.publicUrl, href: session.publicUrl },
          ]),
          { empty: "No active tunnels." },
        ),
      ],
      ...(result.length === 0 ? {} : { footer: `${result.length} active` }),
    }),
    ctx,
    () => {
      if (result.length === 0) return "No active tunnels.\n";
      return `${result.map((session) => `${session.id}\t${session.provider}\t${session.status}`).join("\n")}\n`;
    },
  );

export const renderShareStopResult = (
  result: ShareStopAppResult,
  _format: "text" | "json" = "text",
  ctx?: RenderContext,
): string =>
  renderUiResult(
    uiVerdict({
      title: "Tunnel stopped",
      tone: "ok",
      variant: "compact",
      subtitle: result.sessionId,
    }),
    ctx,
    () => `Tunnel ${result.sessionId} stopped.\n`,
  );
