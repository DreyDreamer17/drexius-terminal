//! DrexiusTerminal Rust core — wires state + IPC commands into the Tauri runtime.

mod ai_client;
mod child_env;
mod cloud_sync;
mod deploy;
mod docker;
mod error;
mod fs_guard;
mod local_pty;
mod netbird;
mod opencode;
mod pairing;
mod popout;
mod serial;
mod sftp;
mod snapshot;
mod ssh;
mod ssh_config;
mod sync;
mod tailscale;
mod tunnel;
mod vault;

use std::time::Duration;
use tauri::Manager;

/// Builds the native macOS application menu bar without `PredefinedMenuItem::close_window` (`Cmd+W`).
///
/// Tauri's default macOS menu binds `Cmd+W` to `[NSWindow performClose:]` inside both `File` and
/// `Window`, which destroys the entire OS window (and every open tab) before the WebView receives
/// the keystroke. Replacing those entries with workspace-aware `Duplicate / New Tab` (`Cmd+T`) and
/// `Close Tab / Pane` (`Cmd+W`) menu items routes `Cmd+W` and `Cmd+T` to the active tab/pane.
#[cfg(target_os = "macos")]
fn build_macos_menu(app_handle: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{
        AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID,
        WINDOW_SUBMENU_ID,
    };

    let pkg_info = app_handle.package_info();
    let config = app_handle.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let app_menu = Submenu::with_items(
        app_handle,
        pkg_info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app_handle, None, Some(about_metadata))?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::services(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::hide(app_handle, None)?,
            &PredefinedMenuItem::hide_others(app_handle, None)?,
            &PredefinedMenuItem::show_all(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::quit(app_handle, None)?,
        ],
    )?;

    let file_menu = Submenu::with_items(
        app_handle,
        "File",
        true,
        &[
            &MenuItem::with_id(
                app_handle,
                "menu-new-tab",
                "Duplicate / New Tab",
                true,
                Some("CmdOrCtrl+T"),
            )?,
            &MenuItem::with_id(
                app_handle,
                "menu-close-tab",
                "Close Tab / Pane",
                true,
                Some("CmdOrCtrl+W"),
            )?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app_handle,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app_handle, None)?,
            &PredefinedMenuItem::redo(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::cut(app_handle, None)?,
            &PredefinedMenuItem::copy(app_handle, None)?,
            &PredefinedMenuItem::paste(app_handle, None)?,
            &PredefinedMenuItem::select_all(app_handle, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app_handle,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app_handle, None)?],
    )?;

    let window_menu = Submenu::with_id_and_items(
        app_handle,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app_handle, None)?,
            &PredefinedMenuItem::maximize(app_handle, None)?,
        ],
    )?;

    let help_menu = Submenu::with_id_and_items(app_handle, HELP_SUBMENU_ID, "Help", true, &[])?;

    Menu::with_items(
        app_handle,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(build_macos_menu)
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            let action = match event.id().as_ref() {
                "menu-new-tab" => Some("new-tab"),
                "menu-close-tab" => Some("close-tab"),
                _ => None,
            };
            if let Some(action) = action {
                let target_label = app
                    .webview_windows()
                    .values()
                    .find(|w| w.is_focused().unwrap_or(false))
                    .map(|w| w.label().to_string())
                    .unwrap_or_else(|| "main".to_string());
                let _ = app.emit_to(&target_label, "drx:macos-menu-action", action);
            }
        });

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_biometric::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("no app data dir available");
            std::fs::create_dir_all(&data_dir)?;

            let vault = vault::Vault::new(data_dir.join("drexius.vault"));
            let snapshots = snapshot::SnapshotStore::default();

            app.manage(vault);
            app.manage(snapshots.clone());
            app.manage(ssh::SshManager::default());
            app.manage(sftp::SftpManager::default());
            app.manage(sync::SyncEngine::default());
            app.manage(local_pty::LocalPtyManager::default());
            app.manage(tunnel::TunnelManager::default());
            app.manage(serial::SerialManager::default());
            app.manage(pairing::PairingManager::default());

            // Background snapshot flusher: persists dirty session state every 10 s.
            let handle = app.handle().clone();
            std::thread::Builder::new()
                .name("snapshot-flusher".into())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(10));
                    let vault = handle.state::<vault::Vault>();
                    if let Err(e) = snapshots.flush(&vault) {
                        log::debug!("snapshot flush skipped: {e}");
                    }
                })?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // vault core
            vault::vault_status,
            vault::vault_unlock,
            vault::vault_verify_password,
            vault::vault_recover,
            vault::vault_reset,
            vault::vault_get_recovery_key,
            vault::vault_regenerate_recovery_key,
            vault::vault_save_emergency_kit,
            vault::vault_lock,
            vault::vault_list,
            vault::vault_save,
            vault::vault_delete,
            serial::serial_list_ports,
            vault::team_vault_export,
            vault::team_vault_import,
            // os keychain (biometric unlock)
            vault::os_keychain_unlock,
            vault::os_keychain_store,
            vault::os_keychain_delete,
            vault::os_keychain_status,
            vault::check_storage_permission,
            vault::request_storage_permission,
            // ai configs & multi-provider settings
            vault::ai_configs_list,
            vault::ai_config_save,
            vault::ai_keys_add,
            vault::ai_key_remove,
            vault::ai_keys_clear,
            vault::ai_proxies_add,
            vault::ai_proxy_remove,
            vault::ai_proxies_clear,
            vault::ai_active_provider_get,
            vault::ai_active_provider_set,
            ai_client::ai_stream_proxy,
            ai_client::ai_stream_cancel,
            ai_client::ai_fetch_proxy,
            // hosts
            vault::hosts_list,
            vault::host_save,
            vault::host_save_with_new_keychain,
            vault::host_delete,
            vault::host_trust_key,
            // keychain (reusable identities)
            vault::keychain_list,
            vault::keychain_save,
            vault::keychain_delete,
            vault::keychain_import_from_hosts,
            vault::keychain_detect_local_keys,
            vault::keychain_import_local_key,
            vault::keychain_generate_and_save,
            // connection logs
            vault::logs_list,
            vault::log_toggle_saved,
            vault::logs_clear,
            // command history
            vault::command_history_add,
            vault::command_history_list,
            vault::command_history_toggle_star,
            vault::command_history_delete,
            vault::command_history_clear,
            // clipboard history
            vault::clipboard_history_add,
            vault::clipboard_history_list,
            vault::clipboard_history_toggle_pin,
            vault::clipboard_history_delete,
            vault::clipboard_history_clear,
            // known hosts
            vault::known_hosts_list,
            vault::known_host_delete,
            // tunnels / port forwarding
            vault::tunnels_list,
            vault::tunnel_save,
            vault::tunnel_delete,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_status_all,
            tunnel::ai_tunnel_start,
            tunnel::ai_tunnel_stop,
            // snippets
            vault::snippets_list,
            vault::snippet_save,
            vault::snippet_record_use,
            vault::snippet_delete,
            // ssh
            ssh::ssh_connect,
            ssh::ssh_attach,
            ssh::ssh_write,
            ssh::ssh_resize,
            ssh::ssh_disconnect,
            ssh::ssh_sessions,
            // local pty
            local_pty::local_pty_spawn,
            local_pty::local_pty_attach,
            local_pty::local_pty_write,
            local_pty::local_pty_resize,
            local_pty::local_pty_close,
            local_pty::local_pty_cwd,
            local_pty::read_file_base64,
            // native serial port
            serial::serial_open,
            serial::serial_write,
            serial::serial_close,
            // sftp
            sftp::sftp_connect,
            sftp::sftp_list,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::sftp_transfer_remote,
            sftp::sftp_mkdir,
            sftp::sftp_remove,
            sftp::sftp_rename,
            sftp::sftp_cancel,
            sftp::sftp_read_text,
            sftp::sftp_write_text,
            sftp::sftp_close,
            sftp::local_fs_home,
            sftp::local_fs_list,
            sftp::local_fs_copy,
            sftp::local_fs_mkdir,
            sftp::local_fs_remove,
            sftp::local_fs_rename,
            sftp::local_fs_read_text,
            sftp::local_fs_write_text,
            // ssh config importer
            ssh_config::ssh_config_detect,
            ssh_config::ssh_config_preview,
            ssh_config::ssh_config_import,
            // snapshots
            snapshot::snapshot_get,
            snapshot::snapshot_list,
            // sync
            sync::sync_status,
            sync::sync_configure,
            sync::sync_now,
            sync::team_vault_configure_relay,
            sync::team_vault_sync_now,
            // direct device pairing
            pairing::pairing_start_host,
            pairing::pairing_stop_host,
            pairing::pairing_join_client,
            pairing::pairing_list_devices,
            pairing::pairing_remove_device,
            pairing::pairing_revoke_device,
            pairing::pairing_allow_device,
            pairing::pairing_get_local_info,
            pairing::pairing_discover_lan,
            // local filesystem operations for agent
            // opencode integration
            opencode::opencode_detect,
            opencode::opencode_detect_session,
            opencode::opencode_stream,
            opencode::opencode_stream_cancel,
            // tailscale integration
            tailscale::tailscale_detect_cli,
            tailscale::tailscale_fetch_api,
            tailscale::tailscale_import,
            tailscale::tailscale_get_credentials,
            tailscale::tailscale_save_credentials,
            // netbird mesh integration
            netbird::netbird_detect_cli,
            netbird::netbird_fetch_api,
            netbird::netbird_import_devices,
            netbird::netbird_get_credentials,
            netbird::netbird_save_credentials,
            // cloud provider fleet sync
            cloud_sync::cloud_fetch_instances,
            cloud_sync::cloud_import_instances,
            cloud_sync::cloud_get_credentials,
            cloud_sync::cloud_save_credentials,
            // docker container management
            docker::docker_list_containers,
            docker::docker_container_action,
            docker::docker_container_logs,
            // zero-downtime application deployment manager
            deploy::deploy_profiles_list,
            deploy::deploy_profile_save,
            deploy::deploy_profile_delete,
            deploy::deploy_list_releases,
            deploy::deploy_run_release,
            deploy::deploy_rollback,
            deploy::deploy_delete_release,
            // pop-out terminal pane windows
            popout::popout_open_window,
            popout::popout_close_window,
            popout::popout_get_bounds,
            popout::popout_list_windows,
            // external URL opener (AppImage-sanitized on Linux)
            child_env::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running DrexiusTerminal");
}
