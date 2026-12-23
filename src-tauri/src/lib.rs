use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

mod android_updates;
mod desktop_updates;
pub mod transport;

#[cfg(target_os = "ios")]
static IOS_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn shielded_native_did_become_active() {
    use tauri::Emitter;
    let Some(app) = IOS_APP.get() else { return };
    let Some(transport) = app.try_state::<transport::PrivacyTransport>() else { return };
    if transport.status().is_ok_and(|status| !status.foreground) {
        if let Ok(status) = transport.resumed() {
            let _ = app.emit_to("main", "shielded-native-lifecycle", status);
        }
    }
}

pub(crate) fn ensure_local(window: &tauri::WebviewWindow) -> Result<(), String> {
    tauri_plugin_shielded_platform::ensure_local(window)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_shielded_platform::init())
        .invoke_handler(tauri::generate_handler![
            transport::native_status,
            transport::native_start,
            transport::native_wake,
            transport::native_diagnostics,
            transport::native_forget_diagnostics,
            transport::native_pause,
            transport::native_scope,
            transport::native_scope_close,
            transport::native_http,
            transport::native_stream,
            transport::native_stream_ack,
            transport::native_socket,
            transport::native_socket_send,
            transport::native_cancel,
            desktop_updates::native_desktop_update_info,
            desktop_updates::native_desktop_update_download,
            desktop_updates::native_desktop_update_cancel,
            desktop_updates::native_desktop_update_install,
            android_updates::native_android_update_info,
            android_updates::native_android_update_download,
            android_updates::native_android_update_cancel,
            android_updates::native_android_update_open
        ])
        .setup(|app| {
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(error) = app.deep_link().register_all() {
                    eprintln!("Could not register payment URI handlers: {error}");
                }
            }
            let data = app.path().app_data_dir()?;
            let transport = transport::PrivacyTransport::remembering(data.join("tor"), data.join("native-mode"))
                .map_err(std::io::Error::other)?;
            app.manage(transport.clone());
            app.manage(desktop_updates::DesktopUpdates::new(app.handle())?);
            #[cfg(target_os = "ios")]
            let _ = IOS_APP.set(app.handle().clone());
            app.manage(android_updates::AndroidUpdates::new(app.path().app_cache_dir()?.join("shielded-updates"))
                .map_err(std::io::Error::other)?);
            transport.prewarm().map_err(std::io::Error::other)?;
            let marker = "(() => { const l = location; const local = !l.port && !l.username && !l.password && ((l.protocol === 'tauri:' && l.hostname === 'localhost') || (['http:', 'https:'].includes(l.protocol) && l.hostname === 'tauri.localhost')); if (window !== window.top || !local) return; Object.defineProperty(window, '__SHIELDED_NATIVE__', {value: Object.freeze({version: 1, poolOrigin: 'https://shielded.mutinynet.arkade.sh'}), writable: false, configurable: false}); })();";
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Shielded")
                .inner_size(440.0, 850.0)
                .min_inner_size(360.0, 640.0)
                .initialization_script(marker)
                .on_navigation(|url| tauri_plugin_shielded_platform::is_local_url(url))
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let Some(transport) = window.app_handle().try_state::<transport::PrivacyTransport>() {
                if matches!(event, tauri::WindowEvent::Destroyed) { let _ = transport.pause(); }
                #[cfg(mobile)]
                {
                    use tauri::Emitter;
                    let status = match event {
                        tauri::WindowEvent::Suspended => Some(transport.suspend(true)),
                        tauri::WindowEvent::Resumed if transport.status().is_ok_and(|status| !status.foreground) => Some(transport.resumed()),
                        _ => None,
                    };
                    if let Some(Ok(status)) = status { let _ = window.emit("shielded-native-lifecycle", status); }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("Unable to start Shielded native host");
}
