use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use uuid::Uuid;

const DEFAULT_WIDTH: f64 = 310.0;
const DEFAULT_HEIGHT: f64 = 360.0;
const MIN_WIDTH: f64 = 240.0;
const MIN_HEIGHT: f64 = 180.0;
const EDGE_SNAP_THRESHOLD: f64 = 14.0;
const UNDOCK_INWARD_MARGIN: f64 = 32.0;
const TOP_SAFE_MARGIN: f64 = 28.0;
const BOTTOM_SAFE_MARGIN: f64 = 12.0;
const COLLAPSED_VISIBLE_PX: f64 = 14.0;
const PROGRAMMATIC_MOVE_GUARD_MS: u64 = 450;
const DOCK_POLL_INTERVAL_MS: u64 = 80;
const COLLAPSE_OUTSIDE_TICKS: u8 = 4;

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

#[derive(Debug, Clone, Copy)]
struct MonitorBounds {
    left: f64,
    right: f64,
    top: f64,
    bottom: f64,
    scale: f64,
}

pub struct AppState {
    pub notes: Mutex<Vec<Note>>,
    pub storage_path: PathBuf,
    pub programmatic_move_until: Mutex<HashMap<String, Instant>>,
    pub dock_collapsed: Mutex<HashMap<String, bool>>,
    pub dock_hold_until: Mutex<HashMap<String, Instant>>,
    pub editing_notes: Mutex<HashSet<String>>,
    pub outside_ticks: Mutex<HashMap<String, u8>>,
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

fn create_note_with_geometry(x: f64, y: f64, width: f64, height: f64) -> Note {
    let now = now_ms();
    Note {
        id: Uuid::new_v4().to_string(),
        blocks: vec![
            NoteBlock {
                id: Uuid::new_v4().to_string(),
                block_type: "text".to_string(),
                text: String::new(),
                checked: None,
            },
            NoteBlock {
                id: Uuid::new_v4().to_string(),
                block_type: "text".to_string(),
                text: String::new(),
                checked: None,
            },
        ],
        pinned: true,
        status: "active".to_string(),
        x,
        y,
        width: width.max(MIN_WIDTH),
        height: height.max(MIN_HEIGHT),
        docked_edge: None,
        created_at: now,
        updated_at: now,
    }
}

fn create_default_note(offset_index: usize) -> Note {
    let step = (offset_index % 6) as f64 * 28.0;
    create_note_with_geometry(120.0 + step, 120.0 + step, DEFAULT_WIDTH, DEFAULT_HEIGHT)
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
        if let Ok(mut notes) = serde_json::from_str::<Vec<Note>>(&raw) {
            if !notes.is_empty() {
                // 启动时兜底：贴边态必须与置顶态保持一致，归档态不允许残留贴边
                for n in &mut notes {
                    if n.status == "archived" {
                        n.docked_edge = None;
                    } else if n.docked_edge.is_some() && !n.pinned {
                        n.pinned = true;
                    }
                    n.width = n.width.max(MIN_WIDTH);
                    n.height = n.height.max(MIN_HEIGHT);
                }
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

/// 控制 macOS 调度中心（三指上划 Mission Control）是否展示该窗口：
/// - 桌面展示中的便签（包括置顶便签）：设为 Managed | ParticipatesInCycle，确保三指上划可见
/// - 已缩进屏幕边缘的贴边便签：设为 Transient | IgnoresCycle，避免缩边条在调度中心干扰
#[cfg(target_os = "macos")]
fn apply_macos_mission_control_behavior(window: &WebviewWindow, show_in_mission_control: bool) {
    let win_clone = window.clone();
    let _ = window.run_on_main_thread(move || {
        use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
        if let Ok(ns_ptr) = win_clone.ns_window() {
            if !ns_ptr.is_null() {
                unsafe {
                    let ns_window = &*(ns_ptr as *const NSWindow);
                    let mut behavior = ns_window.collectionBehavior();
                    behavior.remove(
                        NSWindowCollectionBehavior::Managed
                            | NSWindowCollectionBehavior::Transient
                            | NSWindowCollectionBehavior::Stationary
                            | NSWindowCollectionBehavior::ParticipatesInCycle
                            | NSWindowCollectionBehavior::IgnoresCycle,
                    );
                    if show_in_mission_control {
                        behavior.insert(
                            NSWindowCollectionBehavior::Managed
                                | NSWindowCollectionBehavior::ParticipatesInCycle,
                        );
                    } else {
                        behavior.insert(
                            NSWindowCollectionBehavior::Transient
                                | NSWindowCollectionBehavior::IgnoresCycle,
                        );
                    }
                    ns_window.setCollectionBehavior(behavior);
                }
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn apply_macos_mission_control_behavior(_window: &WebviewWindow, _show_in_mission_control: bool) {}

fn get_monitor_logical_bounds(app: &AppHandle, win: Option<&WebviewWindow>) -> Option<MonitorBounds> {
    let monitor = win
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let scale = win
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or_else(|| monitor.scale_factor());
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    let m_pos = monitor.position();
    let m_size = monitor.size();
    Some(MonitorBounds {
        left: m_pos.x as f64 / safe_scale,
        right: (m_pos.x as f64 + m_size.width as f64) / safe_scale,
        top: m_pos.y as f64 / safe_scale,
        bottom: (m_pos.y as f64 + m_size.height as f64) / safe_scale,
        scale: safe_scale,
    })
}

/// 将便签坐标钳制到当前显示器安全可见区域内；
/// 当 `avoid_dock_edges` 为 true 时，左右至少留出 UNDOCK_INWARD_MARGIN，避免误触贴边或卡在屏幕外。
fn clamp_to_monitor_safe_pos(
    bounds: MonitorBounds,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    avoid_dock_edges: bool,
) -> (f64, f64) {
    let w = width.max(MIN_WIDTH);
    let h = height.max(MIN_HEIGHT);
    let margin_x = if avoid_dock_edges {
        UNDOCK_INWARD_MARGIN
    } else {
        4.0
    };
    let min_x = bounds.left + margin_x;
    let max_x = (bounds.right - w - margin_x).max(min_x);
    let min_y = bounds.top + TOP_SAFE_MARGIN;
    let max_y = (bounds.bottom - h - BOTTOM_SAFE_MARGIN).max(min_y);
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

/// 计算贴边便签解除贴边时的就地安全位置：紧贴原本所在的那一侧边缘内侧，绝不乱跳到屏幕另一端。
fn compute_in_place_undock_pos(
    app: &AppHandle,
    win: Option<&WebviewWindow>,
    note: &Note,
    previous_edge: Option<&str>,
) -> (f64, f64) {
    let full_w = note.width.max(MIN_WIDTH);
    let full_h = note.height.max(MIN_HEIGHT);
    if let Some(bounds) = get_monitor_logical_bounds(app, win) {
        let desired_x = match previous_edge {
            Some("left") => bounds.left + UNDOCK_INWARD_MARGIN,
            Some("right") => bounds.right - full_w - UNDOCK_INWARD_MARGIN,
            _ => note.x,
        };
        clamp_to_monitor_safe_pos(bounds, desired_x, note.y, full_w, full_h, true)
    } else {
        (note.x.max(UNDOCK_INWARD_MARGIN), note.y.max(TOP_SAFE_MARGIN))
    }
}

fn mark_programmatic_move(state: &AppState, note_id: &str) {
    state.programmatic_move_until.lock().unwrap().insert(
        note_id.to_string(),
        Instant::now() + Duration::from_millis(PROGRAMMATIC_MOVE_GUARD_MS),
    );
}

fn hold_dock_expanded(state: &AppState, note_id: &str, ms: u64) {
    state.dock_hold_until.lock().unwrap().insert(
        note_id.to_string(),
        Instant::now() + Duration::from_millis(ms),
    );
    state
        .outside_ticks
        .lock()
        .unwrap()
        .insert(note_id.to_string(), 0);
}

fn clear_dock_runtime_state(state: &AppState, note_id: &str) {
    state.dock_collapsed.lock().unwrap().remove(note_id);
    state.dock_hold_until.lock().unwrap().remove(note_id);
    state.editing_notes.lock().unwrap().remove(note_id);
    state.outside_ticks.lock().unwrap().remove(note_id);
}

fn emit_dock_state(app: &AppHandle, note_id: &str, docked_edge: Option<String>, collapsed: bool) {
    let _ = app.emit(
        "dock-state-changed",
        DockStatePayload {
            note_id: note_id.to_string(),
            docked_edge,
            collapsed,
        },
    );
}

fn apply_dock_position(app: &AppHandle, note: &Note, expanded: bool, hold_ms: Option<u64>) {
    let edge = match note.docked_edge.as_deref() {
        Some(e) => e.to_string(),
        None => return,
    };

    let win = match app.get_webview_window(&note_window_label(&note.id)) {
        Some(w) => w,
        None => return,
    };

    if let Some(bounds) = get_monitor_logical_bounds(app, Some(&win)) {
        let full_w = note.width.max(MIN_WIDTH);
        let full_h = note.height.max(MIN_HEIGHT);
        let (_, safe_y) = clamp_to_monitor_safe_pos(bounds, note.x, note.y, full_w, full_h, false);

        let target_x = match (edge.as_str(), expanded) {
            ("left", true) => bounds.left + 4.0,
            ("left", false) => bounds.left - full_w + COLLAPSED_VISIBLE_PX,
            ("right", true) => bounds.right - full_w - 4.0,
            ("right", false) => bounds.right - COLLAPSED_VISIBLE_PX,
            _ => note.x,
        };

        let state = app.state::<AppState>();
        mark_programmatic_move(&state, &note.id);
        state
            .dock_collapsed
            .lock()
            .unwrap()
            .insert(note.id.clone(), !expanded);
        state.outside_ticks.lock().unwrap().insert(note.id.clone(), 0);
        if expanded {
            if let Some(ms) = hold_ms {
                hold_dock_expanded(&state, &note.id, ms);
            }
        } else {
            state.dock_hold_until.lock().unwrap().remove(&note.id);
        }

        // 贴边态始终与置顶保持一致；展开时在调度中心可见，缩边时保持低调不干扰
        let _ = win.set_always_on_top(note.pinned);
        apply_macos_mission_control_behavior(&win, expanded);
        let _ = win.set_size(LogicalSize::new(full_w, full_h));
        let _ = win.set_position(LogicalPosition::new(target_x, safe_y));

        emit_dock_state(app, &note.id, Some(edge), !expanded);
    }
}

/// 统一执行解除贴边逻辑：就地微调到边缘内侧安全位置，不改变未指定属性，彻底清理贴边运行时状态。
fn perform_undock_in_place(app: &AppHandle, note_id: &str) {
    let state = app.state::<AppState>();
    let win = app.get_webview_window(&note_window_label(note_id));

    let updated = {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            let prev_edge = n.docked_edge.clone();
            let (safe_x, safe_y) =
                compute_in_place_undock_pos(app, win.as_ref(), n, prev_edge.as_deref());
            n.docked_edge = None;
            n.x = safe_x;
            n.y = safe_y;
            n.updated_at = now_ms();
            let cloned = n.clone();
            persist_notes(&state.storage_path, &notes);
            Some(cloned)
        } else {
            None
        }
    };

    clear_dock_runtime_state(&state, note_id);
    state
        .dock_collapsed
        .lock()
        .unwrap()
        .insert(note_id.to_string(), false);

    if let (Some(w), Some(n)) = (win, updated) {
        mark_programmatic_move(&state, note_id);
        let _ = w.set_always_on_top(n.pinned);
        apply_macos_mission_control_behavior(&w, true);
        let _ = w.set_size(LogicalSize::new(
            n.width.max(MIN_WIDTH),
            n.height.max(MIN_HEIGHT),
        ));
        let _ = w.set_position(LogicalPosition::new(n.x, n.y));
    }

    emit_dock_state(app, note_id, None, false);
}

fn start_dock_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(DOCK_POLL_INTERVAL_MS));

        let docked_notes: Vec<Note> = {
            let state = app.state::<AppState>();
            let notes = state.notes.lock().unwrap();
            notes
                .iter()
                .filter(|n| n.status == "active" && n.docked_edge.is_some())
                .cloned()
                .collect()
        };

        if docked_notes.is_empty() {
            continue;
        }

        let cursor_phys = match app.cursor_position() {
            Ok(pos) => pos,
            Err(_) => continue,
        };

        for note in docked_notes {
            let win = match app.get_webview_window(&note_window_label(&note.id)) {
                Some(w) => w,
                None => continue,
            };

            if !win.is_visible().unwrap_or(false) {
                continue;
            }

            let bounds = match get_monitor_logical_bounds(&app, Some(&win)) {
                Some(b) => b,
                None => continue,
            };

            let cx = cursor_phys.x / bounds.scale;
            let cy = cursor_phys.y / bounds.scale;

            let (wx, wy, ww, wh) = match (win.outer_position(), win.outer_size()) {
                (Ok(p), Ok(s)) => (
                    p.x as f64 / bounds.scale,
                    p.y as f64 / bounds.scale,
                    s.width as f64 / bounds.scale,
                    s.height as f64 / bounds.scale,
                ),
                _ => (note.x, note.y, note.width, note.height),
            };

            let state = app.state::<AppState>();
            let is_collapsed = state
                .dock_collapsed
                .lock()
                .unwrap()
                .get(&note.id)
                .copied()
                .unwrap_or(false);

            if is_collapsed {
                // 切桌面或退出全屏后，系统级全局光标检测不依赖 WebView mouseenter，保证 100% 呼出
                let edge = note.docked_edge.as_deref().unwrap_or("");
                let in_vertical_band =
                    cy >= wy - 16.0 && cy <= wy + wh.max(MIN_HEIGHT) + 16.0;
                let in_edge_strip = match edge {
                    "left" => cx >= bounds.left - 4.0 && cx <= bounds.left + 20.0 && in_vertical_band,
                    "right" => {
                        cx >= bounds.right - 20.0 && cx <= bounds.right + 4.0 && in_vertical_band
                    }
                    _ => false,
                };
                let in_window_rect =
                    cx >= wx - 4.0 && cx <= wx + ww + 4.0 && cy >= wy - 4.0 && cy <= wy + wh + 4.0;

                if in_edge_strip || in_window_rect {
                    apply_dock_position(&app, &note, true, None);
                }
            } else {
                // 正在编辑、菜单打开、程序刚展开缓冲期内，绝不误缩回
                let is_editing = state.editing_notes.lock().unwrap().contains(&note.id);
                let in_hold = state
                    .dock_hold_until
                    .lock()
                    .unwrap()
                    .get(&note.id)
                    .map(|&until| Instant::now() < until)
                    .unwrap_or(false);
                if is_editing || in_hold {
                    state.outside_ticks.lock().unwrap().insert(note.id.clone(), 0);
                    continue;
                }

                let in_expanded_rect = cx >= wx - 18.0
                    && cx <= wx + ww + 18.0
                    && cy >= wy - 18.0
                    && cy <= wy + wh + 18.0;

                if in_expanded_rect {
                    state.outside_ticks.lock().unwrap().insert(note.id.clone(), 0);
                } else {
                    let count = {
                        let mut ticks = state.outside_ticks.lock().unwrap();
                        let entry = ticks.entry(note.id.clone()).or_insert(0);
                        *entry = entry.saturating_add(1);
                        *entry
                    };
                    if count >= COLLAPSE_OUTSIDE_TICKS {
                        apply_dock_position(&app, &note, false, None);
                    }
                }
            }
        }
    });
}

fn spawn_or_focus_note_window(app: &AppHandle, note: &Note) -> Result<(), String> {
    let label = note_window_label(&note.id);
    let state = app.state::<AppState>();

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.set_always_on_top(note.pinned);
        apply_macos_mission_control_behavior(&existing, true);
        if note.docked_edge.is_some() {
            let _ = existing.show();
            let _ = existing.set_focus();
            apply_dock_position(app, note, true, Some(1800));
        } else {
            // 非贴边便签打开/恢复时，强制钳制在安全可见区域内并清理任何残留贴边态
            let full_w = note.width.max(MIN_WIDTH);
            let full_h = note.height.max(MIN_HEIGHT);
            let (safe_x, safe_y) =
                if let Some(bounds) = get_monitor_logical_bounds(app, Some(&existing)) {
                    clamp_to_monitor_safe_pos(bounds, note.x, note.y, full_w, full_h, true)
                } else {
                    (note.x.max(UNDOCK_INWARD_MARGIN), note.y.max(TOP_SAFE_MARGIN))
                };

            mark_programmatic_move(&state, &note.id);
            clear_dock_runtime_state(&state, &note.id);
            state
                .dock_collapsed
                .lock()
                .unwrap()
                .insert(note.id.clone(), false);

            let _ = existing.set_size(LogicalSize::new(full_w, full_h));
            let _ = existing.set_position(LogicalPosition::new(safe_x, safe_y));
            let _ = existing.show();
            let _ = existing.set_focus();
            emit_dock_state(app, &note.id, None, false);
        }
        return Ok(());
    }

    let full_w = note.width.max(MIN_WIDTH);
    let full_h = note.height.max(MIN_HEIGHT);
    let (init_x, init_y) = if let Some(bounds) = get_monitor_logical_bounds(app, None) {
        clamp_to_monitor_safe_pos(
            bounds,
            note.x,
            note.y,
            full_w,
            full_h,
            note.docked_edge.is_none(),
        )
    } else {
        (note.x.max(UNDOCK_INWARD_MARGIN), note.y.max(TOP_SAFE_MARGIN))
    };

    let url = format!("index.html?window=note&id={}", note.id);
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title("MANO 便签")
        .decorations(false)
        .transparent(true)
        .always_on_top(note.pinned)
        .skip_taskbar(true)
        .resizable(true)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .inner_size(full_w, full_h)
        .position(init_x, init_y)
        .shadow(true)
        .build()
        .map_err(|e| e.to_string())?;

    apply_glass_effect(&win);
    apply_macos_mission_control_behavior(&win, true);

    if note.docked_edge.is_some() {
        apply_dock_position(app, note, true, Some(1500));
    } else {
        state
            .dock_collapsed
            .lock()
            .unwrap()
            .insert(note.id.clone(), false);
    }

    let app_handle = app.clone();
    let note_id = note.id.clone();
    let win_clone = win.clone();

    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = win_clone.hide();
            let state = app_handle.state::<AppState>();
            state.editing_notes.lock().unwrap().remove(&note_id);
            state.outside_ticks.lock().unwrap().insert(note_id.clone(), 0);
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
        WindowEvent::Focused(false) => {
            let state = app_handle.state::<AppState>();
            state.editing_notes.lock().unwrap().remove(&note_id);
        }
        WindowEvent::Moved(pos) => {
            if !win_clone.is_visible().unwrap_or(false) {
                return;
            }
            let state = app_handle.state::<AppState>();
            // 程序主动滑动期间忽略所有系统回调事件
            {
                let mut guard = state.programmatic_move_until.lock().unwrap();
                if let Some(&until) = guard.get(&note_id) {
                    if Instant::now() < until {
                        return;
                    } else {
                        guard.remove(&note_id);
                    }
                }
            }
            // 已处于贴边收起态时，忽略切桌面/全屏退出导致的系统位置微调，防止误清 docked_edge
            if state
                .dock_collapsed
                .lock()
                .unwrap()
                .get(&note_id)
                .copied()
                .unwrap_or(false)
            {
                return;
            }

            let scale = win_clone.scale_factor().unwrap_or(1.0);
            let lx = pos.x as f64 / scale;
            let ly = pos.y as f64 / scale;

            let mut next_dock: Option<String> = None;
            if let Some(bounds) = get_monitor_logical_bounds(&app_handle, Some(&win_clone)) {
                let w_width = win_clone
                    .outer_size()
                    .map(|s| s.width as f64 / scale)
                    .unwrap_or(DEFAULT_WIDTH);

                if lx <= bounds.left + EDGE_SNAP_THRESHOLD {
                    next_dock = Some("left".to_string());
                } else if lx + w_width >= bounds.right - EDGE_SNAP_THRESHOLD {
                    next_dock = Some("right".to_string());
                }
            }

            let mut dock_changed = false;
            let mut auto_pinned = false;
            {
                let mut notes = state.notes.lock().unwrap();
                if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
                    n.x = lx;
                    n.y = ly;
                    if n.docked_edge != next_dock {
                        n.docked_edge = next_dock.clone();
                        dock_changed = true;
                        // 拖到屏幕边缘进入贴边隐藏时，自动开启置顶，保证随时能在任意应用上层呼出
                        if next_dock.is_some() && !n.pinned {
                            n.pinned = true;
                            auto_pinned = true;
                        }
                    }
                }
                persist_notes(&state.storage_path, &notes);
            }

            if auto_pinned {
                let _ = win_clone.set_always_on_top(true);
                apply_macos_mission_control_behavior(&win_clone, true);
                let _ = app_handle.emit("notes-updated", ());
            }

            if next_dock.is_some() {
                // 拖动贴边便签时短暂保持展开，避免拖拽途中误缩回
                hold_dock_expanded(&state, &note_id, 500);
            }

            if dock_changed {
                state
                    .dock_collapsed
                    .lock()
                    .unwrap()
                    .insert(note_id.clone(), false);
                state
                    .outside_ticks
                    .lock()
                    .unwrap()
                    .insert(note_id.clone(), 0);
                emit_dock_state(&app_handle, &note_id, next_dock, false);
            }
        }
        WindowEvent::Resized(size) => {
            if !win_clone.is_visible().unwrap_or(false) {
                return;
            }
            let scale = win_clone.scale_factor().unwrap_or(1.0);
            let lw = size.width as f64 / scale;
            let lh = size.height as f64 / scale;
            if lw < 180.0 || lh < 140.0 {
                return;
            }
            let state = app_handle.state::<AppState>();
            // 调整大小期间防止贴边便签中途缩回
            hold_dock_expanded(&state, &note_id, 600);
            {
                let mut notes = state.notes.lock().unwrap();
                if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
                    n.width = lw.max(MIN_WIDTH);
                    n.height = lh.max(MIN_HEIGHT);
                }
                persist_notes(&state.storage_path, &notes);
            }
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
    apply_macos_mission_control_behavior(&win, true);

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
            state.editing_notes.lock().unwrap().remove(&note.id);
            state.outside_ticks.lock().unwrap().insert(note.id.clone(), 0);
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
fn create_new_note(
    app: AppHandle,
    state: State<AppState>,
    source_note_id: Option<String>,
) -> Result<Note, String> {
    let created = {
        let mut notes = state.notes.lock().unwrap();
        let note = if let Some(src_id) = source_note_id.as_deref() {
            if let Some(src) = notes.iter().find(|n| n.id == src_id).cloned() {
                let src_win = app.get_webview_window(&note_window_label(src_id));
                // 优先读取来源便签当前实时窗口尺寸，确保与被点击的便签大小完全一致
                let (w, h) = src_win
                    .as_ref()
                    .and_then(|w| {
                        let scale = w.scale_factor().ok()?;
                        let safe_scale = if scale > 0.0 { scale } else { 1.0 };
                        let s = w.inner_size().ok()?;
                        Some((
                            (s.width as f64 / safe_scale).max(MIN_WIDTH),
                            (s.height as f64 / safe_scale).max(MIN_HEIGHT),
                        ))
                    })
                    .unwrap_or((src.width.max(MIN_WIDTH), src.height.max(MIN_HEIGHT)));

                let (base_x, base_y) = src_win
                    .as_ref()
                    .and_then(|w| {
                        let scale = w.scale_factor().ok()?;
                        let safe_scale = if scale > 0.0 { scale } else { 1.0 };
                        let p = w.outer_position().ok()?;
                        Some((p.x as f64 / safe_scale, p.y as f64 / safe_scale))
                    })
                    .unwrap_or((src.x, src.y));

                let desired_x = if src.docked_edge.as_deref() == Some("right") {
                    base_x - 28.0
                } else {
                    base_x + 28.0
                };
                let desired_y = base_y + 28.0;

                let (safe_x, safe_y) =
                    if let Some(bounds) = get_monitor_logical_bounds(&app, src_win.as_ref()) {
                        clamp_to_monitor_safe_pos(bounds, desired_x, desired_y, w, h, true)
                    } else {
                        (desired_x.max(UNDOCK_INWARD_MARGIN), desired_y.max(TOP_SAFE_MARGIN))
                    };

                create_note_with_geometry(safe_x, safe_y, w, h)
            } else {
                create_default_note(notes.len())
            }
        } else {
            let mut n = create_default_note(notes.len());
            if let Some(bounds) = get_monitor_logical_bounds(&app, None) {
                let (safe_x, safe_y) =
                    clamp_to_monitor_safe_pos(bounds, n.x, n.y, n.width, n.height, true);
                n.x = safe_x;
                n.y = safe_y;
            }
            n
        };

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
    let mut should_undock = false;
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            n.pinned = pinned;
            if !pinned && n.docked_edge.is_some() {
                should_undock = true;
            }
            n.updated_at = now_ms();
        }
        persist_notes(&state.storage_path, &notes);
    }

    if should_undock {
        // 取消置顶时，若便签处于贴边态，就地解除贴边，避免变成被其他窗口盖住的“死贴边”
        perform_undock_in_place(&app, &note_id);
    } else if let Some(win) = app.get_webview_window(&note_window_label(&note_id)) {
        let _ = win.set_always_on_top(pinned);
        apply_macos_mission_control_behavior(&win, true);
    }

    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn set_note_editing(state: State<AppState>, note_id: String, editing: bool) {
    let mut set = state.editing_notes.lock().unwrap();
    if editing {
        set.insert(note_id.clone());
        state.outside_ticks.lock().unwrap().insert(note_id, 0);
    } else {
        set.remove(&note_id);
    }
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
    state.editing_notes.lock().unwrap().remove(&note_id);
    state.outside_ticks.lock().unwrap().insert(note_id.clone(), 0);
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
    let win = app.get_webview_window(&note_window_label(&note_id));
    let target = {
        let mut notes = state.notes.lock().unwrap();
        let n = notes
            .iter_mut()
            .find(|n| n.id == note_id)
            .ok_or_else(|| "未找到该便签".to_string())?;
        n.status = "active".to_string();
        // 非贴边便签打开/恢复前确保坐标位于安全可见区，防止任何旧数据卡在边缘
        if n.docked_edge.is_none() {
            if let Some(bounds) = get_monitor_logical_bounds(&app, win.as_ref()) {
                let (safe_x, safe_y) =
                    clamp_to_monitor_safe_pos(bounds, n.x, n.y, n.width, n.height, true);
                n.x = safe_x;
                n.y = safe_y;
            }
        }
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
    let win = app.get_webview_window(&note_window_label(&note_id));
    let safe_pos = {
        let mut notes = state.notes.lock().unwrap();
        let pos = if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            let prev_edge = n.docked_edge.clone();
            let (safe_x, safe_y) =
                compute_in_place_undock_pos(&app, win.as_ref(), n, prev_edge.as_deref());
            n.status = "archived".to_string();
            n.docked_edge = None;
            n.x = safe_x;
            n.y = safe_y;
            n.updated_at = now_ms();
            Some((safe_x, safe_y, n.width.max(MIN_WIDTH), n.height.max(MIN_HEIGHT)))
        } else {
            None
        };
        persist_notes(&state.storage_path, &notes);
        pos
    };

    clear_dock_runtime_state(&state, &note_id);
    if let Some(w) = win {
        mark_programmatic_move(&state, &note_id);
        if let Some((sx, sy, sw, sh)) = safe_pos {
            let _ = w.set_size(LogicalSize::new(sw, sh));
            let _ = w.set_position(LogicalPosition::new(sx, sy));
        }
        let _ = w.hide();
    }
    emit_dock_state(&app, &note_id, None, false);
    let _ = app.emit("notes-updated", ());
    Ok(())
}

#[tauri::command]
fn restore_note(
    app: AppHandle,
    state: State<AppState>,
    note_id: String,
) -> Result<(), String> {
    // 恢复归档便签前强制确保为非贴边态，并钳制到屏幕内安全位置
    {
        let mut notes = state.notes.lock().unwrap();
        if let Some(n) = notes.iter_mut().find(|n| n.id == note_id) {
            n.docked_edge = None;
        }
        persist_notes(&state.storage_path, &notes);
    }
    clear_dock_runtime_state(&state, &note_id);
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
    clear_dock_runtime_state(&state, &note_id);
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

    if note.status != "active" || note.docked_edge.is_none() {
        return Ok(());
    }

    apply_dock_position(&app, &note, expanded, None);
    Ok(())
}

#[tauri::command]
fn undock_note(app: AppHandle, note_id: String) -> Result<(), String> {
    perform_undock_in_place(&app, &note_id);
    let _ = app.emit("notes-updated", ());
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
                programmatic_move_until: Mutex::new(HashMap::new()),
                dock_collapsed: Mutex::new(HashMap::new()),
                dock_hold_until: Mutex::new(HashMap::new()),
                editing_notes: Mutex::new(HashSet::new()),
                outside_ticks: Mutex::new(HashMap::new()),
            });

            // 启动系统级全局光标监听线程，彻底解决切桌面/全屏后贴边无法弹出的问题
            start_dock_watcher(app.handle().clone());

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
                            let mut note = create_default_note(notes.len());
                            if let Some(bounds) = get_monitor_logical_bounds(app, None) {
                                let (sx, sy) = clamp_to_monitor_safe_pos(
                                    bounds,
                                    note.x,
                                    note.y,
                                    note.width,
                                    note.height,
                                    true,
                                );
                                note.x = sx;
                                note.y = sy;
                            }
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

            let active_notes: Vec<Note> = initial_notes
                .iter()
                .filter(|n| n.status == "active")
                .cloned()
                .collect();

            if active_notes.is_empty() {
                let state = app.state::<AppState>();
                let mut notes = state.notes.lock().unwrap();
                if let Some(latest_hidden) = notes
                    .iter_mut()
                    .filter(|n| n.status != "archived")
                    .max_by_key(|n| n.updated_at)
                {
                    latest_hidden.status = "active".to_string();
                    let restored = latest_hidden.clone();
                    persist_notes(&state.storage_path, &notes);
                    drop(notes);
                    let _ = spawn_or_focus_note_window(app.handle(), &restored);
                } else {
                    let created = create_default_note(notes.len());
                    notes.push(created.clone());
                    persist_notes(&state.storage_path, &notes);
                    drop(notes);
                    let _ = spawn_or_focus_note_window(app.handle(), &created);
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
            set_note_editing,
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
