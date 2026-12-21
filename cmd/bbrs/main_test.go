package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/rannday/bbrs/internal/syncer"
)

func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "bbrs-test-home-")
	if err != nil {
		panic(err)
	}
	_ = os.Setenv("HOME", home)
	_ = os.Setenv("USERPROFILE", home)
	code := m.Run()
	_ = os.RemoveAll(home)
	os.Exit(code)
}

type fakeRemoteClient struct {
	mu           sync.Mutex
	connected    bool
	disconnected chan struct{}
	handler      func(error)
	closed       bool
}

func newFakeRemoteClient(connected bool) *fakeRemoteClient {
	client := &fakeRemoteClient{
		connected:    connected,
		disconnected: make(chan struct{}),
	}
	if !connected {
		close(client.disconnected)
		client.closed = true
	}
	return client
}

func (client *fakeRemoteClient) Connected() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.connected
}

func (client *fakeRemoteClient) Disconnected() <-chan struct{} {
	return client.disconnected
}

func (client *fakeRemoteClient) Close(websocket.StatusCode, string) error {
	return nil
}

func (client *fakeRemoteClient) SetDisconnectHandler(handler func(error)) {
	client.mu.Lock()
	client.handler = handler
	client.mu.Unlock()
}

func (client *fakeRemoteClient) MarkDisconnected(err error) bool {
	client.mu.Lock()
	if !client.connected {
		client.mu.Unlock()
		return false
	}
	client.connected = false
	if !client.closed {
		close(client.disconnected)
		client.closed = true
	}
	handler := client.handler
	client.mu.Unlock()
	if handler != nil {
		handler(err)
	}
	return true
}

func (client *fakeRemoteClient) GetAllFileMetadata(context.Context, string) ([]syncer.FileMetadata, error) {
	return nil, errors.New("unexpected GetAllFileMetadata")
}

func (client *fakeRemoteClient) PushFile(context.Context, string, string, string) error {
	return errors.New("unexpected PushFile")
}

func (client *fakeRemoteClient) DeleteFile(context.Context, string, string) error {
	return errors.New("unexpected DeleteFile")
}

func setupTestLogger(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := &bytes.Buffer{}
	handler := slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})
	previous := slog.Default()
	slog.SetDefault(slog.New(handler))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return buf
}

func testOptions(t *testing.T) syncer.Options {
	t.Helper()
	patterns, err := syncer.NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	ignored, err := syncer.NewIgnoredPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	return syncer.Options{
		Source:   t.TempDir(),
		Host:     "home",
		Patterns: patterns,
		Ignored:  ignored,
		State:    syncer.NewState(),
	}
}

