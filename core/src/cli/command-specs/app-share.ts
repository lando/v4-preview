import {
  type ShareListOptions,
  type ShareOptions,
  type ShareStopOptions,
  appShare,
  appShareList,
  appShareStop,
} from "@lando/engine/operations/share";
import {
  ServiceName,
  ShareStopAppResult,
  TunnelSession,
  type TunnelSession as TunnelSessionType,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { renderShareListResult, renderShareResult, renderShareStopResult } from "../commands/share";
import type { LandoCommandSpec } from "../spec/command-spec";
import {
  booleanFlag,
  commandResultFormatAmong,
  specArgsOf,
  specFlagsOf,
  stringFlag,
} from "../spec/input-coercion";

const targetValue = (raw: string | undefined): ShareOptions["target"] => {
  if (raw === undefined || raw.length === 0) return undefined;
  if (raw.startsWith("http://") || raw.startsWith("https://")) return { _tag: "loopback", url: raw };
  const [service, port] = raw.split(":");
  if (service !== undefined && port !== undefined && /^\d+$/u.test(port)) {
    return { _tag: "service", service: ServiceName.make(service), port: Number(port), protocol: "http" };
  }
  return { _tag: "route", routeId: raw };
};

export const shareFormatFromInput = (input: unknown): "text" | "json" =>
  commandResultFormatAmong(input, ["text", "json"], "text");

export const shareOptionsFromInput = (input: unknown): ShareOptions => {
  const flags = specFlagsOf(input);
  const target = targetValue(stringFlag(flags, "target"));
  const provider = stringFlag(flags, "provider");
  return {
    ...(target === undefined ? {} : { target }),
    ...(provider === undefined ? {} : { provider }),
    ...(booleanFlag(flags, "detach") ? { detach: true } : {}),
    ...(booleanFlag(flags, "yes") ? { yes: true } : {}),
  };
};

export const shareListOptionsFromInput = (input: unknown): ShareListOptions => {
  const provider = stringFlag(specFlagsOf(input), "provider");
  return provider === undefined ? {} : { provider };
};

export const shareStopOptionsFromInput = (input: unknown): ShareStopOptions => {
  const flags = specFlagsOf(input);
  const args = specArgsOf(input);
  const sessionId = stringFlag(flags, "session") ?? stringFlag(args, "session");
  const provider = stringFlag(flags, "provider");
  const options: Record<string, unknown> = {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(provider === undefined ? {} : { provider }),
    ...(booleanFlag(flags, "force") ? { force: true } : {}),
  };
  return options as unknown as ShareStopOptions;
};

export const shareSpec: LandoCommandSpec<TunnelSessionType> = {
  ...builtInMeta("app:share"),
  resultSchema: TunnelSession,
  run: (input) => Effect.scoped(appShare(shareOptionsFromInput(input))),
  render: (result, input, ctx) => renderShareResult(result, shareFormatFromInput(input), ctx),
};

export const shareListSpec: LandoCommandSpec<ReadonlyArray<TunnelSessionType>> = {
  ...builtInMeta("app:share:list"),
  resultSchema: Schema.Array(TunnelSession),
  run: (input) => appShareList(shareListOptionsFromInput(input)),
  render: (result, input, ctx) => renderShareListResult(result, shareFormatFromInput(input), ctx),
};

export const shareStopSpec: LandoCommandSpec<ShareStopAppResult> = {
  ...builtInMeta("app:share:stop"),
  resultSchema: ShareStopAppResult,
  run: (input) => appShareStop(shareStopOptionsFromInput(input)),
  render: (result, input, ctx) => renderShareStopResult(result, shareFormatFromInput(input), ctx),
};
