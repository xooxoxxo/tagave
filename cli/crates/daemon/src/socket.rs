//! The daemon's Unix socket: taking it, and talking to clients.
//!
//! - **Private.** The folder is 0700 and belongs to the person; one that is a
//!   symlink or somebody else's is refused. The socket is made under another
//!   name, set to 0600 and only then moved to its path.
//! - **One daemon.** `daemon.lock` beside the socket is locked while a daemon
//!   lives, and only its holder replaces or removes the socket. The lock file
//!   stays: removing it would let two daemons lock two files.
//! - **The end.** `daemon.alive` is locked, shared, until a daemon's last
//!   requests are done. That is after the next one may start.
//! - **Clients.** One JSON line per request, at most [`MAX_LINE`] bytes,
//!   answered in order. A client that closes its writing side still gets the
//!   replies to what it sent; then the connection closes, subscribed or not.

use std::fs::{self, DirBuilder, File, OpenOptions, Permissions, TryLockError};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::Value;
use tagave_proto::{Command, ErrorBody, ErrorCode, Reply, Request, SubscribeData};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream, unix};
use tokio::sync::{Notify, Semaphore, mpsc};

use crate::DaemonError;
use crate::dispatch::Dispatcher;
use crate::hub::{OUTBOX, Outbox, line};

/// The longest request, its newline included.
pub const MAX_LINE: usize = 64 * 1024;
/// Clients at once. macOS gives a process 256 files.
const MAX_CLIENTS: usize = 100;

/// The bound socket. Dropping it removes the socket file, then the lock.
pub(crate) struct Socket {
    pub listener: UnixListener,
    path: PathBuf,
    inode: u64,
    _lock: File,
}

impl Socket {
    pub fn bind(path: &Path) -> Result<Self, DaemonError> {
        let failed = |err: io::Error| DaemonError::Socket(format!("{}: {err}", path.display()));
        if let Some(why) = crate::paths::socket_too_long(path) {
            return Err(DaemonError::Socket(why));
        }
        let folder = path.parent().unwrap_or(Path::new("/"));
        // SAFETY: no arguments, cannot fail.
        let me = unsafe { libc::geteuid() };
        private_folder(folder, me).map_err(failed)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path.with_extension("lock"))
            .map_err(failed)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(DaemonError::AlreadyRunning),
            Err(TryLockError::Error(err)) if cannot_lock(&err) => {
                let lock = path.with_extension("lock");
                return Err(DaemonError::Socket(format!(
                    "{}: this file system cannot lock files, so the player cannot \
                     make sure only one runs",
                    lock.display()
                )));
            }
            Err(TryLockError::Error(err)) => return Err(failed(err)),
        }
        // someone deleted the lock file under a live daemon
        if std::os::unix::net::UnixStream::connect(path).is_ok() {
            return Err(DaemonError::AlreadyRunning);
        }
        let new = path.with_extension("new");
        match fs::remove_file(&new) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(failed(err)),
            _ => {}
        }
        let listener = UnixListener::bind(&new).map_err(failed)?;
        let ready = fs::set_permissions(&new, Permissions::from_mode(0o600))
            .and_then(|()| fs::symlink_metadata(&new))
            .and_then(|meta| fs::rename(&new, path).map(|()| meta.ino()));
        let inode = ready.map_err(|err| {
            let _ = fs::remove_file(&new);
            failed(err)
        })?;
        Ok(Self {
            listener,
            path: path.into(),
            inode,
            _lock: lock,
        })
    }
}

/// Keep it until the daemon has ended. Without it nobody waits for that.
pub(crate) fn alive(socket: &Path) -> Option<File> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(socket.with_extension("alive"))
        .ok()?;
    file.try_lock_shared().ok()?;
    Some(file)
}

