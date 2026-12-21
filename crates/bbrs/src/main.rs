mod logging;

use bbrs_config::{Cli, Config};
use bbrs_sync::{Options, RemoteApi, State};
use bitburner_protocol::Client;
use clap::Parser;
use sha2::{Digest, Sha256};
use std::{
    net::{TcpListener, TcpStream},
    path::{Component, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

static LOGGER: std::sync::OnceLock<logging::Logger> = std::sync::OnceLock::new();

macro_rules! log {
    ($level:ident, $($arg:tt)*) => {{
        let message = format!($($arg)*);
        if let Some(logger) = LOGGER.get() { logger.$level(&message); }
        else { std::eprintln!("{message}"); }
    }};
}

struct Remote(Client, u64);
fn reserve_connection(active: &AtomicBool) -> bool {
    active
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}
fn stop_connection(stopping: &AtomicBool, current: &Mutex<Option<TcpStream>>) {
    stopping.store(true, Ordering::Release);
    if let Some(stream) = current.lock().unwrap().as_ref() {
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }
}
impl RemoteApi for Remote {
    fn get_all_file_metadata(&mut self, host: &str) -> Result<Vec<String>, String> {
        log!(
            debug,
            "connection {}: requesting getAllFileMetadata",
            self.1
        );
        let value = self.0.get_all_file_metadata(host)?;
        let entries = value.as_array().ok_or("metadata result is not an array")?;
        entries
            .iter()
            .map(|v| {
                v.get("filename")
                    .and_then(|f| f.as_str())
                    .map(str::to_owned)
                    .ok_or_else(|| "metadata entry missing filename".to_string())
            })
            .collect()
    }
    fn push_file(&mut self, host: &str, path: &str, content: &str) -> Result<(), String> {
        log!(debug, "connection {}: requesting pushFile", self.1);
        self.0.push_file(host, path, content)
    }
}

fn options(config: &Config) -> Result<Options, String> {
    let mut source = PathBuf::new();
    for component in config.source.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                source.pop();
            }
            other => source.push(other.as_os_str()),
        }
    }
    let source_text = source.to_str().ok_or("source path is not valid UTF-8")?;
    let key = serde_json::to_string(&[source_text, &config.target, &config.destination])
        .map_err(|e| e.to_string())?
        .replace('&', "\\u0026")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    let hash = Sha256::digest(key);
    let name = hash.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let home = dirs::home_dir().ok_or("cannot resolve home directory")?;
    Ok(Options {
        source,
        destination: config.destination.clone(),
        host: config.target.clone(),
        include: config.include.clone(),
        ignore: config.ignore.clone(),
        cache_path: Some(
            home.join(".local/state/bbrs/cache")
                .join(format!("{name}.json")),
        ),
    })
}

fn report(summary: bbrs_sync::Summary) {
    if summary.uploaded > 0 || summary.failed > 0 {
        log!(
            info,
            "sync: {} uploaded, {} skipped, {} failed",
            summary.uploaded,
            summary.skipped,
            summary.failed
        );
    }
    for error in summary.errors {
        log!(error, "sync: {error}");
    }
}

fn serve(
    stream: TcpStream,
    id: u64,
    config: Config,
    active: Arc<AtomicBool>,
    current: Arc<Mutex<Option<TcpStream>>>,
    stopping: Arc<AtomicBool>,
) {
    let started = Instant::now();
    struct Guard(Arc<AtomicBool>, Arc<Mutex<Option<TcpStream>>>);
    impl Drop for Guard {
        fn drop(&mut self) {
            *self.1.lock().unwrap() = None;
            self.0.store(false, Ordering::Release);
        }
    }
    let _guard = Guard(active, current);
    if let Err(e) = serve_inner(stream, &config, &stopping, id) {
        log!(debug, "connection {id}: session error: {e}");
        if !stopping.load(Ordering::Acquire) {
            log!(warn, "connection ended: {e}");
        }
    }
    log!(
        debug,
        "connection {id}: session ended after {:?}",
        started.elapsed()
    );
}

fn prepare_stream(stream: &TcpStream) -> std::io::Result<()> {
    // Accepted sockets inherit the listener's nonblocking mode on Windows.
    stream.set_nonblocking(false)
}

