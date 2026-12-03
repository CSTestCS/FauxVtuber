#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod gamepad;

use tauri::Emitter;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn main() {
    // System-wide hotkeys. These keep working while the overlay is click-through
    // (and therefore cannot receive normal keyboard/mouse input).
    let click_through = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::F9);
    let toggle_ui = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::F10);

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let name = if shortcut == &click_through {
                        "toggle-click-through"
                    } else if shortcut == &toggle_ui {
                        "toggle-ui"
                    } else {
                        return;
                    };
                    let _ = app.emit("hotkey", name);
                })
                .build(),
        )
        .setup(move |app| {
            // Registration can fail if another app already owns the combo;
            // that is not fatal for the overlay.
            let gs = app.global_shortcut();
            let _ = gs.register(click_through);
            let _ = gs.register(toggle_ui);
            gamepad::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![gamepad::native_gamepad_available])
        .run(tauri::generate_context!())
        .expect("error while running FauxVtuber");
}
