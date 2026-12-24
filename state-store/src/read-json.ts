import { FrameDecodeError, readJsonFrame } from "./json-frame.ts";
import { resolveContainedStatePath } from "./path-resolution.ts";

export { readJsonFrame };

/** Read a JSON record written at one of `versions`, without locking, migrating, or quarantining it. */
export const readJsonState = async (
  root: string,
  spec: { readonly namespace: string; readonly key: string; readonly versions: readonly number[] },
): Promise<{ readonly data: unknown } | null> => {
  const { file } = await resolveContainedStatePath(root, spec.namespace, spec.key);
  const raw = await Bun.file(file)
    .bytes()
    .catch((cause: unknown) => {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return null;
      throw cause;
    });
  if (raw === null) return null;
  const { version, data } = readJsonFrame(raw);
  if (!spec.versions.includes(version)) throw new FrameDecodeError("Unexpected state envelope version.");
  return { data };
};
