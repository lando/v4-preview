export default {
  e2e: {
    baseUrl: process.env.CYPRESS_BASE_URL ?? "http://web:3000",
    supportFile: false,
  },
};
