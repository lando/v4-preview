export const isHttpGitUrl = (url: string): boolean => /^https?:\/\//iu.test(url);
export const httpsOrigin = (source: string): string | undefined => {
  const url = URL.parse(source);
  return url === null || url.protocol !== "https:" ? undefined : url.origin;
};
