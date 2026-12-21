package paths

import (
	"os"
	"path/filepath"
	"testing"
)

func TestUserLocations(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	config, state, err := User()
	if err != nil {
		t.Fatal(err)
	}
	if config != filepath.Join(home, ".config", "bbrs.json") || state != filepath.Join(home, ".local", "state", "bbrs") {
		t.Fatalf("config=%q state=%q", config, state)
	}
}

func TestProjectConfigUsesGitRoot(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".git"), []byte("gitdir: test"), 0600); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(root, "src", "nested")
	if err := os.MkdirAll(nested, 0700); err != nil {
		t.Fatal(err)
	}
	got, err := ProjectConfig(nested)
	if err != nil || got != filepath.Join(root, ".bbrs.json") {
		t.Fatalf("got %q: %v", got, err)
	}
}

func TestCacheFileSeparatesSyncTargets(t *testing.T) {
	dir := t.TempDir()
	base := CacheFile(dir, "source-a", "home", "scripts")
	for _, other := range []string{CacheFile(dir, "source-b", "home", "scripts"), CacheFile(dir, "source-a", "other", "scripts"), CacheFile(dir, "source-a", "home", "other")} {
		if base == other {
			t.Fatalf("cache collision: %s", base)
		}
	}
	if base != CacheFile(dir, "source-a", "home", "scripts") {
		t.Fatal("cache path is not stable")
	}
}
