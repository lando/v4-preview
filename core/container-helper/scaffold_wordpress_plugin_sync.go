package main

import (
	"fmt"
	"os/exec"
	"path/filepath"
)

func convergeWordpressPlugin(o wordpressPluginOptions, s *scaffold) error {
	if testPassword := envValue(s.streams.env, "LANDO_TEST_WORDPRESS_ADMIN_PASSWORD"); testPassword != "" {
		o.password = testPassword
	}
	previous := loadWordpressPluginSyncRecord(s.markerPath)
	admin, err := o.desiredAdmin(previous)
	if err != nil {
		return err
	}
	desired := wordpressPluginSyncRecord{
		Version:        1,
		WordPress:      o.version,
		URL:            o.siteURL,
		Database:       o.desiredDatabase(),
		Admin:          admin,
		ComposerDigest: wordpressPluginComposerDigest(o.mountPath()),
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

	versionChanged := previous.valid() && previous.WordPress != desired.WordPress
	dbChanged := previous.valid() && !previous.sameDatabase(desired.Database)
	urlChanged := previous.valid() && previous.URL != desired.URL
	hasCore := wordpressPluginCorePresent(o.appRoot)
	needComposer := desired.ComposerDigest != "" && (previous.ComposerDigest != desired.ComposerDigest || composerMissing)

	if !hasCore || versionChanged {
		if err := o.wpDownload(s, hasCore || versionChanged); err != nil {
			return err
		}
		s.point("wordpress-download")
	}
	if !isRegularFile(filepath.Join(o.appRoot, "wp-config.php")) || dbChanged {
		if err := o.wpConfig(s); err != nil {
			return err
		}
		s.point("wordpress-config")
	}
	if needComposer {
		if err := o.composerInstall(s); err != nil {
			return err
		}
		desired.ComposerDigest = wordpressPluginComposerDigest(o.mountPath())
		s.point("wordpress-composer")
	}
	installed, err := o.wordpressInstalled(s)
	if err != nil {
		return err
	}
	didInstall := false
	if !installed {
		if err := saveWordpressPluginPendingAdmin(s.markerPath, desired.Admin); err != nil {
			return err
		}
		s.point("wordpress-admin")
		if err := o.wpInstall(s, desired.Admin); err != nil {
			return err
		}
		didInstall = true
		s.point("wordpress-install")
	} else if versionChanged {
		if err := o.runWp(s, "core", "update-db"); err != nil {
			return fmt.Errorf("WordPress plugin sync: WP-CLI core update-db failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
		}
	}
	if urlChanged && !didInstall {
		if err := o.wpUpdateURL(s); err != nil {
			return err
		}
		s.point("wordpress-url")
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
	if urlChanged && !versionChanged && !dbChanged && !needComposer {
		_, err := fmt.Fprintf(s.streams.stdout, "Updated WordPress siteurl and home to %s.\n", o.siteURL)
		return err
	}
	_, err = fmt.Fprintf(s.streams.stdout, "Updated WordPress site at %s.\n", o.appRoot)
	return err
}

func wordpressPluginCorePresent(root string) bool {
	return isRegularFile(filepath.Join(root, "wp-load.php")) && isDirectory(filepath.Join(root, "wp-includes"))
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
	command, err := s.scaffoldCommand(o.appRoot, "wp", o.wpArgs("core", "is-installed")...)
	if err != nil {
		return false, err
	}
	err = command.Run()
	if err == nil {
		return true, nil
	}
	if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 1 {
		return false, nil
	}
	return false, fmt.Errorf("WordPress plugin sync: WP-CLI core is-installed failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
}

func (o wordpressPluginOptions) wpArgs(args ...string) []string {
	return append(args, "--path="+o.appRoot)
}

func (o wordpressPluginOptions) runWp(s *scaffold, args ...string) error {
	return s.runCommand(o.appRoot, "wp", o.wpArgs(args...)...)
}

func (o wordpressPluginOptions) wpDownload(s *scaffold, force bool) error {
	args := []string{"core", "download", "--version=" + o.version, "--skip-content"}
	if force {
		args = append(args, "--force")
	}
	if err := o.runWp(s, args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI core download failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpConfig(s *scaffold) error {
	args := []string{
		"config", "create",
		"--dbname=" + o.dbName,
		"--dbuser=" + o.dbUser,
		"--dbpass=" + o.dbPass,
		"--dbhost=" + o.dbHost,
		"--skip-check",
		"--force",
	}
	if err := o.runWp(s, args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI config create failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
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
	}
	if err := o.runWp(s, args...); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI core install failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpUpdateURL(s *scaffold) error {
	if err := o.runWp(s, "option", "update", "siteurl", o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI option update siteurl failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	if err := o.runWp(s, "option", "update", "home", o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI option update home failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", err)
	}
	return nil
}

func (o wordpressPluginOptions) wpActivate(s *scaffold) error {
	subcommand := "plugin"
	if o.kind == "theme" {
		subcommand = "theme"
	}
	if err := o.runWp(s, subcommand, "activate", o.slug); err != nil {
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
		"Installed WordPress at %s.\n\nAdmin username: %s\nAdmin email: %s\nAdmin password: %s\n\nThis password is generated once and stored in the site volume. lando wordpress-plugin-sync prints it when it installs or reinstalls WordPress. Reset it with: lando wp user update admin --user_pass=NEWPASSWORD\n",
		s.appRoot,
		desired.Admin.User,
		desired.Admin.Email,
		desired.Admin.Password,
	)
	return err
}