impl Drop for Socket {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|meta| meta.ino() == self.inode) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Locks are not offered here (NFS without a lock manager, some FUSE file
/// systems), as opposed to failing.
fn cannot_lock(err: &io::Error) -> bool {
    // on Linux EOPNOTSUPP and ENOTSUP are one number: not a match pattern
    let unsupported = [libc::ENOLCK, libc::EOPNOTSUPP, libc::ENOTSUP];
    err.kind() == io::ErrorKind::Unsupported
        || err
            .raw_os_error()
            .is_some_and(|raw| unsupported.contains(&raw))
}

/// Makes the folder, or takes one that belongs to `me`, and closes it to
/// others. The folder it is in may be a symlink (a linked state folder), if
/// what it leads to is `me`'s and nobody else may write there: nobody else
/// can then replace the folder.
fn private_folder(folder: &Path, me: u32) -> io::Result<()> {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)?;
    let refused = |why| io::Error::new(io::ErrorKind::PermissionDenied, why);
    if let Some(parent) = folder.parent().filter(|parent| parent.is_symlink()) {
        let meta = fs::metadata(parent)?;
        if meta.uid() != me {
            return Err(refused("its folder belongs to someone else"));
        }
        if meta.mode() & 0o022 != 0 {
            return Err(refused("others can write in its folder"));
        }
    }
    // what is checked is what was opened, whatever the path means later
    let dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(folder)
        .map_err(|err| match err.raw_os_error() {
            Some(libc::ELOOP | libc::ENOTDIR) => refused("its folder is a symlink"),
            _ => err,
        })?;
    let meta = dir.metadata()?;
    if meta.uid() != me {
        return Err(refused("its folder belongs to someone else"));
    }
    if meta.mode() & 0o7777 != 0o700 {
        dir.set_permissions(Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Takes clients until dropped.
pub(crate) async fn serve(listener: &UnixListener, dispatcher: Arc<Dispatcher>) {
    static CONNECTIONS: AtomicU64 = AtomicU64::new(0);
    let room = Arc::new(Semaphore::new(MAX_CLIENTS));
    let mut clients = tokio::task::JoinSet::new();
    loop {
        while clients.try_join_next().is_some() {}
        let Ok((stream, _)) = listener.accept().await else {
            // out of files: wait for a client to leave
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let Ok(place) = room.clone().try_acquire_owned() else {
            continue;
        };
        let id = CONNECTIONS.fetch_add(1, Ordering::Relaxed);
        let dispatcher = dispatcher.clone();
        clients.spawn(async move {
            client(stream, id, &dispatcher).await;
            dispatcher.hub.leave(id);
            drop(place);
        });
    }
}

async fn client(stream: UnixStream, id: u64, dispatcher: &Dispatcher) {
    let (read, write) = stream.into_split();
    let (lines, outgoing) = mpsc::channel(OUTBOX);
    let kill = Arc::new(Notify::new());
    let out = Outbox {
        lines,
        kill: kill.clone(),
    };
    let reading = async {
        requests(read, id, &out, dispatcher).await;
        // so the writer ends once the replies are out
        dispatcher.hub.leave(id);
        drop(out);
        std::future::pending::<()>().await;
    };
    tokio::select! {
        () = reading => {}
        () = writer(write, outgoing) => {}
        () = kill.notified() => {}
    }
}

async fn writer(mut to: unix::OwnedWriteHalf, mut lines: mpsc::Receiver<String>) {
    while let Some(line) = lines.recv().await {
        if to.write_all(line.as_bytes()).await.is_err() {
            return;
        }
    }
}

async fn requests(from: unix::OwnedReadHalf, id: u64, out: &Outbox, dispatcher: &Dispatcher) {
    let mut from = BufReader::new(from);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut limited = (&mut from).take(MAX_LINE as u64);
        match limited.read_until(b'\n', &mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if buf.len() == MAX_LINE && buf.last() != Some(&b'\n') {
            let message = format!("request longer than {MAX_LINE} bytes");
            let error = ErrorBody::new(ErrorCode::BadArgs, message);
            let _ = out.lines.send(line(&reply(0, Err(error)))).await;
            return;
        }
        if buf.trim_ascii().is_empty() {
            continue;
        }
        if !answer(&buf, id, out, dispatcher).await {
            return;
        }
    }
}

/// False when the client is gone.
async fn answer(request: &[u8], id: u64, out: &Outbox, dispatcher: &Dispatcher) -> bool {
    if dispatcher.stopping.load(Ordering::Acquire) {
        return false;
    }
    let (request_id, command) = parse(request);
    let result = match command {
        Ok(Command::Subscribe(args)) => {
            let accepted = args.accepted();
            let data = serde_json::to_value(SubscribeData::new(&accepted)).ok();
            let reply = reply(request_id, Ok(data));
            // settles whether anyone is signed in
            let _ = dispatcher.accounts.session(false).await;
            return dispatcher.hub.subscribe(id, accepted, out.clone(), &reply);
        }
        Ok(Command::Quit(_)) => {
            dispatcher.stopping.store(true, Ordering::Release);
            let sent = out.lines.send(line(&reply(request_id, Ok(None)))).await;
            dispatcher.quit.notify_one();
            return sent.is_ok();
        }
        Ok(command) => dispatcher.run(command).await,
        Err(err) => Err(err),
    };
    out.lines
        .send(line(&reply(request_id, result)))
        .await
        .is_ok()
}

/// The request's id, 0 when it has none, and its command.
fn parse(request: &[u8]) -> (u64, Result<Command, ErrorBody>) {
    let bad = |why: &str| Err(ErrorBody::new(ErrorCode::BadArgs, why));
    let Ok(value) = serde_json::from_slice::<Value>(request) else {
        return (0, bad("not JSON"));
    };
    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
    if !value.is_object() {
        return (id, bad("not a request"));
    }
    match serde_json::from_value::<Request>(value) {
        Ok(request) => (id, Command::from_request(&request)),
        Err(err) => (id, bad(&format!("not a request: {err}"))),
    }
}

fn reply(id: u64, result: Result<Option<Value>, ErrorBody>) -> Reply {
    let (data, error) = match result {
        Ok(data) => (data, None),
        Err(error) => (None, Some(error)),
    };
    Reply {
        id,
        ok: error.is_none(),
        data,
        error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn somebody_else_s_folder_is_refused_and_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("run");
        fs::create_dir(&folder).unwrap();
        fs::set_permissions(&folder, Permissions::from_mode(0o755)).unwrap();
        let mode = || fs::metadata(&folder).unwrap().mode() & 0o7777;
        let owner = fs::metadata(&folder).unwrap().uid();
        let refused = private_folder(&folder, owner + 1).unwrap_err();
        assert!(refused.to_string().contains("someone else"), "{refused}");
        assert_eq!(mode(), 0o755);
        private_folder(&folder, owner).unwrap();
        assert_eq!(mode(), 0o700);
    }

    /// `~/.local/state/tagave` may be a symlink (dotfiles), when what it
    /// leads to is the person's and nobody else may write there. The
    /// machine's folder in it may not.
    #[test]
    fn a_linked_state_folder_is_taken_when_it_is_safe() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        fs::set_permissions(&real, Permissions::from_mode(0o700)).unwrap();
        let state = dir.path().join("state");
        std::os::unix::fs::symlink(&real, &state).unwrap();
        let me = fs::metadata(&real).unwrap().uid();
        private_folder(&state.join("1a2b3c4d"), me).unwrap();
        // others may write where it leads
        fs::set_permissions(&real, Permissions::from_mode(0o777)).unwrap();
        let refused = private_folder(&state.join("1a2b3c4d"), me).unwrap_err();
        assert!(
            refused.to_string().contains("others can write"),
            "{refused}"
        );
        fs::set_permissions(&real, Permissions::from_mode(0o700)).unwrap();
        // somebody else's
        let refused = private_folder(&state.join("1a2b3c4d"), me + 1).unwrap_err();
        assert!(refused.to_string().contains("someone else"), "{refused}");
        // the machine's folder itself a symlink
        let host = dir.path().join("real/linked");
        std::os::unix::fs::symlink(&real, &host).unwrap();
        let refused = private_folder(&host, me).unwrap_err();
        assert!(refused.to_string().contains("symlink"), "{refused}");
    }

    #[test]
    fn a_socket_path_too_long_is_said_in_one_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a".repeat(120)).join("daemon.sock");
        let Err(DaemonError::Socket(said)) = Socket::bind(&path) else {
            panic!("bound");
        };
        assert!(said.starts_with(&path.display().to_string()), "{said}");
        assert!(said.contains("too long") && !said.contains('\n'), "{said}");
        assert!(!path.parent().unwrap().exists(), "nothing is made");
    }

    #[test]
    fn a_file_system_without_locks_is_named() {
        for raw in [libc::ENOLCK, libc::EOPNOTSUPP, libc::ENOTSUP] {
            assert!(cannot_lock(&io::Error::from_raw_os_error(raw)), "{raw}");
        }
        assert!(!cannot_lock(&io::Error::from_raw_os_error(libc::EACCES)));
    }
}
