use crate::{
    board_skill,
    file_dialog::Save,
    licensing::Licensing,
    mcp_setup,
    preferences::{self, Preferences},
};
use board_domain::{Board, Drawing, Id, Operation, Project};
use board_store::{OpenBoard, Page, Scope, Store};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
    },
    thread::JoinHandle,
    time::Instant,
};
use tauri::{
    AppHandle, State, WebviewWindow,
    ipc::{InvokeBody, Request},
};
use tokio::sync::oneshot;

type Job = Box<dyn FnOnce(&mut board_store::Result<Store>, &mut Licensing) + Send>;
pub(crate) type Reply<T> = Result<T, String>;

pub struct Desktop {
    queue: Mutex<Option<SyncSender<Job>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    library: PathBuf,
    fixture_project: Option<PathBuf>,
    cleanup_scan: tokio::sync::Mutex<()>,
    cleanup_warning: std::sync::Mutex<Option<String>>,
    pub permit_close: AtomicBool,
}

impl Desktop {
    pub fn start(
        library: PathBuf,
        fixture_project: Option<PathBuf>,
        app: AppHandle,
    ) -> std::io::Result<Self> {
        let (queue, mailbox) = mpsc::sync_channel::<Job>(8);
        let path = library.join("boards.sqlite3");
        let licence_library = library.clone();
        let worker = std::thread::Builder::new()
            .name("board-store".into())
            .spawn(move || {
                let mut store = Store::open(&path);
                let mut licensing = Licensing::open(licence_library, app);
                for job in mailbox {
                    job(&mut store, &mut licensing);
                }
            })?;
        Ok(Self {
            queue: Mutex::new(Some(queue)),
            worker: Mutex::new(Some(worker)),
            library,
            fixture_project,
            cleanup_scan: tokio::sync::Mutex::new(()),
            cleanup_warning: std::sync::Mutex::new(None),
            permit_close: AtomicBool::new(false),
        })
    }

    pub(crate) async fn call<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut Store) -> board_store::Result<T> + Send + 'static,
    ) -> Reply<T> {
        self.call_with_licence(move |store, _| Ok(task(store)?))
            .await
    }

    pub(crate) async fn call_edit<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut Store) -> board_store::Result<T> + Send + 'static,
    ) -> Reply<T> {
        self.call_with_licence(move |store, licensing| {
            licensing.check_edit()?;
            Ok(task(store)?)
        })
        .await
    }

    pub(crate) async fn call_with_licence<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut Store, &mut Licensing) -> board_store::Result<T> + Send + 'static,
    ) -> Reply<T> {
        self.dispatch(move |store, licensing| match store {
            Ok(store) => task(store, licensing).map_err(|error| error.to_string()),
            Err(error) => Err(format!("Could not open the local board database. {error}")),
        })
        .await
    }

    pub(crate) async fn licence<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut Licensing) -> Reply<T> + Send + 'static,
    ) -> Reply<T> {
        self.dispatch(move |_, licensing| task(licensing)).await
    }

    async fn dispatch<T: Send + 'static>(
        &self,
        task: impl FnOnce(&mut board_store::Result<Store>, &mut Licensing) -> Reply<T> + Send + 'static,
    ) -> Reply<T> {
        let (send, reply) = oneshot::channel();
        {
            let queue = self.queue.lock().unwrap();
            queue
                .as_ref()
                .ok_or("Board storage is shutting down.")?
                .try_send(Box::new(move |store, licensing| {
                    let _ = send.send(task(store, licensing));
                }))
                .map_err(|_| "Board storage is busy. Try again.".to_owned())?;
        }
        reply
            .await
            .map_err(|_| "Board storage stopped responding.".to_owned())?
    }

    pub fn shutdown(&self) {
        drop(self.queue.lock().unwrap().take());
        if let Some(worker) = self.worker.lock().unwrap().take()
            && worker.join().is_err()
        {
            eprintln!("Raqsh board storage stopped unexpectedly.");
        }
    }
}

