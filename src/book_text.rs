use std::{
    collections::HashSet,
    fs::File,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::Result;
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
    extractor: PathBuf,
    pub(crate) library: LibrarySearch,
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
        Ok(Self {
            database: Arc::new(database),
            worker: OnceCell::new(),
            extractor: web.join("../src/prepare-book-text.mts"),
            library: LibrarySearch::new(web.join("../src/search-library.mts"), path, revision()),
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
                    self.extractor.clone(),
                    queue,
                ));
                sender
            })
            .await;
        sender.send_replace(catalog);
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
    extractor: PathBuf,
    mut queue: watch::Receiver<Arc<Catalog>>,
) {
    while queue.changed().await.is_ok() {
        let catalog = Arc::clone(&queue.borrow_and_update());
        let Catalog::Ready { books, .. } = catalog.as_ref() else {
            continue;
        };
        let Ok(known) = retain_current(&db, Arc::clone(&catalog)).await else {
            tracing::warn!("Book text cache unavailable");
            continue;
        };
        for (id, book) in books {
            if !matches!(queue.has_changed(), Ok(false)) {
                break;
            }
            if !known.contains(id)
                && prepare_book(&db, &source, &extractor, id, book)
                    .await
                    .is_err()
            {
                tracing::warn!("Book text preparation unavailable");
            }
        }
    }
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

fn revision() -> &'static str {
    static REVISION: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let mut hash = Sha256::new();
        hash.update(include_bytes!("../web/src/prepare-book-text.mts"));
        hash.update(include_bytes!("../web/package.json"));
        format!("{:x}", hash.finalize())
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
}
