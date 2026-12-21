package syncer

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// FileMetadata describes a remote file returned by getAllFileMetadata.
type FileMetadata struct {
	Filename string            `json:"filename"`
	Atime    FlexibleTimestamp `json:"atime"`
	Btime    FlexibleTimestamp `json:"btime"`
	Mtime    FlexibleTimestamp `json:"mtime"`
}

// RemoteAPI is the Bitburner Remote API surface used by the syncer.
type RemoteAPI interface {
	GetAllFileMetadata(ctx context.Context, server string) ([]FileMetadata, error)
	PushFile(ctx context.Context, server, filename, content string) error
}

// Options configures full and incremental sync operations.
type Options struct {
	Source      string
	Destination string
	Host        string
	Patterns    Patterns
	Ignored     IgnoredPatterns
	State       *State
	CachePath   string
}

// DesiredFile is a local file that should exist remotely.
type DesiredFile struct {
	SourcePath string
	Relative   string
	Remote     string
	Stamp      FileStamp
}

// Summary counts sync operations performed or planned.
type Summary struct {
	Uploaded int
	Skipped  int
	Ignored  int
	Failed   int
}

// Result combines summary counts with per-file errors from best-effort sync.
type Result struct {
	Summary Summary
	Errors  []error
}

// ChangeSet lists relative source paths changed or deleted since last watch event.
type ChangeSet struct {
	Modified []string
	Deleted  []string
}

// BuildDesired walks source and returns files that should exist remotely.
func BuildDesired(source, destination string, patterns Patterns, ignored IgnoredPatterns) ([]DesiredFile, int, error) {
	files := make([]DesiredFile, 0)
	ignoredCount := 0

	err := WalkSource(source, patterns, ignored, func(entry SourceEntry) error {
		if !patterns.Match(entry.Relative) {
			ignoredCount++
			return nil
		}
		remote, err := JoinDestinationFile(destination, entry.Relative)
		if err != nil {
			return err
		}
		files = append(files, DesiredFile{
			SourcePath: entry.SourcePath,
			Relative:   entry.Relative,
			Remote:     remote,
			Stamp:      FileStampFromInfo(entry.Info),
		})
		return nil
	})
	if err != nil {
		return nil, ignoredCount, err
	}

	sort.Slice(files, func(i, j int) bool {
		return files[i].Remote < files[j].Remote
	})
	return files, ignoredCount, nil
}

// FullSync performs a full best-effort upload sync.
func FullSync(ctx context.Context, api RemoteAPI, options Options) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}

	remoteMetadata, err := api.GetAllFileMetadata(ctx, options.Host)
	if err != nil {
		return Result{}, fmt.Errorf("get remote file metadata: %w", err)
	}

	desired, ignored, err := BuildDesired(options.Source, options.Destination, options.Patterns, options.Ignored)
	if err != nil {
		return Result{}, err
	}
	remotePresent := remotePresentSet(remoteMetadata)
	result := applyUploads(ctx, api, options, desired, remotePresent)

	desiredSet := make(map[string]bool, len(desired))
	for _, file := range desired {
		desiredSet[file.Remote] = true
	}
	dirty := false
	if options.State != nil {
		for remote := range options.State.UploadCache {
			relative, inside := RelativeToDestination(options.Destination, remote)
			if inside && options.Patterns.Match(relative) && !desiredSet[remote] {
				options.State.ForgetRemote(remote)
				dirty = true
			}
		}
	}
	if dirty {
		result.Errors = append(result.Errors, saveCache(options)...)
	}
	result.Summary.Ignored = ignored
	return result, nil
}

