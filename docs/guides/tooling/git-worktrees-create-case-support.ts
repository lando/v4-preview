import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { CommandResultEnvelope } from "@lando/core/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  create,
  git,
  lando,
  landofile,
  linkedPaths,
  list,
  read,
  refuse,
  repository,
  succeed,
  write,
} from "./git-worktrees-case-support.ts";

export const checkoutFilters: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", {
      files: { ".gitattributes": "*.bin filter=private-driver\n", "private-file.bin": "pointer\n" },
    });
    const ready = join(context.testDir, "shop-ready");
    git(context, shop, "worktree", "add", "--quiet", "-b", "ready", ready);
    yield* write(join(ready, "private-file.bin"), "prepared\n");
    git(context, shop, "config", "filter.private-driver.process", "private-command");
    git(context, shop, "config", "filter.private-driver.required", "true");

    const code = "LANDO_GIT_WORKTREE_FILTERS_SKIPPED";
    const started = yield* lando(context, shop, ["worktree:create", "feature", "--start"]);
    expect(started.exitCode, started.stderr).toBe(0);
    expect(yield* read(join(context.testDir, "shop-feature", "private-file.bin"))).toBe("pointer\n");
    const warning = { code, context: { reason: "matched" }, remediation: expect.stringContaining("--adopt") };
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope));
    const warnings = decode(started.stdout).warnings.filter((item) => item.code === code);
    expect(warnings).toMatchObject([warning]);
    expect(warnings[0]?.context).toEqual({ reason: "matched" });
    expect(started.stdout).not.toContain("private-");
    expect(
      started.events
        .filter(
          (event) => event._tag === "pre-start" || (event._tag === "message.warn" && event.code === code),
        )
        .map((event) => event._tag),
    ).toEqual(["message.warn", "pre-start"]);

    const seed = yield* lando(context, shop, ["worktree:create", "seeded", "--seed-data"]);
    expect(decode(seed.stdout)).toMatchObject({
      error: { reason: "source-not-applied" },
      warnings: [warning],
    });

    const adopted = yield* create(context, shop, ["ready", "--adopt", "--path", ready]);
    expect(adopted.events.some((event) => event._tag === "message.warn" && event.code === code)).toBe(false);
    expect(yield* read(join(ready, "private-file.bin"))).toBe("prepared\n");
  });

