#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod gamepad;

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Registered system-wide hotkeys: shortcut id -> action name sent to the UI.
#[derive(Default)]
struct Hotkeys(Mutex<HashMap<u32, String>>);

/// (Re)registers the global hotkeys. `bindings` maps an action name to a
/// shortcut string such as "Ctrl+Shift+F9"; empty strings are skipped.
/// These keep working while the overlay is click-through or unfocused.
#[tauri::command]
fn set_hotkeys(
    app: AppHandle,
    state: State<Hotkeys>,
    bindings: HashMap<String, String>,
) -> Result<(), String> {
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(|e| e.to_string())?;
    let mut map = state.0.lock().unwrap();
    map.clear();
    let mut errors = Vec::new();
    for (action, keys) in bindings {
        let keys = keys.trim();
        if keys.is_empty() {
            continue;
        }
        match keys.parse::<Shortcut>() {
            Ok(sc) => match gs.register(sc) {
                Ok(()) => {
                    map.insert(sc.id(), action);
                }
                Err(e) => errors.push(format!("{keys}: {e}")),
            },
            Err(e) => errors.push(format!("{keys}: {e}")),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn main() {
    tauri::Builder::default()
        .manage(Hotkeys::default())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let action = app.state::<Hotkeys>().0.lock().unwrap().get(&shortcut.id()).cloned();
                    if let Some(action) = action {
                        let _ = app.emit("hotkey", action);
                    }
                })
                .build(),
        )
        .setup(|app| {
            gamepad::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![gamepad::native_gamepad_available, set_hotkeys])
        .run(tauri::generate_context!())
        .expect("error while running FauxVtuber");
}
