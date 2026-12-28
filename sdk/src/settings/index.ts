export { MYSQL_CNF_KEY_PATTERN, mysqlCnfDialect } from "./mysql-cnf.ts";
export { INI_KEY_PATTERN, phpIniDialect } from "./php-ini.ts";
export {
  type SettingsDialect,
  type SettingsDocument,
  type SettingsEntries,
  type SettingsIssue,
  type SettingsIssueReason,
  type SettingsProblem,
  type SettingsRendering,
  type SettingsScalar,
  type SettingsValue,
  type SettingsValueText,
  renderSettings,
} from "./render.ts";
