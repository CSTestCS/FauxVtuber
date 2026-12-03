//! Background gamepad polling.
//!
//! On Windows this polls XInput directly from a worker thread. Unlike the
//! browser Gamepad API (and Windows.Gaming.Input), XInput reports controller
//! state regardless of which window has focus, so bindings keep working while
//! the user is playing a game in another window.
//!
//! Every button edge (press / release) is emitted to the frontend as a
//! `gamepad` event. Triggers and stick directions are turned into virtual
//! buttons (LT, RT, LS_Up, ...) so they can be bound like any other button.

use serde::Serialize;

#[derive(Clone, Serialize)]
pub struct PadEvent {
    pub pad: u32,
    pub button: &'static str,
    pub pressed: bool,
}

#[derive(Clone, Serialize)]
pub struct PadConnection {
    pub pad: u32,
    pub connected: bool,
}

/// Lets the frontend know whether background (native) polling is active so it
/// can skip the focus-only browser Gamepad API and avoid duplicate events.
#[tauri::command]
pub fn native_gamepad_available() -> bool {
    cfg!(windows)
}

#[cfg(windows)]
pub fn spawn(app: tauri::AppHandle) {
    use std::time::Duration;
    use tauri::Emitter;
    use windows_sys::Win32::UI::Input::XboxController::*;

    const DIGITAL: [(u16, &str); 14] = [
        (XINPUT_GAMEPAD_A as u16, "A"),
        (XINPUT_GAMEPAD_B as u16, "B"),
        (XINPUT_GAMEPAD_X as u16, "X"),
        (XINPUT_GAMEPAD_Y as u16, "Y"),
        (XINPUT_GAMEPAD_LEFT_SHOULDER as u16, "LB"),
        (XINPUT_GAMEPAD_RIGHT_SHOULDER as u16, "RB"),
        (XINPUT_GAMEPAD_BACK as u16, "Back"),
        (XINPUT_GAMEPAD_START as u16, "Start"),
        (XINPUT_GAMEPAD_LEFT_THUMB as u16, "LS"),
        (XINPUT_GAMEPAD_RIGHT_THUMB as u16, "RS"),
        (XINPUT_GAMEPAD_DPAD_UP as u16, "DPad_Up"),
        (XINPUT_GAMEPAD_DPAD_DOWN as u16, "DPad_Down"),
        (XINPUT_GAMEPAD_DPAD_LEFT as u16, "DPad_Left"),
        (XINPUT_GAMEPAD_DPAD_RIGHT as u16, "DPad_Right"),
    ];
    // Virtual buttons derived from analog inputs (bits 16..)
    const VIRTUAL: [&str; 10] = [
        "LT", "RT", "LS_Up", "LS_Down", "LS_Left", "LS_Right", "RS_Up", "RS_Down", "RS_Left",
        "RS_Right",
    ];

    fn virtual_bits(g: &XINPUT_GAMEPAD) -> u32 {
        const TRIG: u8 = 128;
        const STICK: i16 = 20000;
        let mut b = 0u32;
        let mut set = |i: u32, on: bool| {
            if on {
                b |= 1 << i
            }
        };
        set(0, g.bLeftTrigger > TRIG);
        set(1, g.bRightTrigger > TRIG);
        set(2, g.sThumbLY > STICK);
        set(3, g.sThumbLY < -STICK);
        set(4, g.sThumbLX < -STICK);
        set(5, g.sThumbLX > STICK);
        set(6, g.sThumbRY > STICK);
        set(7, g.sThumbRY < -STICK);
        set(8, g.sThumbRX < -STICK);
        set(9, g.sThumbRX > STICK);
        b
    }

    std::thread::spawn(move || {
        let mut prev: [Option<(u16, u32)>; 4] = [None; 4];
        // Polling a disconnected slot is relatively expensive, so only re-check
        // empty slots about once a second.
        let mut empty_backoff = [0u32; 4];
        loop {
            for pad in 0..4u32 {
                let i = pad as usize;
                if prev[i].is_none() && empty_backoff[i] > 0 {
                    empty_backoff[i] -= 1;
                    continue;
                }
                let mut state: XINPUT_STATE = unsafe { std::mem::zeroed() };
                let res = unsafe { XInputGetState(pad, &mut state) };
                if res != 0 {
                    if prev[i].take().is_some() {
                        let _ = app.emit("gamepad-connection", PadConnection { pad, connected: false });
                    }
                    empty_backoff[i] = 120;
                    continue;
                }
                let g = state.Gamepad;
                let cur = (g.wButtons, virtual_bits(&g));
                let (old_d, old_v) = match prev[i] {
                    Some(p) => p,
                    None => {
                        let _ = app.emit("gamepad-connection", PadConnection { pad, connected: true });
                        (0, 0)
                    }
                };
                if old_d != cur.0 {
                    for (mask, name) in DIGITAL {
                        if (old_d ^ cur.0) & mask != 0 {
                            let _ = app.emit(
                                "gamepad",
                                PadEvent { pad, button: name, pressed: cur.0 & mask != 0 },
                            );
                        }
                    }
                }
                if old_v != cur.1 {
                    for (bit, name) in VIRTUAL.iter().enumerate() {
                        let mask = 1u32 << bit;
                        if (old_v ^ cur.1) & mask != 0 {
                            let _ = app.emit(
                                "gamepad",
                                PadEvent { pad, button: name, pressed: cur.1 & mask != 0 },
                            );
                        }
                    }
                }
                prev[i] = Some(cur);
            }
            std::thread::sleep(Duration::from_millis(8));
        }
    });
}

#[cfg(not(windows))]
pub fn spawn(_app: tauri::AppHandle) {
    // Non-Windows builds (development only) fall back to the browser Gamepad
    // API in the frontend, which only works while the window is focused.
}
