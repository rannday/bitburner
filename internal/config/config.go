package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

// File holds optional application settings.
type File struct {
	Source      string   `json:"source"`
	Listen      string   `json:"listen"`
	Port        *int     `json:"port"`
	Destination *string  `json:"destination"`
	Target      string   `json:"target"`
	Include     []string `json:"include"`
	Ignore      []string `json:"ignore"`
	Verbose     *bool    `json:"verbose"`
}

// LoadOptional reads a configuration file when present.
func LoadOptional(path string) (File, error) { return load(path, true) }

// LoadFile reads an explicitly selected configuration file.
func LoadFile(path string) (File, error) { return load(path, false) }

func load(path string, optional bool) (File, error) {
	var file File
	data, err := os.ReadFile(path)
	if err != nil {
		if optional && (os.IsNotExist(err) || errors.Is(err, os.ErrNotExist)) {
			return File{}, nil
		}
		return File{}, fmt.Errorf("load %q: %w", path, err)
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return File{}, fmt.Errorf("load %q: configuration must be a JSON object", path)
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&file); err != nil {
		return File{}, fmt.Errorf("load %q: %w", path, err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		if err == nil {
			err = errors.New("multiple JSON values")
		}
		return File{}, fmt.Errorf("load %q: %w", path, err)
	}
	return file, nil
}
