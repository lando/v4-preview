import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataTransferError } from "@lando/sdk/errors";
import type { DataTransferSpec } from "@lando/sdk/schema";
import { Effect } from "effect";
import { copyHostTree } from "../src/host-tree-copy.ts";
import {
  type HostTreeCopyFilter,
  HostTreeCopyGuard,
  type HostTreeProjection,
} from "../src/host-tree-copy-guard.ts";
import { moveLocal } from "./local-provider-free-fixture.ts";

export const withTree = async (
  body: (source: string, destination: string, root: string) => Promise<void>,
) => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "lando-tree-copy-")));
  try {
    const source = join(root, "source");
    await fs.mkdir(source);
    await body(source, join(root, "destination"), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

type CopySpec = Omit<Parameters<typeof copyHostTree>[0], "overwrite"> & { readonly overwrite?: boolean };
export const copy = (spec: CopySpec) => copyHostTree({ overwrite: false, ...spec });

export const projectLocal = (
  transfer: DataTransferSpec,
  prepareProjection: Effect.Effect<HostTreeProjection, DataTransferError>,
  filter?: HostTreeCopyFilter,
) =>
  moveLocal(transfer).pipe(
    Effect.provideService(HostTreeCopyGuard, {
      transfer,
      verify: Effect.void,
      prepareProjection,
      ...filter,
    }),
  );
