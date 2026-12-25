/**
 * Shell that downloads one file in an image build step. curl reads the proxy build args and the
 * injected CA bundle, retries a failed transfer, and gives up on one that has stalled. `url` and
 * `target` are shell words.
 */
export const buildDownload = (url: string, target: string): string =>
  `curl -fsSL --retry 3 --retry-all-errors --connect-timeout 30 --speed-limit 1024 --speed-time 30 -o ${target} ${url}`;
