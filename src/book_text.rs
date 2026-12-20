use std::{
    collections::HashSet,
    ffi::OsString,
    fs::File,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use axum::body::Bytes;
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};
use tokio::{
    process::Command,
    sync::{OnceCell, watch},
    time::timeout,
};

use crate::{
    books::{Book, Catalog, Source},
    database::Database,
    library_search::LibrarySearch,
};

pub(crate) struct BookText {
    database: Arc<Database>,
    worker: OnceCell<watch::Sender<Arc<Catalog>>>,
    scripts: Arc<Scripts>,
    pub(crate) library: LibrarySearch,
}

struct Scripts {
    extract: PathBuf,
    embed: PathBuf,
    arguments: Vec<OsString>,
}

impl BookText {
    pub(crate) fn open(state: &Path, web: &Path) -> Result<Self> {
        let path = state.join("book-text.sqlite3");
        let database = Database::open(
            &path,
            "PRAGMA auto_vacuum=FULL;
             BEGIN;
             CREATE TABLE IF NOT EXISTS book_pages(book TEXT PRIMARY KEY, extractor TEXT NOT NULL, body BLOB);
             DROP TABLE IF EXISTS prepared_pages;
             COMMIT;",
        )?;
        let script = |name| web.join("../src").join(name);
        let arguments = vec![
            path.into(),
            revision().into(),
            state.join("embedded-pages.sqlite3").into(),
            state.join("semantic").into(),
        ];
        Ok(Self {
            database: Arc::new(database),
            worker: OnceCell::new(),
            library: LibrarySearch::new(script("search-library.mts"), arguments.clone()),
            scripts: Arc::new(Scripts {
                extract: script("prepare-book-text.mts"),
                embed: script("embed-library.mts"),
                arguments,
            }),
        })
    }

    pub(crate) async fn prepare(&self, source: Arc<Source>, catalog: Arc<Catalog>) {
        let sender = self
            .worker
            .get_or_init(|| async {
                let (sender, queue) = watch::channel(Arc::new(Catalog::Scanning));
                tokio::spawn(prepare_library(
                    Arc::clone(&self.database),
                    source,
                    Arc::clone(&self.scripts),
                    queue,
                ));
                sender
            })
            .await;
        sender.send_replace(catalog);
    }

    #[cfg(test)]
    pub(crate) fn is_preparing(&self) -> bool {
        self.worker.initialized()
    }

    pub(crate) async fn prepare_now(
        &self,
        source: &Arc<Source>,
        catalog: Arc<Catalog>,
    ) -> Result<usize> {
        let (_open, queue) = watch::channel(Arc::clone(&catalog));
        prepare_catalog(&self.database, source, &self.scripts, catalog, queue).await
    }

    pub(crate) async fn get(&self, id: String) -> Result<Option<Bytes>> {
        self.database
            .query(move |db| {
                Ok(db
                    .query_row(
                        "SELECT body FROM book_pages WHERE book=?1 AND extractor=?2 AND body IS NOT NULL",
                        params![id, revision()],
                        |row| row.get::<_, Vec<u8>>(0).map(Bytes::from),
                    )
                    .optional()?)
            })
            .await
    }
}

async fn prepare_library(
    db: Arc<Database>,
    source: Arc<Source>,
    scripts: Arc<Scripts>,
    mut queue: watch::Receiver<Arc<Catalog>>,
) {
    while queue.changed().await.is_ok() {
        let catalog = Arc::clone(&queue.borrow_and_update());
        if let Err(error) = prepare_catalog(&db, &source, &scripts, catalog, queue.clone()).await {
            tracing::warn!("{error}");
        }
    }
}

async fn prepare_catalog(
    db: &Database,
    source: &Arc<Source>,
    scripts: &Scripts,
    catalog: Arc<Catalog>,
    mut queue: watch::Receiver<Arc<Catalog>>,
) -> Result<usize> {
    let Catalog::Ready { books, .. } = catalog.as_ref() else {
        return Ok(0);
    };
    let known = retain_current(db, Arc::clone(&catalog))
        .await
        .context("Book text cache unavailable")?;
    let mut unreadable = 0;
    for (id, book) in books {
        if !matches!(queue.has_changed(), Ok(false)) {
            break;
        }
        if !known.contains(id)
            && prepare_book(db, source, &scripts.extract, id, book)
                .await
                .is_err()
        {
            tracing::warn!("Book text preparation unavailable");
            unreadable += 1;
        }
    }
    tokio::select! {
        biased;
        _ = queue.changed() => {}
        embedded = embed_pages(scripts, unreadable == 0) => {
            embedded.context("Page embedding unavailable")?;
        }
    }
    Ok(unreadable)
}

async fn embed_pages(scripts: &Scripts, complete: bool) -> Result<()> {
    let status = Command::new("node")
        .arg("--max-old-space-size=1024")
        .arg(&scripts.embed)
        .args(&scripts.arguments)
        .arg(if complete { "complete" } else { "partial" })
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await?;
    anyhow::ensure!(status.success(), "Incomplete page embeddings");
    Ok(())
}

async fn prepare_book(
    db: &Database,
    source: &Arc<Source>,
    extractor: &Path,
    id: &str,
    book: &Book,
) -> Result<()> {
    let open = || {
        let source = Arc::clone(source);
        let book = book.clone();
        tokio::task::spawn_blocking(move || source.open(&book))
    };
    let (file, _) = open().await??;
    let body = extract(extractor, file).await?;
    open().await??;
    store(db, id.to_owned(), body).await
}