#[tauri::command]
pub async fn read_preferences(state: State<'_, Desktop>) -> Reply<Preferences> {
    state
        .call(|store| Ok(preferences::decode(&store.read_preferences()?)))
        .await
        .map_err(|error| format!("Could not load preferences. {error}"))
}

#[tauri::command]
pub async fn save_preferences(state: State<'_, Desktop>, preferences: Preferences) -> Reply<()> {
    state
        .call(move |store| store.write_preferences(&serde_json::to_vec(&preferences)?))
        .await
        .map_err(|error| format!("Could not save preferences. {error}"))
}

#[tauri::command]
pub async fn list_projects(state: State<'_, Desktop>, offset: u32) -> Reply<Page<Project>> {
    state.call(move |store| store.projects(offset)).await
}

#[tauri::command]
pub async fn choose_project(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    relocate: Option<Id>,
) -> Reply<Option<Project>> {
    let Some(path) = crate::file_dialog::choose(window, None).await? else {
        return Ok(None);
    };
    state
        .call(move |store| match relocate {
            Some(project) => store.relocate_project(project, &path),
            None => store.add_project(&path),
        })
        .await
        .map(Some)
}

#[tauri::command]
pub async fn list_boards(
    state: State<'_, Desktop>,
    project: Id,
    offset: u32,
) -> Reply<Page<Board>> {
    state.call(move |store| store.boards(project, offset)).await
}

#[tauri::command]
pub async fn create_board(state: State<'_, Desktop>, project: Id, title: String) -> Reply<Board> {
    state
        .call_edit(move |store| store.create_board(project, &title))
        .await
}

#[tauri::command]
pub async fn rename_board(
    state: State<'_, Desktop>,
    project: Id,
    board: Id,
    title: String,
) -> Reply<Board> {
    state
        .call_edit(move |store| store.rename_board(project, board, &title))
        .await
}

#[tauri::command]
pub async fn delete_board(
    app: tauri::AppHandle,
    state: State<'_, Desktop>,
    project: Id,
    board: Id,
) -> Reply<()> {
    state
        .call_edit(move |store| store.delete_board(project, board))
        .await?;
    schedule_pairing_cleanup(app);
    Ok(())
}

pub(crate) fn schedule_pairing_cleanup(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(retry_pairing_cleanup(app));
}

#[tauri::command]
pub fn pairing_cleanup_warning(state: State<'_, Desktop>) -> Option<String> {
    state.cleanup_warning.lock().unwrap().clone()
}

#[tauri::command]
pub async fn retry_pairing_cleanup(app: tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    let state = app.state::<Desktop>();
    let _scan = state.cleanup_scan.lock().await;
    let result = async {
        let candidates =
            mcp_setup::local_pairing_ids(&state.library).map_err(|error| error.to_string())?;
        if candidates.is_empty() {
            return Ok::<(), String>(());
        }
        let inactive = state
            .call(move |store| store.inactive_pairings(candidates))
            .await?;
        let mut first_failure = None;
        for binding in inactive {
            if let Err(error) = board_ipc::remove_credential(&state.library, binding) {
                eprintln!("Raqsh pairing credential cleanup: {error}");
                first_failure.get_or_insert_with(|| {
                    format!("Could not remove a local pairing credential. {error}")
                });
            }
            if let Err(error) = mcp_setup::unregister(&state.library, binding).await {
                eprintln!("Raqsh pairing registration cleanup: {error}");
                first_failure.get_or_insert(error);
            }
        }
        first_failure.map_or(Ok(()), Err)
    }
    .await;
    let warning = result.err().map(|error| {
        eprintln!("Raqsh pairing cleanup: {error}");
        format!("Pairing cleanup is incomplete. {error}")
    });
    *state.cleanup_warning.lock().unwrap() = warning;
    let _ = app.emit_to("main", "board-pairing-cleanup", ());
}

