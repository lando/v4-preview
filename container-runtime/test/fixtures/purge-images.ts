import type { EngineHttpResponse } from "../../src/engine-api.ts";
import { BUILT_ARTIFACT_STORE_LABEL } from "../../src/image-build.ts";

type Image = {
  readonly id: string;
  readonly tags: readonly string[];
  readonly store: string;
  readonly parent?: string;
  readonly hideParent?: true;
  readonly listedStore?: string;
};

export const purgeImages = (initial: readonly Image[]) => {
  const images = new Map(initial.map((image) => [image.id, { ...image, tags: new Set(image.tags) }]));
  const hasChildren = (id: string) => [...images.values()].some((image) => image.parent === id);
  const json = (value: unknown, status = 200): EngineHttpResponse => ({
    status,
    body: JSON.stringify(value),
  });
  return {
    images,
    request: (method: string, ref: string, params: URLSearchParams, labels: readonly string[]) => {
      if (method === "GET" && ref === "json") {
        return json(
          [...images.values()]
            .filter(
              (image) =>
                (params.get("all") === "true" || image.tags.size > 0 || !hasChildren(image.id)) &&
                labels.every(
                  (label) => label === `${BUILT_ARTIFACT_STORE_LABEL}=${image.listedStore ?? image.store}`,
                ),
            )
            .map(({ id, tags, parent, hideParent }) => ({
              Id: id,
              RepoTags: [...tags],
              ParentId: hideParent ? "" : parent,
            })),
        );
      }
      if (method === "POST" && ref === "create") {
        const name = `${params.get("repo")}:${params.get("tag")}`;
        for (const { tags } of images.values()) tags.delete(name);
        images.set("sha256:empty", { id: "sha256:empty", store: "", tags: new Set([name]) });
        return json({});
      }
      const image = images.get(ref) ?? [...images.values()].find(({ tags }) => tags.has(ref));
      if (!image) return json(null, 404);
      if (method === "GET") {
        return json({
          Id: image.id.replace(/^sha256:/u, ""),
          RepoTags: [...image.tags],
          Config: { Labels: { [BUILT_ARTIFACT_STORE_LABEL]: image.store } },
        });
      }
      if (method !== "DELETE" || params.has("force") || params.get("noprune") !== "true")
        return json(null, 500);
      if (
        [...images.values()].some(
          (child) => child.parent === image.id && (child.hideParent || child.store === image.store),
        ) &&
        image.tags.size <= 1
      ) {
        return json({ message: "dependent child image" }, 409);
      }
      image.tags.delete(ref);
      if (image.tags.size === 0) images.delete(image.id);
      return json([]);
    },
  };
};
