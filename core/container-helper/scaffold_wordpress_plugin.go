package main

import (
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const wordpressPluginSyncCommand = "wordpress-plugin-sync"
const wordpressPluginOutputs = "wp-config.php, index.php, wp-load.php, wp-admin, and wp-includes"
const wordpressPluginAdminUser = "admin"

var (
	wordpressPluginSlugPattern     = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
	wordpressPluginVersionPattern  = regexp.MustCompile(`^(latest|[0-9]+(?:\.[0-9]+){0,2})$`)
	wordpressPluginIdentityPattern = regexp.MustCompile(`^[a-z][a-z0-9-]*:[0-9]+(?:\.[0-9]+)*$`)
	wordpressPluginHeader          = regexp.MustCompile("(?i)(?:^|\n)[ \\t/*#@]*Plugin Name:\\s*\\S")
	wordpressThemeHeader           = regexp.MustCompile("(?i)(?:^|\n)[ \\t/*#@]*Theme Name:\\s*\\S")
)

type wordpressPluginOptions struct {
	appRoot    string
	kind       string
	slug       string
	version    string
	siteURL    string
	dbName     string
	dbUser     string
	dbPass     string
	dbHost     string
	dbIdentity string
	appName    string
	password   string
}

func parseWordpressPluginArgs(command string, args []string, env map[string]string) (wordpressPluginOptions, error) {
	for _, arg := range args {
		if strings.HasPrefix(arg, "-") {
			return wordpressPluginOptions{}, fmt.Errorf("%s does not accept the option %s.", command, arg)
		}
	}
	if len(args) != 3 {
		return wordpressPluginOptions{}, fmt.Errorf("Usage: %s <type> <slug> <version>", command)
	}
	switch args[0] {
	case "plugin", "theme":
	default:
		return wordpressPluginOptions{}, errors.New("WordPress plugin type must be plugin or theme.")
	}
	if !wordpressPluginSlugPattern.MatchString(args[1]) {
		return wordpressPluginOptions{}, errors.New("WordPress plugin slug must match the plugin or theme directory, such as my-plugin.")
	}
	if !wordpressPluginVersionPattern.MatchString(args[2]) {
		return wordpressPluginOptions{}, errors.New("WordPress version must be latest or a numeric version such as 6.7.1.")
	}
	root := envValue(env, "LANDO_WORDPRESS_PLUGIN_APP_ROOT")
	if root == "" {
		root = "/app"
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return wordpressPluginOptions{}, err
	}
	o := wordpressPluginOptions{
		appRoot:    root,
		kind:       args[0],
		slug:       args[1],
		version:    args[2],
		siteURL:    strings.TrimRight(envValue(env, "LANDO_SITE_URL"), "/"),
		dbName:     envValue(env, "WORDPRESS_DB_NAME"),
		dbUser:     envValue(env, "WORDPRESS_DB_USER"),
		dbPass:     envValue(env, "WORDPRESS_DB_PASSWORD"),
		dbHost:     envValue(env, "WORDPRESS_DB_HOST"),
		dbIdentity: envValue(env, "WORDPRESS_DB_IDENTITY"),
		appName:    envValue(env, "LANDO_APP_NAME"),
	}
	if o.siteURL == "" || o.dbName == "" || o.dbUser == "" || o.dbHost == "" || o.dbIdentity == "" {
		return wordpressPluginOptions{}, errors.New("WordPress plugin sync needs LANDO_SITE_URL, WORDPRESS_DB_NAME, WORDPRESS_DB_USER, WORDPRESS_DB_HOST, and WORDPRESS_DB_IDENTITY in the appserver environment.")
	}
	if !wordpressPluginIdentityPattern.MatchString(o.dbIdentity) {
		return wordpressPluginOptions{}, errors.New("WordPress database identity must be a type and version such as mariadb:11.4.")
	}
	if _, err := url.ParseRequestURI(o.siteURL); err != nil {
		return wordpressPluginOptions{}, fmt.Errorf("WordPress plugin sync URL is invalid: %s.", o.siteURL)
	}
	return o, nil
}

func (o wordpressPluginOptions) mountPath() string {
	return filepath.Join(o.appRoot, "wp-content", o.kind+"s", o.slug)
}

func runWordpressPluginSync(args []string, streams helperIO, crash func(string)) int {
	o, err := parseWordpressPluginArgs("lando-container-helper "+wordpressPluginSyncCommand, args, streams.env)
	if err != nil {
		return scaffoldResult(err, streams)
	}
	if err := o.checkMount(); err != nil {
		return scaffoldResult(err, streams)
	}
	s := newScaffold(
		wordpressPluginSyncCommand,
		"WordPress plugin",
		wordpressPluginSyncCommand,
		fmt.Sprintf("WordPress site at %s is up to date.", o.appRoot),
		wordpressPluginOutputs,
		o.appRoot,
		streams,
		crash,
	)
	if err := s.acquireLock(); err != nil {
		return scaffoldResult(err, streams)
	}
	defer s.releaseLock()
	return scaffoldResult(convergeWordpressPlugin(o, s), streams)
}

func (o wordpressPluginOptions) checkMount() error {
	mount := o.mountPath()
	info, err := os.Lstat(mount)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) || (err == nil && !info.IsDir()) {
		return fmt.Errorf("The %s is not mounted at %s. If you changed recipe.options.slug or recipe.options.type, run lando restart so the app mount moves, then rerun lando wordpress-plugin-sync.", o.kind, mount)
	}
	if err != nil {
		return err
	}
	const remediation = " Set recipe.options.slug and recipe.options.type (for example, %s) in .lando.yml, run lando restart, then rerun lando wordpress-plugin-sync."
	if o.kind == "theme" {
		style := filepath.Join(mount, "style.css")
		if !isRegularFile(style) {
			return fmt.Errorf("Expected style.css with a Theme Name: header at %s."+remediation, mount, "plugin")
		}
		data, err := os.ReadFile(style)
		if err != nil {
			return err
		}
		if !wordpressThemeHeader.Match(headBytes(data)) {
			return fmt.Errorf("Root style.css at %s must declare a Theme Name: header. Correct the theme header or set recipe.options.slug and recipe.options.type in .lando.yml, run lando restart, then rerun lando wordpress-plugin-sync.", style)
		}
		return nil
	}
	found, err := wordpressPluginHeaderPresent(mount)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("Expected a root PHP file with a Plugin Name: header at %s."+remediation, mount, "theme")
	}
	return nil
}

func wordpressPluginAdminEmail(rawURL string) string {
	parsed, err := url.ParseRequestURI(rawURL)
	if err != nil || parsed.Hostname() == "" {
		return "admin@localhost"
	}
	return "admin@" + parsed.Hostname()
}

func wordpressPluginHeaderPresent(mount string) (bool, error) {
	entries, err := os.ReadDir(mount)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".php") {
			continue
		}
		path := filepath.Join(mount, entry.Name())
		if !isRegularFile(path) {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return false, err
		}
		if wordpressPluginHeader.Match(headBytes(data)) {
			return true, nil
		}
	}
	return false, nil
}

func headBytes(data []byte) []byte {
	if len(data) > 8192 {
		return data[:8192]
	}
	return data
}
