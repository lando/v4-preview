package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const wordpressPluginTestURL = "https://example.lndo.site"
const wordpressPluginTestPassword = "test-admin-password"
const wordpressPluginTestIdentity = "mariadb:11.4"

func newWordpressPluginFixture(t *testing.T) *scaffoldFixture {
	t.Helper()
	f := newScaffoldFixture(t, map[string]string{
		"LANDO_SITE_URL":                      wordpressPluginTestURL,
		"WORDPRESS_DB_NAME":                   "wordpress",
		"WORDPRESS_DB_USER":                   "wordpress",
		"WORDPRESS_DB_PASSWORD":               "wordpress",
		"WORDPRESS_DB_HOST":                   "database:3306",
		"WORDPRESS_DB_IDENTITY":               wordpressPluginTestIdentity,
		"LANDO_APP_NAME":                      "example",
		"LANDO_TEST_WORDPRESS_ADMIN_PASSWORD": wordpressPluginTestPassword,
	})
	writeFakeExecutable(t, filepath.Join(f.binDir, "wp"), `#!/bin/sh
export LANDO_TEST_FAKE=wp
exec "$LANDO_TEST_FAKE_BINARY" -test.run=^TestFakeWpProcess$ -- "$@"
`)
	writeFakeExecutable(t, filepath.Join(f.binDir, "composer"), `#!/bin/sh
export LANDO_TEST_FAKE=wordpress-composer
exec "$LANDO_TEST_FAKE_BINARY" -test.run=^TestFakeWordpressComposerProcess$ -- "$@"
`)
	return f
}

func wordpressPluginTestMount(t *testing.T, f *scaffoldFixture, kind, slug, headerFile, header string) string {
	t.Helper()
	mount := filepath.Join(f.appRoot, "wp-content", kind+"s", slug)
	if err := os.MkdirAll(mount, 0o755); err != nil {
		t.Fatal(err)
	}
	writeContribTestFile(t, filepath.Join(mount, headerFile), header)
	return mount
}

func runWordpressPluginSyncArgs(t *testing.T, f *scaffoldFixture, args ...string) int {
	t.Helper()
	return f.run(t, wordpressPluginSyncCommand, args...)
}

func wordpressPluginMarker(f *scaffoldFixture) string {
	return filepath.Join(f.appRoot, ".lando-wordpress-plugin-sync-complete")
}

func assertWordpressPluginCalls(t *testing.T, f *scaffoldFixture, argv ...[]string) {
	t.Helper()
	want := make([]string, 0, len(argv))
	for _, args := range argv {
		line, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		want = append(want, string(line))
	}
	mustEqualStrings(t, f.calls(t), want)
}

