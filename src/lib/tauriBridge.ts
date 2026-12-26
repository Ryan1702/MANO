import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { createBlock, type DockEdge, type Note } from "../types/note";

const STORAGE_KEY = "mano_browser_preview_notes_v1";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function loadBrowserNotes(): Note[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Note[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  const now = Date.now();
  const initial: Note = {
    id: "preview-default",
    blocks: [
      createBlock("text", "欢迎使用 MANO 悬浮便签"),
      createBlock("todo", "输入 \"- \" 快速创建可勾选待办", false),
      createBlock("todo", "鼠标移到顶部可置顶、新建或归档", false),
      createBlock("todo", "拖到屏幕左/右边缘可贴边自动隐藏", true),
    ],
    pinned: true,
    status: "active",
    x: 120,
    y: 120,
    width: 310,
    height: 360,
    dockedEdge: null,
    createdAt: now,
    updatedAt: now,
  };
  saveBrowserNotes([initial]);
  return [initial];
}

function saveBrowserNotes(notes: Note[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
  window.dispatchEvent(new CustomEvent("mano-browser-notes-updated"));
}

export async function getAllNotes(): Promise<Note[]> {
  if (isTauriRuntime()) {
    return invoke<Note[]>("get_all_notes");
  }
  return loadBrowserNotes();
}

export async function getNoteById(noteId: string): Promise<Note | null> {
  if (isTauriRuntime()) {
    return invoke<Note | null>("get_note_by_id", { noteId });
  }
  const notes = loadBrowserNotes();
  return notes.find((n) => n.id === noteId) ?? notes[0] ?? null;
}

export async function saveNoteContent(
  noteId: string,
  blocks: Note["blocks"]
): Promise<Note> {
  if (isTauriRuntime()) {
    return invoke<Note>("save_note_content", { noteId, blocks });
  }
  const notes = loadBrowserNotes();
  const idx = notes.findIndex((n) => n.id === noteId);
  const now = Date.now();
  if (idx >= 0) {
    notes[idx] = { ...notes[idx], blocks, updatedAt: now };
    saveBrowserNotes(notes);
    return notes[idx];
  }
  const fallback: Note = {
    id: noteId,
    blocks,
    pinned: true,
    status: "active",
    x: 120,
    y: 120,
    width: 310,
    height: 360,
    dockedEdge: null,
    createdAt: now,
    updatedAt: now,
  };
  saveBrowserNotes([fallback, ...notes]);
  return fallback;
}

export async function createNewNote(sourceNoteId?: string): Promise<Note> {
  if (isTauriRuntime()) {
    return invoke<Note>("create_new_note", {
      sourceNoteId: sourceNoteId ?? null,
    });
  }
  const notes = loadBrowserNotes();
  const source = sourceNoteId ? notes.find((n) => n.id === sourceNoteId) : undefined;
  const now = Date.now();
  const created: Note = {
    id: `note-${now.toString(36)}`,
    blocks: [createBlock("text", ""), createBlock("text", "")],
    pinned: true,
    status: "active",
    x: 140 + (notes.length % 5) * 28,
    y: 140 + (notes.length % 5) * 28,
    width: source?.width ?? 310,
    height: source?.height ?? 360,
    dockedEdge: null,
    createdAt: now,
    updatedAt: now,
  };
  saveBrowserNotes([created, ...notes]);
  return created;
}

export async function setNotePinned(
  noteId: string,
  pinned: boolean
): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("set_note_pinned", { noteId, pinned });
    return;
  }
  const notes = loadBrowserNotes().map((n) =>
    n.id === noteId ? { ...n, pinned, updatedAt: Date.now() } : n
  );
  saveBrowserNotes(notes);
}

export async function hideNoteWindow(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("hide_note_window", { noteId });
    return;
  }
  const notes = loadBrowserNotes().map((n) =>
    n.id === noteId ? { ...n, status: "hidden" as const, updatedAt: Date.now() } : n
  );
  saveBrowserNotes(notes);
}

export async function openNoteWindow(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("open_note_window", { noteId });
    return;
  }
  const notes = loadBrowserNotes().map((n) =>
    n.id === noteId ? { ...n, status: "active" as const, updatedAt: Date.now() } : n
  );
  saveBrowserNotes(notes);
}

export async function archiveNote(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("archive_note", { noteId });
    return;
  }
  const notes = loadBrowserNotes().map((n) =>
    n.id === noteId
      ? { ...n, status: "archived" as const, dockedEdge: null, updatedAt: Date.now() }
      : n
  );
  saveBrowserNotes(notes);
}

export async function restoreNote(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("restore_note", { noteId });
    return;
  }
  const notes = loadBrowserNotes().map((n) =>
    n.id === noteId ? { ...n, status: "active" as const, updatedAt: Date.now() } : n
  );
  saveBrowserNotes(notes);
}

export async function deleteNote(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("delete_note", { noteId });
    return;
  }
  const notes = loadBrowserNotes().filter((n) => n.id !== noteId);
  saveBrowserNotes(notes);
}

export async function openArchiveWindow(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("open_archive_window");
    return;
  }
  window.dispatchEvent(new CustomEvent("mano-browser-toggle-archive"));
}

export async function hideArchiveWindow(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("hide_archive_window");
    return;
  }
  window.dispatchEvent(new CustomEvent("mano-browser-toggle-archive"));
}

export async function setDockPeek(
  noteId: string,
  expanded: boolean
): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("set_dock_peek", { noteId, expanded });
  }
}

export async function setNoteEditing(
  noteId: string,
  editing: boolean
): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("set_note_editing", { noteId, editing });
  }
}

export async function undockNote(noteId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("undock_note", { noteId });
  }
}

export async function listenNotesUpdated(
  cb: () => void
): Promise<UnlistenFn> {
  if (isTauriRuntime()) {
    return listen("notes-updated", () => cb());
  }
  const handler = () => cb();
  window.addEventListener("mano-browser-notes-updated", handler);
  return () =>
    window.removeEventListener("mano-browser-notes-updated", handler);
}

export async function listenDockStateChanged(
  cb: (payload: { noteId: string; dockedEdge: DockEdge; collapsed: boolean }) => void
): Promise<UnlistenFn> {
  if (isTauriRuntime()) {
    return listen<{ noteId: string; dockedEdge: DockEdge; collapsed: boolean }>(
      "dock-state-changed",
      (event) => cb(event.payload)
    );
  }
  return () => {};
}
