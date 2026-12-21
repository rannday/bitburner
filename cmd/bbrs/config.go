package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/rannday/bbrs/internal/config"
	"github.com/rannday/bbrs/internal/paths"
	"github.com/rannday/bbrs/internal/syncer"
)

type cliConfig struct {
	ConfigPath  string
	Source      string
	Listen      string
	Port        int
	Destination string
	Target      string
	Include     []string
	Ignore      []string
	Verbose     bool
	Version     bool
}

type listFlags []string

func (flags *listFlags) String() string {
	return strings.Join(*flags, ",")
}

func (flags *listFlags) Set(value string) error {
	*flags = append(*flags, value)
	return nil
}

func parseConfig(args []string, output io.Writer) (cliConfig, error) {
	cli, explicit, err := parseCLI(args, output)
	if err != nil {
		return cliConfig{}, err
	}
	if cli.Version {
		return cli, nil
	}
	cfg := defaultCLIConfig()
	userConfig, _, err := paths.User()
	if err != nil {
		return cliConfig{}, fmt.Errorf("resolve user configuration: %w", err)
	}
	file, err := config.LoadOptional(userConfig)
	if err != nil {
		return cliConfig{}, fmt.Errorf("load config: %w", err)
	}
	applyFileConfig(&cfg, file)
	if explicit["config"] {
		if cli.ConfigPath == "" {
			return cliConfig{}, fmt.Errorf("--config requires a file path")
		}
		file, err = config.LoadFile(cli.ConfigPath)
	} else {
		source := cfg.Source
		if explicit["source"] {
			source = cli.Source
		}
		if source == "" {
			source = "."
		}
		{
			projectConfig, pathErr := paths.ProjectConfig(source)
			if pathErr != nil {
				return cliConfig{}, fmt.Errorf("resolve project config: %w", pathErr)
			}
			file, err = config.LoadOptional(projectConfig)
		}
	}
	if err != nil {
		return cliConfig{}, fmt.Errorf("load config: %w", err)
	}
	applyFileConfig(&cfg, file)
	applyExplicitCLIConfig(&cfg, cli, explicit)
	cfg.Source, err = normalizeSource(cfg.Source)
	if err != nil {
		return cliConfig{}, err
	}
	cfg.Destination, err = syncer.NormalizeRemotePath(cfg.Destination)
	if err != nil {
		return cliConfig{}, fmt.Errorf("invalid destination %q: %w", cfg.Destination, err)
	}
	return cfg, nil
}

func parseCLI(args []string, output io.Writer) (cliConfig, map[string]bool, error) {
	cli := defaultCLIConfig()

	fs := flag.NewFlagSet("bbrs", flag.ContinueOnError)
	fs.SetOutput(output)
	fs.Usage = func() {
		fmt.Fprint(output, helpText())
	}

	var help bool
	var include listFlags
	var ignored listFlags
	fs.BoolVar(&help, "h", false, "show help")
	fs.BoolVar(&help, "help", false, "show help")
	fs.BoolVar(&cli.Verbose, "verbose", false, "enable debug logging")
	fs.BoolVar(&cli.Version, "v", false, "print version and exit")
	fs.BoolVar(&cli.Version, "version", false, "print version and exit")
	fs.StringVar(&cli.ConfigPath, "c", "", "configuration file")
	fs.StringVar(&cli.ConfigPath, "config", "", "configuration file")
	fs.StringVar(&cli.Source, "s", "", "local source directory to sync")
	fs.StringVar(&cli.Source, "source", "", "local source directory to sync")
	fs.StringVar(&cli.Listen, "l", cli.Listen, "listen address")
	fs.StringVar(&cli.Listen, "listen", cli.Listen, "listen address")
	fs.IntVar(&cli.Port, "p", cli.Port, "listen port")
	fs.IntVar(&cli.Port, "port", cli.Port, "listen port")
	fs.StringVar(&cli.Destination, "d", cli.Destination, "destination directory inside Bitburner")
	fs.StringVar(&cli.Destination, "destination", cli.Destination, "destination directory inside Bitburner")
	fs.StringVar(&cli.Target, "t", cli.Target, "target Bitburner host")
	fs.StringVar(&cli.Target, "target", cli.Target, "target Bitburner host")
	fs.Var(&include, "include", "additional filename pattern to include")
	fs.Var(&ignored, "ignore", "additional filename or directory pattern to ignore during sync")

	if err := fs.Parse(args); err != nil {
		return cliConfig{}, nil, err
	}
	explicit := explicitFlags(fs)
	if help {
		fs.Usage()
		return cliConfig{}, nil, flag.ErrHelp
	}
	cli.Include = append([]string{}, include...)
	cli.Ignore = append([]string{}, ignored...)
	return cli, explicit, nil
}

