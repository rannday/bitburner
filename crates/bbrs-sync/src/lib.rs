use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

pub type Result<T> = std::result::Result<T, String>;
pub trait RemoteApi {
    fn get_all_file_metadata(&mut self, host: &str) -> Result<Vec<String>>;
    fn push_file(&mut self, host: &str, path: &str, content: &str) -> Result<()>;
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStamp {
    pub size: u64,
    pub mod_time: i64,
}
#[derive(Default, Debug, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub upload_cache: BTreeMap<String, FileStamp>,
}
impl State {
    pub fn load(path: &Path) -> Result<Self> {
        match fs::read(path) {
            Ok(data) => {
                let s: Self = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
                if s.version > 1 {
                    return Err(format!("unsupported cache version {}", s.version));
                }
                Ok(s)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let bytes = serde_json::to_vec_pretty(&State {
            version: 1,
            upload_cache: self.upload_cache.clone(),
        })
        .map_err(|e| e.to_string())?;
        fs::write(path, bytes).map_err(|e| e.to_string())
    }
}
#[derive(Default, Debug)]
pub struct Summary {
    pub uploaded: usize,
    pub skipped: usize,
    pub ignored: usize,
    pub failed: usize,
    pub errors: Vec<String>,
}
pub struct Options {
    pub source: PathBuf,
    pub destination: String,
    pub host: String,
    pub include: Vec<String>,
    pub ignore: Vec<String>,
    pub cache_path: Option<PathBuf>,
}
const IGNORES: &[&str] = &[
    ".bbrs",
    ".bbrs.json",
    ".bbrs.toml",
    ".git",
    "target",
    "node_modules",
    "dist",
    "build",
    ".zed",
    ".vscode",
    ".idea",
    "coverage",
    "tmp",
    "temp",
];
#[derive(Clone, Debug)]
enum Token {
    Star,
    Any,
    Literal(char),
    Class(bool, Vec<(char, char)>),
}
fn parse_pattern(s: &str) -> Result<Vec<Token>> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();
    fn char_at(c: &[char], i: &mut usize) -> Result<char> {
        if *i >= c.len() || c[*i] == '-' || c[*i] == ']' {
            return Err("malformed pattern".into());
        }
        let v = c[*i];
        *i += 1;
        if v == '\\' {
            if *i >= c.len() {
                return Err("malformed pattern".into());
            }
            let v = c[*i];
            *i += 1;
            Ok(v)
        } else {
            Ok(v)
        }
    }
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        match c {
            '*' => out.push(Token::Star),
            '?' => out.push(Token::Any),
            '\\' => {
                if i == chars.len() {
                    return Err("malformed pattern".into());
                }
                out.push(Token::Literal(chars[i]));
                i += 1;
            }
            '[' => {
                let neg = i < chars.len() && chars[i] == '^';
                if neg {
                    i += 1;
                }
                let mut ranges = Vec::new();
                while i < chars.len() && chars[i] != ']' {
                    let lo = char_at(&chars, &mut i)?;
                    let mut hi = lo;
                    if i < chars.len() && chars[i] == '-' {
                        i += 1;
                        hi = char_at(&chars, &mut i)?;
                    }
                    ranges.push((lo, hi));
                }
                if i == chars.len() || ranges.is_empty() {
                    return Err("malformed pattern".into());
                }
                i += 1;
                out.push(Token::Class(neg, ranges));
            }
            _ => out.push(Token::Literal(c)),
        }
    }
    Ok(out)
}
fn patterns(values: &[String], defaults: &[&str]) -> Result<Vec<String>> {
    defaults
        .iter()
        .map(|s| s.to_string())
        .chain(values.iter().flat_map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        }))
        .map(|s| {
            parse_pattern(&s)?;
            Ok(s)
        })
        .collect()
}
fn match_one(pattern: &str, value: &str) -> bool {
    let Ok(tokens) = parse_pattern(pattern) else {
        return false;
    };
    let chars: Vec<char> = value.chars().collect();
    let mut dp = vec![false; chars.len() + 1];
    dp[0] = true;
    for token in tokens {
        let mut next = vec![false; chars.len() + 1];
        match token {
            Token::Star => {
                next[0] = dp[0];
                for i in 1..=chars.len() {
                    next[i] = dp[i] || (chars[i - 1] != '/' && next[i - 1]);
                }
            }
            Token::Any => {
                for i in 1..=chars.len() {
                    next[i] = dp[i - 1] && chars[i - 1] != '/';
                }
            }
            Token::Literal(c) => {
                for i in 1..=chars.len() {
                    next[i] = dp[i - 1] && chars[i - 1] == c;
                }
            }
            Token::Class(neg, ranges) => {
                for i in 1..=chars.len() {
                    let contains = ranges
                        .iter()
                        .any(|(lo, hi)| *lo <= chars[i - 1] && chars[i - 1] <= *hi);
                    next[i] = dp[i - 1] && (contains != neg);
                }
            }
        }
        dp = next;
    }
    dp[chars.len()]
}
fn matches(patterns: &[String], value: &str, insensitive: bool) -> bool {
    let value = if insensitive {
        value.to_lowercase()
    } else {
        value.to_owned()
    };
    let base = value.rsplit('/').next().unwrap_or(&value);
    patterns.iter().any(|p| {
        let p = if insensitive {
            p.to_lowercase()
        } else {
            p.clone()
        };
        match_one(&p, &value) || match_one(&p, base)
    })
}
pub fn normalize_remote(value: &str) -> Result<String> {
    let value = value.replace('\\', "/");
    let b = value.as_bytes();
    if value.starts_with('/')
        || (b.len() >= 2
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b.len() == 2 || b[2] == b'/'))
    {
        return Err("remote paths must be relative".into());
    }
    let mut parts = Vec::new();
    for part in value.split('/') {
        if part == ".." {
            return Err("remote paths must not contain '..'".into());
        }
        if !part.is_empty() && part != "." {
            parts.push(part);
        }
    }
    Ok(parts.join("/"))
}
fn join_remote(dest: &str, rel: &str) -> Result<String> {
    let dest = normalize_remote(dest)?;
    let rel = normalize_remote(rel)?;
    if rel.is_empty() {
        return Err("empty remote file path".into());
    }
    Ok(if dest.is_empty() {
        rel
    } else {
        format!("{dest}/{rel}")
    })
}
fn go_utf8(bytes: &[u8]) -> String {
    let mut result = String::new();
    let mut rest = bytes;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                result.push_str(s);
                break;
            }
            Err(e) => {
                let n = e.valid_up_to();
                result.push_str(std::str::from_utf8(&rest[..n]).expect("valid prefix"));
                result.push('\u{fffd}');
                rest = &rest[n + 1..];
            }
        }
    }
    result
}
fn stamp(m: &fs::Metadata) -> Result<FileStamp> {
    let t = m.modified().map_err(|e| e.to_string())?;
    let ns: i128 = match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i128::try_from(d.as_nanos()).map_err(|e| e.to_string())?,
        Err(e) => -i128::try_from(e.duration().as_nanos()).map_err(|e| e.to_string())?,
    };
    Ok(FileStamp {
        size: m.len(),
        mod_time: i64::try_from(ns).map_err(|e| e.to_string())?,
    })
}
fn walk(
    root: &Path,
    dir: &Path,
    includes: &[String],
    ignores: &[String],
    files: &mut Vec<(String, PathBuf, FileStamp)>,
    ignored: &mut usize,
) -> Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && dir != root => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        let path = entry.path();
        let kind = match entry.file_type() {
            Ok(kind) => kind,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        if kind.is_symlink() {
            continue;
        }
        let relative = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if matches(ignores, &relative, true) {
            continue;
        }
        if kind.is_dir() {
            walk(root, &path, includes, ignores, files, ignored)?;
        } else if kind.is_file() {
            if relative.ends_with(".d.ts") || !matches(includes, &relative, false) {
                *ignored += 1;
            } else {
                let metadata = match entry.metadata() {
                    Ok(m) => m,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e.to_string()),
                };
                files.push((relative, path.clone(), stamp(&metadata)?));
            }
        }
    }
    Ok(())
}
/// Scan selected regular files, excluding ignored paths and symbolic links.
pub fn source_snapshot(options: &Options) -> Result<BTreeMap<String, FileStamp>> {
    let includes = patterns(&options.include, &["*.js", "*.ts"])?;
    let ignores = patterns(&options.ignore, IGNORES)?;
    let mut files = Vec::new();
    let mut ignored = 0;
    walk(
        &options.source,
        &options.source,
        &includes,
        &ignores,
        &mut files,
        &mut ignored,
    )?;
    Ok(files
        .into_iter()
        .map(|(relative, _, stamp)| (relative, stamp))
        .collect())
}
fn remote_files(api: &mut impl RemoteApi, host: &str) -> Result<BTreeSet<String>> {
    Ok(api
        .get_all_file_metadata(host)?
        .into_iter()
        .filter_map(|s| normalize_remote(&s).ok())
        .collect())
}

