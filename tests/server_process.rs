#![cfg(unix)]

use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Result, bail, ensure};

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn poll<T>(mut check: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        if let Some(value) = check()? {
            return Ok(value);
        }
        ensure!(
            Instant::now() < deadline,
            "The server did not reach the expected state"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn prepares_a_library_and_exits() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = |name: &str| root.path().join(name);
    for name in ["books", "web", "src"] {
        fs::create_dir(path(name))?;
    }
    fs::write(path("web/index.html"), b"Pageium")?;
    fs::write(path("src/prepare-book-text.mts"), "process.exit(2);")?;
    fs::write(path("src/embed-library.mts"), "")?;
    let prepare = || {
        Command::new(env!("CARGO_BIN_EXE_pageium"))
            .arg("--books")
            .arg(path("books"))
            .arg("--state")
            .arg(path("state"))
            .arg("--web")
            .arg(path("web"))
            .args(["--prepare", "only"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .status()
    };
    assert_eq!(prepare()?.code(), Some(1), "no books to prepare");
    fs::write(path("books/Locked.pdf"), b"%PDF-1.7")?;
    fs::write(
        path("books/Atlas.pdf"),
        b"%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 60 80]>>endobj
4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]>>endobj
trailer<</Root 1 0 R>>
%%EOF
",
    )?;
    assert!(prepare()?.success());
    let images = rusqlite::Connection::open(path("state/page-images.sqlite3"))?;
    let pages = images
        .prepare("SELECT page FROM previews WHERE substr(jpeg, 1, 2)=x'ffd8' ORDER BY page")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<i64>, _>>()?;
    assert_eq!(pages, [1, 2]);

    images.execute("UPDATE previews SET jpeg=x'ffd8'", [])?;
    let kept = || {
        images.query_row(
            "SELECT count(*) FROM previews WHERE jpeg=x'ffd8'",
            [],
            |row| row.get::<_, i64>(0),
        )
    };
    assert!(prepare()?.success());
    assert_eq!(kept()?, 2);
    fs::remove_file(path("books/Atlas.pdf"))?;
    assert!(prepare()?.success());
    assert_eq!(kept()?, 0);
    Ok(())
}

#[test]
fn serves_http_and_shuts_down_on_sigterm() -> Result<()> {
    let root = tempfile::tempdir()?;
    let books = root.path().join("books");
    let web = root.path().join("web");
    let log = root.path().join("stderr");
    fs::create_dir(&books)?;
    fs::create_dir(&web)?;
    fs::write(web.join("index.html"), b"Pageium")?;
    let mut server = Server(
        Command::new(env!("CARGO_BIN_EXE_pageium"))
            .arg("--books")
            .arg(&books)
            .arg("--state")
            .arg(root.path().join("state"))
            .arg("--web")
            .arg(&web)
            .args(["--listen", "127.0.0.1:0"])
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(fs::File::create(&log)?)
            .spawn()?,
    );
    let address = poll(|| {
        if let Some(status) = server.0.try_wait()? {
            bail!("Pageium exited before it was ready: {status}");
        }
        Ok(fs::read_to_string(&log)?
            .split_whitespace()
            .find_map(|word| word.strip_prefix("listen="))
            .and_then(|address| address.parse::<SocketAddr>().ok()))
    })?;
    let mut socket = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    socket.set_read_timeout(Some(Duration::from_secs(2)))?;
    socket.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut reply = String::new();
    socket.read_to_string(&mut reply)?;
    assert!(reply.starts_with("HTTP/1.1 204 "), "{reply}");
    assert!(
        Command::new("kill")
            .arg("-TERM")
            .arg(server.0.id().to_string())
            .status()?
            .success()
    );
    assert!(poll(|| Ok(server.0.try_wait()?))?.success());
    Ok(())
}