export const createListAndAdopt: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    const feature = join(context.testDir, "shop-feature");

    const before = yield* list(context, shop);
    expect([...before.keys()]).toEqual(["shop"]);
    expect(before.get("shop")).toMatchObject({
      main: true,
      branch: "main",
      head: git(context, shop, "rev-parse", "HEAD"),
      status: "uninitialized",
    });

    const { worktree, events } = yield* create(context, shop, ["feature"]);
    expect(worktree).toMatchObject({
      main: false,
      branch: "feature",
      name: "shop-feature",
      status: "uninitialized",
    });
    expect(basename(worktree.path)).toBe("shop-feature");
    expect(events.some((event) => event._tag === "message.warn")).toBe(false);
    expect(git(context, feature, "branch", "--show-current")).toBe("feature");
    expect(yield* read(join(feature, ".lando.local.yml"))).toMatch(/^name: "?shop-feature"?$/m);
    // The main checkout keeps its files, its branch, and its own name.
    expect(git(context, shop, "status", "--porcelain")).toBe("");
    expect(git(context, feature, "status", "--porcelain")).toBe("");
    expect(yield* read(join(shop, ".lando.yml"))).toBe(landofile);

    // The same list from either checkout, and each app's state is its own.
    expect([...(yield* list(context, feature)).keys()].sort()).toEqual(["shop", "shop-feature"]);
    yield* succeed(context, feature, ["start"]);
    const started = yield* list(context, shop);
    expect(started.get("shop-feature")).toMatchObject({
      status: "active",
      name: "shop-feature",
      dataName: "shop-feature",
    });
    expect(started.get("shop")).toMatchObject({ status: "uninitialized" });
    // The hostname the main checkout claims is suffixed, not shared.
    const routes = started.get("shop-feature")?.routes.join(" ") ?? "";
    expect(routes).toContain("shop--feature.lndo.site");
    expect(routes).not.toContain("//shop.lndo.site");
    yield* succeed(context, feature, ["stop"]);
    expect((yield* list(context, shop)).get("shop-feature")).toMatchObject({ status: "stopped" });

    // A taken name, a folder with files, and a path inside .git leave Git and the files alone.
    expect(yield* refuse(context, shop, ["worktree:create", "feature"])).toMatchObject({
      _tag: "AppWorktreeError",
    });
    const occupied = join(context.testDir, "occupied");
    yield* write(join(occupied, "keep.txt"), "mine\n");
    expect(yield* refuse(context, shop, ["worktree:create", "occupied", "--path", occupied])).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "invalid-destination",
    });
    expect(yield* read(join(occupied, "keep.txt"))).toBe("mine\n");
    expect(
      yield* refuse(context, shop, ["worktree:create", "inside", "--path", join(shop, ".git", "inside")]),
    ).toMatchObject({ _tag: "AppWorktreeError" });
    const bothSources = ["worktree:create", "both", "--seed-data", "--from-checkpoint", "baseline"];
    expect(yield* refuse(context, shop, bothSources)).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "conflicting-options",
    });
    // A profile selects services to start, so it needs something that starts them.
    expect(yield* refuse(context, shop, ["worktree:create", "idle", "--profile", "debug"])).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "profile-without-activation",
    });
    expect(linkedPaths(context, shop).sort()).toEqual(["shop", "shop-feature"]);
    expect(git(context, shop, "branch", "--list", "occupied", "inside", "both", "idle")).toBe("");

    // Adoption configures a worktree Git already has and changes nothing else in it.
    git(context, shop, "worktree", "add", "--quiet", "../shop-hotfix", "-b", "hotfix");
    for (const flags of [[], ["--seed-data"]])
      expect(yield* refuse(context, shop, ["worktree:create", "hotfix", ...flags])).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "adoption-required",
      });
    expect(existsSync(join(context.testDir, "shop-hotfix", ".lando.local.yml"))).toBe(false);
    const adopted = yield* create(context, shop, ["hotfix", "--adopt", "--path", "../shop-hotfix"]);
    expect(adopted.worktree).toMatchObject({ main: false, branch: "hotfix", name: "shop-hotfix" });
    expect(git(context, join(context.testDir, "shop-hotfix"), "status", "--porcelain")).toBe("");

    expect(yield* refuse(context, shop, ["worktree:create", "nowhere", "--adopt"])).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "conflicting-options",
    });
    expect(
      yield* refuse(context, shop, ["worktree:create", "again", "--adopt", "--path", shop]),
    ).toMatchObject({ _tag: "AppWorktreeError" });
    expect(existsSync(join(shop, ".lando.local.yml"))).toBe(false);
    expect(
      yield* refuse(context, shop, ["worktree:create", "plain", "--adopt", "--path", occupied]),
    ).toMatchObject({ _tag: "AppWorktreeError", reason: "not-a-worktree" });

    // A TypeScript local layer is never replaced or shadowed.
    const typed = join(context.testDir, "shop-typed");
    git(context, shop, "worktree", "add", "--quiet", typed, "-b", "typed");
    yield* write(join(typed, ".lando.local.ts"), "export default {};\n");
    expect(
      yield* refuse(context, shop, ["worktree:create", "typed", "--adopt", "--path", typed]),
    ).toMatchObject({ _tag: "LandofileFormConflictError" });
    expect(yield* read(join(typed, ".lando.local.ts"))).toBe("export default {};\n");
    expect(existsSync(join(typed, ".lando.local.yml"))).toBe(false);

    // So is a local file the reader wrote by hand.
    const handmade = join(context.testDir, "shop-handmade");
    git(context, shop, "worktree", "add", "--quiet", handmade, "-b", "handmade");
    yield* write(join(handmade, ".lando.local.yml"), "name: mine\n");
    yield* refuse(context, shop, ["worktree:create", "handmade", "--adopt", "--path", handmade]);
    expect(yield* read(join(handmade, ".lando.local.yml"))).toBe("name: mine\n");
  });