func defaultCLIConfig() cliConfig {
	return cliConfig{
		Listen:      "127.0.0.1",
		Port:        12525,
		Destination: "bbrs",
		Target:      "home",
	}
}

func explicitFlags(fs *flag.FlagSet) map[string]bool {
	explicit := make(map[string]bool)
	fs.Visit(func(flag *flag.Flag) {
		explicit[canonicalFlagName(flag.Name)] = true
	})
	return explicit
}

func canonicalFlagName(name string) string {
	switch name {
	case "c":
		return "config"
	case "s":
		return "source"
	case "l":
		return "listen"
	case "p":
		return "port"
	case "d":
		return "destination"
	case "t":
		return "target"
	case "v":
		return "version"
	case "h":
		return "help"
	default:
		return name
	}
}

func normalizeSource(source string) (string, error) {
	if source == "" {
		return "", fmt.Errorf("--source is required")
	}
	info, err := os.Stat(source)
	if err != nil {
		return "", fmt.Errorf("source %q: %w", source, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("source %q is not a directory", source)
	}
	abs, err := filepath.Abs(source)
	if err != nil {
		return "", fmt.Errorf("resolve source %q: %w", source, err)
	}
	return filepath.Clean(abs), nil
}

func applyFileConfig(cfg *cliConfig, file config.File) {
	if file.Source != "" {
		cfg.Source = file.Source
	}
	if file.Listen != "" {
		cfg.Listen = file.Listen
	}
	if file.Port != nil {
		cfg.Port = *file.Port
	}
	if file.Destination != nil {
		cfg.Destination = *file.Destination
	}
	if file.Target != "" {
		cfg.Target = file.Target
	}
	if file.Include != nil {
		cfg.Include = append([]string{}, file.Include...)
	}
	if file.Verbose != nil {
		cfg.Verbose = *file.Verbose
	}
	if file.Ignore != nil {
		cfg.Ignore = append([]string{}, file.Ignore...)
	}
}

func applyCLISource(cfg *cliConfig, cli cliConfig, explicit map[string]bool) {
	if explicit["source"] {
		cfg.Source = cli.Source
	}
}

func applyExplicitCLIConfig(cfg *cliConfig, cli cliConfig, explicit map[string]bool) {
	applyCLISource(cfg, cli, explicit)
	if explicit["listen"] {
		cfg.Listen = cli.Listen
	}
	if explicit["port"] {
		cfg.Port = cli.Port
	}
	if explicit["destination"] {
		cfg.Destination = cli.Destination
	}
	if explicit["target"] {
		cfg.Target = cli.Target
	}
	if explicit["include"] {
		cfg.Include = append([]string{}, cli.Include...)
	}
	if explicit["ignore"] {
		cfg.Ignore = append([]string{}, cli.Ignore...)
	}
	if explicit["verbose"] {
		cfg.Verbose = cli.Verbose
	}
}

func helpText() string {
	return `Usage:
  bbrs [options]

Options:
  -c, --config               Configuration file
  -s, --source               Source directory
  -d, --destination          Destination directory - Default '/bbrs/'
  -l, --listen               Listen address - Default '127.0.0.1'
  -p, --port                 Listen port - Default '12525'
  -t, --target               Target Bitburner host - Default 'home'
      --include              Additional filename patterns to include
      --ignore               Additional filename or directory patterns to ignore
      --verbose              Enable debug logging
  -v, --version              Print version and exit
  -h, --help                 Show help

`
}
