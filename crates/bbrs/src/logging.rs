use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_SIZE: u64 = 10 * 1024 * 1024;
const BACKUPS: usize = 5;

/// Terminal logger with an optional timestamped, rotating log file.
pub struct Logger {
    verbose: bool,
    file: Mutex<Option<RotatingFile>>,
}
impl Logger {
    pub fn new(log_dir: Option<&Path>, verbose: bool) -> io::Result<Self> {
        let file = match log_dir {
            Some(dir) => {
                fs::create_dir_all(dir)?;
                let path = dir.join(format!("bbrs_log_{}.log", utc_timestamp()));
                Some(RotatingFile::open(path)?)
            }
            None => None,
        };
        Ok(Self {
            verbose,
            file: Mutex::new(file),
        })
    }
    pub fn debug(&self, message: &str) {
        if self.verbose {
            self.write("DEBUG", message);
        }
    }
    pub fn info(&self, message: &str) {
        self.write("INFO", message);
    }
    pub fn warn(&self, message: &str) {
        self.write("WARN", message);
    }
    pub fn error(&self, message: &str) {
        self.write("ERROR", message);
    }
    fn write(&self, level: &str, message: &str) {
        let line = format!("{} level={} msg={:?}\n", utc_timestamp(), level, message);
        let _ = io::stderr().write_all(line.as_bytes());
        if let Ok(mut file) = self.file.lock() {
            if let Some(file) = file.as_mut() {
                if let Err(e) = file.write_all(line.as_bytes()) {
                    let _ = writeln!(io::stderr(), "log file write failed: {e}");
                }
            }
        }
    }
}
struct RotatingFile {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}
impl RotatingFile {
    fn open(path: PathBuf) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata()?.len();
        Ok(Self {
            path,
            file: Some(file),
            size,
        })
    }
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        if self.size > 0 && self.size.saturating_add(data.len() as u64) > MAX_SIZE {
            self.rotate()?;
        }
        let file = self
            .file
            .as_mut()
            .ok_or_else(|| io::Error::other("log file is closed"))?;
        file.write_all(data)?;
        self.size += data.len() as u64;
        Ok(())
    }
    fn rotate(&mut self) -> io::Result<()> {
        self.file.take();
        for n in (1..=BACKUPS).rev() {
            let old = if n == 1 {
                self.path.clone()
            } else {
                backup_path(&self.path, n - 1)
            };
            let new = backup_path(&self.path, n);
            if old.exists() {
                match fs::remove_file(&new) {
                    Ok(()) => (),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e),
                }
            }
            match fs::rename(old, new) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
        self.file = Some(
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)?,
        );
        self.size = 0;
        Ok(())
    }
}
fn backup_path(path: &Path, n: usize) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(format!(".{n}"));
    PathBuf::from(s)
}
// Convert Unix days to a UTC Gregorian date without a platform-specific clock API.
fn utc_timestamp() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (seconds / 86400) as i64 + 719468;
    let era = days / 146097;
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    if month <= 2 {
        year += 1;
    }
    let tod = seconds % 86400;
    format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}",
        tod / 3600,
        tod / 60 % 60,
        tod % 60
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rotates_at_size_limit() {
        let dir = std::env::temp_dir().join(format!("bbrs-log-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.log");
        let mut f = RotatingFile::open(path.clone()).unwrap();
        f.size = MAX_SIZE;
        f.write_all(b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert!(backup_path(&path, 1).exists());
        drop(f);
        fs::remove_dir_all(dir).unwrap();
    }
}
