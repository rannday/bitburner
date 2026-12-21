package logging

import (
	"bytes"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveLogPathExplicitDirectory(t *testing.T) {
	dir := t.TempDir()

	got, err := ResolveLogPath(dir)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(got) != dir {
		t.Fatalf("dir = %q, want %q", filepath.Dir(got), dir)
	}
	if !strings.HasPrefix(filepath.Base(got), "bbrs_log_") {
		t.Fatalf("basename = %q", filepath.Base(got))
	}
	if !strings.HasSuffix(filepath.Base(got), ".log") {
		t.Fatalf("basename = %q", filepath.Base(got))
	}
}

func TestResolveLogPathCreatesMissingDirectory(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "logs")

	got, err := ResolveLogPath(dir)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(got) != dir {
		t.Fatalf("dir = %q, want %q", filepath.Dir(got), dir)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("expected created directory: %v", err)
	}
}

func TestResolveLogPathRejectsFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "not-a-dir.log")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := ResolveLogPath(file)
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("err = %v", err)
	}
}

func TestResolveLogPathEmpty(t *testing.T) {
	got, err := ResolveLogPath("")
	if err != nil || got != "" {
		t.Fatalf("path = %q, error = %v", got, err)
	}
}

func TestRotatingWriterKeepsRecentBackups(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.log")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	w := &rotatingWriter{path: path, file: f, size: defaultMaxSizeBytes}
	t.Cleanup(func() { _ = w.file.Close() })
	if _, err := w.Write([]byte("new")); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "new" {
		t.Fatalf("new log = %q, %v", got, err)
	}
	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatal(err)
	}
}

func TestConfigureTerminalAndOptionalFile(t *testing.T) {
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	var terminal bytes.Buffer
	if _, err := Configure("", slog.LevelInfo, &terminal); err != nil {
		t.Fatal(err)
	}
	slog.Info("terminal only")
	if !strings.Contains(terminal.String(), "terminal only") {
		t.Fatal(terminal.String())
	}
	path := filepath.Join(t.TempDir(), "output.log")
	closeLog, err := Configure(path, slog.LevelInfo, &terminal)
	if err != nil {
		t.Fatal(err)
	}
	defer closeLog()
	slog.Info("both outputs")
	data, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(data), "both outputs") || !strings.Contains(terminal.String(), "both outputs") {
		t.Fatalf("file = %q, terminal = %q, err = %v", data, terminal.String(), err)
	}
}

func TestConfigureFileFailureKeepsTerminalLogger(t *testing.T) {
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	var terminal bytes.Buffer
	if _, err := Configure("", slog.LevelInfo, &terminal); err != nil {
		t.Fatal(err)
	}
	if _, err := Configure(filepath.Join(t.TempDir(), "missing", "output.log"), slog.LevelInfo, &terminal); err == nil {
		t.Fatal("expected file error")
	}
	slog.Warn("still logging")
	if !strings.Contains(terminal.String(), "still logging") {
		t.Fatal(terminal.String())
	}
}
