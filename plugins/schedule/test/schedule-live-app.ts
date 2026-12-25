import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ProviderCell, expectSuccess, listJobs, runCli } from "./schedule-live-support.ts";

export interface LiveApp {
  readonly cell: ProviderCell;
  readonly root: string;
  readonly name: string;
  /** Where the checks run, for messages. */
  readonly at: string;
}

/** A fresh app directory with a unique app name, destroyed after `body`. */
export const withApp = async (cell: ProviderCell, label: string, body: (app: LiveApp) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-schedule-live-"));
  const name = `sched${crypto.randomUUID().replace(/-/gu, "").slice(0, 10)}`;
  const destroy = async () => {
    try {
      expectSuccess(
        await runCli(cell, root, ["destroy", "-y", "--volumes"], 180_000),
        `lando destroy ${name}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    await chmod(root, 0o777);
    await body({ cell, root, name, at: `on ${cell.label} (${label})` });
  } catch (error) {
    await destroy().catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], `${name} failed, and its cleanup failed too`);
    });
    throw error;
  }
  await destroy();
};

export const restartWith = async (app: LiveApp, landofileText: string, what: string) => {
  await writeFile(join(app.root, ".lando.yml"), landofileText);
  expectSuccess(await runCli(app.cell, app.root, ["restart"], 600_000), `lando restart ${what} ${app.at}`);
};

type ListedJob = NonNullable<ReturnType<Awaited<ReturnType<typeof listJobs>>["get"]>>;

/** Polls `schedule:list` until `ready` holds for the job, then returns it. */
export const waitForJob = async (
  app: LiveApp,
  name: string,
  ready: (job: ListedJob) => boolean,
  timeoutMs: number,
) => {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const job = (await listJobs(app.cell, app.root, `waiting for ${name}`)).get(name);
    if (job !== undefined && ready(job)) return job;
    if (performance.now() > deadline)
      throw new Error(`timed out waiting for ${name}: ${JSON.stringify(job)}`);
    await Bun.sleep(1_000);
  }
};
