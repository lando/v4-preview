import {
  type ResolvedAppTarget,
  loadUserLandofile,
  loadUserLandofileAt,
} from "@lando/engine/landofile/app-resolution";
import { resolveAppliedStateTarget } from "@lando/engine/operations/applied-state-target";
import {
  type OpenTarget,
  OpenTargetSchema,
  joinOpenPath,
  resolveOpenTargets,
} from "@lando/engine/operations/open-targets";
import { type AppPage, appPages } from "@lando/engine/operations/pages";
import { observedAppPlan, requireOwningEngine } from "@lando/engine/providers/app-placement";
import {
  type HostProxyOpenerError,
  canOpenHost,
  openUrl,
  requireUnmanagedHostOpen,
} from "@lando/engine/services/host-opener";
import { RedactionService } from "@lando/redaction/service";
import type { InfoAppError } from "@lando/sdk/app";
import type {
  CommandInputValidationError,
  ComposeKeyRejectedError,
  EventError,
  ExecutionPolicyError,
  LandofileLoadExpressionError,
  OpenTargetUnresolvedError,
  ProxyError,
} from "@lando/sdk/errors";
import { HostProxyOpenUrlSchemeError } from "@lando/sdk/errors";
import { PostOpenUrlEvent, PreOpenUrlEvent } from "@lando/sdk/events";
import { type AppPlanBase, type AppRef, type StartedService, isPageName } from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import type { ProcessRunner } from "@lando/sdk/services";
import {
  AppPlanner,
  EventService,
  LandofileService,
  type RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { DateTime, Effect, Exit, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { isEnvelopeResultFormat } from "../format-flags";
import { type RenderContext, isDecoratedContext, renderUiResult } from "../renderer-boundary";
import { commandResultFormat, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";
import { appendTerminalQr } from "../terminal-qr";
import { collectOpenConnections } from "./open-connections";
import { diagnoseBrowserRoute, diagnoseUnresolvedOpenTarget } from "./open-diagnosis";
import { resolveHostnameTarget } from "./open-hostname";
import { maskedOpenPath, pagePathConflict, validateOpenSelection } from "./open-input";
import { countFooter } from "./panel-counts";

export const OpenLaunchOutcome = Schema.Literals(["opened", "printed", "headless-degraded"]);
export type OpenLaunchOutcome = typeof OpenLaunchOutcome.Type;

export const OpenAppResultSchema = Schema.Struct({
  app: Schema.String,
  targets: Schema.Array(OpenTargetSchema),
  launch: OpenLaunchOutcome,
  note: Schema.optionalKey(Schema.String),
});
export type OpenAppResult = typeof OpenAppResultSchema.Type;

const OPENABLE_SCHEMES = new Set(["http:", "https:"]);

export const isOpenableScheme = (url: string): boolean => {
  try {
    return OPENABLE_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

export interface OpenAppOptions {
  readonly service?: string;
  /** A page the Landofile names, or a hostname one of the app's routes serves. */
  readonly target?: string;
  readonly path?: string;
  readonly all?: boolean;
  readonly print?: boolean;
  readonly qr?: boolean;
  readonly json?: boolean;
  readonly ttyPresent?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export const openOptionsFromInput = (input: unknown): OpenAppOptions => {
  const flags = specFlagsOf(input);
  const service = stringFlag(flags, "service");
  const target = stringFlag(specArgsOf(input), "target");
  const path = stringFlag(flags, "path");
  return {
    ...(service === undefined ? {} : { service }),
    ...(target === undefined ? {} : { target }),
    ...(path === undefined ? {} : { path }),
    ...(typeof flags.all === "boolean" ? { all: flags.all } : {}),
    ...(typeof flags.print === "boolean" ? { print: flags.print } : {}),
    ...(flags.qr === true ? { qr: true } : {}),
    json: isEnvelopeResultFormat(commandResultFormat(input)),
  };
};

export type OpenAppError =
  | CommandInputValidationError
  | ComposeKeyRejectedError
  | OpenTargetUnresolvedError
  | HostProxyOpenUrlSchemeError
  | HostProxyOpenerError
  | ExecutionPolicyError
  | ProxyError
  | EventError
  | LandofileLoadExpressionError;

const HEADLESS_NOTE = "No display server detected; printing the URL instead of opening a browser.";

const openAppRef = (plan: AppPlanBase): AppRef => ({ kind: "user", id: plan.id, root: plan.root });

const openNow = () => DateTime.nowUnsafe();

export const openForPlan = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  options: OpenAppOptions,
  connections: readonly StartedService[],
  page?: AppPage,
): Effect.fn.Return<OpenAppResult, OpenAppError, ProcessRunner | EventService | RedactionService> {
  const selected = resolveOpenTargets(plan, options, connections);
  if (selected.length === 0)
    return yield* Effect.fail(diagnoseUnresolvedOpenTarget(plan, options, connections, page));

  const targets: OpenTarget[] = [];
  for (const { routePath, ...target } of selected) {
    if (routePath !== undefined) {
      const browserError = diagnoseBrowserRoute(plan, target, routePath);
      if (browserError !== undefined) return yield* Effect.fail(browserError);
    }
    targets.push(target);
  }
  return yield* launchOpenTargets(plan, options, targets);
});

const launchOpenTargets = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  options: OpenAppOptions,
  targets: readonly OpenTarget[],
) {
  for (const target of targets) {
    if (!isOpenableScheme(target.url)) {
      return yield* Effect.fail(
        new HostProxyOpenUrlSchemeError({
          message: `Refusing to open ${target.url}: only http and https URLs can be opened.`,
          scheme: target.scheme,
          url: target.url,
          remediation: "Open only http:// or https:// URLs.",
        }),
      );
    }
  }

  const { path } = options;
  const pageUrl = (url: string) => (path === undefined ? url : joinOpenPath(url, path));
  const pages = targets.map((target) => ({ ...target, url: pageUrl(target.url) }));

  if (options.print === true || options.qr === true)
    return { app: plan.name, targets: pages, launch: "printed" as const };

  const platform = options.platform ?? process.platform;
  const invocation = yield* CliInvocation;
  const env = options.env ?? invocation.env;
  if (!canOpenHost({ platform, env })) {
    return { app: plan.name, targets: pages, launch: "headless-degraded" as const, note: HEADLESS_NOTE };
  }

  const explicitSelection = options.service !== undefined || options.target !== undefined;
  if (
    options.json === true &&
    !(explicitSelection && (options.ttyPresent ?? invocation.io.stdoutIsTTY) === true)
  ) {
    return { app: plan.name, targets: pages, launch: "printed" as const };
  }

  yield* requireUnmanagedHostOpen;
  const events = yield* EventService;
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { hostEnv: env });
  const ref = openAppRef(plan);
  for (const { url } of targets) {
    // Events carry the URL without the page path, which may be a one-time login link.
    const summary = redactor.redactString(url);
    yield* events.publish(PreOpenUrlEvent.make({ app: ref, url: summary, timestamp: openNow() }));
    const openExit = yield* Effect.exit(openUrl(pageUrl(url), { platform }));
    yield* events.publish(PostOpenUrlEvent.make({ app: ref, url: summary, timestamp: openNow() }));
    if (Exit.isFailure(openExit)) return yield* Effect.failCause(openExit.cause);
  }
  return { app: plan.name, targets: pages, launch: "opened" as const };
});

const decodeUrl = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/giu, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });

