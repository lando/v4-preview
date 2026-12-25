package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Keep Composer's normal cache and verification. Only the uninstalled template
// in the private stage can be replayed, before plugins or project hooks run.
func (s *scaffold) downloadDrupalProject(constraint string) error {
	for attempt := 1; ; attempt++ {
		command, err := s.scaffoldCommand(s.appRoot, "composer", "create-project",
			"--no-install", "--no-scripts", "--no-plugins", "--no-interaction",
			"drupal/recommended-project:"+constraint, s.stageDir)
		if err != nil {
			return err
		}
		var diagnostic, stdout composerDiagnostic
		command.Stdout = io.MultiWriter(s.streams.stdout, &stdout)
		command.Stderr = io.MultiWriter(s.streams.stderr, &diagnostic)
		err = command.Run()
		if err == nil {
			return nil
		}
		summary, retry := diagnostic.downloadFailure()
		if summary == "" {
			return err
		}
		exit, ok := err.(*exec.ExitError)
		if !retry || stdout.text.Len() != 0 || stdout.overflow || attempt != 1 || !ok || exit.ExitCode() != 1 {
			return fmt.Errorf("%s: %w", summary, err)
		}
		fmt.Fprintf(s.streams.stderr, "Composer create-project: %s; retrying the Drupal download once.\n", summary)
		if err := os.RemoveAll(s.stageDir); err != nil {
			return err
		}
		if err := os.Mkdir(s.stageDir, 0o755); err != nil {
			return err
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// Mirror stderr to the usual host redactor. Never make a retry decision from
// truncated diagnostics or copy a URL, credential or response into the summary.
type composerDiagnostic struct {
	text     strings.Builder
	overflow bool
}

func (d *composerDiagnostic) Write(p []byte) (int, error) {
	if d.text.Len()+len(p) > 64<<10 {
		d.overflow = true
	}
	if !d.overflow {
		d.text.Write(p)
	}
	return len(p), nil
}

var composerCurlError = regexp.MustCompile(`curl error ([0-9]+) while downloading https://([a-zA-Z0-9.-]+)/`)

// Admit only the complete GitHub dist failure for the template we requested.
// Composer can print the same exception twice, wrapping the second copy to the
// terminal width. Unexpected output, even alongside a timeout, is terminal.
var drupalDownloadProgress = regexp.MustCompile(`^(Creating a "drupal/recommended-project:[^" ]+" project at "[^"]+"|Installing drupal/recommended-project \([0-9.]+\)|- Downloading drupal/recommended-project \([0-9.]+\)|In CurlDownloader\.php line [0-9]+:)$`)
var drupalDistFailure = regexp.MustCompile(`^curlerror(6|7|28)whiledownloadinghttps://api\.github\.com/repos/drupal/recommended-project/zipball/[0-9a-f]{40}:(.+)$`)
var drupalTimeout = regexp.MustCompile(`^Operationtimedoutafter[0-9]+milliseconds(with[0-9]+(outof[0-9]+)?bytesreceived)?$`)
var drupalConnect = regexp.MustCompile(`^Failedtoconnecttoapi\.github\.comport443after[0-9]+ms:(Couldn'tconnecttoserver|Connectionrefused)$`)

func transientDrupalDist(text string) bool {
	if !strings.HasSuffix(text, "\n") {
		return false
	}
	var failure string
	var exception strings.Builder
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		switch {
		case line == "":
			continue
		case strings.HasPrefix(line, "Failed to download drupal/recommended-project from dist: "):
			if failure != "" || exception.Len() > 0 {
				return false
			}
			failure = strings.Join(strings.Fields(strings.TrimPrefix(line, "Failed to download drupal/recommended-project from dist: ")), "")
		case drupalDownloadProgress.MatchString(line) && exception.Len() == 0:
			continue
		default:
			exception.WriteString(strings.Join(strings.Fields(line), ""))
		}
	}
	if failure != "" && exception.Len() > 0 && failure != exception.String() {
		return false
	}
	if failure == "" {
		failure = exception.String()
	}
	match := drupalDistFailure.FindStringSubmatch(failure)
	if match == nil {
		return false
	}
	switch match[1] {
	case "6":
		return match[2] == "Couldnotresolvehost:api.github.com"
	case "7":
		return drupalConnect.MatchString(match[2])
	case "28":
		return drupalTimeout.MatchString(match[2])
	}
	return false
}

func (d *composerDiagnostic) downloadFailure() (string, bool) {
	text := d.text.String()
	match := composerCurlError.FindStringSubmatch(text)
	if match == nil {
		return "", false
	}
	summary := fmt.Sprintf("curl error %s downloading from %s", match[1], match[2])
	return summary, !d.overflow && transientDrupalDist(text)
}