#[tauri::command]
pub async fn open_board(state: State<'_, Desktop>, project: Id, board: Id) -> Reply<OpenBoard> {
    state
        .call(move |store| store.open_board(project, board))
        .await
}

#[tauri::command]
pub async fn close_board(state: State<'_, Desktop>, scope: Scope) -> Reply<()> {
    state.call(move |store| store.close_board(scope)).await
}

#[tauri::command]
pub async fn board_snapshot(state: State<'_, Desktop>, scope: Scope) -> Reply<OpenBoard> {
    state.call(move |store| store.board_snapshot(scope)).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationResponse {
    #[serde(flatten)]
    receipt: board_domain::Receipt,
    undo_proof: [u8; 32],
    queue_micros: u64,
    storage_micros: u64,
    sqlite_commit_micros: u64,
}

#[tauri::command]
pub async fn apply_operation(
    state: State<'_, Desktop>,
    scope: Scope,
    operation: Operation,
    edit: Option<board_store::DesktopEdit>,
) -> Result<OperationResponse, board_ipc::Failure> {
    let queued = Instant::now();
    state
        .call_with_licence(move |store, licensing| {
            if let Err(error) = licensing.check_edit() {
                return Ok(Err(board_ipc::Failure::new("licence_required", error)));
            }
            let start = Instant::now();
            let queue_micros = (start - queued).as_micros() as u64;
            Ok(store
                .apply_desktop(scope, operation, edit.unwrap_or_default())
                .map(
                    |(receipt, sqlite_commit_micros, undo_proof)| OperationResponse {
                        receipt,
                        undo_proof,
                        queue_micros,
                        storage_micros: start.elapsed().as_micros() as u64,
                        sqlite_commit_micros,
                    },
                )
                .map_err(board_store::bridge::map_failure))
        })
        .await
        .map_err(|error| board_ipc::Failure::new("transport", error))?
}

#[tauri::command]
pub async fn save_drawing(
    state: State<'_, Desktop>,
    scope: Scope,
    expected: u64,
    generation: u64,
    drawing: Drawing,
) -> Result<u64, board_ipc::Failure> {
    state
        .call_with_licence(move |store, licensing| {
            if let Err(error) = licensing.check_edit() {
                return Ok(Err(board_ipc::Failure::new("licence_required", error)));
            }
            Ok(store
                .save_drawing(scope, expected, generation, drawing)
                .map_err(board_store::bridge::map_failure))
        })
        .await
        .map_err(|error| board_ipc::Failure::new("transport", error))?
}

#[tauri::command]
pub async fn inspect_scene_image(mime: String, data: String) -> Reply<(usize, usize)> {
    tauri::async_runtime::spawn_blocking(move || {
        board_domain::scene::validate_image(&mime, &data)
            .map(|size| (size.width, size.height))
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_board(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    scope: Scope,
) -> Reply<bool> {
    let document = state.call(move |store| store.export(scope)).await?;
    save_board_file(window, "board.raqsh", "raqsh", document.into_bytes()).await
}

#[tauri::command]
pub async fn export_preview(window: WebviewWindow, request: Request<'_>) -> Reply<bool> {
    let (filename, format) = match request
        .headers()
        .get("x-board-image")
        .and_then(|header| header.to_str().ok())
    {
        Some("png") => ("board.png", "png"),
        Some("svg") => ("board.svg", "svg"),
        _ => return Err("Unsupported image format.".into()),
    };
    let InvokeBody::Raw(payload) = request.body() else {
        return Err("Expected image data.".into());
    };
    if payload.len() > 24 * 1024 * 1024 {
        return Err("Image exceeds the export size limit.".into());
    }
    save_board_file(window, filename, format, payload.clone()).await
}

async fn save_board_file(
    window: WebviewWindow,
    filename: &'static str,
    suffix: &'static str,
    data: Vec<u8>,
) -> Reply<bool> {
    save_file(
        window,
        Save {
            title: "Export board",
            filename,
            suffix,
        },
        data,
    )
    .await
}

pub(crate) async fn save_file(window: WebviewWindow, save: Save, data: Vec<u8>) -> Reply<bool> {
    let Some(destination) = crate::file_dialog::choose(window, Some(save)).await? else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || write_local_file(&destination, &data))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("Could not write the export. {error}"))?;
    Ok(true)
}

pub(crate) fn write_local_file(destination: &Path, data: &[u8]) -> std::io::Result<()> {
    let temporary = destination.with_file_name(format!(".raqsh-{}.tmp", Id::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = file.write_all(data).and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| std::fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

#[tauri::command]
pub async fn import_board(state: State<'_, Desktop>, project: Id, input: String) -> Reply<Board> {
    if input.len() > board_domain::MAX_DOCUMENT_BYTES {
        return Err("Board file exceeds the 8 MiB limit.".into());
    }
    state
        .call_edit(move |store| store.import(project, &input))
        .await
}

#[tauri::command]
pub async fn open_benchmark(
    state: State<'_, Desktop>,
    fixture: String,
    input: String,
) -> Reply<OpenBoard> {
    let root = state
        .fixture_project
        .clone()
        .ok_or("Benchmark project was not enabled at launch.")?;
    if !crate::fixtures::supported(&fixture) {
        return Err("Unknown benchmark fixture.".into());
    }
    state
        .call_edit(move |store| {
            let project = store.add_project(&root)?;
            let board = store
                .boards(project.id, 0)?
                .items
                .into_iter()
                .find(|board| board.title == fixture);
            let board = match board {
                Some(board) => board,
                None => store.import(project.id, &input)?,
            };
            store.open_board(project.id, board.id)
        })
        .await
}

#[tauri::command]
pub fn finish_close(window: WebviewWindow, state: State<'_, Desktop>) -> Reply<()> {
    state.permit_close.store(true, Ordering::Release);
    window.close().map_err(|error| {
        state.permit_close.store(false, Ordering::Release);
        error.to_string()
    })
}

#[tauri::command]
pub async fn open_about_link(url: String) -> Reply<()> {
    let links: std::collections::BTreeMap<String, String> =
        serde_json::from_str(include_str!("../../src/about-links.json"))
            .map_err(|_| "About links could not be loaded.")?;
    if !links.values().any(|link| link == &url) {
        return Err("This link is unavailable in About.".into());
    }
    open_web_link(url).await
}

pub(crate) async fn open_web_link(url: String) -> Reply<()> {
    #[cfg(target_os = "macos")]
    const OPENER: &str = "/usr/bin/open";
    #[cfg(target_os = "linux")]
    const OPENER: &str = "xdg-open";

    let status = tokio::process::Command::new(OPENER)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .await
        .map_err(|error| format!("Could not open the browser. {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("Could not open the link in the default browser.".into())
    }
}

#[tauri::command]
pub async fn pair_client(
    state: State<'_, Desktop>,
    scope: Scope,
    label: String,
    project_wide: bool,
    provider: Option<String>,
) -> Reply<board_store::bridge::Binding> {
    let harness = provider.as_deref().map(mcp_setup::named).transpose()?;
    let library = state.library.clone();
    let binding = state
        .call_edit(move |store| {
            let credential = board_ipc::Credential::new()?;
            let binding = store.pair(scope, &label, project_wide, &credential)?;
            if let Err(error) = board_ipc::save_credential(&library, &credential) {
                store.revoke_pairing(scope, binding.id)?;
                return Err(error.into());
            }
            Ok(binding)
        })
        .await?;
    if let Some(harness) = harness
        && harness.automatic.is_some()
        && let Err(error) = mcp_setup::configure(
            &state.library,
            binding.id,
            harness,
            confirm_binding(&state, scope, binding.id, true),
        )
        .await
    {
        revoke_binding(&state, scope, binding.id).await?;
        return Err(error);
    }
    Ok(binding)
}

#[tauri::command]
pub fn mcp_clients() -> Vec<mcp_setup::Client> {
    mcp_setup::clients()
}

#[tauri::command]
pub async fn install_board_skill(
    state: State<'_, Desktop>,
    scope: Scope,
    provider: String,
) -> Reply<bool> {
    let directory = mcp_setup::named(&provider)?
        .skill_directory()
        .ok_or("Save SKILL.md to install the skill for this client.")?;
    let root = state
        .call_edit(move |store| store.open_project_root(scope))
        .await?;
    tauri::async_runtime::spawn_blocking(move || board_skill::install(&root, directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("Could not install the Raqsh skill. {error}"))
}

#[tauri::command]
pub async fn save_board_skill(window: WebviewWindow) -> Reply<bool> {
    let save = Save {
        title: "Save Raqsh skill",
        filename: board_skill::FILE,
        suffix: "md",
    };
    save_file(window, save, board_skill::DOCUMENT.to_vec()).await
}

async fn confirm_binding(
    state: &Desktop,
    scope: Scope,
    binding: Id,
    require_edit: bool,
) -> Reply<()> {
    state
        .call_with_licence(move |store, licensing| {
            if require_edit {
                licensing.check_edit()?;
            }
            if store.bindings(scope)?.iter().any(|item| item.id == binding) {
                Ok(())
            } else {
                Err("That pairing is no longer available.".into())
            }
        })
        .await
}

#[tauri::command]
pub async fn connect_client(
    state: State<'_, Desktop>,
    scope: Scope,
    binding: Id,
    provider: String,
) -> Reply<()> {
    mcp_setup::configure(
        &state.library,
        binding,
        mcp_setup::named(&provider)?,
        confirm_binding(&state, scope, binding, true),
    )
    .await
}

#[tauri::command]
pub async fn client_config(
    state: State<'_, Desktop>,
    scope: Scope,
    binding: Id,
    provider: Option<String>,
) -> Reply<mcp_setup::Configuration> {
    confirm_binding(&state, scope, binding, false).await?;
    let harness = provider.as_deref().map(mcp_setup::named).transpose()?;
    mcp_setup::configuration(binding, harness)
}

#[tauri::command]
pub async fn list_bindings(
    state: State<'_, Desktop>,
    scope: Scope,
) -> Reply<Vec<board_store::bridge::Binding>> {
    state.call(move |store| store.bindings(scope)).await
}

#[tauri::command]
pub async fn revoke_client(state: State<'_, Desktop>, scope: Scope, binding: Id) -> Reply<()> {
    revoke_binding(&state, scope, binding).await?;
    mcp_setup::unregister(&state.library, binding).await
}

async fn revoke_binding(state: &Desktop, scope: Scope, binding: Id) -> Reply<()> {
    let library = state.library.clone();
    state
        .call(move |store| {
            store.revoke_pairing(scope, binding)?;
            board_ipc::remove_credential(&library, binding)?;
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn queue_feedback(
    state: State<'_, Desktop>,
    scope: Scope,
    binding: Id,
    id: Id,
    text: String,
) -> Reply<board_store::bridge::Feedback> {
    state
        .call_edit(move |store| store.queue_feedback(scope, binding, id, &text))
        .await
}

#[tauri::command]
pub async fn list_feedback(
    state: State<'_, Desktop>,
    scope: Scope,
    before: Option<u64>,
) -> Reply<Vec<board_store::bridge::Feedback>> {
    state
        .call(move |store| store.desktop_feedback(scope, before))
        .await
}

#[tauri::command]
pub async fn cancel_feedback(state: State<'_, Desktop>, scope: Scope, id: Id) -> Reply<()> {
    state
        .call(move |store| store.cancel_feedback(scope, id))
        .await
}

#[tauri::command]
pub async fn board_deltas(
    state: State<'_, Desktop>,
    scope: Scope,
    since: u64,
) -> Reply<board_store::bridge::DeltaPage> {
    state
        .call(move |store| store.desktop_deltas(scope, since))
        .await
}