fn upload(
    api: &mut impl RemoteApi,
    options: &Options,
    state: &mut State,
    summary: &mut Summary,
    present: &BTreeSet<String>,
    remote: String,
    path: &Path,
    stamp: FileStamp,
) {
    if present.contains(&remote) && state.upload_cache.get(&remote) == Some(&stamp) {
        summary.skipped += 1;
        return;
    }
    let result = fs::read(path)
        .map_err(|e| e.to_string())
        .map(|bytes| go_utf8(&bytes))
        .and_then(|content| api.push_file(&options.host, &remote, &content));
    match result {
        Ok(()) => {
            state.upload_cache.insert(remote, stamp);
            summary.uploaded += 1;
        }
        Err(e) => {
            summary.failed += 1;
            summary.errors.push(e);
        }
    }
}

fn save_summary(options: &Options, state: &State, summary: &mut Summary) {
    if let Some(path) = &options.cache_path {
        if let Err(e) = state.save(path) {
            summary.errors.push(e);
        }
    }
}

pub fn full_sync(
    api: &mut impl RemoteApi,
    options: &Options,
    state: &mut State,
) -> Result<Summary> {
    let includes = patterns(&options.include, &["*.js", "*.ts"])?;
    let ignores = patterns(&options.ignore, IGNORES)?;
    let present = remote_files(api, &options.host)?;
    let mut files = Vec::new();
    let mut summary = Summary::default();
    walk(
        &options.source,
        &options.source,
        &includes,
        &ignores,
        &mut files,
        &mut summary.ignored,
    )?;
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut desired = BTreeSet::new();
    for (relative, path, stamp) in files {
        let remote = join_remote(&options.destination, &relative)?;
        desired.insert(remote.clone());
        upload(
            api,
            options,
            state,
            &mut summary,
            &present,
            remote,
            &path,
            stamp,
        );
    }
    let dest = normalize_remote(&options.destination)?;
    let prefix = if dest.is_empty() {
        String::new()
    } else {
        format!("{dest}/")
    };
    state
        .upload_cache
        .retain(|remote, _| match remote.strip_prefix(&prefix) {
            Some(rel) if !rel.ends_with(".d.ts") && matches(&includes, rel, false) => {
                desired.contains(remote)
            }
            _ => true,
        });
    save_summary(options, state, &mut summary);
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_remote_paths() {
        assert!(normalize_remote("../secret").is_err());
        assert!(normalize_remote("C:/secret").is_err());
        assert!(normalize_remote("/secret").is_err());
        assert_eq!(normalize_remote("a/./b").unwrap(), "a/b");
    }
    #[test]
    fn reads_go_cache_format() {
        let state: State = serde_json::from_str(
            r#"{"version":1,"upload_cache":{"a.js":{"size":4,"mod_time":100}}}"#,
        )
        .unwrap();
        assert_eq!(
            state.upload_cache["a.js"],
            FileStamp {
                size: 4,
                mod_time: 100
            }
        );
    }
}

