use std::{
    collections::HashSet,
    fs::{self, File},
    path::Path,
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use axum::{body::Bytes, http::StatusCode};
use rusqlite::{OptionalExtension, params};
use tokio::{process::Command, sync::Mutex, time::timeout};

use crate::{
    books::{Book, Catalog, Source},
    database::Database,
};

pub(crate) struct Previews {
    prepared: Option<Database>,
    cache: Option<Database>,
    renderer: Mutex<()>,
}

const CACHE_BYTES: i64 = 32 * 1024 * 1024;
const INPUT: &str = if cfg!(unix) { "/dev/stdin" } else { "-" };

fn renderer(file: File) -> Command {
    let mut command = Command::new("pdftoppm");
    command
        .args(["-scale-to", "960", "-cropbox", "-jpeg"])
        .args(["-jpegopt", "quality=82"])
        .stdin(Stdio::from(file))
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

async fn render(source: &Arc<Source>, book: &Book) -> Result<Vec<(i32, Vec<u8>)>> {
    let open = || {
        let (source, book) = (Arc::clone(source), book.clone());
        tokio::task::spawn_blocking(move || source.open(&book))
    };
    let (file, _) = open().await??;
    let folder = tempfile::tempdir()?;
    let mut command = renderer(file);
    command.arg(INPUT).arg(folder.path().join("page"));
    let status = timeout(Duration::from_secs(900), command.status()).await??;
    ensure!(status.success(), "Incomplete page images");
    open().await??;
    let mut pages = Vec::new();
    for entry in fs::read_dir(folder.path())? {
        let path = entry?.path();
        let number = path
            .file_stem()
            .and_then(|name| name.to_str()?.strip_prefix("page-")?.parse().ok())
            .context("Read a page number")?;
        pages.push((number, fs::read(path)?));
    }
    Ok(pages)
}

async fn retain(images: &Database, current: HashSet<String>) -> Result<HashSet<String>> {
    images
        .query(move |db| {
            let tx = db.transaction()?;
            let stored = tx
                .prepare("SELECT DISTINCT book FROM previews")?
                .query_map([], |row| row.get(0))?
                .collect::<Result<HashSet<String>, _>>()?;
            for id in stored.difference(&current) {
                tx.execute("DELETE FROM previews WHERE book=?1", [id])?;
            }
            tx.commit()?;
            Ok(&stored & &current)
        })
        .await
}

impl Previews {
    pub(crate) fn open(state: &Path) -> Self {
        let open = |name| {
            Database::open(
                &state.join(name),
                "CREATE TABLE IF NOT EXISTS previews (book TEXT NOT NULL, page INTEGER NOT NULL,
                 jpeg BLOB NOT NULL, UNIQUE(book, page)) STRICT;",
            )
            .inspect_err(|_| tracing::warn!(name, "Page image database unavailable"))
            .ok()
        };
        Self {
            prepared: open("page-images.sqlite3"),
            cache: open("previews.sqlite3"),
            renderer: Mutex::new(()),
        }
    }

    async fn stored(&self, id: &str, page: i32) -> Option<Bytes> {
        for images in [&self.prepared, &self.cache].into_iter().flatten() {
            let id = id.to_owned();
            let image = images
                .query(move |db| {
                    Ok(db
                        .query_row(
                            "SELECT jpeg FROM previews WHERE book=?1 AND page=?2",
                            params![id, page],
                            |row| row.get::<_, Vec<u8>>(0),
                        )
                        .optional()?)
                })
                .await;
            if let Ok(Some(jpeg)) = image {
                return Some(Bytes::from(jpeg));
            }
        }
        None
    }

    /// Renders the pages of each new book and removes the images of missing books.
    pub(crate) async fn prepare(&self, source: &Arc<Source>, catalog: &Catalog) -> Result<()> {
        let Catalog::Ready { books, .. } = catalog else {
            return Ok(());
        };
        let images = self.prepared.as_ref().context("Open the page images")?;
        let known = retain(images, books.keys().cloned().collect()).await?;
        for (id, book) in books.iter().filter(|(id, _)| !known.contains(*id)) {
            let Ok(pages) = render(source, book).await else {
                tracing::warn!("Page images unavailable for a book");
                continue;
            };
            let id = id.clone();
            images
                .query(move |db| {
                    let tx = db.transaction()?;
                    for (page, jpeg) in pages {
                        tx.execute(
                            "INSERT OR REPLACE INTO previews(book,page,jpeg) VALUES(?1,?2,?3)",
                            params![id, page, jpeg],
                        )?;
                    }
                    Ok(tx.commit()?)
                })
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn prepare_covers(&self, source: &Arc<Source>, covers: Vec<(String, Book)>) {
        if self.cache.is_none() {
            return;
        }
        for (id, book) in covers {
            if self.stored(&id, 1).await.is_some() {
                continue;
            }
            let source = Arc::clone(source);
            if let Ok(Ok((file, _))) = tokio::task::spawn_blocking(move || source.open(&book)).await
            {
                let _ = self.page(file, id, 1).await;
            }
        }
    }

    pub(crate) async fn page(
        &self,
        file: File,
        id: String,
        page: i32,
    ) -> Result<Bytes, StatusCode> {
        if let Some(stored) = self.stored(&id, page).await {
            return Ok(stored);
        }
        let _permit = self.renderer.lock().await;
        if let Some(stored) = self.stored(&id, page).await {
            return Ok(stored);
        }
        let number = page.to_string();
        let mut command = renderer(file);
        command.args(["-f", &number, "-l", &number, "-singlefile", INPUT]);
        let output = timeout(Duration::from_secs(20), command.output())
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if !output.status.success() || !output.stdout.starts_with(&[0xff, 0xd8]) {
            return Err(StatusCode::UNPROCESSABLE_ENTITY);
        }
        let jpeg = Bytes::from(output.stdout);
        if let Some(cache) = &self.cache {
            let data = jpeg.clone();
            let saved = cache.query(move |db| {
                let tx = db.transaction()?;
                tx.execute("INSERT OR REPLACE INTO previews(book,page,jpeg) VALUES(?1,?2,?3)",
                    params![id, page, data.as_ref()])?;
                tx.execute("DELETE FROM previews WHERE rowid IN
                    (SELECT id FROM (SELECT rowid AS id, SUM(length(jpeg)) OVER (ORDER BY rowid DESC) AS used
                    FROM previews) WHERE used > ?1)", [CACHE_BYTES])?;
                tx.commit()?;
                Ok(())
            }).await;
            if saved.is_err() {
                tracing::warn!("Preview cache write unavailable");
            }
        }
        Ok(jpeg)
    }
}