func writeSourceConfig(t *testing.T, source, payload string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(source, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, ".bbrs.json"), []byte(payload), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestParseConfigDefaultValues(t *testing.T) {
	source := t.TempDir()
	cfg, err := parseConfig([]string{"-s", source}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Source != filepath.Clean(source) {
		t.Fatalf("source = %q, want %q", cfg.Source, filepath.Clean(source))
	}
	if cfg.Listen != "127.0.0.1" {
		t.Fatalf("listen = %q", cfg.Listen)
	}
	if cfg.Port != 12525 {
		t.Fatalf("port = %d", cfg.Port)
	}
	if cfg.Target != "home" {
		t.Fatalf("target = %q", cfg.Target)
	}
	if cfg.Destination != "bbrs" {
		t.Fatalf("destination = %q", cfg.Destination)
	}
	if cfg.Verbose {
		t.Fatal("verbose enabled by default")
	}
}

func TestRunVersionFlagsPrintWithoutSource(t *testing.T) {
	var outputs []string
	for _, flag := range []string{"-v", "--version"} {
		var output bytes.Buffer
		if err := run([]string{flag}, os.Stdin, &output, &bytes.Buffer{}); err != nil {
			t.Fatalf("%s: %v", flag, err)
		}
		if !strings.HasSuffix(output.String(), "\n") {
			t.Fatalf("%s version output = %q", flag, output.String())
		}
		outputs = append(outputs, output.String())
	}
	if outputs[0] != outputs[1] {
		t.Fatalf("-v output = %q, --version output = %q", outputs[0], outputs[1])
	}
}

func TestParseConfigRequiresSource(t *testing.T) {
	_, err := parseConfig(nil, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "--source is required") {
		t.Fatalf("err = %v", err)
	}
}

func TestParseConfigAllowsExplicitListenAddress(t *testing.T) {
	source := t.TempDir()
	cfg, err := parseConfig([]string{"-s", source, "--listen", "0.0.0.0"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != "0.0.0.0" {
		t.Fatalf("listen = %q", cfg.Listen)
	}
}

func TestParseConfigLoadsFileDefaults(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	payload := `{
  "port": 13010,
  "destination": "scripts",
  "target": "n00dles",
  "include": ["*.txt", "*.ns"],
  "ignore": ["dist", "tmp,*.map"],
  "verbose": true
}`
	writeSourceConfig(t, source, payload)

	cfg, err := parseConfig([]string{"-s", source}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 13010 {
		t.Fatalf("port = %d", cfg.Port)
	}
	if cfg.Destination != "scripts" {
		t.Fatalf("destination = %q", cfg.Destination)
	}
	if cfg.Target != "n00dles" {
		t.Fatalf("target = %q", cfg.Target)
	}
	if !cfg.Verbose {
		t.Fatal("verbose not set from config")
	}
	if len(cfg.Include) != 2 || cfg.Include[0] != "*.txt" || cfg.Include[1] != "*.ns" {
		t.Fatalf("include = %#v", cfg.Include)
	}
	if len(cfg.Ignore) != 2 || cfg.Ignore[0] != "dist" || cfg.Ignore[1] != "tmp,*.map" {
		t.Fatalf("ignore = %#v", cfg.Ignore)
	}
}

func TestEnvironmentIgnored(t *testing.T) {
	source := t.TempDir()
	t.Setenv("BBRS_PORT", "13004")
	t.Setenv("BBRS_SOURCE", source)
	cfg, err := parseConfig([]string{"-s", source}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 12525 {
		t.Fatalf("port = %d", cfg.Port)
	}
	if _, err := parseConfig(nil, &bytes.Buffer{}); err == nil {
		t.Fatal("source environment variable must be ignored")
	}
}

func TestParseConfigExplicitFlagsOverrideFileConfig(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	payload := `{
  "listen": "0.0.0.0",
  "port": 13010,
  "destination": "scripts",
  "target": "n00dles",
  "include": ["cfg.txt"],
  "ignore": ["cfg-ignore"],
  "verbose": true
}`
	writeSourceConfig(t, source, payload)

	cfg, err := parseConfig([]string{
		"-s", source,
		"--listen", "127.0.0.1",
		"--port", "12525",
		"--destination", "bbrs",
		"--target", "home",
		"--include", "cli.txt",
		"--include", "cli.ns",
		"--ignore", "cli-ignore",
		"--verbose=false",
	}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != "127.0.0.1" {
		t.Fatalf("listen = %q", cfg.Listen)
	}
	if cfg.Port != 12525 {
		t.Fatalf("port = %d", cfg.Port)
	}
	if cfg.Destination != "bbrs" {
		t.Fatalf("destination = %q", cfg.Destination)
	}
	if cfg.Target != "home" {
		t.Fatalf("target = %q", cfg.Target)
	}
	if len(cfg.Include) != 2 || cfg.Include[0] != "cli.txt" || cfg.Include[1] != "cli.ns" {
		t.Fatalf("include = %#v", cfg.Include)
	}
	if len(cfg.Ignore) != 1 || cfg.Ignore[0] != "cli-ignore" {
		t.Fatalf("ignore = %#v", cfg.Ignore)
	}
	if cfg.Verbose {
		t.Fatal("verbose config value overrode explicit CLI false")
	}
}

func TestParseConfigVerboseFlagOverridesFileFalse(t *testing.T) {
	source := t.TempDir()
	dir := filepath.Join(source, ".bbrs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	writeSourceConfig(t, source, `{"verbose": false}`)

	cfg, err := parseConfig([]string{"-s", source, "--verbose"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Verbose {
		t.Fatal("verbose flag did not override config false")
	}
}

func TestParseConfigAcceptsTargetFlags(t *testing.T) {
	source := t.TempDir()
	for _, args := range [][]string{
		{"-s", source, "-t", "n00dles"},
		{"-s", source, "--target", "n00dles"},
	} {
		cfg, err := parseConfig(args, &bytes.Buffer{})
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Target != "n00dles" {
			t.Fatalf("%v target = %q", args, cfg.Target)
		}
	}
}

func TestParseConfigAcceptsRepeatedAndCommaSeparatedInclude(t *testing.T) {
	source := t.TempDir()
	cfg, err := parseConfig([]string{"-s", source, "--include", "*.txt,*.ns", "--include", "*.script"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Include) != 2 || cfg.Include[0] != "*.txt,*.ns" || cfg.Include[1] != "*.script" {
		t.Fatalf("include = %#v", cfg.Include)
	}
}

func TestParseConfigAcceptsRepeatedAndCommaSeparatedIgnore(t *testing.T) {
	source := t.TempDir()
	cfg, err := parseConfig([]string{"-s", source, "--ignore", "dist,tmp", "--ignore", "*.map"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Ignore) != 2 || cfg.Ignore[0] != "dist,tmp" || cfg.Ignore[1] != "*.map" {
		t.Fatalf("ignore = %#v", cfg.Ignore)
	}
}

func TestParseConfigNormalizesDestination(t *testing.T) {
	source := t.TempDir()
	cfg, err := parseConfig([]string{"-s", source, "-d", "scripts/batch/"}, &bytes.Buffer{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Destination != "scripts/batch" {
		t.Fatalf("destination = %q", cfg.Destination)
	}
}

func TestParseConfigRejectsUnsafeDestination(t *testing.T) {
	source := t.TempDir()
	_, err := parseConfig([]string{"-s", source, "-d", "../escape"}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "invalid destination") {
		t.Fatalf("err = %v", err)
	}
}

func TestHelpShowsOptionsOnly(t *testing.T) {
	var output bytes.Buffer
	_, err := parseConfig([]string{"--help"}, &output)
	if err != flag.ErrHelp {
		t.Fatalf("err = %v", err)
	}
	text := output.String()
	for _, line := range strings.Split(text, "\n") {
		if strings.HasSuffix(strings.TrimSpace(line), ".") {
			t.Fatalf("help line ends with a period: %q", line)
		}
	}
	for _, want := range []string{"-c, --config", "-s, --source               Source directory", "-d, --destination          Destination directory - Default '/bbrs/'", "--verbose"} {
		if !strings.Contains(text, want) {
			t.Fatalf("help missing %q", want)
		}
	}
	for _, removed := range []string{"--delete", "Configuration precedence:", "Config file:", "Persistent cache:", "Include examples:", "Ignore examples:", "Logging:"} {
		if strings.Contains(text, removed) {
			t.Fatalf("help contains %q", removed)
		}
	}
}

func TestDeleteSettingsAreRejected(t *testing.T) {
	source := t.TempDir()
	if _, err := parseConfig([]string{"--source", source, "--delete"}, &bytes.Buffer{}); err == nil {
		t.Fatal("--delete should be rejected")
	}
	writeSourceConfig(t, source, `{"delete": true}`)
	if _, err := parseConfig([]string{"--source", source}, &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "delete") {
		t.Fatalf("config error = %v", err)
	}
}

func TestParseConfigRejectsNonDirectorySource(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := parseConfig([]string{"--source", file}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "is not a directory") {
		t.Fatalf("err = %v", err)
	}
}

func TestNoActivePingLoop(t *testing.T) {
	for _, file := range []string{"main.go", filepath.Join("..", "..", "internal", "bitburner", "client.go")} {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		text := string(data)
		if strings.Contains(text, ".Ping(") || strings.Contains(text, "failed to ping") {
			t.Fatalf("%s still contains active ping handling", file)
		}
	}
}

func TestStartupFileChangeWaitsForFirstConnectionWithoutRPC(t *testing.T) {
	output := setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	calls := 0
	app.syncFn = func(context.Context, syncer.RemoteAPI, syncer.Options, syncer.ChangeSet) (syncer.Result, error) {
		calls++
		return syncer.Result{}, nil
	}

	app.triggerSync("local file change")
	app.triggerSync("local file change")
	waitForSyncWorker(t, app)

	if calls != 0 {
		t.Fatalf("sync calls = %d, want 0", calls)
	}
	if got := strings.Count(output.String(), "waiting for Bitburner to connect"); got != 1 {
		t.Fatalf("waiting log count = %d, output:\n%s", got, output.String())
	}
	if strings.Contains(output.String(), "Bitburner disconnected; sync pending") {
		t.Fatalf("unexpected disconnected log before first connection:\n%s", output.String())
	}
}

func TestDisconnectedAfterPriorConnectionMarksPendingWithoutRPC(t *testing.T) {
	output := setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	calls := 0
	app.syncFn = func(context.Context, syncer.RemoteAPI, syncer.Options, syncer.ChangeSet) (syncer.Result, error) {
		calls++
		return syncer.Result{}, nil
	}
	app.markConnected()

	app.triggerSync("local file change")
	app.triggerSync("local file change")
	waitForSyncWorker(t, app)

	if calls != 0 {
		t.Fatalf("sync calls = %d, want 0", calls)
	}
	if got := strings.Count(output.String(), "Bitburner disconnected; sync pending"); got != 1 {
		t.Fatalf("pending log count = %d, output:\n%s", got, output.String())
	}
	if strings.Contains(output.String(), "waiting for Bitburner to connect") {
		t.Fatalf("unexpected waiting log after prior connection:\n%s", output.String())
	}
}

func TestFirstConnectionRunsFullSyncAndClearsPending(t *testing.T) {
	output := setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	calls := 0
	app.syncFn = func(context.Context, syncer.RemoteAPI, syncer.Options, syncer.ChangeSet) (syncer.Result, error) {
		calls++
		return syncer.Result{Summary: syncer.Summary{Uploaded: 2}}, nil
	}

	app.triggerSync("local file change")
	client := newFakeRemoteClient(true)
	if !app.setClient(client) {
		t.Fatal("setClient failed")
	}
	app.markConnected()
	app.triggerSync("Bitburner connection")
	waitForSyncWorker(t, app)

	if calls != 1 {
		t.Fatalf("sync calls = %d, want 1", calls)
	}
	text := output.String()
	if !strings.Contains(text, "sync complete") || !strings.Contains(text, "uploaded=2") {
		t.Fatalf("missing sync complete log:\n%s", text)
	}
	app.workerMu.Lock()
	defer app.workerMu.Unlock()
	if app.pending != nil {
		t.Fatal("pending job still set")
	}
	if app.disconnectedPendingLogged {
		t.Fatal("disconnectedPendingLogged still true")
	}
	if app.waitingForConnectionLogged {
		t.Fatal("waitingForConnectionLogged still true")
	}
}

func TestReconnectRunsFullSyncAndClearsPending(t *testing.T) {
	output := setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	calls := 0
	app.syncFn = func(context.Context, syncer.RemoteAPI, syncer.Options, syncer.ChangeSet) (syncer.Result, error) {
		calls++
		return syncer.Result{Summary: syncer.Summary{Uploaded: 3}}, nil
	}
	app.markConnected()

	app.triggerSync("local file change")
	client := newFakeRemoteClient(true)
	if !app.setClient(client) {
		t.Fatal("setClient failed")
	}
	app.markConnected()
	app.triggerSync("Bitburner connection")
	waitForSyncWorker(t, app)

	if calls != 1 {
		t.Fatalf("sync calls = %d, want 1", calls)
	}
	text := output.String()
	if !strings.Contains(text, "sync complete") || !strings.Contains(text, "uploaded=3") {
		t.Fatalf("missing sync complete log:\n%s", text)
	}
	app.workerMu.Lock()
	defer app.workerMu.Unlock()
	if app.pending != nil {
		t.Fatal("pending job still set")
	}
	if app.disconnectedPendingLogged {
		t.Fatal("disconnectedPendingLogged still true")
	}
}

func TestOverlappingSyncRequestsAreCoalesced(t *testing.T) {
	setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	client := newFakeRemoteClient(true)
	if !app.setClient(client) {
		t.Fatal("setClient failed")
	}

	started := make(chan int, 2)
	release := make(chan struct{})
	done := make(chan struct{})
	var mu sync.Mutex
	calls := 0
	running := 0
	maxRunning := 0
	app.syncFn = func(context.Context, syncer.RemoteAPI, syncer.Options, syncer.ChangeSet) (syncer.Result, error) {
		mu.Lock()
		calls++
		call := calls
		running++
		if running > maxRunning {
			maxRunning = running
		}
		mu.Unlock()

		started <- call
		if call == 1 {
			<-release
		}

		mu.Lock()
		running--
		mu.Unlock()
		return syncer.Result{Summary: syncer.Summary{Uploaded: call}}, nil
	}

	go func() {
		app.triggerSync("first")
		close(done)
	}()
	if call := <-started; call != 1 {
		t.Fatalf("first call = %d", call)
	}

	app.triggerSync("second")
	close(release)
	if call := <-started; call != 2 {
		t.Fatalf("second call = %d", call)
	}
	<-done
	waitForSyncWorker(t, app)

	mu.Lock()
	defer mu.Unlock()
	if calls != 2 {
		t.Fatalf("calls = %d, want 2", calls)
	}
	if maxRunning != 1 {
		t.Fatalf("maxRunning = %d, want 1", maxRunning)
	}
}

func TestConnectionLostLoggingOncePerDisconnect(t *testing.T) {
	output := setupTestLogger(t)
	app := newApp(context.Background(), testOptions(t))
	client := newFakeRemoteClient(true)
	client.SetDisconnectHandler(func(err error) {
		app.handleClientDisconnected(client, err)
	})
	if !app.setClient(client) {
		t.Fatal("setClient failed")
	}

	client.MarkDisconnected(errors.New("write failed: use of closed network connection"))
	client.MarkDisconnected(errors.New("again"))

	if got := strings.Count(output.String(), "Bitburner connection lost"); got != 1 {
		t.Fatalf("connection lost log count = %d, output:\n%s", got, output.String())
	}
	if app.activeClient() != nil {
		t.Fatal("active client not cleared")
	}
}

func TestRunOneSyncRespectsContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	setupTestLogger(t)
	app := newApp(ctx, testOptions(t))
	client := newFakeRemoteClient(true)
	if !app.setClient(client) {
		t.Fatal("setClient failed")
	}
	app.syncFn = func(ctx context.Context, _ syncer.RemoteAPI, _ syncer.Options, _ syncer.ChangeSet) (syncer.Result, error) {
		return syncer.Result{}, ctx.Err()
	}

	if app.runOneSync("cancelled", syncer.ChangeSet{}) {
		t.Fatal("expected cancelled sync to fail")
	}
}

func assertHelpOrder(t *testing.T, text string, wants []string) {
	t.Helper()
	last := -1
	for _, want := range wants {
		idx := strings.Index(text, want)
		if idx == -1 {
			t.Fatalf("help missing %q:\n%s", want, text)
		}
		if idx < last {
			t.Fatalf("help option %q out of order:\n%s", want, text)
		}
		last = idx
	}
}

func waitForSyncWorker(t *testing.T, app *app) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		app.workerMu.Lock()
		running := app.running
		app.workerMu.Unlock()
		if !running {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("sync worker still running")
}

func TestExplicitConfigAndCLIOverrides(t *testing.T) {
	source := t.TempDir()
	alternate := t.TempDir()
	path := filepath.Join(t.TempDir(), "settings.json")
	payload := `{"source": ` + strconv.Quote(filepath.ToSlash(source)) + `, "port": 13001}`
	if err := os.WriteFile(path, []byte(payload), 0600); err != nil {
		t.Fatal(err)
	}
	for _, flagName := range []string{"-c", "--config"} {
		cfg, err := parseConfig([]string{flagName, path}, &bytes.Buffer{})
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Source != source || cfg.Port != 13001 {
			t.Fatalf("cfg = %#v", cfg)
		}
		cfg, err = parseConfig([]string{flagName, path, "-s", alternate, "--port", "13002"}, &bytes.Buffer{})
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Source != alternate || cfg.Port != 13002 {
			t.Fatalf("cfg = %#v", cfg)
		}
	}
	if _, err := parseConfig([]string{"-c", path + ".missing"}, &bytes.Buffer{}); err == nil {
		t.Fatal("missing explicit file accepted")
	}
}

func TestUserProjectAndCLIConfigPrecedence(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := os.MkdirAll(filepath.Join(home, ".config"), 0700); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	source := filepath.Join(root, "src")
	if err := os.MkdirAll(source, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	userConfig := `{"source":` + strconv.Quote(filepath.ToSlash(source)) + `,"port":10001,"target":"user"}`
	if err := os.WriteFile(filepath.Join(home, ".config", "bbrs.json"), []byte(userConfig), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".bbrs.json"), []byte(`{"port":10002,"target":"project"}`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := parseConfig(nil, &bytes.Buffer{})
	if err != nil || cfg.Source != source || cfg.Port != 10002 || cfg.Target != "project" {
		t.Fatalf("config = %+v, err = %v", cfg, err)
	}
	cfg, err = parseConfig([]string{"--port", "10003"}, &bytes.Buffer{})
	if err != nil || cfg.Port != 10003 || cfg.Target != "project" {
		t.Fatalf("config = %+v, err = %v", cfg, err)
	}
	explicit := filepath.Join(t.TempDir(), "explicit.json")
	if err := os.WriteFile(explicit, []byte(`{"target":"explicit"}`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err = parseConfig([]string{"--config", explicit}, &bytes.Buffer{})
	if err != nil || cfg.Port != 10001 || cfg.Target != "explicit" {
		t.Fatalf("config = %+v, err = %v", cfg, err)
	}
	if _, err := parseConfig([]string{"--log-dir", "unused"}, &bytes.Buffer{}); err == nil {
		t.Fatal("removed log-dir option accepted")
	}
}

func TestProjectConfigSuppliesSourceFromWorkingDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := t.TempDir()
	source := filepath.Join(root, "src")
	if err := os.MkdirAll(source, 0700); err != nil {
		t.Fatal(err)
	}
	writeSourceConfig(t, root, `{"source":`+strconv.Quote(filepath.ToSlash(source))+`,"port":13001}`)
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	cfg, err := parseConfig(nil, &bytes.Buffer{})
	if err != nil || cfg.Source != source || cfg.Port != 13001 {
		t.Fatalf("config=%+v error=%v", cfg, err)
	}
}

func TestProjectConfigEmptyListsOverrideUserLists(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := os.MkdirAll(filepath.Join(home, ".config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "bbrs.json"), []byte(`{"include":["*.txt"],"ignore":["vendor"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	source := t.TempDir()
	writeSourceConfig(t, source, `{"include":[],"ignore":[]}`)
	cfg, err := parseConfig([]string{"-s", source}, &bytes.Buffer{})
	if err != nil || len(cfg.Include) != 0 || len(cfg.Ignore) != 0 {
		t.Fatalf("config=%+v error=%v", cfg, err)
	}
}

func TestProjectConfigCanSetRootDestination(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := os.MkdirAll(filepath.Join(home, ".config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "bbrs.json"), []byte(`{"destination":"scripts"}`), 0600); err != nil {
		t.Fatal(err)
	}
	source := t.TempDir()
	writeSourceConfig(t, source, `{"destination":""}`)
	cfg, err := parseConfig([]string{"-s", source}, &bytes.Buffer{})
	if err != nil || cfg.Destination != "" {
		t.Fatalf("destination=%q error=%v", cfg.Destination, err)
	}
}