export const preflightCheckout: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop");
    git(context, shop, "switch", "-c", "settings");
    git(context, shop, "rm", ".lando.yml");
    git(context, shop, "commit", "-m", "No app");
    git(context, shop, "branch", "no-app");
    yield* write(join(shop, ".lando.yml", "example"), landofile);
    git(context, shop, "add", ".lando.yml");
    git(context, shop, "commit", "-m", "Directory instead of a Landofile");
    git(context, shop, "branch", "directory");
    git(context, shop, "rm", "-r", ".lando.yml");
    git(context, shop, "restore", "--source=main", "--staged", "--worktree", ".lando.yml");
    yield* write(join(shop, ".lando.local.ts"), "throw new Error('must not run');\n");
    git(context, shop, "add", ".lando.local.ts");
    git(context, shop, "commit", "-m", "Local TypeScript");
    git(context, shop, "branch", "typed");
    git(context, shop, "rm", ".lando.local.ts");
    yield* write(join(shop, ".lando.local.yml"), "name: mine\n");
    git(context, shop, "add", "-f", ".lando.local.yml");
    git(context, shop, "commit", "-m", "Local YAML");
    git(context, shop, "switch", "main");

    for (const ref of ["no-app", "directory"]) {
      expect(yield* refuse(context, shop, ["worktree:create", "missing", "--from-ref", ref])).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "missing-landofile",
      });
    }
    expect(yield* refuse(context, shop, ["worktree:create", "preview", "--branch", "typed"])).toMatchObject({
      _tag: "LandofileFormConflictError",
    });
    expect(
      yield* refuse(context, shop, ["worktree:create", "seed", "--from-ref", "settings", "--seed-data"]),
    ).toMatchObject({ _tag: "AppWorktreeError", reason: "local-file-conflict" });
    expect(linkedPaths(context, shop)).toEqual(["shop"]);
    expect(git(context, shop, "branch", "--list", "missing", "seed")).toBe("");
    expect((yield* create(context, shop, ["missing", "--from-ref", "main"])).worktree.branch).toBe("missing");
  });

export const retryUnseededStart: GuideCase["run"] = (context) =>
  Effect.gen(function* () {
    const shop = yield* repository(context, "shop", {
      files: { ".lando.dist.ts": "export default {};\n" },
    });
    const target = join(context.testDir, "custom");
    const start = ["--path", target, "--start"];
    const branch = ["--branch", "topic", "--from-ref", "main"];
    const request = ["worktree:create", "feature", ...branch, ...start, "--copy-local"];
    yield* write(
      join(shop, ".lando.local.yml"),
      "services:\n  web:\n    environment:\n      COPY: original\n",
    );
    yield* succeed(context, shop, ["app:trust"]);
    expect(yield* refuse(context, shop, request)).toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: target,
    });
    const local = join(target, ".lando.local.yml");
    const original = yield* read(local);
    yield* succeed(context, target, ["app:trust"]);
    yield* write(join(shop, ".lando.local.yml"), "{}\n");
    const retry = yield* refuse(context, shop, request);
    expect(retry).toMatchObject({ _tag: "AppWorktreeError", reason: "adoption-required", path: target });
    expect(retry?.remediation).toContain("--adopt --path");
    expect((yield* list(context, shop)).get("custom")?.status).toBe("uninitialized");
    const { worktree } = yield* create(context, shop, ["feature", "--adopt", ...start]);
    expect(worktree).toMatchObject({ branch: "topic", name: "shop-feature", status: "active" });
    expect(yield* read(local)).toBe(original);
  });
