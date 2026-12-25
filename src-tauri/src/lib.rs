use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use uuid::Uuid;

const DEFAULT_WIDTH: f64 = 310.0;
const DEFAULT_HEIGHT: f64 = 360.0;
const EDGE_SNAP_THRESHOLD: f64 = 12.0;
const COLLAPSED_VISIBLE_PX: f64 = 14.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteBlock {
    pub id: String,
    #[serde(rename = "type")]
    pub block_type: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub blocks: Vec<NoteBlock>,
    pub pinned: bool,
    pub status: String, // "active" | "hidden" | "archived"
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub docked_edge: Option<String>, // Some("left") | Some("right") | None
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DockStatePayload {
    note_id: String,
    docked_edge: Option<String>,
    collapsed: bool,
}

pub struct AppState {
    pub notes: Mutex<Vec<Note>>,
    pub storage_path: PathBuf,
    pub programmatic_move: Mutex<HashSet<String>>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn note_window_label(note_id: &str) -> String {
    format!("note-{}", note_id)
}

fn create_default_note(offset_index: usize) -> Note {
    let now = now_ms();
    let step = (offset_index % 6) as f64 * 28.0;
    Note {
        id: Uuid::new_v4().to_string(),
        blocks: vec![NoteBlock {
            id: Uuid::new_v4().to_string(),
            block_type: "text".to_string(),
            text: String::new(),
            checked: None,
        }],
        pinned: true,
        status: "active".to_string(),
        x: 120.0 + step,
        y: 120.0 + step,
        width: DEFAULT_WIDTH,
        height: DEFAULT_HEIGHT,
        docked_edge: None,
        created_at: now,
        updated_at: now,
    }
}

fn persist_notes(path: &PathBuf, notes: &[Note]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(notes) {
        let _ = fs::write(path, json);
    }
}

fn load_notes_from_disk(path: &PathBuf) -> Vec<Note> {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(notes) = serde_json::from_str::<Vec<Note>>(&raw) {
            if !notes.is_empty() {
                return notes;
            }
        }
    }
    let initial = vec![create_default_note(0)];
    persist_notes(path, &initial);
    initial
}

fn apply_glass_effect(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
        let _ = apply_vibrancy(window, NSVisualEffectMaterial::HudWindow, None, Some(16.0));
    }

    #[cfg(target_os = "windows")]
    {
        use window_vibrancy::apply_acrylic;
        let _ = apply_acrylic(window, Some((24, 24, 28, 150)));
    }
}

