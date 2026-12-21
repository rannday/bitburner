package syncer

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestDefaultPatternsIncludeJSAndTS(t *testing.T) {
	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	if !patterns.Match("main.js") {
		t.Fatal("default patterns did not include .js")
	}
	if !patterns.Match("main.ts") {
		t.Fatal("default patterns did not include .ts")
	}
}

func TestDefaultPatternsExcludeDeclarationTypes(t *testing.T) {
	patterns, err := NewPatterns([]string{"*.d.ts", "*.ts"})
	if err != nil {
		t.Fatal(err)
	}
	if patterns.Match("types.d.ts") {
		t.Fatal("*.d.ts should always be excluded")
	}
}

func TestPatternExpandsDefaults(t *testing.T) {
	patterns, err := NewPatterns([]string{"*.txt"})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"main.js", "main.ts", "notes.txt"} {
		if !patterns.Match(name) {
			t.Fatalf("%s did not match", name)
		}
	}
}

func TestRepeatedPatternsWork(t *testing.T) {
	patterns, err := NewPatterns([]string{"*.script", "*.txt"})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"old.script", "notes.txt"} {
		if !patterns.Match(name) {
			t.Fatalf("%s did not match", name)
		}
	}
}

func TestCommaSeparatedPatternsWork(t *testing.T) {
	patterns, err := NewPatterns([]string{"*.script,*.txt"})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"old.script", "notes.txt"} {
		if !patterns.Match(name) {
			t.Fatalf("%s did not match", name)
		}
	}
}

func TestUnsafeRemotePathsRejected(t *testing.T) {
	for _, path := range []string{"/main.js", "../main.js", "scripts/../main.js", `C:\main.js`, "C:/main.js", ""} {
		if _, err := NormalizeRemoteFilePath(path); err == nil {
			t.Fatalf("%q accepted", path)
		}
	}
}

func mustIgnored(t *testing.T, extra []string) IgnoredPatterns {
	t.Helper()
	ignored, err := NewIgnoredPatterns(extra)
	if err != nil {
		t.Fatal(err)
	}
	return ignored
}

func TestPathNormalizationConvertsBackslashes(t *testing.T) {
	got, err := NormalizeRemoteFilePath(`scripts\batch\main.js`)
	if err != nil {
		t.Fatal(err)
	}
	if got != "scripts/batch/main.js" {
		t.Fatalf("got %q", got)
	}
}

func TestPathNormalizationTrimsTrailingSlashes(t *testing.T) {
	got, err := NormalizeRemotePath("scripts/batch/")
	if err != nil {
		t.Fatal(err)
	}
	if got != "scripts/batch" {
		t.Fatalf("got %q", got)
	}
}

func TestDestinationPathJoining(t *testing.T) {
	cases := []struct {
		destination string
		want        string
	}{
		{"", "main.js"},
		{".", "main.js"},
		{"scripts/", "scripts/main.js"},
		{`scripts\batch`, "scripts/batch/main.js"},
	}
	for _, tc := range cases {
		got, err := JoinDestinationFile(tc.destination, "main.js")
		if err != nil {
			t.Fatalf("%q err = %v", tc.destination, err)
		}
		if got != tc.want {
			t.Fatalf("%q got %q, want %q", tc.destination, got, tc.want)
		}
	}
}

