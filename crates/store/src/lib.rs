use board_domain::{
    Board, Change, Document, Drawing, Edge, FORMAT, Graph, Id, MAX_DOCUMENT_BYTES, Node, Operation,
    Project, Receipt, SCHEMA_VERSION, title, verification::VERIFICATION_DOCUMENT_VERSION,
};
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, params};
use rustix::fs::{self as unix_fs, Mode, OFlags};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub mod bridge;
pub mod templates;
mod verification;
pub use verification::ArchivedVerification;

pub const DB_VERSION: u32 = 4;
const LOCAL_ACTOR: &str = "desktop";
const PAGE_SIZE: usize = 100;
const MAX_PREFERENCES_BYTES: u64 = 16 * 1024;
// Reserve room for the portable envelope, title, and JSON separators.
const PORTABLE_OVERHEAD: usize = 8192;
const BOARD_COLUMNS: &str = "id, project_id, title, schema_version, semantic_revision, drawing_revision, created_at, updated_at";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scope {
    pub project_id: Id,
    pub board_id: Id,
    pub instance: Id,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBoard {
    pub scope: Scope,
    pub board: Board,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub drawing: Drawing,
    pub drawing_generation: u64,
    pub drawing_repaired: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_offset: Option<u32>,
}

impl<T> Page<T> {
    fn from_rows(mut items: Vec<T>, offset: u32) -> Self {
        let next_offset = (items.len() > PAGE_SIZE)
            .then(|| offset.checked_add(PAGE_SIZE as u32))
            .flatten();
        items.truncate(PAGE_SIZE);
        Self { items, next_offset }
    }
}

struct Active {
    scope: Scope,
    board: Board,
    graph: Graph,
    drawing_generation: u64,
    semantic_bytes: usize,
    drawing_bytes: usize,
}

struct Commit {
    scope: Option<Scope>,
    receipt: Receipt,
    sqlite_commit_micros: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DrawingEdit {
    pub expected: u64,
    pub drawing: Drawing,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopEdit {
    pub drawing: Option<DrawingEdit>,
    pub undo_proof: Option<[u8; 32]>,
}

enum MutationInput {
    Operation(Operation),
    Desktop(Operation, DesktopEdit),
    Status {
        task: Id,
        status: board_domain::Status,
        expected: u64,
    },
}

struct Mutation {
    project: Id,
    board: Id,
    actor: Option<Id>,
    id: Id,
    request: String,
    input: MutationInput,
}

fn expand_removals(graph: &Graph, changes: &mut Vec<Change>) {
    let removed: HashSet<_> = changes
        .iter()
        .filter_map(|change| match change {
            Change::RemoveNode { id } => Some(*id),
            _ => None,
        })
        .collect();
    if removed.is_empty() {
        return;
    }
    let mut nodes = removed.clone();
    let mut edges = HashSet::new();
    for change in changes.iter_mut() {
        match change {
            Change::SetNode { node } => {
                nodes.insert(node.id);
                if node.parent.is_some_and(|parent| removed.contains(&parent)) {
                    node.parent = None;
                }
            }
            Change::SetEdge { edge } => {
                edges.insert(edge.id);
            }
            Change::RemoveEdge { id } => {
                edges.insert(*id);
            }
            Change::RemoveNode { .. } => {}
        }
    }
    changes.extend(
        graph
            .edges
            .values()
            .filter(|edge| {
                !edges.contains(&edge.id)
                    && (removed.contains(&edge.from) || removed.contains(&edge.to))
            })
            .map(|edge| Change::RemoveEdge { id: edge.id }),
    );
    changes.extend(
        graph
            .nodes
            .values()
            .filter(|node| {
                !nodes.contains(&node.id)
                    && node.parent.is_some_and(|parent| removed.contains(&parent))
            })
            .cloned()
            .map(|mut node| {
                node.parent = None;
                Change::SetNode { node }
            }),
    );
}

pub struct Store {
    db: Connection,
    active: Option<Active>,
    library: fs::File,
    _owner: fs::File,
    undo_key: [u8; 32],
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn next_history_index(db: &Connection) -> Result<i64> {
    Ok(db.query_row(
        "UPDATE history_clock SET value=value+1 WHERE id=1 RETURNING value",
        [],
        |row| row.get(0),
    )?)
}

fn id(row: &Row<'_>, index: usize) -> rusqlite::Result<Id> {
    row.get::<_, String>(index)?.parse().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn unsigned(row: &Row<'_>, index: usize) -> rusqlite::Result<u64> {
    u64::try_from(row.get::<_, i64>(index)?).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Integer,
            Box::new(error),
        )
    })
}

fn project_row(row: &Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project {
        id: id(row, 0)?,
        root: row.get(1)?,
        title: row.get(2)?,
    })
}

fn board_row(row: &Row<'_>) -> rusqlite::Result<Board> {
    Ok(Board {
        id: id(row, 0)?,
        project_id: id(row, 1)?,
        title: row.get(2)?,
        schema_version: row.get(3)?,
        semantic_revision: unsigned(row, 4)?,
        drawing_revision: unsigned(row, 5)?,
        created_at: unsigned(row, 6)?,
        updated_at: unsigned(row, 7)?,
    })
}

fn bounded_json<T: Serialize>(value: &T) -> Result<String> {
    let text = serde_json::to_string(value)?;
    if text.len() > MAX_DOCUMENT_BYTES {
        return Err("Board data exceeds the 8 MiB limit.".into());
    }
    Ok(text)
}

fn check_budget(semantic_bytes: usize, drawing_bytes: usize) -> Result<()> {
    if semantic_bytes + drawing_bytes + PORTABLE_OVERHEAD > MAX_DOCUMENT_BYTES {
        return Err("This board reached the portable file size limit.".into());
    }
    Ok(())
}

fn entry_bytes<T: Serialize>(entry: &T) -> Result<usize> {
    Ok(serde_json::to_string(entry)?.len() + 1)
}

fn ensure_directory(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    Ok(())
}

fn open_library(path: &Path) -> Result<(fs::File, PathBuf)> {
    ensure_directory(path)?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let directory = fs::File::from(unix_fs::open(path, flags, Mode::empty())?);
    let metadata = directory.metadata()?;
    if metadata.uid() != board_ipc::uid() || metadata.mode() & 0o022 != 0 {
        return Err(
            "The board library must be owned by this user and protected from other writers.".into(),
        );
    }
    if metadata.mode() & 0o7777 != 0o700 {
        directory.set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    // Resolve platform aliases in the path (for example, Darwin's /var).
    let canonical = path.canonicalize()?;
    let resolved = canonical.symlink_metadata()?;
    if (resolved.dev(), resolved.ino()) != (metadata.dev(), metadata.ino()) {
        return Err("The board library changed while it was being opened.".into());
    }
    Ok((directory, canonical))
}

fn open_library_file(
    directory: &fs::File,
    name: &OsStr,
    access: OFlags,
) -> rustix::io::Result<fs::File> {
    let flags = access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    Ok(fs::File::from(unix_fs::openat(
        directory,
        name,
        flags,
        Mode::RUSR | Mode::WUSR,
    )?))
}

fn private_file(file: fs::File) -> Result<fs::File> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.uid() != board_ipc::uid() || metadata.nlink() != 1 {
        return Err(
            "Board storage requires regular files owned by this user with a single link.".into(),
        );
    }
    if metadata.mode() & 0o7777 != 0o600 {
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn canonical_root(path: &Path) -> Result<String> {
    let path = path
        .canonicalize()
        .map_err(|_| "Project folder could not be opened.")?;
    if !path.is_dir() {
        return Err("Choose an existing directory for the project.".into());
    }
    Ok(path
        .to_str()
        .ok_or("Project folder path must be valid UTF-8.")?
        .to_owned())
}

fn backup_for_migration(
    db: &Connection,
    directory: &fs::File,
    library: &Path,
    filename: &OsStr,
    version: u32,
) -> Result<()> {
    let backup = Path::new(filename).with_extension(format!("pre-v{version}.sqlite3"));
    let temp = format!(".migration-{}.tmp", Id::new_v4());
    let file = open_library_file(
        directory,
        OsStr::new(&temp),
        OFlags::CREATE | OFlags::EXCL | OFlags::RDWR,
    )?;
    let result = (|| -> Result<()> {
        let destination = library.join(&temp);
        db.execute(
            "VACUUM INTO ?1",
            [destination
                .to_str()
                .ok_or("The backup path must be valid UTF-8.")?],
        )?;
        file.sync_all()?;
        unix_fs::renameat(directory, &temp, directory, &backup)?;
        unix_fs::fsync(directory)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = unix_fs::unlinkat(directory, &temp, unix_fs::AtFlags::empty());
    }
    result
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let filename = path.file_name().ok_or("Database needs a filename.")?;
        let (directory, library) =
            open_library(path.parent().ok_or("Database needs a parent directory.")?)?;
        let lock = Path::new(filename).with_extension("lock");
        let open = |name| {
            private_file(open_library_file(
                &directory,
                name,
                OFlags::RDWR | OFlags::CREATE,
            )?)
        };
        let owner = open(lock.as_os_str())?;
        owner
            .try_lock()
            .map_err(|error| format!("Another window may own this board library. {error}"))?;
        // Establish permissions before SQLite writes, and close this descriptor
        // before SQLite starts managing its own file locks.
        drop(open(filename)?);
        let mut db = Connection::open_with_flags(
            library.join(filename),
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.busy_timeout(Duration::from_millis(1500))?;
        let version: u32 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > DB_VERSION {
            return Err("This board database requires a newer app version.".into());
        }
        if version > 0 && version < DB_VERSION {
            backup_for_migration(&db, &directory, &library, filename, DB_VERSION)?;
        }
        db.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA;",
        )?;
        let migration = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if version == 0 {
            migration.execute_batch(include_str!("schema.sql"))?;
        }
        if version < 2 {
            migration.execute_batch(include_str!("bridge.sql"))?;
        }
        if version < 3 {
            migration.execute_batch(verification::SCHEMA)?;
            migration.execute_batch(include_str!("templates.sql"))?;
            migration.execute_batch(include_str!("history.sql"))?;
            bridge::prune_migrated_history(&migration)?;
        }
        if version < 4 {
            migration.execute_batch(include_str!("feedback-retention.sql"))?;
            bridge::prune_migrated_feedback(&migration)?;
            migration.pragma_update(None, "user_version", DB_VERSION)?;
        }
        migration.commit()?;
        Ok(Self {
            db,
            active: None,
            library: directory,
            _owner: owner,
            undo_key: board_ipc::Credential::new()?.secret,
        })
    }

    fn existing_preferences(&self) -> Result<Option<fs::File>> {
        match open_library_file(
            &self.library,
            OsStr::new("preferences.json"),
            OFlags::RDONLY,
        ) {
            Ok(file) => Ok(Some(private_file(file)?)),
            Err(rustix::io::Errno::NOENT) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn read_preferences(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        if let Some(file) = self.existing_preferences()? {
            file.take(MAX_PREFERENCES_BYTES + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > MAX_PREFERENCES_BYTES {
                bytes.clear();
            }
        }
        Ok(bytes)
    }

    pub fn write_preferences(&self, bytes: &[u8]) -> Result<()> {
        if bytes.len() as u64 > MAX_PREFERENCES_BYTES {
            return Err("Preferences exceed the size limit.".into());
        }
        self.existing_preferences()?;
        let temp = format!(".preferences-{}.tmp", Id::new_v4());
        let mut file = open_library_file(
            &self.library,
            OsStr::new(&temp),
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY,
        )?;
        let result = (|| -> Result<()> {
            file.write_all(bytes)?;
            file.sync_all()?;
            unix_fs::renameat(&self.library, &temp, &self.library, "preferences.json")?;
            Ok(())
        })();
        if result.is_err() {
            let _ = unix_fs::unlinkat(&self.library, &temp, unix_fs::AtFlags::empty());
        }
        result
    }

    pub fn projects(&self, offset: u32) -> Result<Page<Project>> {
        let mut stmt = self.db.prepare("SELECT id, root, title FROM projects ORDER BY title COLLATE NOCASE, id LIMIT ?1 OFFSET ?2")?;
        let rows = stmt
            .query_map(params![PAGE_SIZE as u32 + 1, offset], project_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Page::from_rows(rows, offset))
    }

    pub fn add_project(&mut self, path: &Path) -> Result<Project> {
        let root = canonical_root(path)?;
        if let Some(project) = self
            .db
            .query_row(
                "SELECT id, root, title FROM projects WHERE root = ?1",
                [&root],
                project_row,
            )
            .optional()?
        {
            return Ok(project);
        }
        let name = Path::new(&root)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(root.as_str());
        let project = Project {
            id: Id::new_v4(),
            title: title(name).unwrap_or("Project").to_owned(),
            root,
        };
        self.db.execute(
            "INSERT INTO projects VALUES (?1, ?2, ?3)",
            params![project.id.to_string(), project.root, project.title],
        )?;
        Ok(project)
    }

    pub fn relocate_project(&mut self, project: Id, path: &Path) -> Result<Project> {
        let root = canonical_root(path)?;
        if self
            .db
            .query_row(
                "SELECT id FROM projects WHERE root = ?1 AND id != ?2",
                params![root, project.to_string()],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .is_some()
        {
            return Err("That folder is already assigned to another project.".into());
        }
        self.db
            .query_row(
                "UPDATE projects SET root = ?1 WHERE id = ?2 RETURNING id, root, title",
                params![root, project.to_string()],
                project_row,
            )
            .optional()?
            .ok_or_else(|| "Project no longer exists.".into())
    }

    fn project_available(&self, project: Id) -> Result<String> {
        let root: String = self
            .db
            .query_row(
                "SELECT root FROM projects WHERE id=?1",
                [project.to_string()],
                |row| row.get(0),
            )
            .optional()?
            .ok_or("Project no longer exists.")?;
        if canonical_root(Path::new(&root)).as_ref().ok() != Some(&root) {
            return Err(
                "Project folder moved or is unavailable. Use Locate folder to reconnect it.".into(),
            );
        }
        Ok(root)
    }

    pub fn boards(&self, project: Id, offset: u32) -> Result<Page<Board>> {
        let mut stmt = self.db.prepare(&format!("SELECT {BOARD_COLUMNS} FROM boards WHERE project_id = ?1 ORDER BY updated_at DESC, id LIMIT ?2 OFFSET ?3"))?;
        let rows = stmt
            .query_map(
                params![project.to_string(), PAGE_SIZE as u32 + 1, offset],
                board_row,
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Page::from_rows(rows, offset))
    }

    fn insert_board(
        db: &Connection,
        project: Id,
        name: &str,
        drawing: Option<&str>,
    ) -> Result<Board> {
        let name = title(name)?;
        let board_id = Id::new_v4().to_string();
        Ok(db.query_row(&format!("INSERT INTO boards (id,project_id,title,schema_version,drawing,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6) RETURNING {BOARD_COLUMNS}"),
            params![board_id, project.to_string(), name, SCHEMA_VERSION, drawing, i64::try_from(now())?], board_row)?)
    }

    pub fn create_board(&mut self, project: Id, name: &str) -> Result<Board> {
        self.project_available(project)?;
        Self::insert_board(&self.db, project, name, None)
    }

    pub fn rename_board(&mut self, project: Id, board: Id, name: &str) -> Result<Board> {
        let result = self.db.query_row(&format!("UPDATE boards SET title = ?1, updated_at = ?2 WHERE project_id = ?3 AND id = ?4 RETURNING {BOARD_COLUMNS}"),
            params![title(name)?, i64::try_from(now())?, project.to_string(), board.to_string()], board_row).optional()?.ok_or("Board no longer exists in this project.")?;
        if let Some(active) = self
            .active
            .as_mut()
            .filter(|active| active.board.id == board)
        {
            active.board = result.clone();
        }
        Ok(result)
    }

    pub fn delete_board(&mut self, project: Id, board: Id) -> Result<()> {
        if self
            .active
            .as_ref()
            .is_some_and(|active| active.board.id == board)
        {
            return Err("Close the active board before deleting it.".into());
        }
        let removed = self.db.execute(
            "DELETE FROM boards WHERE project_id = ?1 AND id = ?2",
            params![project.to_string(), board.to_string()],
        )?;
        if removed == 0 {
            return Err("Board no longer exists in this project.".into());
        }
        Ok(())
    }

    fn scene_rows<T: DeserializeOwned + Serialize>(
        &self,
        query: &str,
        board: Id,
    ) -> Result<(Vec<T>, usize)> {
        let mut stmt = self.db.prepare(query)?;
        let mut rows = stmt.query([board.to_string()])?;
        let mut values = Vec::new();
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            let value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            bytes += entry_bytes(&value)?;
            values.push(value);
        }
        Ok((values, bytes))
    }

    fn read_drawing(&self, board: Id) -> Result<(Drawing, usize, bool)> {
        let text: Option<String> = self.db.query_row(
            "SELECT drawing FROM boards WHERE id=?1",
            [board.to_string()],
            |row| row.get(0),
        )?;
        let (mut drawing, bytes): (Drawing, usize) = match text {
            Some(text) => (serde_json::from_str(&text)?, text.len()),
            None => (Drawing::default(), 0),
        };
        let repaired = drawing.restore_saved()?;
        Ok((drawing, bytes, repaired))
    }

    pub fn open_board(&mut self, project: Id, board: Id) -> Result<OpenBoard> {
        if let Some(active) = &self.active {
            if active.scope.project_id == project && active.scope.board_id == board {
                return self.board_snapshot(active.scope);
            }
            return Err("Close the current board before opening another.".into());
        }
        self.project_available(project)?;
        let (metadata, graph, semantic_bytes) = self.load_semantic(project, board)?;
        let (drawing, drawing_bytes, drawing_repaired) = self.read_drawing(board)?;
        let scope = Scope {
            project_id: project,
            board_id: board,
            instance: Id::new_v4(),
        };
        let opened = OpenBoard {
            scope,
            board: metadata.clone(),
            nodes: graph.nodes.values().cloned().collect(),
            edges: graph.edges.values().cloned().collect(),
            drawing,
            drawing_generation: 0,
            drawing_repaired,
        };
        self.active = Some(Active {
            scope,
            board: metadata,
            graph,
            drawing_generation: 0,
            semantic_bytes,
            drawing_bytes,
        });
        Ok(opened)
    }

    pub fn board_snapshot(&self, scope: Scope) -> Result<OpenBoard> {
        let active = self.scoped(scope)?;
        let (drawing, _, drawing_repaired) = self.read_drawing(scope.board_id)?;
        Ok(OpenBoard {
            scope,
            board: active.board.clone(),
            nodes: active.graph.nodes.values().cloned().collect(),
            edges: active.graph.edges.values().cloned().collect(),
            drawing,
            drawing_generation: active.drawing_generation,
            drawing_repaired,
        })
    }

    fn board_info(&self, project: Id, board: Id) -> Result<Board> {
        let metadata = self
            .db
            .query_row(
                &format!("SELECT {BOARD_COLUMNS} FROM boards WHERE project_id = ?1 AND id = ?2"),
                params![project.to_string(), board.to_string()],
                board_row,
            )
            .optional()?
            .ok_or("Board no longer exists in this project.")?;
        if metadata.schema_version != SCHEMA_VERSION {
            return Err("Unsupported saved board schema.".into());
        }
        Ok(metadata)
    }

    fn load_semantic(&self, project: Id, board: Id) -> Result<(Board, Graph, usize)> {
        let metadata = self.board_info(project, board)?;
        let (nodes, node_bytes) =
            self.scene_rows("SELECT body FROM nodes WHERE board_id=?1", board)?;
        let (edges, edge_bytes) =
            self.scene_rows("SELECT body FROM edges WHERE board_id=?1", board)?;
        Ok((
            metadata,
            Graph::from_rows(nodes, edges)?,
            node_bytes + edge_bytes + self.verification_bytes(board)?,
        ))
    }

    fn scoped(&self, scope: Scope) -> Result<&Active> {
        self.active
            .as_ref()
            .filter(|active| active.scope == scope)
            .ok_or_else(|| "This editor instance no longer owns the open board.".into())
    }

    pub fn open_project_root(&self, scope: Scope) -> Result<PathBuf> {
        self.scoped(scope)?;
        self.project_available(scope.project_id).map(PathBuf::from)
    }

    pub fn close_board(&mut self, scope: Scope) -> Result<()> {
        if self.active.is_none() {
            return Ok(());
        }
        self.scoped(scope)?;
        self.active = None;
        Ok(())
    }

    pub fn require_closed_board(&self) -> Result<()> {
        if self.active.is_some() {
            return Err("Save and close the open board before restarting.".into());
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<u32> {
        Ok(self
            .db
            .pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    fn upsert_node(db: &Connection, board: &str, node: &Node) -> Result<()> {
        db.execute("INSERT INTO nodes VALUES (?1,?2,?3) ON CONFLICT(board_id,id) DO UPDATE SET body=excluded.body", params![board, node.id.to_string(), serde_json::to_string(node)?])?;
        Ok(())
    }

    fn upsert_edge(db: &Connection, board: &str, edge: &Edge) -> Result<()> {
        db.execute("INSERT INTO edges VALUES (?1,?2,?3) ON CONFLICT(board_id,id) DO UPDATE SET body=excluded.body", params![board, edge.id.to_string(), serde_json::to_string(edge)?])?;
        Ok(())
    }

    pub fn apply(&mut self, scope: Scope, operation: Operation) -> Result<Receipt> {
        self.apply_timed(scope, operation)
            .map(|(receipt, _)| receipt)
    }

    pub fn apply_timed(&mut self, scope: Scope, operation: Operation) -> Result<(Receipt, u64)> {
        self.scoped(scope)?;
        let request = bounded_json(&operation)?;
        self.apply_as(Mutation {
            project: scope.project_id,
            board: scope.board_id,
            actor: None,
            id: operation.id,
            request,
            input: MutationInput::Operation(operation),
        })
        .map(|commit| (commit.receipt, commit.sqlite_commit_micros))
    }

    pub fn apply_desktop(
        &mut self,
        scope: Scope,
        operation: Operation,
        edit: DesktopEdit,
    ) -> Result<(Receipt, u64, [u8; 32])> {
        self.scoped(scope)?;
        let encoded = serde_json::to_vec(&(&operation, &edit))?;
        if encoded.len() > MAX_DOCUMENT_BYTES * 2 {
            return Err("The edit exceeds the board size limit.".into());
        }
        use std::fmt::Write as _;
        let mut request = String::from("sha256:");
        for byte in Sha256::digest(encoded) {
            write!(request, "{byte:02x}")?;
        }
        let commit = self.apply_as(Mutation {
            project: scope.project_id,
            board: scope.board_id,
            actor: None,
            id: operation.id,
            request,
            input: MutationInput::Desktop(operation, edit),
        })?;
        let proof = self
            .undo_mac(scope, &commit.receipt.inverse)?
            .finalize()
            .into_bytes()
            .into();
        Ok((commit.receipt, commit.sqlite_commit_micros, proof))
    }

    fn undo_mac(&self, scope: Scope, inverse: &[Change]) -> Result<Hmac<Sha256>> {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.undo_key).expect("fixed HMAC key");
        mac.update(b"raqsh-desktop-undo-v1");
        mac.update(scope.instance.as_bytes());
        mac.update(&serde_json::to_vec(inverse)?);
        Ok(mac)
    }

    fn apply_as(&mut self, mutation: Mutation) -> Result<Commit> {
        let Mutation {
            project,
            board,
            actor,
            id,
            request,
            input,
        } = mutation;
        let board_id = board.to_string();
        let operation_id = id.to_string();
        let actor_name = actor.map_or_else(|| LOCAL_ACTOR.to_owned(), |id| id.to_string());
        if let Some((prior_board, prior_actor, saved, response)) = self
            .db
            .query_row(
                "SELECT board_id, actor, request, response FROM receipts WHERE id=?1",
                [&operation_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?
        {
            if prior_board != board_id || prior_actor != actor_name || saved != request {
                return Err("Operation ID already belongs to another request.".into());
            }
            return Ok(Commit {
                scope: None,
                receipt: serde_json::from_str(&response)?,
                sqlite_commit_micros: 0,
            });
        }
        if actor.is_some() {
            Self::check_agent_storage(&self.db)?;
        }
        let staged;
        let active = match self
            .active
            .as_ref()
            .filter(|item| item.board.id == board && item.board.project_id == project)
        {
            Some(active) => active,
            None => {
                let (metadata, graph, semantic_bytes) = self.load_semantic(project, board)?;
                let drawing_bytes = self.db.query_row(
                    "SELECT COALESCE(length(CAST(drawing AS BLOB)),0) FROM boards WHERE id=?1",
                    [&board_id],
                    |row| row.get::<_, u32>(0),
                )? as usize;
                staged = Active {
                    scope: Scope {
                        project_id: project,
                        board_id: board,
                        instance: Id::nil(),
                    },
                    board: metadata,
                    graph,
                    drawing_generation: 0,
                    semantic_bytes,
                    drawing_bytes,
                };
                &staged
            }
        };
        let explicitly_reported = matches!(input, MutationInput::Status { .. });
        let mut desktop = false;
        let mut restored = false;
        let mut drawing = None;
        let mut operation = match input {
            MutationInput::Operation(operation) => operation,
            MutationInput::Desktop(mut operation, edit) => {
                if operation.expected_revision != active.board.semantic_revision {
                    return Err(board_domain::Error::Conflict {
                        current: active.board.semantic_revision,
                    }
                    .into());
                }
                desktop = true;
                if let Some(proof) = edit.undo_proof {
                    self.undo_mac(active.scope, &operation.changes)?
                        .verify_slice(&proof)
                        .map_err(
                            |_| "The undo does not match the saved edit for this board session.",
                        )?;
                    restored = true;
                } else {
                    if operation.changes.len() > board_domain::MAX_CHANGES {
                        return Err("Invalid operation batch size.".into());
                    }
                    expand_removals(&active.graph, &mut operation.changes);
                }
                if let Some(edit) = edit.drawing {
                    if edit.expected != active.board.drawing_revision {
                        return Err("The drawing changed. Reopen the board to refresh it.".into());
                    }
                    edit.drawing.validate()?;
                    let next = edit
                        .expected
                        .checked_add(1)
                        .ok_or("Drawing revision overflow.")?;
                    drawing = Some((next, bounded_json(&edit.drawing)?));
                }
                operation
            }
            MutationInput::Status {
                task,
                status,
                expected,
            } => {
                if expected != active.board.semantic_revision {
                    return Err(board_domain::Error::Conflict {
                        current: active.board.semantic_revision,
                    }
                    .into());
                }
                let mut node = active
                    .graph
                    .nodes
                    .get(&task)
                    .filter(|node| node.kind == board_domain::NodeKind::Task)
                    .ok_or("Task does not exist on the board.")?
                    .clone();
                node.status = status;
                Operation {
                    id,
                    expected_revision: expected,
                    changes: vec![Change::SetNode { node }],
                }
            }
        };
        for change in operation.changes.iter_mut().filter(|_| !restored) {
            if let Change::SetNode { node } = change {
                node.status_source = match active.graph.nodes.get(&node.id) {
                    Some(prior) if prior.status == node.status && !explicitly_reported => {
                        prior.status_source
                    }
                    _ => actor,
                };
            }
        }
        let scope = (!active.scope.instance.is_nil()).then_some(active.scope);
        let started = Instant::now();
        let current = active.board.semantic_revision;
        let (graph, changes, inverse) = if desktop {
            active.graph.reduce_desktop(current, &operation)?
        } else {
            active.graph.reduce(current, &operation)?
        };
        let mut semantic_bytes = active.semantic_bytes;
        for change in &inverse {
            semantic_bytes -= match change {
                Change::SetNode { node } => entry_bytes(node)?,
                Change::SetEdge { edge } => entry_bytes(edge)?,
                _ => 0,
            };
        }
        for change in &changes {
            semantic_bytes += match change {
                Change::SetNode { node } => entry_bytes(node)?,
                Change::SetEdge { edge } => entry_bytes(edge)?,
                _ => 0,
            };
        }
        let drawing_bytes = drawing
            .as_ref()
            .map_or(active.drawing_bytes, |(_, text)| text.len());
        check_budget(semantic_bytes, drawing_bytes)?;
        let receipt = Receipt {
            drawing_revision: drawing.as_ref().map(|(revision, _)| *revision),
            revision: current + 1,
            changes,
            inverse,
            committed_at: now(),
            reducer_micros: started.elapsed().as_micros() as u64,
            actor: actor_name.clone(),
        };
        let response = serde_json::to_string(&receipt)?;
        let payload_bytes = i64::try_from(request.len() + response.len())?;
        let tx = self.db.transaction()?;
        for change in &receipt.changes {
            match change {
                Change::SetNode { node } => Self::upsert_node(&tx, &board_id, node)?,
                Change::SetEdge { edge } => Self::upsert_edge(&tx, &board_id, edge)?,
                Change::RemoveNode { id } => {
                    tx.execute(
                        "DELETE FROM nodes WHERE board_id=?1 AND id=?2",
                        params![board_id, id.to_string()],
                    )?;
                }
                Change::RemoveEdge { id } => {
                    tx.execute(
                        "DELETE FROM edges WHERE board_id=?1 AND id=?2",
                        params![board_id, id.to_string()],
                    )?;
                }
            }
        }
        tx.execute(
            "UPDATE boards SET semantic_revision=?1, updated_at=?2 WHERE id=?3",
            params![
                i64::try_from(receipt.revision)?,
                i64::try_from(receipt.committed_at)?,
                board_id
            ],
        )?;
        if let Some((revision, text)) = &drawing {
            tx.execute(
                "UPDATE boards SET drawing=?1, drawing_revision=?2 WHERE id=?3",
                params![text, i64::try_from(*revision)?, board_id],
            )?;
        }
        let commit_index = next_history_index(&tx)?;
        tx.execute(
            "INSERT INTO receipts (id,board_id,actor,request,response,revision,commit_index,payload_bytes)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                operation_id,
                board_id,
                actor_name,
                request,
                response,
                i64::try_from(receipt.revision)?,
                commit_index,
                payload_bytes,
            ],
        )?;
        bridge::prune_receipts(&tx, &board_id)?;
        if actor.is_some() {
            Self::check_agent_storage(&tx)?;
        }
        let commit_started = Instant::now();
        tx.commit()?;
        let sqlite_commit_micros = commit_started.elapsed().as_micros() as u64;
        if let Some(active) = self
            .active
            .as_mut()
            .filter(|item| Some(item.scope) == scope)
        {
            active.graph = graph;
            active.semantic_bytes = semantic_bytes;
            active.board.semantic_revision = receipt.revision;
            active.board.updated_at = receipt.committed_at;
            if let Some(revision) = receipt.drawing_revision {
                active.board.drawing_revision = revision;
                active.drawing_bytes = drawing_bytes;
            }
        }
        Ok(Commit {
            scope,
            receipt,
            sqlite_commit_micros,
        })
    }

    pub fn save_drawing(
        &mut self,
        scope: Scope,
        expected: u64,
        generation: u64,
        drawing: Drawing,
    ) -> Result<u64> {
        let active = self.scoped(scope)?;
        let current = active.board.drawing_revision;
        drawing.validate()?;
        let text = bounded_json(&drawing)?;
        check_budget(active.semantic_bytes, text.len())?;
        if generation > 0
            && generation == active.drawing_generation
            && expected.checked_add(1) == Some(current)
        {
            let saved: String = self.db.query_row(
                "SELECT drawing FROM boards WHERE id=?1",
                [scope.board_id.to_string()],
                |row| row.get(0),
            )?;
            if saved == text {
                return Ok(current);
            }
            return Err("Drawing generation already belongs to another checkpoint.".into());
        }
        if expected != current || generation <= active.drawing_generation {
            return Err(format!(
                "Drawing revision changed to {current}. Reopen the board to refresh it."
            )
            .into());
        }
        let revision = current.checked_add(1).ok_or("Drawing revision overflow.")?;
        let saved_at = now();
        self.db.execute(
            "UPDATE boards SET drawing=?1, drawing_revision=?2, updated_at=?3 WHERE id=?4",
            params![
                text,
                i64::try_from(revision)?,
                i64::try_from(saved_at)?,
                scope.board_id.to_string()
            ],
        )?;
        let active = self.active.as_mut().expect("scoped active board");
        active.board.drawing_revision = revision;
        active.board.updated_at = saved_at;
        active.drawing_generation = generation;
        active.drawing_bytes = text.len();
        Ok(revision)
    }

    pub fn export(&self, scope: Scope) -> Result<String> {
        let active = self.scoped(scope)?;
        let verification = self.board_verification(scope)?;
        bounded_json(&Document {
            format: FORMAT.to_owned(),
            schema_version: if verification.is_empty() {
                SCHEMA_VERSION
            } else {
                VERIFICATION_DOCUMENT_VERSION
            },
            title: active.board.title.clone(),
            nodes: active
                .graph
                .nodes
                .values()
                .cloned()
                .map(|mut node| {
                    node.status_source = None;
                    node
                })
                .collect(),
            edges: active.graph.edges.values().cloned().collect(),
            drawing: self.read_drawing(scope.board_id)?.0,
            verification,
        })
    }

    pub fn import(&mut self, project: Id, input: &str) -> Result<Board> {
        if input.len() > MAX_DOCUMENT_BYTES {
            return Err("Board file exceeds the 8 MiB limit.".into());
        }
        self.project_available(project)?;
        let (title, graph, drawing, verification) =
            serde_json::from_str::<Document>(input)?.remap()?;
        let drawing = bounded_json(&drawing)?;
        let mut semantic_bytes = 0;
        for node in graph.nodes.values() {
            semantic_bytes += entry_bytes(node)?;
        }
        for edge in graph.edges.values() {
            semantic_bytes += entry_bytes(edge)?;
        }
        for record in &verification {
            semantic_bytes += entry_bytes(record)?;
        }
        check_budget(semantic_bytes, drawing.len())?;
        let tx = self.db.transaction()?;
        let board = Self::insert_board(&tx, project, &title, Some(&drawing))?;
        let id = board.id.to_string();
        for node in graph.nodes.values() {
            Self::upsert_node(&tx, &id, node)?;
        }
        for edge in graph.edges.values() {
            Self::upsert_edge(&tx, &id, edge)?;
        }
        for record in &verification {
            Self::write_verification(&tx, board.id, record)?;
        }
        tx.commit()?;
        Ok(board)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use board_domain::{ExcalidrawScene, Label, NodeKind, Priority, Status};
    use serde_json::{Value, json};
    use std::{os::unix::fs::symlink, path::PathBuf};

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("raqsh-test-{}", Id::new_v4()));
            ensure_directory(&root).unwrap();
            Self(root)
        }
        fn database(&self) -> PathBuf {
            self.0.join("library/boards.sqlite3")
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn drawing(text: &str) -> Drawing {
        Drawing {
            labels: vec![Label {
                x: 1.0,
                y: 2.0,
                text: text.into(),
            }],
            ..Drawing::default()
        }
    }

    fn operation() -> Operation {
        Operation {
            id: Id::new_v4(),
            expected_revision: 0,
            changes: vec![Change::SetNode {
                node: Node {
                    id: Id::new_v4(),
                    kind: NodeKind::Question,
                    title: "خطة".into(),
                    description: String::new(),
                    status: Status::Blocked,
                    status_source: None,
                    priority: Priority::High,
                    dropped: false,
                    x: 10.0,
                    y: 10.0,
                    width: 100.0,
                    height: 60.0,
                    parent: None,
                    order: 0,
                    revision: 0,
                },
            }],
        }
    }

    #[test]
    fn newer_library_keeps_its_journal_mode_and_contents() {
        let folder = Folder::new();
        let path = folder.database();
        drop(Store::open(&path).unwrap());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('preserve me');").unwrap();
        db.pragma_update(None, "user_version", DB_VERSION + 1)
            .unwrap();
        drop(db);
        let bytes = fs::read(&path).unwrap();

        let error = Store::open(&path).err().unwrap();
        assert!(error.to_string().contains("requires a newer app version"));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let db = Connection::open(&path).unwrap();
        let mode: String = db
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
    }

    #[test]
    fn keeps_new_and_existing_library_files_private() {
        let folder = Folder::new();
        let database = folder.database();
        let mut store = Store::open(&database).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Existing board").unwrap();
        drop(store);

        let paths = [
            (database.parent().unwrap().to_path_buf(), 0o700, 0o755),
            (database.clone(), 0o600, 0o644),
            (database.with_extension("lock"), 0o600, 0o644),
        ];
        for (path, private, legacy) in &paths {
            assert_eq!(fs::metadata(path).unwrap().mode() & 0o777, *private);
            fs::set_permissions(path, fs::Permissions::from_mode(*legacy)).unwrap();
        }

        let alias = folder.0.join("ancestor-alias");
        symlink(&folder.0, &alias).unwrap();
        let mut reopened = Store::open(&alias.join("library/boards.sqlite3")).unwrap();
        assert_eq!(
            reopened
                .open_board(project.id, board.id)
                .unwrap()
                .board
                .title,
            "Existing board"
        );
        for (path, private, _) in &paths {
            assert_eq!(fs::metadata(path).unwrap().mode() & 0o777, *private);
        }
    }

    #[test]
    fn preferences_use_the_open_library_and_reject_linked_entries() {
        let folder = Folder::new();
        let database = folder.database();
        let store = Store::open(&database).unwrap();
        let library = database.parent().unwrap();
        let file = library.join("preferences.json");
        let unrelated = folder.0.join("other-settings");
        fs::write(&unrelated, b"other").unwrap();
        symlink(&unrelated, &file).unwrap();
        assert!(store.read_preferences().is_err());
        assert!(store.write_preferences(b"{} ").is_err());
        assert_eq!(fs::read(&unrelated).unwrap(), b"other");
        fs::remove_file(&file).unwrap();
        let renamed = folder.0.join("verified-library");
        fs::rename(library, &renamed).unwrap();
        ensure_directory(library).unwrap();
        store.write_preferences(b"{}").unwrap();
        assert_eq!(store.read_preferences().unwrap(), b"{}");
        assert_eq!(
            fs::metadata(renamed.join("preferences.json"))
                .unwrap()
                .mode()
                & 0o777,
            0o600
        );
        assert!(!file.exists());
    }

    #[test]
    fn rejects_symlinked_and_shared_writable_libraries() {
        let folder = Folder::new();
        let database = folder.database();
        let library = database.parent().unwrap();
        let target = folder.0.join("other-library");
        ensure_directory(&target).unwrap();
        symlink(&target, library).unwrap();
        assert!(Store::open(&database).is_err());
        assert!(target.read_dir().unwrap().next().is_none());
        fs::remove_file(library).unwrap();

        ensure_directory(library).unwrap();
        fs::set_permissions(library, fs::Permissions::from_mode(0o770)).unwrap();
        assert!(Store::open(&database).is_err());
        assert!(library.read_dir().unwrap().next().is_none());
    }

    #[test]
    fn rejects_linked_and_nonregular_database_and_lock_files() {
        let folder = Folder::new();
        let database = folder.database();
        ensure_directory(database.parent().unwrap()).unwrap();
        let target = folder.0.join("other-file");
        fs::write(&target, b"unrelated").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();

        for path in [database.with_extension("lock"), database.clone()] {
            symlink(&target, &path).unwrap();
            assert!(Store::open(&database).is_err());
            fs::remove_file(&path).unwrap();

            fs::hard_link(&target, &path).unwrap();
            assert!(Store::open(&database).is_err());
            fs::remove_file(&path).unwrap();

            fs::create_dir(&path).unwrap();
            assert!(Store::open(&database).is_err());
            fs::remove_dir(&path).unwrap();
        }
        assert_eq!(fs::read(&target).unwrap(), b"unrelated");
        assert_eq!(fs::metadata(&target).unwrap().mode() & 0o777, 0o644);
    }

    #[test]
    fn verification_persists_stays_scoped_and_remaps_in_portable_files() {
        use board_domain::verification::{CheckResult, VerificationDraft};

        let folder = Folder::new();
        let path = folder.database();
        let mut store = Store::open(&path).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Review evidence").unwrap();
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        let operation = operation();
        let Change::SetNode { node } = &operation.changes[0] else {
            panic!("fixture must create a card");
        };
        let card = node.id;
        store.apply(scope, operation).unwrap();
        let legacy = store.export(scope).unwrap();
        let legacy_value: Value = serde_json::from_str(&legacy).unwrap();
        assert_eq!(legacy_value["schemaVersion"], SCHEMA_VERSION);
        assert!(legacy_value.get("verification").is_none());

        let draft = VerificationDraft {
            title: "  Smoke-test signing  ".into(),
            result: CheckResult::Passed,
            revision: " c2e5fd9 ".into(),
            reference: Some("https://github.com/org/repo/actions/runs/123".into()),
        };
        let check_id = Id::new_v4();
        assert!(
            store
                .record_verification(
                    Scope {
                        instance: Id::new_v4(),
                        ..scope
                    },
                    card,
                    check_id,
                    draft.clone(),
                )
                .is_err()
        );
        assert!(
            store
                .record_verification(scope, Id::new_v4(), check_id, draft.clone())
                .is_err()
        );
        assert!(
            store
                .record_verification(
                    scope,
                    card,
                    check_id,
                    VerificationDraft {
                        revision: " ".into(),
                        ..draft.clone()
                    }
                )
                .is_err()
        );
        assert!(
            store
                .record_verification(
                    scope,
                    card,
                    check_id,
                    VerificationDraft {
                        reference: Some("javascript:alert(1)".into()),
                        ..draft.clone()
                    }
                )
                .is_err()
        );
        let recorded = store
            .record_verification(scope, card, check_id, draft.clone())
            .unwrap();
        assert_eq!(recorded.check.title, "Smoke-test signing");
        assert_eq!(
            store
                .record_verification(scope, card, check_id, draft.clone())
                .unwrap(),
            recorded
        );
        assert!(
            store
                .record_verification(
                    scope,
                    card,
                    check_id,
                    VerificationDraft {
                        title: "Different check".into(),
                        ..draft
                    }
                )
                .is_err()
        );
        assert_eq!(
            store.verification_reference(scope, check_id).unwrap(),
            recorded.check.reference.clone().unwrap()
        );
        let portable = store.export(scope).unwrap();
        let mut portable_value: Value = serde_json::from_str(&portable).unwrap();
        assert_eq!(
            portable_value["schemaVersion"],
            VERIFICATION_DOCUMENT_VERSION
        );
        portable_value["verification"][0]["cardId"] = json!(Id::new_v4());
        assert!(
            store
                .import(project.id, &portable_value.to_string())
                .is_err()
        );

        store.close_board(scope).unwrap();
        drop(store);
        let mut store = Store::open(&path).unwrap();
        assert!(store.board_verification(scope).is_err());
        let reopened = store.open_board(project.id, board.id).unwrap();
        assert_eq!(reopened.nodes[0].status, Status::Blocked);
        assert_eq!(reopened.board.semantic_revision, 1);
        assert_eq!(
            store.board_verification(reopened.scope).unwrap(),
            [recorded.clone()]
        );
        let deleted = store
            .apply(
                reopened.scope,
                Operation {
                    id: Id::new_v4(),
                    expected_revision: 1,
                    changes: vec![Change::RemoveNode { id: card }],
                },
            )
            .unwrap();
        assert!(store.board_verification(reopened.scope).unwrap().is_empty());
        assert_eq!(
            store
                .archived_verification(reopened.scope, None)
                .unwrap()
                .count,
            1
        );
        store
            .apply(
                reopened.scope,
                Operation {
                    id: Id::new_v4(),
                    expected_revision: 2,
                    changes: deleted.inverse,
                },
            )
            .unwrap();
        assert_eq!(
            store.board_verification(reopened.scope).unwrap(),
            [recorded.clone()]
        );
        store
            .remove_verification(reopened.scope, card, check_id)
            .unwrap();
        store
            .remove_verification(reopened.scope, card, check_id)
            .unwrap();
        assert!(store.board_verification(reopened.scope).unwrap().is_empty());
        let empty_archive = store.archived_verification(reopened.scope, None).unwrap();
        assert_eq!(empty_archive.count, 0);
        store
            .record_verification(reopened.scope, card, check_id, recorded.check.clone())
            .unwrap();
        let deleted_again = Operation {
            id: Id::new_v4(),
            expected_revision: 3,
            changes: vec![Change::RemoveNode { id: card }],
        };
        let receipt = store.apply(reopened.scope, deleted_again).unwrap();
        let changed_archive = store
            .archived_verification(reopened.scope, Some(&empty_archive.token))
            .unwrap();
        assert!(!changed_archive.cleared);
        assert_eq!(changed_archive.count, 1);
        assert_eq!(
            store
                .archived_verification(reopened.scope, None)
                .unwrap()
                .count,
            1
        );
        assert!(
            store
                .archived_verification(reopened.scope, Some(&changed_archive.token))
                .unwrap()
                .cleared
        );
        store
            .apply(
                reopened.scope,
                Operation {
                    id: Id::new_v4(),
                    expected_revision: 4,
                    changes: receipt.inverse,
                },
            )
            .unwrap();
        assert!(store.board_verification(reopened.scope).unwrap().is_empty());
        store.close_board(reopened.scope).unwrap();

        let old_copy = store.import(project.id, &legacy).unwrap();
        let opened = store.open_board(project.id, old_copy.id).unwrap();
        assert!(store.board_verification(opened.scope).unwrap().is_empty());
        store.close_board(opened.scope).unwrap();
        let new_copy = store.import(project.id, &portable).unwrap();
        let opened = store.open_board(project.id, new_copy.id).unwrap();
        let copied = &store.board_verification(opened.scope).unwrap()[0];
        assert_ne!(copied.id, check_id);
        assert_ne!(copied.card_id, card);
        assert_eq!(copied.card_id, opened.nodes[0].id);
        assert_eq!(copied.check, recorded.check);
        assert_eq!(copied.recorded_at, recorded.recorded_at);
    }

    #[test]
    fn persists_receipts_and_checkpoints_and_rejects_stale_editor_instances() {
        let folder = Folder::new();
        let path = folder.database();
        let mut store = Store::open(&path).unwrap();
        assert!(Store::open(&path).is_err());
        for (pragma, expected) in [
            ("user_version", DB_VERSION),
            ("synchronous", 3),
            ("foreign_keys", 1),
        ] {
            let value: u32 = store
                .db
                .pragma_query_value(None, pragma, |row| row.get(0))
                .unwrap();
            assert_eq!(value, expected);
        }
        assert_eq!(
            store
                .db
                .pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))
                .unwrap(),
            "delete"
        );
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Plan").unwrap();
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        assert_eq!(store.open_board(project.id, board.id).unwrap().scope, scope);
        assert!(store.delete_board(project.id, board.id).is_err());
        let op = operation();
        let saved = store.apply(scope, op.clone()).unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(store.apply(scope, op.clone()).unwrap(), saved);
        assert!(
            store
                .apply(
                    scope,
                    Operation {
                        expected_revision: 1,
                        ..op.clone()
                    }
                )
                .is_err()
        );
        assert!(
            store
                .apply(
                    scope,
                    Operation {
                        id: Id::new_v4(),
                        ..op.clone()
                    }
                )
                .is_err()
        );

        let scene = drawing("Committed");
        assert_eq!(store.save_drawing(scope, 0, 4, scene.clone()).unwrap(), 1);
        assert_eq!(store.save_drawing(scope, 0, 4, scene.clone()).unwrap(), 1);
        assert_eq!(
            store
                .open_board(project.id, board.id)
                .unwrap()
                .drawing_generation,
            4
        );
        assert!(
            store
                .save_drawing(scope, 0, 4, drawing("Different"))
                .is_err()
        );
        assert!(store.save_drawing(scope, 1, 3, drawing("Stale")).is_err());
        assert!(store.save_drawing(scope, 0, 5, drawing("Stale")).is_err());
        let exported = store.export(scope).unwrap();
        assert!(!exported.contains(project.root.as_str()));
        store.close_board(scope).unwrap();
        drop(store);

        let mut store = Store::open(&path).unwrap();
        let opened = store.open_board(project.id, board.id).unwrap();
        assert_eq!(
            (
                opened.board.semantic_revision,
                opened.board.drawing_revision
            ),
            (1, 1)
        );
        assert_eq!(opened.drawing, scene);
        assert!(store.apply(scope, op.clone()).is_err());
        assert!(
            store
                .save_drawing(scope, 1, 9, drawing("Other editor"))
                .is_err()
        );
        assert_eq!(store.apply(opened.scope, op.clone()).unwrap(), saved);
        let imported = store.import(project.id, &exported).unwrap();
        assert_ne!(imported.id, board.id);
        store.close_board(opened.scope).unwrap();
        let copied = store.open_board(project.id, imported.id).unwrap();
        assert_eq!(copied.drawing, scene);
        assert_ne!(copied.nodes[0].id, opened.nodes[0].id);
        assert_eq!(copied.nodes[0].title, opened.nodes[0].title);
        assert!(store.apply(copied.scope, op).is_err());
    }

    #[test]
    fn round_trips_native_scene_and_remaps_task_bindings() {
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Native scene").unwrap();
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        let op = operation();
        let Change::SetNode { node } = &op.changes[0] else {
            panic!("test needs a task");
        };
        let card_id = node.id;
        store.apply(scope, op).unwrap();
        let scene = ExcalidrawScene {
            version: 1,
            background: "#f0f0ed".into(),
            grid_size: Some(20),
            elements: vec![
                json!({
                    "id": "arrow", "type": "arrow", "isDeleted": false,
                    "x": 4, "y": 3, "width": 9, "height": 5, "angle": 0,
                    "startBinding": { "elementId": format!("raqsh-card-{card_id}"), "gap": 2 },
                    "link": format!("tauri://localhost/?element=raqsh-card-{card_id}&source=drawing"),
                    "elbowed": true, "points": [[0, 0], [5, 0], [5, 5], [9, 5]],
                    "strokeStyle": "dashed", "groupIds": ["examples"]
                }),
                json!({
                    "id": "image", "type": "image", "isDeleted": false,
                    "x": 4, "y": 3, "width": 9, "height": 5, "angle": 0, "fileId": "image-data"
                })
            ],
            files: [("image-data".into(), json!({
                "id": "image-data", "mimeType": "image/svg+xml", "dataURL": "data:image/svg+xml;base64,PHN2Zy8+"
            }))].into(),
        };
        let drawing = Drawing {
            excalidraw: Some(scene.clone()),
            ..Drawing::default()
        };
        assert_eq!(store.save_drawing(scope, 0, 1, drawing.clone()).unwrap(), 1);
        assert_eq!(store.save_drawing(scope, 0, 1, drawing.clone()).unwrap(), 1);
        let mut invalid = drawing.clone();
        invalid.excalidraw.as_mut().unwrap().files.clear();
        assert!(store.save_drawing(scope, 1, 2, invalid).is_err());
        let exported = store.export(scope).unwrap();
        store.close_board(scope).unwrap();
        let reopened = store.open_board(project.id, board.id).unwrap();
        assert_eq!(reopened.drawing, drawing);
        store.close_board(reopened.scope).unwrap();

        let imported = store.import(project.id, &exported).unwrap();
        let copied = store.open_board(project.id, imported.id).unwrap();
        let mut expected = scene;
        let new_card = copied.nodes[0].id;
        assert_ne!(new_card, card_id);
        expected.elements[0]["startBinding"]["elementId"] =
            Value::String(format!("raqsh-card-{new_card}"));
        expected.elements[0]["link"] = Value::String(format!(
            "tauri://localhost/?element=raqsh-card-{new_card}&source=drawing"
        ));
        assert_eq!(copied.drawing.excalidraw.unwrap(), expected);
    }

    #[test]
    fn archived_verification_confirmation_rejects_a_different_set_of_the_same_size() {
        use board_domain::verification::{CheckResult, VerificationDraft};
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let board = store.create_board(project, "Archived checks").unwrap().id;
        let scope = store.open_board(project, board).unwrap().scope;
        let mut first = operation();
        let Change::SetNode { node } = &first.changes[0] else {
            unreachable!()
        };
        let first_card = node.id;
        let second_card = Id::new_v4();
        first.changes.push(Change::SetNode {
            node: Node {
                id: second_card,
                order: 1,
                ..node.clone()
            },
        });
        store.apply(scope, first).unwrap();
        for card in [first_card, second_card] {
            store
                .record_verification(
                    scope,
                    card,
                    Id::new_v4(),
                    VerificationDraft {
                        title: "Native smoke test".into(),
                        result: CheckResult::Passed,
                        revision: "fixture".into(),
                        reference: None,
                    },
                )
                .unwrap();
        }
        let deleted = store
            .apply(
                scope,
                Operation {
                    id: Id::new_v4(),
                    expected_revision: 1,
                    changes: vec![Change::RemoveNode { id: first_card }],
                },
            )
            .unwrap();
        let reviewed = store.archived_verification(scope, None).unwrap();
        assert_eq!(reviewed.count, 1);
        let mut changes = deleted.inverse;
        changes.push(Change::RemoveNode { id: second_card });
        store
            .apply(
                scope,
                Operation {
                    id: Id::new_v4(),
                    expected_revision: 2,
                    changes,
                },
            )
            .unwrap();
        let refreshed = store
            .archived_verification(scope, Some(&reviewed.token))
            .unwrap();
        assert_eq!(refreshed.count, 1);
        assert!(!refreshed.cleared);
        assert_ne!(refreshed.token, reviewed.token);
        assert_eq!(store.archived_verification(scope, None).unwrap().count, 1);
        assert!(
            store
                .archived_verification(scope, Some(&refreshed.token))
                .unwrap()
                .cleared
        );
        assert_eq!(
            store.board_verification(scope).unwrap()[0].card_id,
            first_card
        );
    }

    #[test]
    fn desktop_edit_commits_graph_and_drawing_and_replays_its_receipt() {
        let folder = Folder::new();
        let path = folder.database();
        let mut store = Store::open(&path).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let board = store.create_board(project, "Mixed edit").unwrap().id;
        let scope = store.open_board(project, board).unwrap().scope;
        let op = operation();
        let edit = || DesktopEdit {
            drawing: Some(DrawingEdit {
                expected: 0,
                drawing: drawing("First"),
            }),
            undo_proof: None,
        };
        let (receipt, _, proof) = store.apply_desktop(scope, op.clone(), edit()).unwrap();
        assert_eq!(receipt.drawing_revision, Some(1));
        assert_eq!(
            store.apply_desktop(scope, op.clone(), edit()).unwrap().0,
            receipt
        );
        assert_eq!(
            store.apply_desktop(scope, op.clone(), edit()).unwrap().2,
            proof
        );
        let mismatch = DesktopEdit {
            drawing: Some(DrawingEdit {
                expected: 0,
                drawing: drawing("Different"),
            }),
            undo_proof: None,
        };
        assert!(store.apply_desktop(scope, op.clone(), mismatch).is_err());
        let undo = Operation {
            id: Id::new_v4(),
            expected_revision: 1,
            changes: receipt.inverse.clone(),
        };
        let stale = DesktopEdit {
            drawing: Some(DrawingEdit {
                expected: 0,
                drawing: Drawing::default(),
            }),
            undo_proof: Some(proof),
        };
        assert!(store.apply_desktop(scope, undo.clone(), stale).is_err());
        assert_eq!(store.board_snapshot(scope).unwrap().nodes.len(), 1);
        let undo_edit = DesktopEdit {
            drawing: Some(DrawingEdit {
                expected: 1,
                drawing: Drawing::default(),
            }),
            undo_proof: Some(proof),
        };
        let (reverted, _, redo_proof) = store.apply_desktop(scope, undo, undo_edit).unwrap();
        assert!(store.board_snapshot(scope).unwrap().nodes.is_empty());
        let redo = Operation {
            id: Id::new_v4(),
            expected_revision: 2,
            changes: reverted.inverse,
        };
        let redo_edit = DesktopEdit {
            drawing: Some(DrawingEdit {
                expected: 2,
                drawing: drawing("First"),
            }),
            undo_proof: Some(redo_proof),
        };
        store.apply_desktop(scope, redo, redo_edit).unwrap();
        drop(store);

        let mut store = Store::open(&path).unwrap();
        let opened = store.open_board(project, board).unwrap();
        assert!(store.close_board(scope).is_err());
        assert_eq!(opened.drawing, drawing("First"));
        assert_eq!(opened.nodes.len(), 1);
        let expired_scope = Operation {
            id: Id::new_v4(),
            expected_revision: 3,
            changes: receipt.inverse,
        };
        assert!(
            store
                .apply_desktop(
                    opened.scope,
                    expired_scope,
                    DesktopEdit {
                        undo_proof: Some(proof),
                        ..Default::default()
                    }
                )
                .is_err()
        );
        store.close_board(opened.scope).unwrap();
        store.close_board(opened.scope).unwrap();
    }

    #[test]
    fn desktop_undo_and_redo_survive_receipt_byte_pruning() {
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let board = store
            .create_board(project, "Large undo history")
            .unwrap()
            .id;
        let scope = store.open_board(project, board).unwrap().scope;
        let Change::SetNode { node } = operation().changes.remove(0) else {
            unreachable!()
        };
        let mut nodes: Vec<_> = (0..64)
            .map(|order| Node {
                id: Id::new_v4(),
                order,
                ..node.clone()
            })
            .collect();
        let mut history = Vec::new();
        let original = Id::new_v4();
        for revision in 0..24 {
            let description = char::from(b'a' + revision as u8)
                .to_string()
                .repeat(16 * 1024);
            for node in &mut nodes {
                node.description.clone_from(&description);
            }
            let operation = Operation {
                id: if revision == 0 {
                    original
                } else {
                    Id::new_v4()
                },
                expected_revision: revision,
                changes: nodes
                    .iter()
                    .cloned()
                    .map(|node| Change::SetNode { node })
                    .collect(),
            };
            let (receipt, _, proof) = store
                .apply_desktop(scope, operation, DesktopEdit::default())
                .unwrap();
            history.push((receipt.inverse, proof));
        }
        let exists: bool = store
            .db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM receipts WHERE id = ?1)",
                [original.to_string()],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !exists,
            "the first operation's replay receipt should be pruned"
        );
        let mut revision = 24;
        for undoing in [true, false] {
            let mut reversed = Vec::new();
            while let Some((changes, proof)) = history.pop() {
                let operation = Operation {
                    id: Id::new_v4(),
                    expected_revision: revision,
                    changes,
                };
                let (receipt, _, proof) = store
                    .apply_desktop(
                        scope,
                        operation,
                        DesktopEdit {
                            undo_proof: Some(proof),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                reversed.push((receipt.inverse, proof));
                revision += 1;
            }
            history = reversed;
            let opened = store.board_snapshot(scope).unwrap();
            if undoing {
                assert!(opened.nodes.is_empty());
            } else {
                assert_eq!(opened.nodes.len(), 64);
                assert!(
                    opened
                        .nodes
                        .iter()
                        .all(|node| node.description.starts_with('x'))
                );
            }
        }
        assert_eq!(revision, 72);
    }

    #[test]
    fn desktop_delete_and_undo_cover_more_than_64_dependencies() {
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let board = store.create_board(project, "Hub").unwrap().id;
        let scope = store.open_board(project, board).unwrap().scope;
        let mut nodes: Vec<_> = (0..65).flat_map(|_| operation().changes).collect();
        let ids: Vec<_> = nodes
            .iter()
            .map(|change| match change {
                Change::SetNode { node } => node.id,
                _ => unreachable!(),
            })
            .collect();
        let hub = ids[0];
        let extra = nodes.pop().unwrap();
        let op = |revision, changes| Operation {
            id: Id::new_v4(),
            expected_revision: revision,
            changes,
        };
        store.apply(scope, op(0, nodes)).unwrap();
        store.apply(scope, op(1, vec![extra])).unwrap();
        let edges = ids[1..]
            .iter()
            .map(|&to| Change::SetEdge {
                edge: Edge {
                    id: Id::new_v4(),
                    from: hub,
                    to,
                    kind: board_domain::EdgeKind::Dependency,
                    revision: 0,
                },
            })
            .collect();
        store.apply(scope, op(2, edges)).unwrap();
        let delete = op(3, vec![Change::RemoveNode { id: hub }]);
        let (receipt, _, proof) = store
            .apply_desktop(scope, delete, DesktopEdit::default())
            .unwrap();
        assert_eq!(receipt.changes.len(), 65);
        assert!(store.board_snapshot(scope).unwrap().edges.is_empty());
        store
            .apply_desktop(
                scope,
                op(4, receipt.inverse),
                DesktopEdit {
                    undo_proof: Some(proof),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(store.board_snapshot(scope).unwrap().edges.len(), 64);
    }

    #[test]
    fn desktop_undo_uses_status_attribution_from_the_saved_inverse() {
        use board_ipc::{Apply, Call, Credential, Request, VERSION};
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let board = store.create_board(project, "Attribution").unwrap().id;
        let scope = store.open_board(project, board).unwrap().scope;
        let credential = Credential::new().unwrap();
        store.pair(scope, "Agent", false, &credential).unwrap();
        store
            .bridge(Request {
                version: VERSION,
                request_id: Id::new_v4(),
                credential: credential.clone(),
                call: Call::BoardApply(Apply {
                    board_id: board,
                    operation: operation(),
                }),
            })
            .unwrap();
        let mut node = store.board_snapshot(scope).unwrap().nodes.remove(0);
        assert_eq!(node.status_source, Some(credential.binding_id));
        node.status = Status::Done;
        let change = Operation {
            id: Id::new_v4(),
            expected_revision: 1,
            changes: vec![Change::SetNode { node }],
        };
        let (receipt, _, proof) = store
            .apply_desktop(scope, change, DesktopEdit::default())
            .unwrap();
        assert_eq!(
            store.board_snapshot(scope).unwrap().nodes[0].status_source,
            None
        );
        let restore = Operation {
            id: Id::new_v4(),
            expected_revision: 2,
            changes: receipt.inverse,
        };
        store
            .apply_desktop(
                scope,
                restore,
                DesktopEdit {
                    undo_proof: Some(proof),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            store.board_snapshot(scope).unwrap().nodes[0].status_source,
            Some(credential.binding_id)
        );
    }

    #[test]
    fn mcp_board_creation_observes_the_project_quota_and_replays() {
        use board_ipc::{Call, Credential, Open, Request, VERSION};
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap().id;
        let seed = store.create_board(project, "Seed").unwrap().id;
        let scope = store.open_board(project, seed).unwrap().scope;
        let credential = Credential::new().unwrap();
        store
            .pair(scope, "Project agent", true, &credential)
            .unwrap();
        let tx = store.db.transaction().unwrap();
        for _ in 0..126 {
            Store::insert_board(&tx, project, "Fixture board", None).unwrap();
        }
        tx.commit().unwrap();
        let create = |id| Request {
            version: VERSION,
            request_id: Id::new_v4(),
            credential: credential.clone(),
            call: Call::BoardOpen(Open {
                project_id: Some(project),
                board_id: None,
                title: Some("Agent board".into()),
                operation_id: Some(id),
            }),
        };
        let id = Id::new_v4();
        let first = store.bridge(create(id)).unwrap().0;
        assert_eq!(store.bridge(create(id)).unwrap().0, first);
        let error = store.bridge(create(Id::new_v4())).err().unwrap();
        assert!(error.message.contains("128-board limit"));
    }

    #[test]
    fn migrates_phase_one_receipts_and_preserves_scope() {
        let folder = Folder::new();
        let path = folder.database();
        ensure_directory(path.parent().unwrap()).unwrap();
        let old = Connection::open(&path).unwrap();
        old.execute_batch(include_str!("schema.sql")).unwrap();
        old.pragma_update(None, "user_version", 1).unwrap();
        let project = Id::new_v4();
        let board = Id::new_v4();
        let operation = operation();
        old.execute(
            "INSERT INTO projects VALUES (?1,?2,'Old project')",
            params![
                project.to_string(),
                folder.0.canonicalize().unwrap().to_str(),
            ],
        )
        .unwrap();
        old.execute("INSERT INTO boards (id,project_id,title,schema_version,semantic_revision,created_at,updated_at) VALUES (?1,?2,'Old board',1,1,1,1)",
            params![board.to_string(), project.to_string()]).unwrap();
        let (_, changes, inverse) = Graph::default().reduce(0, &operation).unwrap();
        let receipt = Receipt {
            drawing_revision: None,
            revision: 1,
            changes,
            inverse,
            committed_at: 1,
            reducer_micros: 0,
            actor: LOCAL_ACTOR.into(),
        };
        old.execute(
            "INSERT INTO receipts VALUES (?1,?2,?3,?4,?5)",
            params![
                operation.id.to_string(),
                board.to_string(),
                LOCAL_ACTOR,
                serde_json::to_string(&operation).unwrap(),
                serde_json::to_string(&receipt).unwrap()
            ],
        )
        .unwrap();
        if let Change::SetNode { node } = &receipt.changes[0] {
            Store::upsert_node(&old, &board.to_string(), node).unwrap();
        }
        drop(old);

        let mut store = Store::open(&path).unwrap();
        let open = store.open_board(project, board).unwrap();
        assert_eq!(open.board.schema_version, 1);
        assert_eq!(open.nodes.len(), 1);
        assert_eq!(store.apply(open.scope, operation).unwrap(), receipt);
        assert_eq!(
            store.desktop_deltas(open.scope, 0).unwrap().deltas[0].revision,
            1
        );
        drop(store);
        let backup = path.with_extension("pre-v4.sqlite3");
        let snapshot =
            Connection::open_with_flags(&backup, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(
            snapshot
                .pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            snapshot
                .query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        drop(snapshot);
        let restore_fixture = path.with_file_name("restored.sqlite3");
        fs::copy(backup, &restore_fixture).unwrap();
        let mut restored = Store::open(&restore_fixture).unwrap();
        assert_eq!(
            restored
                .open_board(project, board)
                .unwrap()
                .board
                .semantic_revision,
            1
        );
    }

    #[test]
    fn limits_history_and_requires_a_snapshot_for_pre_pairing_revisions() {
        use board_ipc::{Call, Credential, Get, Request, VERSION};

        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "History").unwrap();
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        let first = operation();
        store.apply(scope, first.clone()).unwrap();
        let credential = Credential::new().unwrap();
        store.pair(scope, "New reader", false, &credential).unwrap();
        let read = |after| Request {
            version: VERSION,
            request_id: Id::new_v4(),
            credential: credential.clone(),
            call: Call::BoardGet(Get {
                board_id: board.id,
                section: None,
                offset: None,
                since_revision: Some(after),
                revision: None,
            }),
        };
        assert_eq!(
            store.bridge(read(0)).err().unwrap().code,
            "snapshot_required"
        );
        let mut last = first.clone();
        for expected in 1..=260 {
            last.id = Id::new_v4();
            last.expected_revision = expected;
            store.apply(scope, last.clone()).unwrap();
            if expected == 1 {
                assert!(store.bridge(read(1)).is_ok());
            }
        }
        let page = store.desktop_deltas(scope, 0).unwrap();
        assert!(page.snapshot.is_some());
        assert_eq!(page.next_revision, 261);
        assert_eq!(store.apply(scope, last).unwrap().revision, 261);
        assert!(store.apply(scope, first).is_err());
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM receipts", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            256
        );
    }

    #[test]
    fn snapshot_rejects_revision_changes_between_sections() {
        use board_ipc::{Call, Credential, Get, Request, Section, VERSION};

        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Snapshot").unwrap();
        let opened = store.open_board(project.id, board.id).unwrap();
        let credential = Credential::new().unwrap();
        store
            .pair(opened.scope, "Reader", false, &credential)
            .unwrap();
        let read = |section, revision, offset| Request {
            version: VERSION,
            request_id: Id::new_v4(),
            credential: credential.clone(),
            call: Call::BoardGet(Get {
                board_id: board.id,
                section: Some(section),
                offset,
                since_revision: None,
                revision,
            }),
        };

        let (nodes, _) = store.bridge(read(Section::Nodes, None, None)).unwrap();
        let revision = nodes["board"]["semanticRevision"].as_u64().unwrap();
        let receipt = store.apply(opened.scope, operation()).unwrap();
        let reply = store.bridge(read(Section::Edges, Some(revision), Some(0)));
        let failure = match reply {
            Err(failure) => failure,
            Ok((page, _)) => panic!(
                "Accepted a stale revision {revision} and returned revision {}",
                page["board"]["semanticRevision"]
            ),
        };
        assert_eq!(failure.code, "revision_conflict");
        assert_eq!(failure.current_revision, Some(receipt.revision));
        assert!(
            store
                .bridge(read(Section::Edges, Some(receipt.revision), None))
                .is_ok()
        );
        assert!(store.bridge(read(Section::Nodes, None, Some(1))).is_err());
    }

    #[test]
    fn feedback_is_bound_and_acknowledgement_is_explicit() {
        use board_ipc::{Ack, Call, Credential, GetFeedback, Request, VERSION};
        let folder = Folder::new();
        let mut store = Store::open(&folder.database()).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Board").unwrap();
        let other = store.create_board(project.id, "Other").unwrap();
        let open = store.open_board(project.id, board.id).unwrap();
        let a = Credential::new().unwrap();
        let b = Credential::new().unwrap();
        store.pair(open.scope, "A", false, &a).unwrap();
        store.pair(open.scope, "B", true, &b).unwrap();
        let event = Id::new_v4();
        assert_eq!(
            store
                .queue_feedback(open.scope, a.binding_id, event, "Review")
                .unwrap()
                .state,
            "queued"
        );
        let request = |credential: &Credential, call| Request {
            version: VERSION,
            request_id: Id::new_v4(),
            credential: credential.clone(),
            call,
        };
        let ack = Id::new_v4();
        let make_ack = |board_id| {
            Call::BoardAckFeedback(Ack {
                board_id,
                feedback_id: event,
                operation_id: ack,
            })
        };
        assert_eq!(
            store
                .bridge(request(&a, make_ack(board.id)))
                .err()
                .unwrap()
                .code,
            "invalid_request"
        );
        assert_eq!(
            store
                .bridge(request(&b, make_ack(board.id)))
                .err()
                .unwrap()
                .code,
            "forbidden"
        );
        assert_eq!(
            store
                .bridge(request(&b, make_ack(other.id)))
                .err()
                .unwrap()
                .code,
            "forbidden"
        );
        store
            .bridge(request(
                &a,
                Call::BoardGetFeedback(GetFeedback {
                    board_id: board.id,
                    after: None,
                }),
            ))
            .unwrap();
        assert!(store.cancel_feedback(open.scope, event).is_err());
        let first = store.bridge(request(&a, make_ack(board.id))).unwrap().0;
        assert_eq!(first["state"], "acknowledged");
        assert_eq!(
            store.bridge(request(&a, make_ack(board.id))).unwrap().0,
            first
        );
        store.revoke_pairing(open.scope, a.binding_id).unwrap();
        store.revoke_pairing(open.scope, a.binding_id).unwrap();
        assert_eq!(
            store
                .inactive_pairings(vec![a.binding_id, b.binding_id])
                .unwrap(),
            vec![a.binding_id]
        );
        assert_eq!(
            store
                .bridge(request(&a, make_ack(board.id)))
                .err()
                .unwrap()
                .code,
            "forbidden"
        );
    }

    #[test]
    fn retention_preserves_acknowledged_feedback_until_its_response() {
        use board_ipc::{Ack, Call, Credential, GetFeedback, Post, Request, VERSION};
        let folder = Folder::new();
        let path = folder.database();
        let mut store = Store::open(&path).unwrap();
        let project = store.add_project(&folder.0).unwrap();
        let board = store.create_board(project.id, "Board").unwrap();
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        let agent = Credential::new().unwrap();
        store.pair(scope, "Agent", false, &agent).unwrap();
        let request = |call| Request {
            version: VERSION,
            request_id: Id::new_v4(),
            credential: agent.clone(),
            call,
        };
        let feedback_id = Id::new_v4();
        let ack_id = Id::new_v4();
        store
            .queue_feedback(scope, agent.binding_id, feedback_id, "Long task")
            .unwrap();
        store
            .bridge(request(Call::BoardGetFeedback(GetFeedback {
                board_id: board.id,
                after: None,
            })))
            .unwrap();
        store
            .bridge(request(Call::BoardAckFeedback(Ack {
                board_id: board.id,
                feedback_id,
                operation_id: ack_id,
            })))
            .unwrap();

        // Simulate a v3 library at the old retention limit, with an open item first.
        store.db.execute_batch("DROP INDEX feedback_terminal; CREATE INDEX feedback_terminal ON feedback(board_id, terminal_index DESC, sequence DESC) WHERE state IN ('acknowledged','cancelled'); PRAGMA user_version=3;").unwrap();
        store
            .db
            .execute(
                "UPDATE feedback SET terminal_index=1 WHERE id=?1",
                [feedback_id.to_string()],
            )
            .unwrap();
        store.db.execute(
            "WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<512)
             INSERT INTO feedback(id,binding_id,board_id,revision,text,state,created_at,terminal_index)
             SELECT printf('00000000-0000-4000-8000-%012x',i),?1,?2,0,'Cancelled','cancelled',0,i FROM n",
            params![agent.binding_id.to_string(), board.id.to_string()]).unwrap();
        store
            .db
            .execute("UPDATE history_clock SET value=512", [])
            .unwrap();
        drop(store);

        let mut store = Store::open(&path).unwrap();
        assert!(path.with_extension("pre-v4.sqlite3").is_file());
        let scope = store.open_board(project.id, board.id).unwrap().scope;
        let cancelled = Id::new_v4();
        let another = Id::new_v4();
        for id in [cancelled, another] {
            store
                .queue_feedback(scope, agent.binding_id, id, "Later task")
                .unwrap();
            store.cancel_feedback(scope, id).unwrap();
        }
        let operation_id = Id::new_v4();
        let post = || {
            request(Call::BoardPostResponse(Post {
                board_id: board.id,
                feedback_id,
                ack_id,
                operation_id,
                text: "Complete".into(),
            }))
        };
        let posted = store.bridge(post()).unwrap().0;
        assert_eq!(posted["response"], "Complete");
        assert_eq!(store.bridge(post()).unwrap().0, posted);
        let total: u32 = store
            .db
            .query_row("SELECT count(*) FROM feedback", [], |row| row.get(0))
            .unwrap();
        assert_eq!(total, 512);
    }

    #[test]
    fn handles_project_relocation_and_scoped_board_metadata() {
        let folder = Folder::new();
        let old = folder.0.join("old");
        let new = folder.0.join("new");
        let linked = folder.0.join("linked");
        ensure_directory(&old).unwrap();
        ensure_directory(&linked).unwrap();
        let mut store = Store::open(&folder.database()).unwrap();
        let a = store.add_project(&old).unwrap();
        assert_eq!(store.add_project(&old.join(".")).unwrap().id, a.id);
        let b = store.add_project(&linked).unwrap();
        assert_ne!(a.id, b.id);
        let board = store.create_board(a.id, "Old title").unwrap();
        assert!(store.open_board(b.id, board.id).is_err());
        assert!(store.rename_board(b.id, board.id, "Wrong project").is_err());
        assert!(store.delete_board(b.id, board.id).is_err());
        fs::rename(&old, &new).unwrap();
        assert!(store.open_board(a.id, board.id).is_err());
        assert!(store.relocate_project(a.id, &linked).is_err());
        assert_eq!(store.relocate_project(a.id, &new).unwrap().id, a.id);
        store.rename_board(a.id, board.id, "New title").unwrap();
        let opened = store.open_board(a.id, board.id).unwrap();
        assert_eq!(opened.board.title, "New title");
        store.close_board(opened.scope).unwrap();
        store.delete_board(a.id, board.id).unwrap();
        assert!(store.boards(a.id, 0).unwrap().items.is_empty());
    }
}
