package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const wordpressPluginExtraPHP = `if ( ! defined( 'WP_DEBUG_LOG' ) ) {
	define( 'WP_DEBUG_LOG', true );
}
if ( ! defined( 'WP_DEBUG_DISPLAY' ) ) {
	define( 'WP_DEBUG_DISPLAY', false );
}
$lando_site_url = getenv( 'LANDO_SITE_URL' );
if ( $lando_site_url !== false && $lando_site_url !== '' ) {
	if ( ! defined( 'WP_HOME' ) ) {
		define( 'WP_HOME', rtrim( $lando_site_url, '/' ) );
	}
	if ( ! defined( 'WP_SITEURL' ) ) {
		define( 'WP_SITEURL', rtrim( $lando_site_url, '/' ) );
	}
}
`

const wordpressPluginHtaccess = `# BEGIN WordPress
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]
RewriteBase /
RewriteRule ^index\.php$ - [L]
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule . /index.php [L]
</IfModule>
# END WordPress
`

func convergeWordpressPlugin(o wordpressPluginOptions, s *scaffold) error {
	if testPassword := envValue(s.streams.env, "LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"); testPassword != "" {
		o.password = testPassword
	}
	previous := loadWordpressPluginSyncRecord(s.markerPath)
	admin, err := o.desiredAdmin(previous)
	if err != nil {
		return err
	}
	composerDigest, err := wordpressPluginComposerDigest(o.mountPath())
	if err != nil {
		return err
	}
	desired := wordpressPluginSyncRecord{
		Version:        1,
		WordPress:      o.version,
		URL:            o.siteURL,
		Database:       o.desiredDatabase(),
		Admin:          admin,
		ComposerDigest: composerDigest,
	}
	composerMissing := desired.ComposerDigest != "" && !wordpressPluginComposerInstalled(o.mountPath())
	if previous.valid() &&
		previous.WordPress == desired.WordPress &&
		previous.URL == desired.URL &&
		previous.sameDatabase(desired.Database) &&
		previous.ComposerDigest == desired.ComposerDigest &&
		wordpressPluginComplete(o.appRoot) &&
		!composerMissing {
		_, err := fmt.Fprintln(s.streams.stdout, s.completeMessage)
		return err
	}

	hasCore := wordpressPluginCorePresent(o.appRoot)
	hasPrevious := previous.WordPress != "" || previous.URL != "" || previous.Database.Name != ""
	versionChanged := hasPrevious && previous.WordPress != desired.WordPress
	dbChanged := hasPrevious && (previous.Database.Name != desired.Database.Name ||
		previous.Database.User != desired.Database.User ||
		previous.Database.Password != desired.Database.Password ||
		previous.Database.Host != desired.Database.Host ||
		(previous.Database.Identity != "" && previous.Database.Identity != desired.Database.Identity))
	urlChanged := (hasPrevious && previous.URL != desired.URL) || (!hasPrevious && hasCore)
	needConfig := !isRegularFile(filepath.Join(o.appRoot, "wp-config.php")) || dbChanged || !hasPrevious
	needComposer := desired.ComposerDigest != "" && (previous.ComposerDigest != desired.ComposerDigest || composerMissing)

	if !hasCore || versionChanged {
		if err := o.wpDownload(s); err != nil {
			return err
		}
		s.point("wordpress-download")
	}
	if needConfig {
		if err := o.wpConfig(s); err != nil {
			return err
		}
		s.point("wordpress-config")
	}
	if needComposer {
		if err := o.composerInstall(s); err != nil {
			return err
		}
		desired.ComposerDigest, err = wordpressPluginComposerDigest(o.mountPath())
		if err != nil {
			return err
		}
		s.point("wordpress-composer")
	}
	installed, err := o.wordpressInstalled(s)
	if err != nil {
		return err
	}
	didInstall := false
	if !installed {
		if err := saveWordpressPluginPendingAdmin(s.markerPath, desired); err != nil {
			return err
		}
		s.point("wordpress-admin")
		if err := o.wpInstall(s, desired.Admin); err != nil {
			return err
		}
		didInstall = true
		s.point("wordpress-install")
	} else if versionChanged {
		if err := o.runWpCore(s, "core", "update-db"); err != nil {
			return fmt.Errorf("WordPress plugin sync: WP-CLI core update-db failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
		}
	}
	if urlChanged && !didInstall {
		if err := o.wpUpdateURL(s); err != nil {
			return err
		}
		s.point("wordpress-url")
	}
	if didInstall || previous.hasPendingAdmin() {
		if err := o.wpSetupPermalinks(s); err != nil {
			return err
		}
	}
	if err := o.wpActivate(s); err != nil {
		return err
	}
	if !wordpressPluginComplete(o.appRoot) {
		return fmt.Errorf("WordPress plugin sync did not produce %s.", wordpressPluginOutputs)
	}
	if err := desired.save(s.markerPath); err != nil {
		return err
	}
	if didInstall || previous.hasPendingAdmin() {
		return printWordpressPluginAdmin(s, desired)
	}
	if hasPrevious && urlChanged && !versionChanged && !dbChanged && !needComposer {
		_, err := fmt.Fprintf(s.streams.stdout, "Updated WordPress siteurl and home to %s.\n", o.siteURL)
		return err
	}
	_, err = fmt.Fprintf(s.streams.stdout, "Updated WordPress site at %s.\n", o.appRoot)
	return err
}

func wordpressPluginCorePresent(root string) bool {
	return isRegularFile(filepath.Join(root, "index.php")) &&
		isRegularFile(filepath.Join(root, "wp-load.php")) &&
		isDirectory(filepath.Join(root, "wp-admin")) &&
		isDirectory(filepath.Join(root, "wp-includes")) &&
		wordpressPluginHasTheme(root)
}

func wordpressPluginHasTheme(root string) bool {
	entries, err := os.ReadDir(filepath.Join(root, "wp-content", "themes"))
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			return true
		}
	}
	return false
}