fn allowed_relative(root: &Path, relative: &str, ignores: &[String]) -> Result<bool> {
    let normalized = normalize_remote(relative)?;
    if normalized.is_empty() {
        return Ok(false);
    }
    let mut path = root.to_path_buf();
    let mut partial = String::new();
    for component in normalized.split('/') {
        if !partial.is_empty() {
            partial.push('/');
        }
        partial.push_str(component);
        if matches(ignores, &partial, true) {
            return Ok(false);
        }
        path.push(component);
        match fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink() => return Ok(false),
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(true)
}

fn selected_relative(
    root: &Path,
    relative: &str,
    ignores: &[String],
    includes: &[String],
) -> Result<bool> {
    Ok(allowed_relative(root, relative, ignores)?
        && !relative.ends_with(".d.ts")
        && matches(includes, relative, false))
}

/// Synchronize the specified relative changes. Local removals only invalidate the cache.
pub fn sync_changes(
    api: &mut impl RemoteApi,
    options: &Options,
    state: &mut State,
    modified: &[String],
    deleted: &[String],
) -> Result<Summary> {
    if modified.is_empty() && deleted.is_empty() {
        return full_sync(api, options, state);
    }
    let includes = patterns(&options.include, &["*.js", "*.ts"])?;
    let ignores = patterns(&options.ignore, IGNORES)?;
    let mut paths: BTreeSet<String> = modified
        .iter()
        .map(|v| v.trim().replace('\\', "/"))
        .filter(|v| !v.is_empty())
        .collect();
    for relative in deleted {
        let relative = relative.trim().replace('\\', "/");
        if !selected_relative(&options.source, &relative, &ignores, &includes)? {
            continue;
        }
        let remote = join_remote(&options.destination, &relative)?;
        state.upload_cache.remove(&remote);
        if options.source.join(&relative).is_file() {
            paths.insert(relative);
        }
    }
    if !deleted.is_empty() {
        if let Some(path) = &options.cache_path {
            state.save(path)?;
        }
    }
    let present = remote_files(api, &options.host)?;
    let mut summary = Summary::default();
    for relative in paths {
        if !selected_relative(&options.source, &relative, &ignores, &includes)? {
            continue;
        }
        let remote = join_remote(&options.destination, &relative)?;
        let path = options.source.join(&relative);
        let metadata = match fs::metadata(&path) {
            Ok(m) if m.is_file() => m,
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        let current = stamp(&metadata)?;
        upload(
            api,
            options,
            state,
            &mut summary,
            &present,
            remote,
            &path,
            current,
        );
    }
    save_summary(options, state, &mut summary);
    Ok(summary)
}

#[cfg(test)]
mod behavior_tests {
    use super::*;
    #[derive(Default)]
    struct Fake {
        present: Vec<String>,
        uploads: Vec<String>,
    }
    impl RemoteApi for Fake {
        fn get_all_file_metadata(&mut self, _: &str) -> Result<Vec<String>> {
            Ok(self.present.clone())
        }
        fn push_file(&mut self, _: &str, path: &str, _: &str) -> Result<()> {
            self.uploads.push(path.to_owned());
            Ok(())
        }
    }
    #[test]
    fn missing_remote_reuploads_and_deletion_only_forgets_cache() {
        let root = std::env::temp_dir().join(format!("bbrs-sync-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("x.js"), "code").unwrap();
        let options = Options {
            source: root.clone(),
            destination: "scripts".into(),
            host: "home".into(),
            include: vec![],
            ignore: vec![],
            cache_path: None,
        };
        let mut api = Fake::default();
        let mut state = State::default();
        assert_eq!(
            full_sync(&mut api, &options, &mut state).unwrap().uploaded,
            1
        );
        api.present.push("scripts/x.js".into());
        assert_eq!(
            full_sync(&mut api, &options, &mut state).unwrap().skipped,
            1
        );
        api.present.clear();
        assert_eq!(
            full_sync(&mut api, &options, &mut state).unwrap().uploaded,
            1
        );
        fs::remove_file(root.join("x.js")).unwrap();
        sync_changes(&mut api, &options, &mut state, &[], &["x.js".into()]).unwrap();
        assert!(!state.upload_cache.contains_key("scripts/x.js"));
        assert_eq!(api.uploads.len(), 2);
        fs::remove_dir(root).unwrap();
    }
}

#[cfg(test)]
mod parity_tests {
    use super::*;
    #[test]
    fn go_patterns() {
        assert!(match_one("*.js", "abc.js"));
        assert!(!match_one("*.js", "x/a.js"));
        assert!(match_one("[!a]", "!"));
        assert!(!match_one("[!a]", "b"));
        assert!(match_one("[^a]", "b"));
        assert!(match_one(r"\*", "*"));
        assert!(parse_pattern("[a-]").is_err());
        assert!(parse_pattern("[abc").is_err());
    }
    #[test]
    fn invalid_utf8_replaces_each_bad_byte() {
        assert_eq!(go_utf8(&[0xf0, 0x9f]), "\u{fffd}\u{fffd}");
    }
}

#[cfg(test)]
mod safety_tests {
    use super::*;
    #[test]
    fn cache_round_trip_and_ignored_ancestors() {
        let dir = std::env::temp_dir().join(format!("bbrs-cache-test-{}", std::process::id()));
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        let file = dir.join("cache.json");
        let mut state = State::default();
        state.upload_cache.insert(
            "a.js".into(),
            FileStamp {
                size: 3,
                mod_time: -1,
            },
        );
        state.save(&file).unwrap();
        assert_eq!(State::load(&file).unwrap().upload_cache, state.upload_cache);
        let ignores = patterns(&[], IGNORES).unwrap();
        assert!(!allowed_relative(&dir, "node_modules/x.js", &ignores).unwrap());
        assert!(allowed_relative(&dir, "src/x.js", &ignores).unwrap());
        assert!(allowed_relative(&dir, "../x.js", &ignores).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn rejects_symlink_ancestors() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("bbrs-link-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        symlink(std::env::temp_dir(), dir.join("link")).unwrap();
        assert!(!allowed_relative(&dir, "link/x.js", &patterns(&[], IGNORES).unwrap()).unwrap());
        fs::remove_file(dir.join("link")).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;
    #[test]
    fn selects_only_matching_unignored_files() {
        let dir = std::env::temp_dir().join(format!("bbrs-snapshot-{}", std::process::id()));
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::write(dir.join("yes.js"), "a").unwrap();
        fs::write(dir.join("no.d.ts"), "a").unwrap();
        fs::write(dir.join("node_modules/no.js"), "a").unwrap();
        let options = Options {
            source: dir.clone(),
            destination: String::new(),
            host: "home".into(),
            include: vec![],
            ignore: vec![],
            cache_path: None,
        };
        let snapshot = source_snapshot(&options).unwrap();
        assert_eq!(snapshot.len(), 1);
        assert!(snapshot.contains_key("yes.js"));
        fs::remove_dir_all(dir).unwrap();
        assert!(source_snapshot(&options).is_err());
    }
}
