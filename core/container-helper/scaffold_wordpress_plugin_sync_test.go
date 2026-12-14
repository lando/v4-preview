package main

import (
	"path/filepath"
	"testing"
)

func TestWordpressPluginSyncActivatesChangedExtension(t *testing.T) {
	const pluginHeader = "<?php\n/** Plugin Name: Example */\n"
	for _, tc := range []struct {
		name, kind, slug, file, header string
	}{
		{"slug change", "plugin", "renamed", "example.php", pluginHeader},
		{"type change", "theme", "example", "style.css", "/*\nTheme Name: Example\n*/\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWordpressPluginFixture(t)
			wordpressPluginTestMount(t, f, "plugin", "example", "example.php", pluginHeader)
			if code := runWordpressPluginSyncArgs(t, f, "plugin", "example", "latest"); code != 0 {
				t.Fatalf("initial sync exited %d: %s", code, f.stderr.String())
			}

			wordpressPluginTestMount(t, f, tc.kind, tc.slug, tc.file, tc.header)
			f.env["LANDO_TEST_WP_MODE"] = "fail-download"
			if code := runWordpressPluginSyncArgs(t, f, tc.kind, tc.slug, "latest"); code != 0 {
				t.Fatalf("changed extension sync exited %d: %s", code, f.stderr.String())
			}
			assertFileText(t, filepath.Join(f.appRoot, ".lando-wp-active"), tc.kind+":"+tc.slug+"\n")

			clearWordpressPluginCalls(t, f)
			if code := runWordpressPluginSyncArgs(t, f, tc.kind, tc.slug, "latest"); code != 0 {
				t.Fatalf("unchanged extension sync exited %d: %s", code, f.stderr.String())
			}
			assertWordpressPluginCalls(t, f)
		})
	}
}