fn spawn_or_focus_note_window(app: &AppHandle, note: &Note) -> Result<(), String> {
    let label = note_window_label(&note.id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.set_always_on_top(note.pinned);
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let url = format!("index.html?window=note&id={}", note.id);
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title("MANO 便签")
        .decorations(false)
        .transparent(true)
        .always_on_top(note.pinned)
        .skip_taskbar(true)
        .resizable(true)
        .min_inner_size(240.0, 180.0)
        .inner_size(note.width.max(240.0), note.height.max(180.0))
        .position(note.x, note.y)
        .shadow(true)
        .build()
        .map_err(|e| e.to_string())?;

    apply_glass_effect(&win);

    let app_handle = app.clone();
    let note_id = note.id.clone();
    let win_clone = win.clone();

    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            // 关闭单张便签仅隐藏，不销毁内容、不退出应用
            api.prevent_close();
            let _ = win_clone.hide();
            let state = app_handle.state::<AppState>();
            {
                let mut notes = state.notes.lock().unwrap();
                if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
                    if n.status == "active" {
                        n.status = "hidden".to_string();
                        n.updated_at = now_ms();
                    }
                }
                persist_notes(&state.storage_path, &notes);
            }
            let _ = app_handle.emit("notes-updated", ());
        }
        WindowEvent::Moved(pos) => {
            let state = app_handle.state::<AppState>();
            {
                let mut guard = state.programmatic_move.lock().unwrap();
                if guard.remove(&note_id) {
                    return;
                }
            }

            let scale = win_clone.scale_factor().unwrap_or(1.0);
            let lx = pos.x as f64 / scale;
            let ly = pos.y as f64 / scale;

            let mut next_dock: Option<String> = None;
            if let Ok(Some(monitor)) = win_clone.current_monitor() {
                let m_pos = monitor.position();
                let m_size = monitor.size();
                let m_left = m_pos.x as f64 / scale;
                let m_right = (m_pos.x as f64 + m_size.width as f64) / scale;
                let w_width = win_clone
                    .outer_size()
                    .map(|s| s.width as f64 / scale)
                    .unwrap_or(DEFAULT_WIDTH);

                if lx <= m_left + EDGE_SNAP_THRESHOLD {
                    next_dock = Some("left".to_string());
                } else if lx + w_width >= m_right - EDGE_SNAP_THRESHOLD {
                    next_dock = Some("right".to_string());
                }
            }

            let mut dock_changed = false;
            {
                let mut notes = state.notes.lock().unwrap();
                if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
                    n.x = lx;
                    n.y = ly;
                    if n.docked_edge != next_dock {
                        n.docked_edge = next_dock.clone();
                        dock_changed = true;
                    }
                }
                persist_notes(&state.storage_path, &notes);
            }

            if dock_changed {
                let _ = app_handle.emit(
                    "dock-state-changed",
                    DockStatePayload {
                        note_id: note_id.clone(),
                        docked_edge: next_dock,
                        collapsed: false,
                    },
                );
            }
        }
        WindowEvent::Resized(size) => {
            let scale = win_clone.scale_factor().unwrap_or(1.0);
            let lw = size.width as f64 / scale;
            let lh = size.height as f64 / scale;
            if lw < 180.0 || lh < 140.0 {
                return;
            }
            let state = app_handle.state::<AppState>();
            let mut notes = state.notes.lock().unwrap();
            if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
                n.width = lw;
                n.height = lh;
            }
            persist_notes(&state.storage_path, &notes);
        }
        _ => {}
    });

    Ok(())
}

fn spawn_or_focus_archive_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("archive") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let win = WebviewWindowBuilder::new(
        app,
        "archive",
        WebviewUrl::App("index.html?window=archive".into()),
    )
    .title("MANO 便签列表")
    .decorations(false)
    .transparent(true)
    .always_on_top(false)
    .skip_taskbar(true)
    .resizable(true)
    .inner_size(380.0, 520.0)
    .min_inner_size(320.0, 380.0)
    .center()
    .shadow(true)
    .build()
    .map_err(|e| e.to_string())?;

    apply_glass_effect(&win);

    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = win_clone.hide();
        }
    });

    Ok(())
}

fn toggle_all_active_windows(app: &AppHandle) {
    let state = app.state::<AppState>();
    let notes_snapshot = state.notes.lock().unwrap().clone();

    let mut any_visible = false;
    for note in &notes_snapshot {
        let label = note_window_label(&note.id);
        if let Some(win) = app.get_webview_window(&label) {
            if win.is_visible().unwrap_or(false) {
                any_visible = true;
                break;
            }
        }
    }

    if any_visible {
        for note in &notes_snapshot {
            let label = note_window_label(&note.id);
            if let Some(win) = app.get_webview_window(&label) {
                let _ = win.hide();
            }
        }
    } else {
        let mut shown = 0usize;
        for note in &notes_snapshot {
            if note.status == "active" {
                let _ = spawn_or_focus_note_window(app, note);
                shown += 1;
            }
        }
        // 如果之前全部被手动隐藏了，重新把最近一条非归档便签弹出
        if shown == 0 {
            let mut notes = state.notes.lock().unwrap();
            if let Some(latest) = notes
                .iter_mut()
                .filter(|n| n.status != "archived")
                .max_by_key(|n| n.updated_at)
            {
                latest.status = "active".to_string();
                let restored = latest.clone();
                persist_notes(&state.storage_path, &notes);
                drop(notes);
                let _ = spawn_or_focus_note_window(app, &restored);
                let _ = app.emit("notes-updated", ());
            } else {
                let created = create_default_note(notes.len());
                notes.push(created.clone());
                persist_notes(&state.storage_path, &notes);
                drop(notes);
                let _ = spawn_or_focus_note_window(app, &created);
                let _ = app.emit("notes-updated", ());
            }
        }
    }
}

