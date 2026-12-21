package logging

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	defaultMaxSizeBytes = 10 * 1024 * 1024
	defaultMaxBackups   = 5
)

// ResolveLogPath prepares the log directory and returns a timestamped path.
func ResolveLogPath(logdir string) (string, error) {
	if logdir == "" {
		return "", nil
	}
	info, err := os.Stat(logdir)
	if err == nil && !info.IsDir() {
		return "", fmt.Errorf("log directory %q is not a directory", logdir)
	}
	if err != nil {
		if !os.IsNotExist(err) {
			return "", fmt.Errorf("stat log directory %q: %w", logdir, err)
		}
		if err := os.MkdirAll(logdir, 0755); err != nil {
			return "", fmt.Errorf("create log directory %q: %w", logdir, err)
		}
	}
	return filepath.Join(logdir, logFileName()), nil
}

func logFileName() string {
	return fmt.Sprintf("bbrs_log_%s.log", time.Now().UTC().Format("20060102T150405"))
}

// Configure installs the global logger with console and rotating file output.
func Configure(logPath string, level slog.Level, terminal io.Writer) (func() error, error) {
	if logPath == "" {
		slog.SetDefault(slog.New(slog.NewTextHandler(terminal, &slog.HandlerOptions{Level: level})))
		return func() error { return nil }, nil
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	writer := &rotatingWriter{path: logPath, file: f, size: info.Size()}
	slog.SetDefault(slog.New(slog.NewTextHandler(io.MultiWriter(terminal, writer), &slog.HandlerOptions{Level: level})))
	return func() error { writer.mu.Lock(); defer writer.mu.Unlock(); return writer.file.Close() }, nil
}

type rotatingWriter struct {
	mu   sync.Mutex
	path string
	file *os.File
	size int64
}

func (w *rotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.size > 0 && w.size+int64(len(p)) > defaultMaxSizeBytes {
		if err := w.file.Close(); err != nil {
			return 0, err
		}
		for i := defaultMaxBackups; i >= 1; i-- {
			old := w.path
			if i > 1 {
				old = fmt.Sprintf("%s.%d", w.path, i-1)
			}
			next := fmt.Sprintf("%s.%d", w.path, i)
			if i == defaultMaxBackups {
				if err := os.Remove(next); err != nil && !os.IsNotExist(err) {
					return 0, err
				}
			}
			if err := os.Rename(old, next); err != nil && !os.IsNotExist(err) {
				return 0, err
			}
		}
		f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			return 0, err
		}
		w.file, w.size = f, 0
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}