// SyncChanges uploads known local changes and updates the cache for removals.
// Falls back to a full sync when changes are empty.
func SyncChanges(ctx context.Context, api RemoteAPI, options Options, changes ChangeSet) (Result, error) {
	if len(changes.Modified) == 0 && len(changes.Deleted) == 0 {
		return FullSync(ctx, api, options)
	}

	if err := ctx.Err(); err != nil {
		return Result{}, err
	}

	modified := uniqueSorted(changes.Modified)
	deleted := uniqueSorted(changes.Deleted)
	cacheDirty := false
	for _, relative := range deleted {
		if !options.Patterns.Match(relative) {
			continue
		}
		remote, err := JoinDestinationFile(options.Destination, relative)
		if err != nil {
			return Result{}, err
		}
		if options.State != nil {
			options.State.ForgetRemote(remote)
			cacheDirty = true
		}
		sourcePath := filepath.Join(options.Source, filepath.FromSlash(relative))
		info, err := os.Stat(sourcePath)
		if err != nil && !os.IsNotExist(err) {
			return Result{}, fmt.Errorf("stat %s: %w", sourcePath, err)
		}
		if err == nil {
			if info.Mode().IsRegular() {
				modified = append(modified, relative)
			}
			continue
		}
	}
	modified = uniqueSorted(modified)
	var cacheErrors []error
	if cacheDirty {
		cacheErrors = saveCache(options)
	}

	desired := make([]DesiredFile, 0, len(modified))
	for _, relative := range modified {
		if !options.Patterns.Match(relative) {
			continue
		}
		sourcePath := filepath.Join(options.Source, filepath.FromSlash(relative))
		info, err := os.Stat(sourcePath)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return Result{}, fmt.Errorf("stat %s: %w", sourcePath, err)
		}
		if !info.Mode().IsRegular() {
			continue
		}
		remote, err := JoinDestinationFile(options.Destination, relative)
		if err != nil {
			return Result{}, err
		}
		desired = append(desired, DesiredFile{
			SourcePath: sourcePath,
			Relative:   relative,
			Remote:     remote,
			Stamp:      FileStampFromInfo(info),
		})
	}

	// Incremental uploads still need remote presence for skip logic.
	remoteMetadata, err := api.GetAllFileMetadata(ctx, options.Host)
	if err != nil {
		return Result{}, fmt.Errorf("get remote file metadata: %w", err)
	}
	remotePresent := remotePresentSet(remoteMetadata)

	result := applyUploads(ctx, api, options, desired, remotePresent)

	result.Errors = append(result.Errors, cacheErrors...)
	return result, nil
}

func applyUploads(ctx context.Context, api RemoteAPI, options Options, desired []DesiredFile, remotePresent map[string]struct{}) Result {
	result := Result{Summary: Summary{}}
	dirty := false

	for _, file := range desired {
		if err := ctx.Err(); err != nil {
			result.Errors = append(result.Errors, err)
			break
		}
		_, present := remotePresent[file.Remote]
		if present && options.State != nil && !options.State.ShouldUpload(file.Remote, file.Stamp) {
			result.Summary.Skipped++
			continue
		}
		content, err := os.ReadFile(file.SourcePath)
		if err != nil {
			result.Summary.Failed++
			result.Errors = append(result.Errors, fmt.Errorf("read %s: %w", file.SourcePath, err))
			continue
		}
		if err := api.PushFile(ctx, options.Host, file.Remote, string(content)); err != nil {
			result.Summary.Failed++
			result.Errors = append(result.Errors, fmt.Errorf("upload %s: %w", file.Remote, err))
			continue
		}
		if options.State != nil {
			options.State.RememberUpload(file.Remote, file.Stamp)
			dirty = true
		}
		result.Summary.Uploaded++
	}

	if dirty {
		result.Errors = append(result.Errors, saveCache(options)...)
	}
	return result
}

func saveCache(options Options) []error {
	if options.State == nil || options.CachePath == "" {
		return nil
	}
	if err := options.State.Save(options.CachePath); err != nil {
		return []error{fmt.Errorf("save cache: %w", err)}
	}
	return nil
}

func remotePresentSet(metadata []FileMetadata) map[string]struct{} {
	present := make(map[string]struct{}, len(metadata))
	for _, entry := range metadata {
		remote, err := NormalizeRemoteFilePath(entry.Filename)
		if err != nil {
			continue
		}
		present[remote] = struct{}{}
	}
	return present
}

func uniqueSorted(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = NormalizeSlashes(strings.TrimSpace(value))
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	sort.Strings(out)
	return out
}
