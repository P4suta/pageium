use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
    time::timeout,
};

const REPLY_LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
pub(crate) struct LibraryQuery {
    pub(crate) query: String,
    pub(crate) books: Vec<String>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
}

#[derive(Debug, Deserialize)]
pub(crate) struct LibraryMatches {
    pub(crate) searched: usize,
    pub(crate) total: usize,
    pub(crate) hits: Vec<LibraryHit>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct LibraryHit {
    pub(crate) book: String,
    #[serde(flatten)]
    pub(crate) passage: Passage,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Passage {
    page: u32,
    before: String,
    #[serde(rename = "match")]
    matched: String,
    after: String,
}

pub(crate) struct LibrarySearch(Arc<Worker>);

struct Worker {
    script: PathBuf,
    database: PathBuf,
    revision: &'static str,
    process: Mutex<Option<Process>>,
}

struct Process {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl LibrarySearch {
    pub(crate) fn new(script: PathBuf, database: PathBuf, revision: &'static str) -> Self {
        Self(Arc::new(Worker {
            script,
            database,
            revision,
            process: Mutex::new(None),
        }))
    }

    pub(crate) async fn find(&self, query: LibraryQuery) -> Result<LibraryMatches> {
        let worker = Arc::clone(&self.0);
        // A detached exchange keeps the loaded library when a browser abandons its request.
        tokio::spawn(async move { worker.exchange(&query).await }).await?
    }
}

impl Worker {
    fn start(&self) -> Result<Process> {
        let mut child = Command::new("node")
            .arg("--max-old-space-size=1024")
            .arg(&self.script)
            .arg(&self.database)
            .arg(self.revision)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        Ok(Process {
            input: child.stdin.take().context("Missing search input")?,
            output: BufReader::new(child.stdout.take().context("Missing search output")?),
            _child: child,
        })
    }

    async fn exchange(&self, query: &LibraryQuery) -> Result<LibraryMatches> {
        let mut slot = self.process.lock().await;
        let mut process = match slot.take() {
            Some(process) => process,
            None => self.start()?,
        };
        let line = timeout(Duration::from_secs(30), async {
            let mut message = serde_json::to_vec(query)?;
            message.push(b'\n');
            process.input.write_all(&message).await?;
            let mut line = Vec::new();
            (&mut process.output)
                .take(REPLY_LIMIT)
                .read_until(b'\n', &mut line)
                .await?;
            ensure!(line.last() == Some(&b'\n'), "Incomplete search reply");
            Ok(line)
        })
        .await??;
        *slot = Some(process);
        serde_json::from_slice::<Option<_>>(&line)?.context("Search failed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKER: &str = r#"
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
    const { query } = JSON.parse(line);
    if (query === "exit") process.exit(1);
    if (query === "slow") await new Promise((done) => setTimeout(done, 200));
    const reply = query === "fail" ? null : { searched: process.pid, total: 0, hits: [] };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
}
"#;

    fn query(text: &str) -> LibraryQuery {
        LibraryQuery {
            query: text.into(),
            books: Vec::new(),
            offset: 0,
            limit: 1,
        }
    }

    #[tokio::test]
    async fn keeps_one_process_through_abandoned_and_failed_queries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let script = root.path().join("worker.mjs");
        std::fs::write(&script, WORKER)?;
        let search = LibrarySearch::new(script, root.path().join("text.sqlite3"), "current");
        let process = search.find(query("first")).await?.searched;

        let abandoned = timeout(Duration::from_millis(20), search.find(query("slow"))).await;
        assert!(abandoned.is_err());
        assert_eq!(search.find(query("second")).await?.searched, process);

        assert!(search.find(query("fail")).await.is_err());
        assert_eq!(search.find(query("third")).await?.searched, process);

        assert!(search.find(query("exit")).await.is_err());
        assert_ne!(search.find(query("fourth")).await?.searched, process);
        Ok(())
    }
}