func clearWordpressPluginCalls(t *testing.T, f *scaffoldFixture) {
	t.Helper()
	if err := os.Remove(f.logPath); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func wordpressPluginStagePath(appRoot string) string {
	return filepath.Join(appRoot, scaffoldStageRoot, wordpressPluginSyncCommand)
}

func wordpressPluginCoreCall(appRoot, url string, args ...string) []string {
	return append(args, "--skip-plugins", "--skip-themes", "--url="+url, "--path="+appRoot)
}

func wordpressPluginConfigCalls(appRoot, dbName, dbUser, dbPass, dbHost string) [][]string {
	path := "--path=" + appRoot
	return [][]string{
		{"config", "create", "--dbname=" + dbName, "--dbuser=" + dbUser, "--dbpass=" + dbPass, "--dbhost=" + dbHost, "--extra-php=" + wordpressPluginExtraPHP, "--skip-check", "--force", path},
		{"config", "set", "WP_DEBUG", "true", "--raw", path},
	}
}

func wordpressPluginInstallCalls(appRoot, mount, version, url, dbName, dbUser, dbPass, dbHost, slug string, theme bool) [][]string {
	path := "--path=" + appRoot
	activate := []string{"plugin", "activate", slug, "--url=" + url, path}
	if theme {
		activate = []string{"theme", "activate", slug, "--url=" + url, path}
	}
	calls := [][]string{
		{"core", "download", "--version=" + version, "--path=" + wordpressPluginStagePath(appRoot)},
	}
	calls = append(calls, wordpressPluginConfigCalls(appRoot, dbName, dbUser, dbPass, dbHost)...)
	if mount != "" {
		calls = append(calls, []string{"--working-dir=" + mount, "install", "--no-interaction"})
	}
	calls = append(calls,
		wordpressPluginCoreCall(appRoot, url, "core", "is-installed"),
		[]string{"core", "install", "--url=" + url, "--title=example", "--admin_user=admin", "--admin_password=" + wordpressPluginTestPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
		wordpressPluginCoreCall(appRoot, url, "rewrite", "structure", "/%postname%/"),
		activate,
	)
	return calls
}

func TestWordpressPluginRejectsInvalidArgs(t *testing.T) {
	f := newWordpressPluginFixture(t)
	for _, tc := range []struct {
		args    []string
		message string
	}{
		{nil, "Usage:"},
		{[]string{"plugin", "example"}, "Usage:"},
		{[]string{"plugin", "example", "latest", "extra"}, "Usage:"},
		{[]string{"--help"}, "does not accept the option"},
		{[]string{"plugin", "example", "-latest"}, "does not accept the option"},
		{[]string{"module", "example", "latest"}, "plugin or theme"},
		{[]string{"plugin", "../example", "latest"}, "slug must match"},
		{[]string{"plugin", "Example", "latest"}, "slug must match"},
		{[]string{"plugin", "example", ""}, "numeric version"},
		{[]string{"plugin", "example", "latest;rm"}, "numeric version"},
	} {
		if code := runWordpressPluginSyncArgs(t, f, tc.args...); code != 1 || !strings.Contains(f.stderr.String(), tc.message) {
			t.Fatalf("%s %q exited %d: %s, want %q", wordpressPluginSyncCommand, tc.args, code, f.stderr.String(), tc.message)
		}
	}
	f.env["WORDPRESS_DB_IDENTITY"] = ""
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 1 ||
		!strings.Contains(f.stderr.String(), "WORDPRESS_DB_IDENTITY") {
		t.Fatalf("missing identity exited %d: %s", code, f.stderr.String())
	}
	f.env["WORDPRESS_DB_IDENTITY"] = "mysql"
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 1 ||
		!strings.Contains(f.stderr.String(), "type and version") {
		t.Fatalf("invalid identity exited %d: %s", code, f.stderr.String())
	}
	assertWordpressPluginCalls(t, f)
}

func TestWordpressPluginSyncValidatesPluginAndThemeHeaders(t *testing.T) {
	for _, tc := range []struct {
		name, kind, slug, file, header, want string
	}{
		{"missing mount", "plugin", "example", "", "", "not mounted"},
		{"missing plugin header", "plugin", "example", "readme.txt", "Example\n", "Plugin Name:"},
		{"plugin header on theme type", "theme", "example", "style.css", "/* Plugin Name: Example */\n", "Theme Name:"},
		{"missing theme stylesheet", "theme", "example", "index.php", "<?php\n", "style.css"},
		{"theme header on plugin type", "plugin", "example", "style.css", "Theme Name: Example\n", "Plugin Name:"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWordpressPluginFixture(t)
			if tc.file != "" {
				wordpressPluginTestMount(t, f, tc.kind, tc.slug, tc.file, tc.header)
			}
			code := runWordpressPluginSyncArgs(t, f, tc.kind, tc.slug, "latest")
			if code != 1 || !strings.Contains(f.stderr.String(), tc.want) {
				t.Fatalf("preflight exited %d: %s, want %q", code, f.stderr.String(), tc.want)
			}
			if !strings.Contains(f.stderr.String(), "lando wordpress-plugin-sync") {
				t.Fatalf("preflight remediation does not name the sync command: %s", f.stderr.String())
			}
			if !strings.Contains(f.stderr.String(), "recipe.options.slug") || !strings.Contains(f.stderr.String(), "recipe.options.type") {
				t.Fatalf("preflight remediation must name recipe.options.slug and recipe.options.type: %s", f.stderr.String())
			}
			assertWordpressPluginCalls(t, f)
		})
	}
}

func TestWordpressPluginSyncInstallsAroundMount(t *testing.T) {
	f := newWordpressPluginFixture(t)
	const header = "<?php\n/**\n * Plugin Name: Example\n */\n"
	mount := wordpressPluginTestMount(t, f, "plugin", "example", "example.php", header)
	source := filepath.Join(mount, "example.php")
	before, err := os.Stat(mount)
	if err != nil {
		t.Fatal(err)
	}
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	stdout := f.stdout.String()
	if !strings.Contains(stdout, "Admin URL: "+wordpressPluginTestURL+"/wp-admin/") ||
		!strings.Contains(stdout, "Admin username: admin") ||
		!strings.Contains(stdout, "Admin email: admin@example.lndo.site") ||
		!strings.Contains(stdout, "Admin password: "+wordpressPluginTestPassword) ||
		!strings.Contains(stdout, "Debug log: "+f.appRoot+"/wp-content/debug.log") ||
		!strings.Contains(stdout, "lando wordpress-plugin-sync prints it") {
		t.Fatalf("first install did not print admin credentials: %s", stdout)
	}
	assertWordpressPluginCalls(t, f, wordpressPluginInstallCalls(f.appRoot, "", "latest", wordpressPluginTestURL, "wordpress", "wordpress", "wordpress", "database:3306", "example", false)...)
	configData, err := os.ReadFile(filepath.Join(f.appRoot, "wp-config.php"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"define('WP_DEBUG', true);", "WP_DEBUG_LOG", "WP_DEBUG_DISPLAY", "WP_HOME", "WP_SITEURL", "LANDO_SITE_URL"} {
		if !strings.Contains(string(configData), want) {
			t.Fatalf("wp-config.php missing %q:\n%s", want, string(configData))
		}
	}
	assertFileText(t, filepath.Join(f.appRoot, ".htaccess"), wordpressPluginHtaccess)
	assertFileText(t, filepath.Join(f.appRoot, ".lando-wp-permalink"), "/%postname%/\n")
	after, err := os.Stat(mount)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("mount directory was replaced: %v", err)
	}
	assertFileText(t, source, header)
	if !wordpressPluginComplete(f.appRoot) {
		t.Fatal("sync did not produce a WordPress site")
	}
	if !isRegularFile(filepath.Join(f.appRoot, "wp-content", "themes", "twentytwentyfive", "style.css")) {
		t.Fatal("sync did not promote WordPress default theme into wp-content/themes")
	}
	if pathExists(filepath.Join(f.appRoot, "wp-content", "plugins", "akismet")) ||
		pathExists(filepath.Join(f.appRoot, "wp-content", "plugins", "hello.php")) {
		t.Fatal("sync should not promote bundled plugins into wp-content/plugins")
	}
	if pathExists(filepath.Join(f.appRoot, scaffoldStageRoot)) {
		t.Fatal("sync left staging directory behind")
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if !record.valid() || record.WordPress != "latest" || record.URL != wordpressPluginTestURL ||
		record.Admin.Password != wordpressPluginTestPassword || record.Database.Name != "wordpress" ||
		record.Database.Identity != wordpressPluginTestIdentity {
		t.Fatalf("record should contain applied site inputs: %+v", record)
	}

	clearWordpressPluginCalls(t, f)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 ||
		f.stdout.String() != "WordPress site at "+f.appRoot+" is up to date.\n" || f.stderr.Len() != 0 {
		t.Fatalf("rerun exited %d: stdout=%q stderr=%s", code, f.stdout.String(), f.stderr.String())
	}
	assertWordpressPluginCalls(t, f)
}

func TestWordpressPluginSyncInstallsThemeAndComposerInPlace(t *testing.T) {
	f := newWordpressPluginFixture(t)
	const style = "/*\nTheme Name: Example\n*/\n"
	const composer = `{"name":"example/theme","require":{"php":">=8.1"}}`
	mount := wordpressPluginTestMount(t, f, "theme", "example", "style.css", style)
	writeContribTestFile(t, filepath.Join(mount, "composer.json"), composer)
	if code := runWordpressPluginSyncArgs(t, f, "theme", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	assertFileText(t, filepath.Join(mount, "composer.json"), composer)
	if !isRegularFile(filepath.Join(mount, "vendor", "autoload.php")) {
		t.Fatal("plugin composer.json was not installed in place")
	}
	active, err := os.ReadFile(filepath.Join(f.appRoot, ".lando-wp-active"))
	if err != nil || strings.TrimSpace(string(active)) != "theme:example" {
		t.Fatalf("theme was not activated: %s (%v)", active, err)
	}
	assertWordpressPluginCalls(t, f, wordpressPluginInstallCalls(f.appRoot, mount, "latest", wordpressPluginTestURL, "wordpress", "wordpress", "wordpress", "database:3306", "example", true)...)
}

func TestWordpressPluginSyncUpdatesURLWithoutReinstall(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	clearWordpressPluginCalls(t, f)
	f.env["LANDO_SITE_URL"] = "https://renamed.lndo.site"
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("url sync exited %d: %s", code, f.stderr.String())
	}
	if !strings.Contains(f.stdout.String(), "Updated WordPress siteurl and home to https://renamed.lndo.site") {
		t.Fatalf("url change did not report option update: %s", f.stdout.String())
	}
	path := "--path=" + f.appRoot
	const renamed = "https://renamed.lndo.site"
	assertWordpressPluginCalls(t, f,
		wordpressPluginCoreCall(f.appRoot, renamed, "core", "is-installed"),
		wordpressPluginCoreCall(f.appRoot, renamed, "option", "update", "siteurl", renamed),
		wordpressPluginCoreCall(f.appRoot, renamed, "option", "update", "home", renamed),
		[]string{"plugin", "activate", "example", "--url=" + renamed, path},
	)
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if record.URL != "https://renamed.lndo.site" || record.WordPress != "latest" {
		t.Fatalf("url change rewrote more than the URL: %+v", record)
	}
	if !isRegularFile(filepath.Join(f.appRoot, ".lando-wp-installed")) {
		t.Fatal("url change reinstalled WordPress")
	}
}

func TestWordpressPluginSyncRedownloadsWhenVersionChanges(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	clearWordpressPluginCalls(t, f)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "6.6.2"); code != 0 {
		t.Fatalf("version sync exited %d: %s", code, f.stderr.String())
	}
	path := "--path=" + f.appRoot
	assertWordpressPluginCalls(t, f,
		[]string{"core", "download", "--version=6.6.2", "--path=" + wordpressPluginStagePath(f.appRoot)},
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "update-db"),
		[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
	)
	if strings.Contains(f.stdout.String(), "Admin password:") {
		t.Fatalf("version change reprinted the admin password: %s", f.stdout.String())
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if record.WordPress != "6.6.2" || record.Admin.Password != wordpressPluginTestPassword {
		t.Fatalf("version change should keep admin and record the new constraint: %+v", record)
	}
}

func TestWordpressPluginSyncReinstallsWhenDatabaseChanges(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	clearWordpressPluginCalls(t, f)
	f.env["WORDPRESS_DB_NAME"] = "other"
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("database sync exited %d: %s", code, f.stderr.String())
	}
	path := "--path=" + f.appRoot
	assertWordpressPluginCalls(t, f, append(
		wordpressPluginConfigCalls(f.appRoot, "other", "wordpress", "wordpress", "database:3306"),
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
		[]string{"core", "install", "--url=" + wordpressPluginTestURL, "--title=example", "--admin_user=admin", "--admin_password=" + wordpressPluginTestPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
		[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
	)...)
	if !strings.Contains(f.stdout.String(), "Admin password: "+wordpressPluginTestPassword) {
		t.Fatalf("database reinstall did not reprint the stored password: %s", f.stdout.String())
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if record.Database.Name != "other" || record.Database.Identity != wordpressPluginTestIdentity ||
		record.Admin.Password != wordpressPluginTestPassword {
		t.Fatalf("database change should reuse the stored admin password: %+v", record)
	}
}

func TestWordpressPluginSyncReinstallsWhenDatabaseIdentityChanges(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	if err := os.Remove(filepath.Join(f.appRoot, ".lando-wp-installed")); err != nil {
		t.Fatal(err)
	}
	clearWordpressPluginCalls(t, f)
	f.env["WORDPRESS_DB_IDENTITY"] = "mysql:8.0"
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("identity sync exited %d: %s", code, f.stderr.String())
	}
	path := "--path=" + f.appRoot
	assertWordpressPluginCalls(t, f, append(
		wordpressPluginConfigCalls(f.appRoot, "wordpress", "wordpress", "wordpress", "database:3306"),
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
		[]string{"core", "install", "--url=" + wordpressPluginTestURL, "--title=example", "--admin_user=admin", "--admin_password=" + wordpressPluginTestPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
		[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
	)...)
	if !strings.Contains(f.stdout.String(), "Admin password: "+wordpressPluginTestPassword) {
		t.Fatalf("identity reinstall did not reprint the stored password: %s", f.stdout.String())
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if record.Database.Identity != "mysql:8.0" || record.Database.Name != "wordpress" ||
		record.Admin.Password != wordpressPluginTestPassword {
		t.Fatalf("identity change should record mysql:8.0 and reuse the stored admin password: %+v", record)
	}
}

func TestWordpressPluginSyncMigratesRecordWithoutDatabaseIdentity(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	writeWordpressPluginLegacyRecord(t, f)
	clearWordpressPluginCalls(t, f)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("legacy sync exited %d: %s", code, f.stderr.String())
	}
	path := "--path=" + f.appRoot
	assertWordpressPluginCalls(t, f,
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
		[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
	)
	if strings.Contains(f.stdout.String(), "Admin password:") {
		t.Fatalf("legacy identity migrate reinstalled WordPress: %s", f.stdout.String())
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if !record.valid() || record.Database.Identity != wordpressPluginTestIdentity {
		t.Fatalf("legacy record should gain the current database identity: %+v", record)
	}

	if err := os.Remove(filepath.Join(f.appRoot, ".lando-wp-installed")); err != nil {
		t.Fatal(err)
	}
	writeWordpressPluginLegacyRecord(t, f)
	clearWordpressPluginCalls(t, f)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("legacy empty-volume sync exited %d: %s", code, f.stderr.String())
	}
	assertWordpressPluginCalls(t, f,
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
		[]string{"core", "install", "--url=" + wordpressPluginTestURL, "--title=example", "--admin_user=admin", "--admin_password=" + wordpressPluginTestPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
		wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
		[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
	)
	record = loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if !record.valid() || record.Database.Identity != wordpressPluginTestIdentity {
		t.Fatalf("legacy empty volume should reinstall and record identity: %+v", record)
	}
}

func writeWordpressPluginLegacyRecord(t *testing.T, f *scaffoldFixture) {
	t.Helper()
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if !record.valid() {
		t.Fatalf("expected a current record to strip: %+v", record)
	}
	legacy := map[string]any{
		"version":   record.Version,
		"wordpress": record.WordPress,
		"url":       record.URL,
		"database": map[string]string{
			"name":     record.Database.Name,
			"user":     record.Database.User,
			"password": record.Database.Password,
			"host":     record.Database.Host,
		},
		"admin": map[string]string{
			"user":     record.Admin.User,
			"email":    record.Admin.Email,
			"password": record.Admin.Password,
		},
	}
	if record.ComposerDigest != "" {
		legacy["composerDigest"] = record.ComposerDigest
	}
	data, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	writeContribTestFile(t, wordpressPluginMarker(f), string(data)+"\n")
	if loaded := loadWordpressPluginSyncRecord(wordpressPluginMarker(f)); loaded.valid() {
		t.Fatal("stripped identity must not count as a current record")
	}
}

func TestWordpressPluginSyncInstallsComposerBeforeActivate(t *testing.T) {
	f := newWordpressPluginFixture(t)
	const header = "<?php\n/** Plugin Name: Example */\nrequire __DIR__ . '/vendor/autoload.php';\n"
	const composer = `{"name":"example/plugin","require":{"php":">=8.1"}}`
	mount := wordpressPluginTestMount(t, f, "plugin", "example", "example.php", header)
	writeContribTestFile(t, filepath.Join(mount, "composer.json"), composer)
	if _, err := os.Stat(filepath.Join(mount, "vendor", "autoload.php")); !os.IsNotExist(err) {
		t.Fatalf("fresh checkout must not already have vendor/: %v", err)
	}
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	assertFileText(t, filepath.Join(mount, "example.php"), header)
	if !isRegularFile(filepath.Join(mount, "vendor", "autoload.php")) {
		t.Fatal("composer install did not write vendor/autoload.php before activate")
	}
	active, err := os.ReadFile(filepath.Join(f.appRoot, ".lando-wp-active"))
	if err != nil || strings.TrimSpace(string(active)) != "plugin:example" {
		t.Fatalf("plugin was not activated: %s (%v)", active, err)
	}
	assertWordpressPluginCalls(t, f, wordpressPluginInstallCalls(f.appRoot, mount, "latest", wordpressPluginTestURL, "wordpress", "wordpress", "wordpress", "database:3306", "example", false)...)
}

func TestWordpressPluginSyncKeepsInstallPasswordAcrossInstallWindow(t *testing.T) {
	const firstPassword = "first-admin-password"
	const secondPassword = "second-admin-password"
	pathFor := func(appRoot string) string { return "--path=" + appRoot }
	for _, tc := range []struct {
		name               string
		point              string
		installedAfterKill bool
		retryCalls         func(appRoot string) [][]string
	}{
		{
			name:               "between save and install",
			point:              "wordpress-admin",
			installedAfterKill: false,
			retryCalls: func(appRoot string) [][]string {
				path := pathFor(appRoot)
				return [][]string{
					wordpressPluginCoreCall(appRoot, wordpressPluginTestURL, "core", "is-installed"),
					{"core", "install", "--url=" + wordpressPluginTestURL, "--title=example", "--admin_user=admin", "--admin_password=" + firstPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
					wordpressPluginCoreCall(appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
					{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
				}
			},
		},
		{
			name:               "between install and next step",
			point:              "wordpress-install",
			installedAfterKill: true,
			retryCalls: func(appRoot string) [][]string {
				path := pathFor(appRoot)
				return [][]string{
					wordpressPluginCoreCall(appRoot, wordpressPluginTestURL, "core", "is-installed"),
					wordpressPluginCoreCall(appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
					{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
				}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWordpressPluginFixture(t)
			wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
			f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = firstPassword
			f.kill(t, wordpressPluginSyncCommand, tc.point, "plugin", "example", "latest")
			pending := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
			if !pending.hasPendingAdmin() || pending.Admin.Password != firstPassword {
				t.Fatalf("must persist the first password before wp core install: %+v", pending)
			}
			_, appliedErr := os.Stat(filepath.Join(f.appRoot, ".lando-wp-admin.json"))
			if tc.installedAfterKill {
				if appliedErr != nil {
					t.Fatalf("install should have applied the first password: %v", appliedErr)
				}
				applied := loadWordpressPluginAppliedAdmin(t, f)
				if applied["password"] != firstPassword {
					t.Fatalf("install did not apply the first password: %+v", applied)
				}
			} else if !os.IsNotExist(appliedErr) {
				t.Fatalf("kill before install left an applied admin: %v", appliedErr)
			}
			f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = secondPassword
			clearWordpressPluginCalls(t, f)
			if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
				t.Fatalf("retry exited %d: %s", code, f.stderr.String())
			}
			assertWordpressPluginCalls(t, f, tc.retryCalls(f.appRoot)...)
			applied := loadWordpressPluginAppliedAdmin(t, f)
			if applied["password"] != firstPassword {
				t.Fatalf("retry used a password WordPress does not have: %+v", applied)
			}
			record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
			if !record.valid() || record.Admin.Password != firstPassword {
				t.Fatalf("retry stored a password WordPress does not have: %+v", record)
			}
			if !strings.Contains(f.stdout.String(), "Admin password: "+firstPassword) {
				t.Fatalf("retry did not print the preserved password: %s", f.stdout.String())
			}
			if strings.Contains(f.stdout.String(), secondPassword) {
				t.Fatalf("retry leaked the unused second password: %s", f.stdout.String())
			}
			for _, line := range f.calls(t) {
				if strings.Contains(line, secondPassword) {
					t.Fatalf("retry invoked WP-CLI with the second password: %s", line)
				}
			}
		})
	}
}

func loadWordpressPluginAppliedAdmin(t *testing.T, f *scaffoldFixture) map[string]string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.appRoot, ".lando-wp-admin.json"))
	if err != nil {
		t.Fatal(err)
	}
	admin := map[string]string{}
	if err := json.Unmarshal(data, &admin); err != nil {
		t.Fatal(err)
	}
	return admin
}

func TestWordpressPluginSyncRecordRejectsUnreadableMarker(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	writeContribTestFile(t, wordpressPluginMarker(f), "orphan")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("repair exited %d: %s", code, f.stderr.String())
	}
	record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if !record.valid() || record.WordPress != "latest" {
		t.Fatalf("repaired marker holds no record: %+v", record)
	}
}

func TestWordpressPluginSyncNeverOverwritesCollidingBundledThemeOrPlugin(t *testing.T) {
	t.Run("theme slug matching bundled theme", func(t *testing.T) {
		f := newWordpressPluginFixture(t)
		const userStyle = "/*\nTheme Name: My Custom Twenty Twenty-Five\n*/\n"
		mount := wordpressPluginTestMount(t, f, "theme", "twentytwentyfive", "style.css", userStyle)
		if code := runWordpressPluginSyncArgs(t, f, "theme", "twentytwentyfive", "latest"); code != 0 {
			t.Fatalf("sync exited %d: %s", code, f.stderr.String())
		}
		assertFileText(t, filepath.Join(mount, "style.css"), userStyle)
	})

	t.Run("plugin slug matching bundled plugin", func(t *testing.T) {
		f := newWordpressPluginFixture(t)
		const userPlugin = "<?php\n/** Plugin Name: My Custom Akismet */\n"
		mount := wordpressPluginTestMount(t, f, "plugin", "akismet", "akismet.php", userPlugin)
		if code := runWordpressPluginSyncArgs(t, f, "plugin", "akismet", "latest"); code != 0 {
			t.Fatalf("sync exited %d: %s", code, f.stderr.String())
		}
		assertFileText(t, filepath.Join(mount, "akismet.php"), userPlugin)
	})
}

func TestWordpressPluginSyncIgnoresComposerLockWithoutComposerJSON(t *testing.T) {
	f := newWordpressPluginFixture(t)
	mount := wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	writeContribTestFile(t, filepath.Join(mount, "composer.lock"), `{"packages":[]}`)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	if pathExists(filepath.Join(mount, "vendor")) {
		t.Fatal("stray composer.lock without composer.json should not invoke Composer")
	}
	assertWordpressPluginCalls(t, f, wordpressPluginInstallCalls(f.appRoot, "", "latest", wordpressPluginTestURL, "wordpress", "wordpress", "wordpress", "database:3306", "example", false)...)
}

func TestWordpressPluginSyncFailsInsteadOfReinstallingOnDatabaseError(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	before := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	clearWordpressPluginCalls(t, f)
	f.env["LANDO_SITE_URL"] = "https://renamed.lndo.site"
	f.env["LANDO_TEST_WP_MODE"] = "db-error"
	code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest")
	if code != 1 {
		t.Fatalf("db-error exited %d, want 1", code)
	}
	if !strings.Contains(f.stderr.String(), "Error establishing a database connection") {
		t.Fatalf("db-error did not forward WP-CLI stderr: %s", f.stderr.String())
	}
	after := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
	if after != before {
		t.Fatalf("db-error must not overwrite the existing sync record: got %+v, want %+v", after, before)
	}
}

func TestWordpressPluginSyncAppliesChangedInputsAfterInterruptedInstall(t *testing.T) {
	const firstPassword = "first-admin-password"
	const secondPassword = "second-admin-password"

	t.Run("changed version and database before install", func(t *testing.T) {
		f := newWordpressPluginFixture(t)
		wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
		f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = firstPassword
		f.kill(t, wordpressPluginSyncCommand, "wordpress-admin", "plugin", "example", "latest")
		f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = secondPassword
		f.env["WORDPRESS_DB_NAME"] = "other"
		clearWordpressPluginCalls(t, f)
		if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "6.6.2"); code != 0 {
			t.Fatalf("retry exited %d: %s", code, f.stderr.String())
		}
		path := "--path=" + f.appRoot
		want := [][]string{
			{"core", "download", "--version=6.6.2", "--path=" + wordpressPluginStagePath(f.appRoot)},
		}
		want = append(want, wordpressPluginConfigCalls(f.appRoot, "other", "wordpress", "wordpress", "database:3306")...)
		want = append(want,
			wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
			[]string{"core", "install", "--url=" + wordpressPluginTestURL, "--title=example", "--admin_user=admin", "--admin_password=" + firstPassword, "--admin_email=admin@example.lndo.site", "--skip-email", "--skip-plugins", "--skip-themes", path},
			wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "rewrite", "structure", "/%postname%/"),
			[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
		)
		assertWordpressPluginCalls(t, f, want...)
		record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
		if !record.valid() || record.WordPress != "6.6.2" || record.Database.Name != "other" || record.Admin.Password != firstPassword {
			t.Fatalf("retry did not record updated inputs with preserved password: %+v", record)
		}
	})

	t.Run("changed URL after install", func(t *testing.T) {
		f := newWordpressPluginFixture(t)
		wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
		f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = firstPassword
		f.kill(t, wordpressPluginSyncCommand, "wordpress-install", "plugin", "example", "latest")
		const renamed = "https://renamed.lndo.site"
		f.env["LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"] = secondPassword
		f.env["LANDO_SITE_URL"] = renamed
		clearWordpressPluginCalls(t, f)
		if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
			t.Fatalf("retry exited %d: %s", code, f.stderr.String())
		}
		path := "--path=" + f.appRoot
		assertWordpressPluginCalls(t, f,
			wordpressPluginCoreCall(f.appRoot, renamed, "core", "is-installed"),
			wordpressPluginCoreCall(f.appRoot, renamed, "option", "update", "siteurl", renamed),
			wordpressPluginCoreCall(f.appRoot, renamed, "option", "update", "home", renamed),
			wordpressPluginCoreCall(f.appRoot, renamed, "rewrite", "structure", "/%postname%/"),
			[]string{"plugin", "activate", "example", "--url=" + renamed, path},
		)
		record := loadWordpressPluginSyncRecord(wordpressPluginMarker(f))
		if !record.valid() || record.URL != renamed || record.Admin.Password != firstPassword {
			t.Fatalf("retry did not record updated URL with preserved password: %+v", record)
		}
		if !strings.Contains(f.stdout.String(), "Admin password: "+firstPassword) {
			t.Fatalf("retry did not print preserved password: %s", f.stdout.String())
		}
	})
}

func TestWordpressPluginSyncRebuildsWhenCoreOrThemesAreIncomplete(t *testing.T) {
	for _, tc := range []struct {
		name   string
		remove string
	}{
		{"missing wp-admin", "wp-admin"},
		{"missing index.php", "index.php"},
		{"missing bundled themes", filepath.Join("wp-content", "themes", "twentytwentyfive")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWordpressPluginFixture(t)
			wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
			if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
				t.Fatalf("initial sync exited %d: %s", code, f.stderr.String())
			}
			if err := os.RemoveAll(filepath.Join(f.appRoot, tc.remove)); err != nil {
				t.Fatal(err)
			}
			clearWordpressPluginCalls(t, f)
			if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
				t.Fatalf("repair sync exited %d: %s", code, f.stderr.String())
			}
			if !pathExists(filepath.Join(f.appRoot, tc.remove)) {
				t.Fatalf("sync did not restore %s", tc.remove)
			}
			path := "--path=" + f.appRoot
			assertWordpressPluginCalls(t, f,
				[]string{"core", "download", "--version=latest", "--path=" + wordpressPluginStagePath(f.appRoot)},
				wordpressPluginCoreCall(f.appRoot, wordpressPluginTestURL, "core", "is-installed"),
				[]string{"plugin", "activate", "example", "--url=" + wordpressPluginTestURL, path},
			)
		})
	}
}

func TestWordpressPluginSyncPreservesExistingHtaccess(t *testing.T) {
	f := newWordpressPluginFixture(t)
	wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/** Plugin Name: Example */\n")
	const custom = "# custom rewrite rules\n"
	writeContribTestFile(t, filepath.Join(f.appRoot, ".htaccess"), custom)
	if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	assertFileText(t, filepath.Join(f.appRoot, ".htaccess"), custom)
}