func TestDefaultIgnorePatternsSkipDirectoriesCaseInsensitively(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "TARGET", "main.js"), "ignored")
	writeFile(t, filepath.Join(root, "Node_Modules", "dep.js"), "ignored")
	writeFile(t, filepath.Join(root, "src", "main.js"), "ok")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	desired, _, err := BuildDesired(root, "", patterns, mustIgnored(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	got := remotePaths(desired)
	want := []string{"src/main.js"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestExtraIgnorePatternsWork(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "vendor", "dep.js"), "ignored")
	writeFile(t, filepath.Join(root, "src", "main.map"), "ignored")
	writeFile(t, filepath.Join(root, "main.js"), "ok")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	desired, _, err := BuildDesired(root, "", patterns, mustIgnored(t, []string{"vendor,*.map"}))
	if err != nil {
		t.Fatal(err)
	}
	got := remotePaths(desired)
	want := []string{"main.js"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSymlinkedPathsAreSkipped(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "source")
	outside := filepath.Join(parent, "outside")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(outside, "main.js"), "outside")
	writeFile(t, filepath.Join(root, "src", "main.js"), "ok")

	link := filepath.Join(root, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Skip("symlink not supported:", err)
	}

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	desired, _, err := BuildDesired(root, "", patterns, mustIgnored(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	got := remotePaths(desired)
	want := []string{"src/main.js"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSyncPlanOrderingIsDeterministic(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "z.js"), "z")
	writeFile(t, filepath.Join(root, "a.js"), "a")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	desired, _, err := BuildDesired(root, "scripts", patterns, mustIgnored(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	got := remotePaths(desired)
	want := []string{"scripts/a.js", "scripts/z.js"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestFullSyncSkipsUnchangedUploads(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "main.js")
	writeFile(t, path, "v1")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
	state := NewState()
	options := Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    state,
	}

	first, err := FullSync(context.Background(), api, options)
	if err != nil {
		t.Fatal(err)
	}
	if first.Summary.Uploaded != 1 || first.Summary.Skipped != 0 {
		t.Fatalf("first summary = %+v", first.Summary)
	}

	second, err := FullSync(context.Background(), api, options)
	if err != nil {
		t.Fatal(err)
	}
	if second.Summary.Uploaded != 0 || second.Summary.Skipped != 1 {
		t.Fatalf("second summary = %+v", second.Summary)
	}
	if len(api.uploaded) != 1 {
		t.Fatalf("uploaded = %v", api.uploaded)
	}
}

func TestFullSyncReuploadsCachedFileWhenRemoteMissing(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "main.js"), "v1")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
	state := NewState()
	options := Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    state,
	}

	first, err := FullSync(context.Background(), api, options)
	if err != nil {
		t.Fatal(err)
	}
	if first.Summary.Uploaded != 1 || first.Summary.Skipped != 0 {
		t.Fatalf("first summary = %+v", first.Summary)
	}

	api.remoteMetadata = nil
	second, err := FullSync(context.Background(), api, options)
	if err != nil {
		t.Fatal(err)
	}
	if second.Summary.Uploaded != 1 || second.Summary.Skipped != 0 {
		t.Fatalf("second summary = %+v", second.Summary)
	}
	if !reflect.DeepEqual(api.uploaded, []string{"main.js", "main.js"}) {
		t.Fatalf("uploaded = %v", api.uploaded)
	}
}

func TestFullSyncUploadsAfterLocalModification(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "main.js")
	writeFile(t, path, "v1")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
	options := Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    NewState(),
	}
	if _, err := FullSync(context.Background(), api, options); err != nil {
		t.Fatal(err)
	}

	writeFile(t, path, "updated content")
	result, err := FullSync(context.Background(), api, options)
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary.Uploaded != 1 || result.Summary.Skipped != 0 {
		t.Fatalf("summary = %+v", result.Summary)
	}
	if len(api.uploaded) != 2 {
		t.Fatalf("uploaded = %v", api.uploaded)
	}
}

func TestFullSyncClearsUploadCacheOnDelete(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "main.js"), "ok")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}, {Filename: "stale.js"}}}
	state := NewState()
	options := Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    state,
	}
	if _, err := FullSync(context.Background(), api, options); err != nil {
		t.Fatal(err)
	}
	if _, ok := state.UploadCache["main.js"]; !ok {
		t.Fatal("expected uploaded file in cache")
	}
	if _, ok := state.UploadCache["stale.js"]; ok {
		t.Fatal("stale remote path should not be cached")
	}
}

func TestFullSyncContinuesOnIndividualFileErrors(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "good.js"), "ok")
	writeFile(t, filepath.Join(root, "bad.js"), "bad")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{
		remoteMetadata: nil,
		pushErrFor:     map[string]error{"bad.js": os.ErrPermission},
	}
	result, err := FullSync(context.Background(), api, Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    NewState(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary.Uploaded != 1 || result.Summary.Failed != 1 {
		t.Fatalf("summary = %+v", result.Summary)
	}
	if len(result.Errors) != 1 {
		t.Fatalf("errors = %v", result.Errors)
	}
}

func TestSyncChangesUploadsModifiedFile(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "main.js"), "v2")

	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
	result, err := SyncChanges(context.Background(), api, Options{
		Source:   root,
		Host:     "home",
		Patterns: patterns,
		Ignored:  mustIgnored(t, nil),
		State:    NewState(),
	}, ChangeSet{Modified: []string{"main.js"}})
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary.Uploaded != 1 {
		t.Fatalf("summary = %+v", result.Summary)
	}
}

type fakeAPI struct {
	remoteMetadata []FileMetadata
	uploaded       []string
	deleted        []string
	pushErrFor     map[string]error
}