fn serve_inner(
    stream: TcpStream,
    config: &Config,
    stopping: &AtomicBool,
    id: u64,
) -> Result<(), String> {
    prepare_stream(&stream).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let socket = tungstenite::accept(stream).map_err(|e| format!("WebSocket handshake: {e}"))?;
    log!(debug, "connection {id}: WebSocket handshake completed");
    let options = options(config)?;
    run_session(socket, options, stopping, id)
}

fn run_session(
    socket: tungstenite::WebSocket<TcpStream>,
    options: Options,
    stopping: &AtomicBool,
    id: u64,
) -> Result<(), String> {
    use notify::Watcher;
    let mut remote = Remote(Client::new(socket).map_err(|e| e.to_string())?, id);
    let cache_path = options.cache_path.as_ref().unwrap();
    let mut state = match std::fs::read(cache_path) {
        Ok(data) => match serde_json::from_slice::<State>(&data) {
            Ok(state) if state.version <= 1 => state,
            _ => {
                log!(warn, "invalid or unsupported upload cache; rebuilding");
                State::default()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
        Err(e) => return Err(format!("read cache: {e}")),
    };
    log!(
        info,
        "Bitburner connected; syncing {}",
        options.source.display()
    );
    log!(debug, "loaded {} cached uploads", state.upload_cache.len());
    let (events_tx, events_rx) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
    let mut watcher = match notify::recommended_watcher(events_tx) {
        Ok(mut watcher) => match watcher.watch(&options.source, notify::RecursiveMode::Recursive) {
            Ok(()) => Some(watcher),
            Err(e) => {
                log!(warn, "native watch unavailable; polling: {e}");
                None
            }
        },
        Err(e) => {
            log!(warn, "native watch unavailable; polling: {e}");
            None
        }
    };
    let mut previous = loop {
        if stopping.load(Ordering::Acquire) {
            return Ok(());
        }
        match bbrs_sync::source_snapshot(&options) {
            Ok(snapshot) => break snapshot,
            Err(e) => {
                log!(warn, "initial watch scan: {e}");
                thread::sleep(Duration::from_millis(750));
                remote.0.get_file_names(&options.host)?;
            }
        }
    };
    report(bbrs_sync::full_sync(&mut remote, &options, &mut state)?);
    let mut heartbeat = std::time::Instant::now();
    let mut rescan_all = false;
    loop {
        if stopping.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut event_paths = Vec::new();
        let mut collect = |event: notify::Result<notify::Event>| match event {
            Ok(event)
                if matches!(
                    event.kind,
                    notify::EventKind::Create(_)
                        | notify::EventKind::Modify(_)
                        | notify::EventKind::Remove(_)
                ) =>
            {
                event_paths.extend(event.paths)
            }
            Ok(_) => {}
            Err(e) => {
                log!(warn, "watch: {e}");
                rescan_all = true;
            }
        };
        match events_rx.recv_timeout(Duration::from_millis(750)) {
            Ok(event) => {
                collect(event);
                thread::sleep(Duration::from_millis(200));
                while let Ok(event) = events_rx.try_recv() {
                    collect(event);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                if watcher.is_some() {
                    rescan_all = true;
                    log!(warn, "native watcher stopped; polling");
                }
                watcher = None;
                thread::sleep(Duration::from_millis(750));
            }
        }
        if stopping.load(Ordering::Acquire) {
            return Ok(());
        }
        let _ = &watcher;
        let current = match bbrs_sync::source_snapshot(&options) {
            Ok(snapshot) => snapshot,
            Err(e) => {
                log!(warn, "watch scan: {e}");
                rescan_all = true;
                if heartbeat.elapsed() >= Duration::from_secs(5) {
                    remote.0.get_file_names(&options.host)?;
                    heartbeat = std::time::Instant::now();
                }
                continue;
            }
        };
        if rescan_all {
            state.upload_cache.clear();
            report(bbrs_sync::full_sync(&mut remote, &options, &mut state)?);
            rescan_all = false;
            heartbeat = std::time::Instant::now();
            previous = current;
            continue;
        }
        let mut modified: Vec<String> = current
            .iter()
            .filter(|(path, stamp)| previous.get(*path) != Some(*stamp))
            .map(|(path, _)| path.clone())
            .collect();
        for path in event_paths {
            if let Ok(relative) = path.strip_prefix(&options.source) {
                let relative = relative.to_string_lossy().replace('\\', "/");
                if current.contains_key(&relative) && !modified.contains(&relative) {
                    let remote_path = if options.destination.is_empty() {
                        relative.clone()
                    } else {
                        format!("{}/{}", options.destination, relative)
                    };
                    state.upload_cache.remove(&remote_path);
                    modified.push(relative);
                }
            }
        }
        let deleted: Vec<String> = previous
            .keys()
            .filter(|path| !current.contains_key(*path))
            .cloned()
            .collect();
        if !modified.is_empty() || !deleted.is_empty() {
            log!(
                debug,
                "syncing {} modified and {} deleted local paths",
                modified.len(),
                deleted.len()
            );
            report(bbrs_sync::sync_changes(
                &mut remote,
                &options,
                &mut state,
                &modified,
                &deleted,
            )?);
            heartbeat = std::time::Instant::now();
        } else if heartbeat.elapsed() >= Duration::from_secs(5) {
            log!(
                debug,
                "connection {}: requesting getFileNames (heartbeat)",
                remote.1
            );
            remote.0.get_file_names(&options.host)?;
            heartbeat = std::time::Instant::now();
        }
        previous = current;
    }
}

fn run() -> Result<(), String> {
    let config = bbrs_config::load(Cli::parse())?;
    let log_dir = dirs::home_dir().map(|p| p.join(".local/state/bbrs/logs"));
    match logging::Logger::new(log_dir.as_deref(), config.verbose) {
        Ok(logger) => {
            let _ = LOGGER.set(logger);
        }
        Err(error) => {
            std::eprintln!("file logging unavailable: {error}");
            let _ =
                LOGGER.set(logging::Logger::new(None, config.verbose).map_err(|e| e.to_string())?);
        }
    }
    let listener = TcpListener::bind((config.listen.as_str(), config.port))
        .map_err(|e| format!("listen: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    log!(
        info,
        "listening for Bitburner Remote API on ws://{}:{}",
        config.listen,
        config.port
    );
    let active = Arc::new(AtomicBool::new(false));
    let stopping = Arc::new(AtomicBool::new(false));
    let current = Arc::new(Mutex::new(None::<TcpStream>));
    let signal_stop = Arc::clone(&stopping);
    let signal_current = Arc::clone(&current);
    ctrlc::set_handler(move || {
        stop_connection(&signal_stop, &signal_current);
    })
    .map_err(|e| e.to_string())?;
    let mut worker: Option<thread::JoinHandle<()>> = None;
    let mut next_connection_id = 0u64;
    while !stopping.load(Ordering::Acquire) {
        let stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(e) => {
                log!(error, "accept: {e}");
                continue;
            }
        };
        next_connection_id = next_connection_id.wrapping_add(1);
        let id = next_connection_id;
        log!(
            debug,
            "connection {id}: accepted TCP peer {:?}",
            stream.peer_addr()
        );
        if !reserve_connection(&active) {
            log!(
                debug,
                "connection {id}: rejected because a session is active"
            );
            log!(warn, "rejecting additional connection");
            continue;
        }
        let config = config.clone();
        let active = Arc::clone(&active);
        *current.lock().unwrap() = Some(stream.try_clone().map_err(|e| e.to_string())?);
        if stopping.load(Ordering::Acquire) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        let current = Arc::clone(&current);
        let stopping = Arc::clone(&stopping);
        if let Some(previous) = worker.take() {
            let _: thread::Result<()> = previous.join();
        }
        worker = Some(thread::spawn(move || {
            serve(stream, id, config, active, current, stopping)
        }));
    }
    if let Some(worker) = worker {
        let _ = worker.join();
    }
    log!(info, "shutdown complete");
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        log!(error, "bbrs: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_concurrent_connection_and_allows_next() {
        let active = AtomicBool::new(false);
        assert!(reserve_connection(&active));
        assert!(!reserve_connection(&active));
        active.store(false, Ordering::Release);
        assert!(reserve_connection(&active));
    }

    #[test]
    fn shutdown_closes_active_socket_and_sets_stop_flag() {
        use std::io::Read;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let server = listener.accept().unwrap().0;
        let stopping = AtomicBool::new(false);
        let current = Mutex::new(Some(server));
        stop_connection(&stopping, &current);
        assert!(stopping.load(Ordering::Acquire));
        let mut byte = [0];
        assert_eq!(peer.read(&mut byte).unwrap(), 0);
    }
    #[test]
    fn accepted_stream_waits_for_data() {
        use std::io::Read;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => thread::yield_now(),
                Err(e) => panic!("accept: {e}"),
            }
        };
        prepare_stream(&stream).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let writer = thread::spawn(move || {
            use std::io::Write;
            thread::sleep(Duration::from_millis(100));
            peer.write_all(b"x").unwrap();
        });
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        assert_eq!(&byte, b"x");
        writer.join().unwrap();
    }
    #[test]
    fn idle_session_stops_without_waiting_for_heartbeat() {
        let root = std::env::temp_dir().join(format!("bbrs-stop-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let options = Options {
            source: root.clone(),
            destination: "scripts".into(),
            host: "home".into(),
            include: vec![],
            ignore: vec![],
            cache_path: Some(root.join("cache.json")),
        };
        let stopping = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stopping);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            done_tx
                .send(run_session(socket, options, &worker_stop, 1))
                .unwrap();
        });
        let (mut game, _) =
            tungstenite::client(format!("ws://{addr}"), TcpStream::connect(addr).unwrap()).unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        game.send(tungstenite::Message::Text(
            serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":[]})
                .to_string()
                .into(),
        ))
        .unwrap();
        stopping.store(true, Ordering::Release);
        assert!(done_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .is_ok());
        worker.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn fake_game_receives_initial_upload() {
        let root = std::env::temp_dir().join(format!("bbrs-session-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("file.js"), "hello").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let options = Options {
            source: root.clone(),
            destination: "scripts".into(),
            host: "home".into(),
            include: vec![],
            ignore: vec![],
            cache_path: Some(root.join(".bbrs/cache.json")),
        };
        let worker = thread::spawn(move || {
            let socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            run_session(socket, options, &AtomicBool::new(false), 1)
        });
        let (mut game, _) =
            tungstenite::client(format!("ws://{addr}"), TcpStream::connect(addr).unwrap()).unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "getAllFileMetadata");
        game.send(tungstenite::Message::Text(
            serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":[]})
                .to_string()
                .into(),
        ))
        .unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "pushFile");
        assert_eq!(request["params"]["filename"], "scripts/file.js");
        assert_eq!(request["params"]["content"], "hello");
        game.send(tungstenite::Message::Text(
            serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":"OK"})
                .to_string()
                .into(),
        ))
        .unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        std::fs::write(root.join("file.js"), "updated content").unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "getAllFileMetadata");
        game.send(tungstenite::Message::Text(serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":[{"filename":"scripts/file.js"}]}).to_string().into())).unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "pushFile");
        assert_eq!(request["params"]["content"], "updated content");
        game.send(tungstenite::Message::Text(
            serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":"OK"})
                .to_string()
                .into(),
        ))
        .unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        std::fs::remove_file(root.join("file.js")).unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "getAllFileMetadata");
        game.send(tungstenite::Message::Text(serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":[{"filename":"scripts/file.js"}]}).to_string().into())).unwrap();
        drop(game);
        assert!(worker.join().unwrap().is_err());
        // A new session performs a fresh metadata request after reconnect.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let options = Options {
            source: root.clone(),
            destination: "scripts".into(),
            host: "home".into(),
            include: vec![],
            ignore: vec![],
            cache_path: Some(root.join(".bbrs/cache.json")),
        };
        let worker = thread::spawn(move || {
            let socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            run_session(socket, options, &AtomicBool::new(false), 1)
        });
        let (mut game, _) =
            tungstenite::client(format!("ws://{addr}"), TcpStream::connect(addr).unwrap()).unwrap();
        let request: serde_json::Value =
            serde_json::from_str(game.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "getAllFileMetadata");
        game.send(tungstenite::Message::Text(serde_json::json!({"jsonrpc":"2.0","id":request["id"],"result":[{"filename":"scripts/file.js"}]}).to_string().into())).unwrap();
        drop(game);
        assert!(worker.join().unwrap().is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
