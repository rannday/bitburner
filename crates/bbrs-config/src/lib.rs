use clap::Parser;
use serde::Deserialize;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Parser)]
#[command(
    name = "bbrs",
    version,
    disable_version_flag = true,
    about = "Sync a local directory to Bitburner"
)]
pub struct Cli {
    /// Use a specific TOML config file
    #[arg(short, long, value_name = "FILE")]
    pub config: Option<PathBuf>,
    /// Local directory to sync
    #[arg(short, long, value_name = "DIR")]
    pub source: Option<PathBuf>,
    /// Remote API listen address (default: 127.0.0.1)
    #[arg(short, long, value_name = "ADDR")]
    pub listen: Option<String>,
    /// Remote API listen port (default: 12525)
    #[arg(short, long, value_name = "PORT")]
    pub port: Option<u16>,
    /// Remote directory (default: bbrs)
    #[arg(short, long, value_name = "DIR")]
    pub destination: Option<String>,
    /// Bitburner server (default: home)
    #[arg(short, long, value_name = "SERVER")]
    pub target: Option<String>,
    /// Additional file patterns (comma-separated)
    #[arg(long, value_delimiter = ',', value_name = "PATTERN")]
    pub include: Option<Vec<String>>,
    /// Additional ignore patterns (comma-separated)
    #[arg(long, value_delimiter = ',', value_name = "PATTERN")]
    pub ignore: Option<Vec<String>>,
    /// Enable debug logging
    #[arg(long)]
    pub verbose: bool,
    /// Print version
    #[arg(short = 'v', long, action = clap::ArgAction::Version)]
    pub version: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    source: Option<PathBuf>,
    listen: Option<String>,
    port: Option<u16>,
    destination: Option<String>,
    target: Option<String>,
    include: Option<Vec<String>>,
    ignore: Option<Vec<String>>,
    verbose: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub source: PathBuf,
    pub listen: String,
    pub port: u16,
    pub destination: String,
    pub target: String,
    pub include: Vec<String>,
    pub ignore: Vec<String>,
    pub verbose: bool,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            source: PathBuf::new(),
            listen: "127.0.0.1".into(),
            port: 12525,
            destination: "bbrs".into(),
            target: "home".into(),
            include: vec![],
            ignore: vec![],
            verbose: false,
        }
    }
}
impl Config {
    fn apply(&mut self, f: FileConfig) {
        if let Some(x) = f.source {
            if !x.as_os_str().is_empty() {
                self.source = x;
            }
        }
        if let Some(x) = f.listen {
            if !x.is_empty() {
                self.listen = x;
            }
        }
        if let Some(x) = f.port {
            self.port = x;
        }
        if let Some(x) = f.destination {
            self.destination = x;
        }
        if let Some(x) = f.target {
            if !x.is_empty() {
                self.target = x;
            }
        }
        if let Some(x) = f.include {
            self.include = x;
        }
        if let Some(x) = f.ignore {
            self.ignore = x;
        }
        if let Some(x) = f.verbose {
            self.verbose = x;
        }
    }
}
fn read(path: &Path, optional: bool) -> Result<FileConfig, String> {
    match fs::read_to_string(path) {
        Ok(s) => toml::from_str(&s).map_err(|e| format!("load {}: {e}", path.display())),
        Err(e) if optional && e.kind() == std::io::ErrorKind::NotFound => Ok(FileConfig::default()),
        Err(e) => Err(format!("load {}: {e}", path.display())),
    }
}
fn absolute_clean(path: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    let mut clean = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other.as_os_str()),
        }
    }
    Ok(clean)
}
fn project_config(source: &Path) -> Result<PathBuf, String> {
    let start = absolute_clean(source)?;
    for p in start.ancestors() {
        match fs::metadata(p.join(".git")) {
            Ok(_) => return Ok(p.join(".bbrs.toml")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("inspect {}: {e}", p.join(".git").display())),
        }
    }
    Ok(start.join(".bbrs.toml"))
}
pub fn load(cli: Cli) -> Result<Config, String> {
    let mut result = Config::default();
    let home = dirs::home_dir().ok_or("cannot resolve home directory")?;
    result.apply(read(&home.join(".config/bbrs.toml"), true)?);
    let path = match &cli.config {
        Some(p) => p.clone(),
        None => project_config(cli.source.as_deref().unwrap_or_else(|| {
            if result.source.as_os_str().is_empty() {
                Path::new(".")
            } else {
                &result.source
            }
        }))?,
    };
    result.apply(read(&path, cli.config.is_none())?);
    // File overlays ignore empty source, listen, and target values; CLI values do not.
    let source = cli.source;
    let listen = cli.listen;
    let target = cli.target;
    result.apply(FileConfig {
        source: None,
        listen: None,
        port: cli.port,
        destination: cli.destination,
        target: None,
        include: cli.include,
        ignore: cli.ignore,
        verbose: cli.verbose.then_some(true),
    });
    if let Some(value) = source {
        result.source = value;
    }
    if let Some(value) = listen {
        result.listen = value;
    }
    if let Some(value) = target {
        result.target = value;
    }
    if result.source.as_os_str().is_empty() {
        return Err("--source is required".into());
    }
    let metadata = fs::metadata(&result.source)
        .map_err(|e| format!("source {}: {e}", result.source.display()))?;
    if !metadata.is_dir() {
        return Err(format!(
            "source {} is not a directory",
            result.source.display()
        ));
    }
    result.source = absolute_clean(&result.source)?;
    let remote = result.destination.replace('\\', "/");
    let bytes = remote.as_bytes();
    if remote.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        || remote.split('/').any(|p| p == "..")
    {
        return Err(format!(
            "invalid destination {:?}: remote path must be relative and cannot contain '..'",
            result.destination
        ));
    }
    result.destination = remote
        .split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .collect::<Vec<_>>()
        .join("/");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[test]
    fn flags_support_repeats_and_commas() {
        let c = Cli::try_parse_from([
            "bbrs",
            "-s",
            ".",
            "--include",
            "*.js,*.txt",
            "--include",
            "*.ns",
            "-p",
            "42",
        ])
        .unwrap();
        assert_eq!(c.include.unwrap(), ["*.js", "*.txt", "*.ns"]);
        assert_eq!(c.port, Some(42));
    }
    #[test]
    fn file_values_override_and_unknown_fields_fail() {
        let mut c = Config::default();
        c.apply(toml::from_str("port = 42\ninclude = ['*.txt']\nverbose = true").unwrap());
        c.apply(toml::from_str("port = 43\ninclude = []").unwrap());
        assert_eq!(c.port, 43);
        assert!(c.include.is_empty());
        assert!(c.verbose);
        assert!(toml::from_str::<FileConfig>("typo = 1").is_err());
    }
    #[test]
    fn project_config_uses_toml_filename() {
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(
            project_config(&cwd).unwrap().file_name().unwrap(),
            ".bbrs.toml"
        );
    }
    #[test]
    fn normalizes_dot_components_without_resolving_symlinks() {
        let base = std::env::current_dir().unwrap();
        assert_eq!(
            absolute_clean(&base.join("a").join("..").join("b")).unwrap(),
            base.join("b")
        );
    }
    #[test]
    fn explicit_empty_list_is_distinguishable_from_absent() {
        let absent = Cli::try_parse_from(["bbrs"]).unwrap();
        let empty = Cli::try_parse_from(["bbrs", "--include", ""]).unwrap();
        assert!(absent.include.is_none());
        assert!(empty.include.is_some());
    }
    #[test]
    fn invalid_port_rejected() {
        assert!(Cli::try_parse_from(["bbrs", "--port", "70000"]).is_err());
    }
}
