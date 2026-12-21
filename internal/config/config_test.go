package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestLoadJSONConfig(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	payload := `{
  "listen": "127.0.0.1",
  "port": 13000,
  "destination": "scripts",
  "target": "n00dles",
  "include": ["*.txt"],
  "ignore": ["vendor", "tmp,*.map"],
  "verbose": true
}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(payload), 0600); err != nil {
		t.Fatal(err)
	}

	file, err := LoadOptional(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if file.Listen != "127.0.0.1" {
		t.Fatalf("listen = %q", file.Listen)
	}
	if file.Port == nil || *file.Port != 13000 {
		t.Fatalf("port = %#v", file.Port)
	}
	if file.Destination == nil || *file.Destination != "scripts" {
		t.Fatalf("destination = %v", file.Destination)
	}
	if file.Target != "n00dles" {
		t.Fatalf("target = %q", file.Target)
	}
	if file.Verbose == nil || !*file.Verbose {
		t.Fatalf("verbose = %#v", file.Verbose)
	}
	if len(file.Include) != 1 || file.Include[0] != "*.txt" {
		t.Fatalf("include = %#v", file.Include)
	}
	if len(file.Ignore) != 2 || file.Ignore[0] != "vendor" || file.Ignore[1] != "tmp,*.map" {
		t.Fatalf("ignore = %#v", file.Ignore)
	}
}

func TestLoadIgnoresHCLConfig(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.hcl"), []byte(`port = 13001`), 0600); err != nil {
		t.Fatal(err)
	}

	file, err := LoadOptional(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if file.Port != nil {
		t.Fatalf("port = %#v", file.Port)
	}
}

func TestLoadInvalidConfigReportsPath(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte("{\"port\":"), 0600); err != nil {
		t.Fatal(err)
	}

	_, err := LoadOptional(filepath.Join(dir, "config.json"))
	if err == nil {
		t.Fatal("expected invalid config error")
	}
	if !strings.Contains(err.Error(), "config.json") {
		t.Fatalf("err = %v", err)
	}
}

func TestLoadRejectsInvalidJSON(t *testing.T) {
	for name, payload := range map[string]string{
		"unknown setting": `{"porrt": 1234}`,
		"wrong type":      `{"port": "1234"}`,
		"multiple values": `{} {}`,
		"null":            `null`,
		"array":           `[]`,
		"empty":           ``,
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "settings.json")
			if err := os.WriteFile(path, []byte(payload), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadFile(path); err == nil || !strings.Contains(err.Error(), strconv.Quote(path)) {
				t.Fatalf("expected error containing path, got %v", err)
			}
		})
	}
}
