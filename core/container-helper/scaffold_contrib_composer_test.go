package main

import (
	"maps"
	"testing"
)

func TestDesiredContribRequirements(t *testing.T) {
	options, err := parseDrupalContribArgs("lando-"+contribSyncCommand, []string{"module", "example", "11"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name            string
		site, extension contribComposerManifest
		previous        contribSyncRecord
		prod, dev       map[string]string
	}{
		{"defaults", contribComposerManifest{}, contribComposerManifest{}, contribSyncRecord{},
			map[string]string{"drupal/core-recommended": "^11", "drush/drush": "^12.5 || ^13.8"},
			map[string]string{"drupal/core-dev": "^11", "drupal/coder": "*"}},
		{"optional core, skip rules, explicit tools and buckets", contribComposerManifest{Require: map[string]string{"drupal/core-project-message": "^10"}}, contribComposerManifest{
			Name: "drupal/example", Require: map[string]string{"php": "^8.4", "ext-json": "*", "drupal/core": "^10", "drupal/example": "*", "drupal/coder": "^8", "acme/a": "^1"},
			RequireDev: map[string]string{"drush/drush": "^13", "drupal/core-composer-scaffold": "^10", "acme/a": "^2", "acme/b": "^3"}},
			contribSyncRecord{},
			map[string]string{"drupal/core-recommended": "^11", "drupal/core-project-message": "^11", "drupal/coder": "^8", "acme/a": "^1"},
			map[string]string{"drupal/core-dev": "^11", "drush/drush": "^13", "acme/b": "^3"}},
		{"site-owned package stays with the site until a sync manages it",
			contribComposerManifest{Require: map[string]string{"acme/site": "^1", "acme/managed": "^1"}},
			contribComposerManifest{Require: map[string]string{"acme/site": "^2", "acme/managed": "^2"}},
			contribSyncRecord{Version: 1, Require: map[string]string{"acme/managed": "^1"}, RequireDev: map[string]string{}},
			map[string]string{"drupal/core-recommended": "^11", "drush/drush": "^12.5 || ^13.8", "acme/managed": "^2"},
			map[string]string{"drupal/core-dev": "^11", "drupal/coder": "*"}},
		{"without a valid record the extension's requirements win",
			contribComposerManifest{Require: map[string]string{"acme/site": "^1"}},
			contribComposerManifest{Require: map[string]string{"acme/site": "^2"}},
			contribSyncRecord{},
			map[string]string{"drupal/core-recommended": "^11", "drush/drush": "^12.5 || ^13.8", "acme/site": "^2"},
			map[string]string{"drupal/core-dev": "^11", "drupal/coder": "*"}},
		{"site-owned Drush and Coder keep their constraints",
			contribComposerManifest{Require: map[string]string{"drush/drush": "^12"}, RequireDev: map[string]string{"drupal/coder": "^8"}},
			contribComposerManifest{},
			contribSyncRecord{Version: 1, Require: map[string]string{}, RequireDev: map[string]string{}},
			map[string]string{"drupal/core-recommended": "^11"},
			map[string]string{"drupal/core-dev": "^11"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := options.desiredRequirements(tc.site, tc.extension, tc.previous)
			if err != nil || !maps.Equal(got.Require, tc.prod) || !maps.Equal(got.RequireDev, tc.dev) {
				t.Fatalf("desired = %+v, err = %v, want %v / %v", got, err, tc.prod, tc.dev)
			}
		})
	}
}
