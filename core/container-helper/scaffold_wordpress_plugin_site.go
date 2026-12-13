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
	if err := o.runWp(s, o.kind, "activate", o.slug, "--url="+o.siteURL); err != nil {
		return fmt.Errorf("WordPress plugin sync: WP-CLI %s activate failed; fix the WP-CLI error, then rerun lando wordpress-plugin-sync: %w", o.kind, err)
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
