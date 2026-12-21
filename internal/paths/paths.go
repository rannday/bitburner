package paths

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
)

// User returns the application's user configuration and state locations.
func User() (configFile, stateDir string, err error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", err
	}
	return filepath.Join(home, ".config", "bbrs.json"), filepath.Join(home, ".local", "state", "bbrs"), nil
}

// CacheFile separates independent sync targets under the state directory.
func CacheFile(stateDir, source, host, destination string) string {
	key, _ := json.Marshal([]string{filepath.Clean(source), host, destination})
	sum := sha256.Sum256(key)
	return filepath.Join(stateDir, "cache", hex.EncodeToString(sum[:])+".json")
}

// ProjectConfig locates the nearest Git root; without one, source is the root.
func ProjectConfig(source string) (string, error) {
	root, err := filepath.Abs(source)
	if err != nil {
		return "", err
	}
	start := root
	for {
		_, err := os.Stat(filepath.Join(root, ".git"))
		if err == nil {
			return filepath.Join(root, ".bbrs.json"), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(root)
		if parent == root {
			return filepath.Join(start, ".bbrs.json"), nil
		}
		root = parent
	}
}