/**
 * Keep a known secret in the opened path, from `--path` or a named page, out of the result. A
 * masked link opens nothing, so refuse to print one; a launched browser already has the full URL.
 */
export const hideSecretPath = Effect.fnUntraced(function* (
  result: OpenAppResult,
  { path }: OpenAppOptions,
  source: "path" | "target" = "path",
) {
  if (path === undefined) return result;
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { hostEnv: (yield* CliInvocation).env });
  const redact = redactor.redactKnown ?? redactor.redactString;
  // The URL parser re-encodes only some characters, and a form writes a space as `+`: spellings the
  // redactor does not look for.
  const pages = result.targets.map(({ url }) => url.slice(new URL(url).origin.length));
  const spellings = [
    path,
    ...pages,
    ...pages.flatMap((page) => [page, page.replaceAll("+", " ")].map(decodeUrl)),
  ];
  if (spellings.every((text) => redact(text) === text)) return result;
  if (result.launch !== "opened") return yield* Effect.fail(maskedOpenPath(source));
  const hidden = ({ url }: OpenTarget) => `${new URL(url).origin}/${REDACTED}`;
  return { ...result, targets: result.targets.map((target) => ({ ...target, url: hidden(target) })) };
});

type OpenAppServices =
  | AppPlanner
  | LandofileService
  | RuntimeProviderRegistry
  | ProcessRunner
  | EventService
  | RedactionService
  | RouterService;