func (api *fakeAPI) GetAllFileMetadata(_ context.Context, _ string) ([]FileMetadata, error) {
	return append([]FileMetadata{}, api.remoteMetadata...), nil
}

func (api *fakeAPI) PushFile(_ context.Context, _, filename, _ string) error {
	if api.pushErrFor != nil {
		if err := api.pushErrFor[filename]; err != nil {
			return err
		}
	}
	api.uploaded = append(api.uploaded, filename)
	return nil
}

func (api *fakeAPI) DeleteFile(_ context.Context, _, filename string) error {
	api.deleted = append(api.deleted, filename)
	return nil
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func remotePaths(files []DesiredFile) []string {
	paths := make([]string, 0, len(files))
	for _, file := range files {
		paths = append(paths, file.Remote)
	}
	return paths
}

func TestFullSyncUploadsWithoutDeletingRemoteFiles(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "main.js"), "updated")
	patterns, err := NewPatterns(nil)
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "scripts/main.js"}, {Filename: "scripts/old.js"}}}
	options := Options{Source: root, Destination: "scripts", Host: "home", Patterns: patterns, Ignored: mustIgnored(t, nil), State: NewState()}
	for i := 0; i < 2; i++ {
		result, err := FullSync(context.Background(), api, options)
		if err != nil {
			t.Fatal(err)
		}
		if len(api.deleted) != 0 {
			t.Fatalf("remote deleted: %+v %v", result.Summary, api.deleted)
		}
	}
	if !reflect.DeepEqual(api.uploaded, []string{"scripts/main.js"}) {
		t.Fatalf("uploaded = %v", api.uploaded)
	}
}

func TestUploadOnlyInvalidatesCacheAfterLocalRemoval(t *testing.T) {
	for _, full := range []bool{false, true} {
		t.Run(fmt.Sprintf("full=%v", full), func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, "main.js")
			writeFile(t, path, "same content")
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			patterns, err := NewPatterns(nil)
			if err != nil {
				t.Fatal(err)
			}
			api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
			options := Options{Source: root, Host: "home", Patterns: patterns, Ignored: mustIgnored(t, nil), State: NewState(), CachePath: filepath.Join(t.TempDir(), "cache.json")}
			if _, err := FullSync(context.Background(), api, options); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if full {
				_, err = FullSync(context.Background(), api, options)
			} else {
				_, err = SyncChanges(context.Background(), api, options, ChangeSet{Deleted: []string{"main.js"}})
			}
			if err != nil {
				t.Fatal(err)
			}
			if len(api.deleted) != 0 {
				t.Fatalf("deleted = %v", api.deleted)
			}
			cached, err := LoadState(options.CachePath)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := cached.UploadCache["main.js"]; ok {
				t.Fatal("removed file retained in cache")
			}
			writeFile(t, path, "same content")
			if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
				t.Fatal(err)
			}
			result, err := SyncChanges(context.Background(), api, options, ChangeSet{Modified: []string{"main.js"}})
			if err != nil || result.Summary.Uploaded != 1 {
				t.Fatalf("result = %+v, err = %v", result, err)
			}
		})
	}
}

func TestRecreatedFileInDeleteAndModifyBatch(t *testing.T) {
	t.Run("recreated", func(t *testing.T) {
		root := t.TempDir()
		path := filepath.Join(root, "main.js")
		writeFile(t, path, "old")
		oldInfo, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		patterns, err := NewPatterns(nil)
		if err != nil {
			t.Fatal(err)
		}
		api := &fakeAPI{remoteMetadata: []FileMetadata{{Filename: "main.js"}}}
		opts := Options{Source: root, Host: "home", Patterns: patterns, Ignored: mustIgnored(t, nil), State: NewState()}
		if _, err := FullSync(context.Background(), api, opts); err != nil {
			t.Fatal(err)
		}
		writeFile(t, path, "new")
		if err := os.Chtimes(path, oldInfo.ModTime(), oldInfo.ModTime()); err != nil {
			t.Fatal(err)
		}
		result, err := SyncChanges(context.Background(), api, opts, ChangeSet{Modified: []string{"main.js"}, Deleted: []string{"main.js"}})
		if err != nil || result.Summary.Uploaded != 1 || len(api.deleted) != 0 {
			t.Fatalf("result=%+v deleted=%v err=%v", result, api.deleted, err)
		}
	})
}

func TestProjectConfigIsAlwaysIgnored(t *testing.T) {
	ignored := mustIgnored(t, nil)
	if !ignored.IsIgnored(".bbrs.json") {
		t.Fatal("project configuration must not be synced")
	}
}
