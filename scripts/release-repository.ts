export const RELEASE_REPOSITORY = "lando/v4-preview";
export const RELEASE_REPOSITORY_URL = `https://github.com/${RELEASE_REPOSITORY}`;
export const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
const RELEASE_WORKFLOW_URL = `${RELEASE_REPOSITORY_URL}/${RELEASE_WORKFLOW_PATH}`;
export const RELEASE_CERTIFICATE_IDENTITY_REGEXP = `^${RELEASE_WORKFLOW_URL.replaceAll(".", "[.]")}@refs/tags/.+$`;