async fn store(db: &Database, id: String, body: Option<Vec<u8>>) -> Result<()> {
    db.query(move |db| {
        db.execute(
            "INSERT OR REPLACE INTO book_pages(book,extractor,body) VALUES(?1,?2,?3)",
            params![id, revision(), body],
        )?;
        Ok(())
    })
    .await
}

fn text_revision(script: &[u8], package: &str) -> String {
    let package: serde_json::Value = serde_json::from_str(package).unwrap_or_default();
    let mut hash = Sha256::new();
    hash.update(script);
    hash.update(package["dependencies"]["pdfjs-dist"].to_string());
    format!("{:x}", hash.finalize())
}

fn revision() -> &'static str {
    static REVISION: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        text_revision(
            include_bytes!("../web/src/prepare-book-text.mts"),
            include_str!("../web/package.json"),
        )
    });
    &REVISION
}

async fn retain_current(db: &Database, catalog: Arc<Catalog>) -> Result<HashSet<String>> {
    db.query(move |db| {
        let tx = db.transaction()?;
        tx.execute("DELETE FROM book_pages WHERE extractor<>?1", [revision()])?;
        let known = tx
            .prepare("SELECT book FROM book_pages")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut current = HashSet::new();
        if let Catalog::Ready { books, .. } = catalog.as_ref() {
            for id in known {
                if books.contains_key(&id) {
                    current.insert(id);
                } else {
                    tx.execute("DELETE FROM book_pages WHERE book=?1", [id])?;
                }
            }
        }
        tx.commit()?;
        Ok(current)
    })
    .await
}

async fn extract(extractor: &Path, file: File) -> Result<Option<Vec<u8>>> {
    let mut command = Command::new("node");
    command
        .arg("--max-old-space-size=384")
        .arg(extractor)
        .stdin(Stdio::from(file))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = timeout(Duration::from_secs(900), command.output()).await??;
    if output.status.code() == Some(2) {
        return Ok(None);
    }
    anyhow::ensure!(
        output.status.success() && output.stdout.starts_with(&[0x1f, 0x8b]),
        "Incomplete book text"
    );
    Ok(Some(output.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_prepared_text_until_the_script_or_the_pdf_library_changes() {
        let package = |pdf: &str, bundler: &str| {
            format!(
                r#"{{"dependencies":{{"pdfjs-dist":"{pdf}"}},"devDependencies":{{"vite":"{bundler}"}}}}"#
            )
        };
        let stored = text_revision(b"extract", &package("6.5.438", "8.0.0"));
        assert_eq!(
            text_revision(b"extract", &package("6.5.438", "8.1.0")),
            stored
        );
        assert_ne!(
            text_revision(b"extract", &package("6.6.0", "8.0.0")),
            stored
        );
        assert_ne!(
            text_revision(b"changed", &package("6.5.438", "8.0.0")),
            stored
        );
    }

    #[tokio::test]
    async fn stores_text_in_a_library_prepared_by_the_previous_release() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("book-text.sqlite3");
        rusqlite::Connection::open(&path)?.execute_batch(
            "CREATE TABLE prepared_pages(book TEXT PRIMARY KEY, extractor TEXT NOT NULL,
                 positions_only INTEGER NOT NULL, body BLOB);
             INSERT INTO prepared_pages VALUES('restricted', 'previous', 1, x'1f8b');",
        )?;

        let text = BookText::open(root.path(), &root.path().join("web"))?;
        assert!(text.get("restricted".into()).await?.is_none());
        store(&text.database, "restricted".into(), Some(vec![0x1f, 0x8b])).await?;
        store(&text.database, "locked".into(), None).await?;
        assert_eq!(
            text.get("restricted".into()).await?.as_deref(),
            Some(&[0x1f, 0x8b][..])
        );
        assert!(text.get("locked".into()).await?.is_none());

        let tables: i64 = rusqlite::Connection::open(&path)?.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name='prepared_pages'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(tables, 0);
        Ok(())
    }

    #[tokio::test]
    async fn embeds_pages_after_each_preparation_and_restarts_for_a_new_catalog() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = |name: &str| root.path().join(name);
        for name in ["books", "web", "src"] {
            std::fs::create_dir(path(name))?;
        }
        std::fs::write(path("src/prepare-book-text.mts"), "process.exit(1);")?;
        std::fs::write(
            path("src/embed-library.mts"),
            r#"
import { appendFileSync } from "node:fs";
const [model, scope] = process.argv.slice(5);
appendFileSync(`${model}.log`, `${scope}\n`);
if (scope === "partial") setInterval(() => {}, 1000);
"#,
        )?;
        std::fs::write(path("books/Unreadable.pdf"), "")?;
        let source = Arc::new(Source {
            books: path("books"),
            smb_mount: None,
        });
        let text = BookText::open(root.path(), &path("web"))?;
        let reaches = async |expected: &str| {
            timeout(Duration::from_secs(20), async {
                while std::fs::read_to_string(path("semantic.log")).unwrap_or_default() != expected
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
        };

        text.prepare(Arc::clone(&source), Arc::new(source.index()?))
            .await;
        reaches("partial\n").await?;
        std::fs::remove_file(path("books/Unreadable.pdf"))?;
        text.prepare(Arc::clone(&source), Arc::new(source.index()?))
            .await;
        reaches("partial\ncomplete\n").await?;
        Ok(())
    }
}