func wordpressPluginComplete(root string) bool {
	return wordpressPluginCorePresent(root) && isRegularFile(filepath.Join(root, "wp-config.php"))
}

func wordpressPluginComposerInstalled(mount string) bool {
	return isRegularFile(filepath.Join(mount, "vendor", "autoload.php"))
}

func (o wordpressPluginOptions) wordpressInstalled(s *scaffold) (bool, error) {
	if !isRegularFile(filepath.Join(o.appRoot, "wp-config.php")) {
		return false, nil
	}
	command, err := s.scaffoldCommand(o.appRoot, "wp", o.wpCoreArgs("core", "is-installed")...)
	if err != nil {
		return false, err
	}
	var stdout, stderr bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stderr
	err = command.Run()
	if err == nil {
		return true, nil
	}
	if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 1 && !hasWpCliError(stdout.String()) && !hasWpCliError(stderr.String()) {
		return false, nil
	}
	if stderr.Len() > 0 {
		_, _ = s.streams.stderr.Write(stderr.Bytes())
	} else if stdout.Len() > 0 {
		_, _ = s.streams.stderr.Write(stdout.Bytes())
	}
	return false, fmt.Errorf("WordPress plugin sync: WP-CLI core is-installed failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
}

func hasWpCliError(output string) bool {
	for _, marker := range []string{"Error:", "Fatal error:", "Parse error:", "Uncaught "} {
		if strings.Contains(output, marker) {
			return true
		}
	}
	return false
}

func (o wordpressPluginOptions) wpArgs(args ...string) []string {
	return append(args, "--path="+o.appRoot)
}

func (o wordpressPluginOptions) wpCoreArgs(args ...string) []string {
	return append(args, "--skip-plugins", "--skip-themes", "--url="+o.siteURL, "--path="+o.appRoot)
}

func (o wordpressPluginOptions) runWp(s *scaffold, args ...string) error {
	return s.runCommand(o.appRoot, "wp", o.wpArgs(args...)...)
}

func (o wordpressPluginOptions) runWpCore(s *scaffold, args ...string) error {
	return s.runCommand(o.appRoot, "wp", o.wpCoreArgs(args...)...)
}

func (o wordpressPluginOptions) wpDownload(s *scaffold) error {
	stage := s.stageDir
	if err := os.RemoveAll(stage); err != nil {
		return fmt.Errorf("WordPress plugin sync: could not clear staging directory %s: %w", stage, err)
	}
	if err := os.MkdirAll(stage, 0o755); err != nil {
		return fmt.Errorf("WordPress plugin sync: could not create staging directory %s: %w", stage, err)
	}
	defer func() {
		_ = os.RemoveAll(stage)
		_ = os.Remove(filepath.Dir(stage))
	}()
	args := []string{"core", "download", "--version=" + o.version, "--path=" + stage}
	if err := s.runCommand(stage, "wp", args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI core download failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	if !wordpressPluginCorePresent(stage) {
		return fmt.Errorf("WordPress plugin sync: WP-CLI core download did not produce WordPress core files in %s.", stage)
	}
	return o.promoteWordpressCore(stage)
}

func (o wordpressPluginOptions) promoteWordpressCore(stage string) error {
	entries, err := os.ReadDir(stage)
	if err != nil {
		return err
	}
	backupDir := filepath.Join(stage, ".replace-old")
	// Clear wp-load.php before mutating /app and rename the staged wp-load.php
	// last so any interruption during promote leaves hasCore false and resumes.
	loadPath := filepath.Join(o.appRoot, "wp-load.php")
	if err := os.Remove(loadPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := o.promoteWordpressThemes(stage, backupDir); err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || name == "wp-config.php" || name == "wp-content" || name == "wp-load.php" {
			continue
		}
		src := filepath.Join(stage, name)
		dst := filepath.Join(o.appRoot, name)
		if entry.IsDir() {
			if err := replaceDirectory(src, dst, backupDir); err != nil {
				return err
			}
			continue
		}
		if err := os.Rename(src, dst); err != nil {
			return err
		}
	}
	return os.Rename(filepath.Join(stage, "wp-load.php"), loadPath)
}

func (o wordpressPluginOptions) promoteWordpressThemes(stage, backupDir string) error {
	contentDst := filepath.Join(o.appRoot, "wp-content")
	themesDst := filepath.Join(contentDst, "themes")
	if err := os.MkdirAll(themesDst, 0o755); err != nil {
		return err
	}
	contentIndexSrc := filepath.Join(stage, "wp-content", "index.php")
	contentIndexDst := filepath.Join(contentDst, "index.php")
	if isRegularFile(contentIndexSrc) && !pathExists(contentIndexDst) {
		if err := os.Rename(contentIndexSrc, contentIndexDst); err != nil {
			return err
		}
	}
	themesSrc := filepath.Join(stage, "wp-content", "themes")
	entries, err := os.ReadDir(themesSrc)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	mount := o.mountPath()
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		src := filepath.Join(themesSrc, name)
		dst := filepath.Join(themesDst, name)
		if dst == mount {
			continue
		}
		if entry.IsDir() {
			if err := replaceDirectory(src, dst, backupDir); err != nil {
				return err
			}
			continue
		}
		if err := os.Rename(src, dst); err != nil {
			return err
		}
	}
	return nil
}

func replaceDirectory(src, dst, backupDir string) error {
	if err := os.RemoveAll(backupDir); err != nil {
		return err
	}
	hadDst := pathExists(dst)
	if hadDst {
		if err := os.Rename(dst, backupDir); err != nil {
			return err
		}
	}
	if err := os.Rename(src, dst); err != nil {
		if hadDst {
			_ = os.Rename(backupDir, dst)
		}
		return err
	}
	return os.RemoveAll(backupDir)
}

func (o wordpressPluginOptions) wpConfig(s *scaffold) error {
	args := []string{
		"config", "create",
		"--dbname=" + o.dbName,
		"--dbuser=" + o.dbUser,
		"--dbpass=" + o.dbPass,
		"--dbhost=" + o.dbHost,
		"--extra-php=" + wordpressPluginExtraPHP,
		"--skip-check",
		"--force",
	}
	if err := o.runWp(s, args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI config create failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	if err := o.runWp(s, "config", "set", "WP_DEBUG", "true", "--raw"); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI config set WP_DEBUG failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpSetupPermalinks(s *scaffold) error {
	if err := o.runWpCore(s, "rewrite", "structure", "/%postname%/"); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI rewrite structure failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	htaccess := filepath.Join(o.appRoot, ".htaccess")
	if pathExists(htaccess) {
		return nil
	}
	file, err := os.CreateTemp(o.appRoot, ".htaccess.tmp.")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err := file.Chmod(0o644); err != nil {
		return errors.Join(err, file.Close())
	}
	if _, err := file.WriteString(wordpressPluginHtaccess); err != nil {
		return errors.Join(err, file.Close())
	}
	if err := file.Sync(); err != nil {
		return errors.Join(err, file.Close())
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), htaccess); err != nil {
		return err
	}
	syncDir(o.appRoot)
	return nil
}

func (o wordpressPluginOptions) wpInstall(s *scaffold, admin wordpressPluginAdminRecord) error {
	title := o.appName
	if title == "" {
		title = o.slug
	}
	args := []string{
		"core", "install",
		"--url=" + o.siteURL,
		"--title=" + title,
		"--admin_user=" + admin.User,
		"--admin_password=" + admin.Password,
		"--admin_email=" + admin.Email,
		"--skip-email",
		"--skip-plugins",
		"--skip-themes",
	}
	if err := o.runWp(s, args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI core install failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpUpdateURL(s *scaffold) error {
	if err := o.runWpCore(s, "option", "update", "siteurl", o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI option update siteurl failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	if err := o.runWpCore(s, "option", "update", "home", o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI option update home failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpActivate(s *scaffold) error {
	subcommand := "plugin"
	if o.kind == "theme" {
		subcommand = "theme"
	}
	if err := o.runWp(s, subcommand, "activate", o.slug, "--url="+o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI %s activate failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", subcommand, err)
	}
	return nil
}

func (o wordpressPluginOptions) composerInstall(s *scaffold) error {
	mount := o.mountPath()
	if err := s.runCommand(mount, "composer", "--working-dir="+mount, "install", "--no-interaction"); err != nil {
		return fmt.Errorf("WordPress plugin sync: Composer install failed; fix the Composer error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func printWordpressPluginAdmin(s *scaffold, desired wordpressPluginSyncRecord) error {
	_, err := fmt.Fprintf(
		s.streams.stdout,
		"Installed WordPress at %s.\n\nAdmin URL: %s/wp-admin/\nAdmin username: %s\nAdmin email: %s\nAdmin password: %s\nDebug log: %s/wp-content/debug.log\n\nThis password is generated once and stored in the site volume. lando wordpress-plugin-sync prints it when it installs or reinstalls WordPress. Reset it with: lando wp user update admin --user_pass=NEWPASSWORD\n",
		s.appRoot,
		desired.URL,
		desired.Admin.User,
		desired.Admin.Email,
		desired.Admin.Password,
		s.appRoot,
	)
	return err
}
