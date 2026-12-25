import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { authorFileStat, authorVersion } from "./author-closure-observations.ts";
import { type AuthorEdge, DiscoveryRefusal, checkAuthorLimit } from "./author-closure-protocol.ts";
import { type AuthorLayout, authorParents } from "./author-dependency-layout.ts";

type InputAttribution = Pick<AuthorEdge, "importer"> & Partial<Pick<AuthorEdge, "specifier">>;

export class AuthorInputs {
  readonly #metadata = new Map<string, unknown>();
  #bytesRead = 0;

  constructor(readonly layout: AuthorLayout) {}

  read(path: string, by: InputAttribution, selected = false): string {
    const observed = this.layout.addFile(path, by, selected);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (observed.version !== authorVersion(stat)) {
        throw new DiscoveryRefusal({ ...by, reason: "changed", path });
      }
      const size = Number(stat.size);
      checkAuthorLimit("bytes per input", size, { ...by, path });
      checkAuthorLimit("bytes read", this.#bytesRead + size, { ...by, path });
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fd, buffer, offset, size - offset, null);
        if (count === 0) break;
        offset += count;
      }
      if (offset !== size || observed.version !== authorVersion(fstatSync(fd, { bigint: true }))) {
        throw new DiscoveryRefusal({ ...by, reason: "changed", path });
      }
      this.#bytesRead += size;
      return buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  }

  json(path: string, by: InputAttribution): unknown {
    if (this.#metadata.has(path)) return this.#metadata.get(path);
    const contents = this.read(path, by);
    try {
      const value: unknown = Bun.JSONC.parse(contents);
      this.#metadata.set(path, value);
      return value;
    } catch {
      throw new DiscoveryRefusal({ ...by, reason: "parse", path });
    }
  }

  rejectCustomResolution(file: string): void {
    const owner = this.layout.owner(file);
    for (const dir of authorParents(owner, dirname(file))) {
      for (const marker of [".pnp.cjs", ".pnp.js", ".pnp.loader.mjs"]) {
        const path = join(dir, marker);
        if (authorFileStat(path) !== undefined) {
          throw new DiscoveryRefusal({
            reason: "unsupported",
            path,
            importer: file,
            rule: "Yarn Plug'n'Play",
          });
        }
      }
      const config = join(dir, "tsconfig.json");
      if (authorFileStat(config) !== undefined) {
        this.#checkTsConfig(config, file, new Set());
        break;
      }
    }
  }

  #checkTsConfig(path: string, importer: string, visited: Set<string>): void {
    if (visited.has(path)) return;
    visited.add(path);
    checkAuthorLimit("traversal levels", visited.size, { path, importer });
    const config = this.json(path, { importer });
    const options = configProperty(config, "compilerOptions");
    for (const rule of ["paths", "baseUrl", "customConditions"]) {
      if (configProperty(options, rule) !== undefined) {
        throw new DiscoveryRefusal({ reason: "unsupported", path, importer, rule });
      }
    }
    const configuredExtends = configProperty(config, "extends");
    const extensions: readonly unknown[] = Array.isArray(configuredExtends)
      ? configuredExtends
      : [configuredExtends];
    for (const extension of extensions) {
      if (extension === undefined) continue;
      if (typeof extension === "string" && (extension.startsWith("./") || extension.startsWith("../"))) {
        const target = resolve(dirname(path), extension);
        const owner = this.layout.owner(importer);
        for (const candidate of [target, `${target}.json`, join(target, "tsconfig.json")]) {
          if (isPathWithin(owner, candidate) && authorFileStat(candidate)?.isFile() === true) {
            this.#checkTsConfig(candidate, importer, visited);
            break;
          }
        }
        if (
          visited.has(target) ||
          visited.has(`${target}.json`) ||
          visited.has(join(target, "tsconfig.json"))
        )
          continue;
      }
      throw new DiscoveryRefusal({
        reason: "unsupported",
        path,
        importer,
        rule: "tsconfig extends outside its owner",
      });
    }
  }
}

export const configProperty = (config: unknown, key: string): unknown =>
  typeof config === "object" && config !== null && Object.hasOwn(config, key)
    ? Reflect.get(config, key)
    : undefined;
