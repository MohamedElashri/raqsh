use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager, WebviewWindowBuilder, WindowEvent};

mod board_skill;
mod board_templates;
mod bridge;
mod commands;
mod file_dialog;
mod fixtures;
mod github_issue;
mod licensing;
mod mcp_setup;
mod preferences;
mod release_metadata;
#[cfg(target_os = "linux")]
mod system_update;
mod updates;
mod verification;

fn main() -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--install-system-update")
    {
        system_update::install_as_root()?;
        return Ok(());
    }
    #[cfg(feature = "combined-mcp")]
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "mcp") {
        raqsh_mcp::main_entry(std::env::args_os().skip(2), true)?;
        return Ok(());
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--release-metadata")
    {
        println!(
            "version={}\nschema={}",
            env!("CARGO_PKG_VERSION"),
            board_store::DB_VERSION
        );
        return Ok(());
    }
    let fixture =
        std::env::args().find_map(|arg| arg.strip_prefix("--fixture=").map(str::to_owned));
    if fixture
        .as_ref()
        .is_some_and(|name| !fixtures::supported(name))
    {
        return Err(std::io::Error::other("Unknown benchmark fixture").into());
    }

    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--licence-release")
    {
        let edition = include_str!("../generated/edition");
        let service: serde_json::Value =
            serde_json::from_str(include_str!("../generated/licence-service.json"))
                .unwrap_or_default();
        let terms = include_bytes!("../generated/Raqsh-LICENSE.txt");
        let version =
            semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("Cargo package version");
        let version = release_metadata::calendar_version(&version)
            .expect("package version must correspond to a vMMYYYYNN release tag");
        println!(
            "{}",
            serde_json::json!({
                "tag": format!("v{version}"),
                "edition": edition,
                "origin": service.get("origin"),
                "termsSha256": release_metadata::sha256_hex(terms),
            })
        );
        return Ok(());
    }
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    let live_test = std::env::args().find_map(|arg| match arg.as_str() {
        "--macos-live=edit" => Some("edit"),
        "--macos-live=provider" => Some("provider"),
        "--macos-live=about" => Some("about"),
        "--macos-live=sync-card" => Some("sync-card"),
        "--macos-live=feedback-history" => Some("feedback-history"),
        "--macos-live=updater" => Some("updater"),
        "--macos-live=screenshot" => Some("screenshot"),
        "--macos-live=screenshot-agents" => Some("screenshot-agents"),
        "--macos-live=reopen" => Some("reopen"),
        "--macos-live=reopen-edits" => Some("reopen-edits"),
        "--macos-live=legacy" => Some("legacy"),
        "--macos-live=stress" => Some("stress"),
        _ => None,
    });
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    let live_test = if live_test == Some("updater") {
        let executable = std::env::current_exe()?;
        let contents = executable.parent().and_then(std::path::Path::parent);
        if contents.is_some_and(|path| path.join("Resources/update-fixture").is_file()) {
            Some("updater-reopened")
        } else {
            live_test
        }
    } else {
        live_test
    };
    let isolated = fixture.is_some() || std::env::args_os().any(|arg| arg == "--phase-zero-probe");
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    let isolated = isolated || live_test.is_some();
    let fixtures = isolated
        .then(|| fixtures::environment(fixture.is_some()))
        .transpose()?;
    let (socket_owner, socket) = board_ipc::SocketOwner::bind()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    tauri::async_runtime::set(runtime.handle().clone());
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Updates::default())
        .manage(licensing::managed::Network::default())
        .invoke_handler(tauri::generate_handler![
            commands::read_preferences,
            commands::save_preferences,
            licensing::license_status,
            licensing::install_license,
            licensing::managed::begin_managed_licence,
            licensing::managed::complete_managed_licence,
            licensing::managed::renew_managed_licence,
            licensing::managed::sign_out_managed_licence,
            licensing::managed::install_managed_offline_licence,
            licensing::managed::open_licence_account,
            commands::list_projects,
            commands::choose_project,
            commands::list_boards,
            commands::create_board,
            commands::rename_board,
            commands::delete_board,
            commands::open_board,
            commands::board_snapshot,
            commands::close_board,
            commands::apply_operation,
            commands::save_drawing,
            commands::inspect_scene_image,
            verification::list_verification,
            verification::archived_verification,
            verification::save_verification,
            verification::remove_verification,
            verification::open_verification_reference,
            commands::export_board,
            commands::export_preview,
            commands::import_board,
            github_issue::load_github_issue,
            board_templates::capture_board_template,
            board_templates::save_board_template,
            board_templates::update_board_template,
            board_templates::list_board_templates,
            board_templates::read_board_template,
            board_templates::decode_board_template,
            board_templates::export_board_template,
            board_templates::new_board_from_template,
            commands::open_benchmark,
            commands::finish_close,
            commands::open_about_link,
            commands::pair_client,
            commands::mcp_clients,
            commands::pairing_cleanup_warning,
            commands::retry_pairing_cleanup,
            commands::install_board_skill,
            commands::save_board_skill,
            commands::connect_client,
            commands::client_config,
            commands::list_bindings,
            commands::revoke_client,
            commands::queue_feedback,
            commands::list_feedback,
            commands::cancel_feedback,
            commands::board_deltas,
            updates::update_info,
            updates::check_update,
            updates::discard_update,
            updates::download_update,
            updates::install_update,
            updates::restart_updated,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let desktop = window.state::<commands::Desktop>();
                if !desktop.permit_close.swap(false, Ordering::AcqRel) {
                    api.prevent_close();
                    let _ = window.emit_to("main", "desktop-close-requested", ());
                }
            }
        })
        .setup(move |app| {
            let (library, project) = match fixtures {
                Some(env) => (env.library, env.project),
                None => (app.path().app_data_dir()?.join("library"), None),
            };
            #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
            let update_result = (live_test == Some("updater-reopened"))
                .then(|| library.with_file_name("restarted"));
            app.manage(commands::Desktop::start(library, project, app.handle().clone())?);
            commands::schedule_pairing_cleanup(app.handle().clone());
            app.manage(bridge::RuntimeBridge::start(
                app.handle().clone(),
                socket_owner,
                socket,
            )?);
            let config = app.config();
            let dev_origin = if cfg!(feature = "custom-protocol") {
                None
            } else {
                config.build.dev_url.as_ref().map(|url| url.origin())
            };

            let mut window = WebviewWindowBuilder::from_config(app, &config.app.windows[0])?
                .disable_drag_drop_handler()
                .enable_clipboard_access()
                .on_navigation(move |url| {
                    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                        || dev_origin.as_ref() == Some(&url.origin())
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            if let Some(fixture) = fixture {
                window = window
                    .initialization_script(format!("window.__BOARD_FIXTURE__ = '{fixture}';"));
            }
            #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
            if let Some(mode) = live_test {
                let script = include_str!("../../../../bench/scripts/macos-live.js");
                let provider = match std::env::var("RAQSH_TEST_PROVIDER").as_deref() {
                    Ok("codex") => "codex",
                    Ok("claude") => "claude",
                    _ => "generic",
                };
                window = window
                    .initialization_script(format!(
                        "window.__RAQSH_LIVE_MODE__ = '{mode}'; window.__RAQSH_LIVE_PROVIDER__ = '{provider}';\n{script}"
                    ))
                    .on_document_title_changed(move |window, title| {
                        if let Some(report) = title.strip_prefix("raqsh-live:") {
                            println!("raqsh-live:{report}");
                            if report.starts_with("{\"event\":\"pass\"") {
                                if let Some(path) = &update_result {
                                    if let Err(error) = std::fs::write(path, "reopened existing board") {
                                        eprintln!("Could not report the completed update restart: {error}");
                                    }
                                }
                                let _ = window.close();
                            }
                        }
                    });
            }
            let _window = window.build()?;
            #[cfg(target_os = "linux")]
            _window.with_webview(|webview| {
                use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
                if let Some(settings) = webview.inner().settings() {
                    settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                }
            })?;
            Ok(())
        })
        .build(tauri::generate_context!())?
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<bridge::RuntimeBridge>().stop();
                app.state::<commands::Desktop>().shutdown();
            }
        });
    Ok(())
}
