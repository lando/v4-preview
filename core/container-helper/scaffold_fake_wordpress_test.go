package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFakeWpProcess(t *testing.T) {
	if os.Getenv("LANDO_TEST_FAKE") != "wp" {
		return
	}
	os.Exit(runFakeWp(argsAfterSeparator(os.Args)))
}

func TestFakeWordpressComposerProcess(t *testing.T) {
	if os.Getenv("LANDO_TEST_FAKE") != "wordpress-composer" {
		return
	}
	os.Exit(runFakeWordpressComposer(argsAfterSeparator(os.Args)))
}

func runFakeWp(args []string) int {
	env := envMap(os.Environ())
	if err := logJSONCall(env["LANDO_TEST_COMPOSER_LOG"], args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	path := wpFlag(args, "path")
	if path == "" {
		path = env["LANDO_WORDPRESS_PLUGIN_APP_ROOT"]
	}
	positional := wpPositionals(args)
	if len(positional) == 0 {
		return 2
	}
	if env["LANDO_TEST_WP_MODE"] == "fail-download" && positional[0] == "core" && len(positional) > 1 && positional[1] == "download" {
		return 1
	}
	if env["LANDO_TEST_WP_MODE"] == "db-error" && positional[0] == "core" && len(positional) > 1 && positional[1] == "is-installed" {
		fmt.Fprintln(os.Stderr, "Error: Error establishing a database connection.")
		return 1
	}
	switch positional[0] {
	case "core":
		if len(positional) < 2 {
			return 2
		}
		switch positional[1] {
		case "download":
			return fakeWpDownload(path)
		case "is-installed":
			return fakeWpIsInstalled(path)
		case "install":
			return fakeWpInstall(path, args)
		case "update-db":
			return 0
		}
	case "config":
		if len(positional) > 1 && positional[1] == "create" {
			return fakeWpConfigCreate(path, args)
		}
		if len(positional) >= 4 && positional[1] == "set" {
			return fakeWpConfigSet(path, positional[2], positional[3])
		}
	case "rewrite":
		if len(positional) >= 3 && positional[1] == "structure" {
			return writeMode(filepath.Join(path, ".lando-wp-permalink"), positional[2]+"\n", 0o644)
		}
	case "option":
		if len(positional) >= 4 && positional[1] == "update" {
			return fakeWpOptionUpdate(path, positional[2], positional[3])
		}
	case "plugin", "theme":
		if len(positional) >= 3 && positional[1] == "activate" {
			return fakeWpActivate(path, positional[0], positional[2])
		}
	}
	return 2
}

func runFakeWordpressComposer(args []string) int {
	env := envMap(os.Environ())
	if err := logJSONCall(env["LANDO_TEST_COMPOSER_LOG"], args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	workingDir := ""
	for _, arg := range args {
		if strings.HasPrefix(arg, "--working-dir=") {
			workingDir = strings.TrimPrefix(arg, "--working-dir=")
		}
	}
	if workingDir == "" {
		workingDir = env["LANDO_WORDPRESS_PLUGIN_APP_ROOT"]
	}
	if err := os.MkdirAll(filepath.Join(workingDir, "vendor", "bin"), 0o755); err != nil {
		return 2
	}
	if err := os.WriteFile(filepath.Join(workingDir, "vendor", "autoload.php"), []byte("<?php\n"), 0o644); err != nil {
		return 2
	}
	return writeMode(filepath.Join(workingDir, "vendor", "bin", "phpunit"), "#!/bin/sh\n", 0o755)
}

func logJSONCall(path string, args []string) error {
	if path == "" {
		return nil
	}
	log, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	encodeErr := json.NewEncoder(log).Encode(args)
	return joinErr(encodeErr, log.Close())
}

func joinErr(a, b error) error {
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	return fmt.Errorf("%v; %v", a, b)
}

func wpFlag(args []string, name string) string {
	prefix := "--" + name + "="
	for _, arg := range args {
		if strings.HasPrefix(arg, prefix) {
			return strings.TrimPrefix(arg, prefix)
		}
	}
	return ""
}

func wpPositionals(args []string) []string {
	var positional []string
	for _, arg := range args {
		if !strings.HasPrefix(arg, "-") {
			positional = append(positional, arg)
		}
	}
	return positional
}

func fakeWpDownload(path string) int {
	for name, body := range map[string]string{
		"wp-load.php":                                  "<?php // wp-load\n",
		"index.php":                                    "<?php // index\n",
		"wp-admin/index.php":                           "<?php // wp-admin\n",
		"wp-includes/version.php":                      "<?php $wp_version = '6.7.1';\n",
		"wp-content/index.php":                         "<?php // silence\n",
		"wp-content/themes/index.php":                  "<?php // silence\n",
		"wp-content/themes/twentytwentyfive/style.css": "/*\nTheme Name: Twenty Twenty-Five\n*/\n",
		"wp-content/plugins/akismet/akismet.php":       "<?php\n/* Plugin Name: Akismet */\n",
		"wp-content/plugins/hello.php":                 "<?php\n/* Plugin Name: Hello Dolly */\n",
	} {
		target := filepath.Join(path, name)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return 2
		}
		if err := os.WriteFile(target, []byte(body), 0o644); err != nil {
			return 2
		}
	}
	return 0
}

func fakeWpConfigCreate(path string, args []string) int {
	body := fmt.Sprintf(
		"<?php\ndefine('DB_NAME', '%s');\ndefine('DB_USER', '%s');\ndefine('DB_PASSWORD', '%s');\ndefine('DB_HOST', '%s');\ndefine('WP_DEBUG', false);\n%s",
		wpFlag(args, "dbname"),
		wpFlag(args, "dbuser"),
		wpFlag(args, "dbpass"),
		wpFlag(args, "dbhost"),
		wpFlag(args, "extra-php"),
	)
	return writeMode(filepath.Join(path, "wp-config.php"), body, 0o644)
}

func fakeWpConfigSet(path, name, value string) int {
	configPath := filepath.Join(path, "wp-config.php")
	data, err := os.ReadFile(configPath)
	if err != nil {
		return 1
	}
	target := "define('" + name + "', false);"
	replacement := "define('" + name + "', " + value + ");"
	body := string(data)
	if strings.Contains(body, target) {
		body = strings.Replace(body, target, replacement, 1)
	} else {
		body += replacement + "\n"
	}
	return writeMode(configPath, body, 0o644)
}

func fakeWpIsInstalled(path string) int {
	installed, err := os.ReadFile(filepath.Join(path, ".lando-wp-installed"))
	if err != nil {
		return 1
	}
	config, err := os.ReadFile(filepath.Join(path, "wp-config.php"))
	if err != nil {
		return 1
	}
	dbname := strings.TrimSpace(string(installed))
	if dbname == "" || !strings.Contains(string(config), "define('DB_NAME', '"+dbname+"')") {
		return 1
	}
	return 0
}

func fakeWpInstall(path string, args []string) int {
	config, err := os.ReadFile(filepath.Join(path, "wp-config.php"))
	if err != nil {
		return 1
	}
	dbname := wpConfigDefine(string(config), "DB_NAME")
	if err := os.WriteFile(filepath.Join(path, ".lando-wp-installed"), []byte(dbname+"\n"), 0o644); err != nil {
		return 2
	}
	admin, _ := json.Marshal(map[string]string{
		"user":     wpFlag(args, "admin_user"),
		"email":    wpFlag(args, "admin_email"),
		"password": wpFlag(args, "admin_password"),
		"url":      wpFlag(args, "url"),
	})
	return writeMode(filepath.Join(path, ".lando-wp-admin.json"), string(admin)+"\n", 0o644)
}

func fakeWpActivate(path, kind, slug string) int {
	dir := "plugins"
	if kind == "theme" {
		dir = "themes"
	}
	if err := requireWordpressPluginAutoload(filepath.Join(path, "wp-content", dir, slug)); err != nil {
		return 1
	}
	return writeMode(filepath.Join(path, ".lando-wp-active"), kind+":"+slug+"\n", 0o644)
}

func requireWordpressPluginAutoload(mount string) error {
	entries, err := os.ReadDir(mount)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".php") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(mount, entry.Name()))
		if err != nil {
			return err
		}
		if !strings.Contains(string(data), "vendor/autoload.php") {
			continue
		}
		if _, err := os.Stat(filepath.Join(mount, "vendor", "autoload.php")); err != nil {
			return err
		}
	}
	return nil
}

func fakeWpOptionUpdate(path, name, value string) int {
	file := filepath.Join(path, ".lando-wp-options.json")
	options := map[string]string{}
	if data, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(data, &options)
	}
	options[name] = value
	data, err := json.Marshal(options)
	if err != nil {
		return 2
	}
	return writeMode(file, string(data)+"\n", 0o644)
}

func wpConfigDefine(config, name string) string {
	needle := "define('" + name + "', '"
	_, rest, ok := strings.Cut(config, needle)
	if !ok {
		return ""
	}
	value, _, ok := strings.Cut(rest, "')")
	if !ok {
		return ""
	}
	return value
}

func writeMode(path, body string, mode os.FileMode) int {
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		return 2
	}
	return 0
}