#[tauri::command]
fn get_all_notes(state: State<AppState>) -> Vec<Note> {
    state.notes.lock().unwrap().clone()
}

#[tauri::command]
fn get_note_by_id(state: State<AppState>, note_id: String) -> Option<Note> {
    state
        .notes
        .lock()
        .unwrap()
        .iter()
        .find(|n| n.id == note_id)
        .cloned()
}

#[tauri::command]
fn save_note_content(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
    blocks: Vec<NoteBlock>,
) -> Result<Note, String> {
    let updated = {
        let mut notes = state.notes.lock().unwrap();
        let note = notes
            .iter_mut()
            .find(|n| n.id == note_id)
            .ok_or_else(|| "未找到该便签".to_string())?;
        note.blocks = blocks;
        note.updated_at = now_ms();
        let cloned = note.clone();
        persist_notes(&state.storage_path, &notes);
        cloned
    };
    let _ = app.emit("notes-updated", ());
    Ok(updated)
}

#[tauri::command]
fn create_new_note(app: AppHandle, state: State<AppState>) -> Result<Note, String> {
    let created = {
        let mut notes = state.notes.lock().unwrap();
        let note = create_default_note(notes.len());
        notes.push(note.clone());
        persist_notes(&state.storage_path, &notes);
        note
    };
    spawn_or_focus_note_window(&app, &created)?;
    let _ = app.emit("notes-updated", ());
    Ok(created)
}

#[tauri::command]
fn set_note_pinned(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
    pinned: bool,
) -> Result<(), String> {
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            n.pinned = pinned;
            n.updated_at = now_ms();
        }
        persist_notes(&state.storage_path, &notes);
    }
    if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        let _ = win.set_always_on_top(pinned);
    }
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn hide_note_window(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            if n.status == "active" {
                n.status = "hidden".to_string();
                n.updated_at = now_ms();
            }
        }
        persist_notes(&state.storage_path, &notes);
    }
    if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        let _ = win.hide();
    }
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn open_note_window(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    let target = {
        let mut notes = state.notes.lock().unwrap();
        let n = notes
            .iter_mut()
            .find(|n| n.id == note_id)
            .ok_or_else(|| "未找到该便签".to_string())?;
        n.status = "active".to_string();
        n.updated_at = now_ms();
        let cloned = n.clone();
        persist_notes(&state.storage_path, &notes);
        cloned
    };
    spawn_or_focus_note_window(&app, &target)?;
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn archive_note(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            n.status = "archived".to_string();
            n.docked_edge = None;
            n.updated_at = now_ms();
        }
        persist_notes(&state.storage_path, &notes);
    }
    if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        let _ = win.hide();
    }
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn restore_note(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    open_note_window(app, state, note_id)
}

#[tauri::command]
fn delete_note(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    {
        let mut notes = state.notes.lock().unwrap();
        notes.retain(|n| n.id != note_id);
        persist_notes(&state.storage_path, &notes);
    }
    if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        let _ = win.destroy();
    }
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn open_archive_window(app: AppHandle) -> Result<(), String> {
    spawn_or_focus_archive_window(&app)
}

#[tauri::command]
fn hide_archive_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("archive") {
        let _ = win.hide();
    }
    Ok(())
}

