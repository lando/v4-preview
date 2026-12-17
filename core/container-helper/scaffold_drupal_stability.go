package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// An @dev flag reaches only Drush itself. Unreleased Drush depends on
// dev-only packages too, so the site needs minimum-stability dev. Default to
// prefer-stable, but preserve the template or site's explicit choice.
func drupalStabilityEdits(path, drush string) ([][2]string, error) {
	if !strings.Contains(strings.ToLower(drush), "@dev") {
		return nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var fields struct {
		MinimumStability *string         `json:"minimum-stability"`
		PreferStable     json.RawMessage `json:"prefer-stable"`
	}
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, fmt.Errorf("Could not read %s: %w", path, err)
	}
	var edits [][2]string
	if fields.MinimumStability == nil || !strings.EqualFold(*fields.MinimumStability, "dev") {
		edits = append(edits, [2]string{"minimum-stability", "dev"})
	}
	if fields.PreferStable == nil {
		edits = append(edits, [2]string{"prefer-stable", "true"})
	}
	return edits, nil
}

func (s *scaffold) drupalComposerConfig(dir string, edits [][2]string) error {
	for _, edit := range edits {
		if err := s.runCommand(dir, "composer", "--working-dir="+dir, "config", "--no-plugins", "--no-interaction", edit[0], edit[1]); err != nil {
			return fmt.Errorf("could not set %s: %w", edit[0], err)
		}
	}
	return nil
}