export const openApp = Effect.fn("OpenApp.open")(function* (
  options: OpenAppOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<OpenAppResult, OpenAppError | InfoAppError, OpenAppServices> {
  const selectionError = validateOpenSelection(options);
  if (selectionError !== undefined) return yield* Effect.fail(selectionError);

  const landofileService = yield* LandofileService;
  const registry = yield* RuntimeProviderRegistry;

  const resolved = target ?? (yield* resolveAppliedStateTarget);
  const named = options.target !== undefined && isPageName(options.target);
  const { plan: desired, landofile } =
    resolved === undefined
      ? yield* Effect.flatMap(loadUserLandofile(landofileService), (landofile) =>
          AppPlanner.use((planner) => planner.plan(landofile, { purpose: "existing" })).pipe(
            Effect.map((plan) => ({ plan, landofile })),
          ),
        )
      : {
          plan: resolved.plan,
          // An applied plan records no pages, so an edited page opens without a start.
          landofile: named
            ? (resolved.landofile ?? (yield* loadUserLandofileAt(landofileService, resolved.root)))
            : undefined,
        };
  const pages = named && landofile !== undefined ? yield* appPages(landofile, desired) : [];
  const page = pages.find(({ name }) => name === options.target);
  if (page !== undefined && options.path !== undefined) return yield* Effect.fail(pagePathConflict());
  const plan = yield* observedAppPlan(desired);

  const provider = yield* registry.select(plan);
  yield* requireOwningEngine(provider, "user", [plan]);
  if (page !== undefined) {
    const pageOptions: OpenAppOptions = {
      ...options,
      ...(page.service === undefined ? {} : { service: page.service }),
      ...(page.path === "" ? {} : { path: page.path }),
    };
    const connections = yield* collectOpenConnections(plan, pageOptions, provider);
    const result = yield* openForPlan(plan, pageOptions, connections, page);
    return yield* hideSecretPath(result, pageOptions, "target");
  }
  if (options.target !== undefined) {
    const selected = yield* resolveHostnameTarget(plan, options.target.toLowerCase(), provider, pages);
    return yield* hideSecretPath(yield* launchOpenTargets(plan, options, [selected]), options);
  }
  const connections = yield* collectOpenConnections(plan, options, provider);
  return yield* hideSecretPath(yield* openForPlan(plan, options, connections), options);
});

export const renderOpenAppResult = (
  result: OpenAppResult,
  ctx?: RenderContext,
  options: Pick<OpenAppOptions, "qr"> = {},
): string => {
  if (isDecoratedContext(ctx)) {
    const title =
      result.launch === "opened"
        ? `Opened ${result.app}`
        : result.launch === "headless-degraded"
          ? `Resolved ${result.app}`
          : `URLs for ${result.app}`;
    const rendered = renderUiResult(
      uiVerdict({
        title,
        tone: result.targets.length === 0 ? "warn" : result.launch === "headless-degraded" ? "info" : "ok",
        ...(result.launch === "headless-degraded" && result.note !== undefined
          ? { subtitle: result.note }
          : {}),
        rows: result.targets.map((target) => ({
          label: target.url,
          value: target.service,
          href: target.url,
          tone: "ok",
        })),
        notes: result.targets.length === 0 ? ["No openable targets."] : [],
        ...countFooter(result.targets.length, "URL"),
      }),
      ctx,
    );
    const text = `${rendered}\n`;
    if (options.qr !== true) return text;
    return result.targets.reduce(
      (output, target) =>
        appendTerminalQr(output, {
          url: target.url,
          isTTY: ctx?.isTTY === true,
          ...(ctx?.format === undefined ? {} : { format: ctx.format }),
          force: true,
        }),
      text,
    );
  }
  if (result.targets.length === 0) return `${result.app}\n(no openable targets)\n`;
  const heading =
    result.launch === "opened"
      ? "Opened:"
      : result.launch === "headless-degraded"
        ? (result.note ?? "Resolved:")
        : "Resolved:";
  const lines = result.targets.map((target) => `${target.service}\t${target.url}`);
  const text = `${[heading, ...lines].join("\n")}\n`;
  if (options.qr !== true) return text;
  return result.targets.reduce(
    (output, target) =>
      appendTerminalQr(output, {
        url: target.url,
        isTTY: ctx?.isTTY === true,
        ...(ctx?.format === undefined ? {} : { format: ctx.format }),
        force: true,
      }),
    text,
  );
};
