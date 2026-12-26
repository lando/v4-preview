/**
 * Readable source for the Backdrop settings environment blob. It lives apart
 * from the renderer so the published snapshot can carry the same text without
 * importing renderer machinery.
 */
export const backdropSettings: string = JSON.stringify({
  databases: {
    default: {
      default: {
        driver: "mysql",
        database: "{{ services.database.creds.database }}",
        username: "{{ services.database.creds.user }}",
        password: "{{ services.database.creds.password }}",
        host: "database",
        port: 3306,
      },
    },
  },
});