#[tauri::command]
fn set_dock_peek(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
    expanded: bool,
) -> Result<(), String> {
    let note = state
        .notes
        .lock()
        .unwrap()
        .iter()
        .find(|n| n.id == note_id)
        .cloned()
        .ok_or_else(|| "未找到该便签".to_string())?;

    let edge = match note.docked_edge.as_deref() {
        Some(e) => e.to_string(),
        None => return Ok(()),
    };

    let win = match app.get_webview_window(&note_window_label(&note_id)) {
        Some(w) => w,
        None => return Ok(()),
    };

    if let Ok(Some(monitor)) = win.current_monitor() {
        let scale = win.scale_factor().unwrap_or(1.0);
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let m_left = m_pos.x as f64 / scale;
        let m_right = (m_pos.x as f64 + m_size.width as f64) / scale;
        let full_w = note.width.max(240.0);

        let target_x = match (edge.as_str(), expanded) {
            ("left", true) => m_left + 4.0,
            ("left", false) => m_left - full_w + COLLAPSED_VISIBLE_PX,
            ("right", true) => m_right - full_w - 4.0,
            ("right", false) => m_right - COLLAPSED_VISIBLE_PX,
            _ => note.x,
        };

        {
            let mut guard = state.programmatic_move.lock().unwrap();
            guard.insert(note_id.clone());
        }
        let _ = win.set_position(LogicalPosition::new(target_x, note.y));
        let _ = win.set_size(LogicalSize::new(full_w, note.height.max(180.0)));
    }

    Ok(())
}

#[tauri::command]
fn undock_note(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    let mut target_y = 120.0;
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            n.docked_edge = None;
            n.x = 140.0;
            target_y = n.y;
        }
        persist_notes(&state.storage_path, &notes);
    }

    if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        {
            let mut guard = state.programmatic_move.lock().unwrap();
            guard.insert(note_id.clone());
        }
        let _ = win.set_position(LogicalPosition::new(140.0, target_y));
    }

    let _ = app.emit(
        "dock-state-changed",
        DockStatePayload {
            note_id,
            docked_edge: None,
            collapsed: false,
        },
    );
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            let app_data = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let storage_path = app_data.join("notes.json");
            let initial_notes = load_notes_from_disk(&storage_path);

            app.manage(AppState {
                notes: Mutex::new(initial_notes.clone()),
                storage_path,
                programmatic_move: Mutex::new(HashSet::new()),
            });

            // 构建系统托盘 / macOS 菜单栏
            let new_item = MenuItem::with_id(app, "tray_new", "新建便签", true, None::<&str>)?;
            let toggle_item = MenuItem::with_id(
                app,
                "tray_toggle",
                "显示 / 隐藏全部便签",
                true,
                None::<&str>,
            )?;
            let archive_item = MenuItem::with_id(
                app,
                "tray_archive",
                "归档与历史列表",
                true,
                None::<&str>,
            )?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "退出 MANO", true, None::<&str>)?;

            let tray_menu =
                Menu::with_items(app, &[&new_item, &toggle_item, &archive_item, &sep, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .tooltip("MANO 悬浮便签")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_new" => {
                        let state = app.state::<AppState>();
                        let created = {
                            let mut notes = state.notes.lock().unwrap();
                            let note = create_default_note(notes.len());
                            notes.push(note.clone());
                            persist_notes(&state.storage_path, &notes);
                            note
                        };
                        let _ = spawn_or_focus_note_window(app, &created);
                        let _ = app.emit("notes-updated", ());
                    }
                    "tray_toggle" => {
                        toggle_all_active_windows(app);
                    }
                    "tray_archive" => {
                        let _ = spawn_or_focus_archive_window(app);
                    }
                    "tray_quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_all_active_windows(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            // 启动时打开所有处于 active 状态的便签；若没有，打开默认第一张
            let active_notes: Vec<Note> = initial_notes
                .iter()
                .filter(|n| n.status == "active")
                .cloned()
                .collect();

            if active_notes.is_empty() {
                if let Some(first) = initial_notes.first() {
                    let _ = spawn_or_focus_note_window(app.handle(), first);
                }
            } else {
                for note in &active_notes {
                    let _ = spawn_or_focus_note_window(app.handle(), note);
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_all_notes,
            get_note_by_id,
            save_note_content,
            create_new_note,
            set_note_pinned,
            hide_note_window,
            open_note_window,
            archive_note,
            restore_note,
            delete_note,
            open_archive_window,
            hide_archive_window,
            set_dock_peek,
            undock_note,
        ])
        .run(tauri::generate_context!())
        .expect("启动 MANO 时发生错误");
}
