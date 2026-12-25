import {
  Archive,
  ExternalLink,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  archiveNote,
  createNewNote,
  deleteNote,
  getAllNotes,
  hideArchiveWindow,
  isTauriRuntime,
  listenNotesUpdated,
  openNoteWindow,
  restoreNote,
} from "../lib/tauriBridge";
import { getNotePreview, type Note, type NoteStatus } from "../types/note";

interface ArchiveViewProps {
  onSelectBrowserNote?: (noteId: string) => void;
  onCloseBrowserArchive?: () => void;
}

type FilterTab = "all" | NoteStatus;

const STATUS_LABEL: Record<NoteStatus, string> = {
  active: "桌面显示",
  hidden: "已隐藏",
  archived: "已归档",
};

export function ArchiveView({
  onSelectBrowserNote,
  onCloseBrowserArchive,
}: ArchiveViewProps) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<FilterTab>("all");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const list = await getAllNotes();
    setNotes(list.sort((a, b) => b.updatedAt - a.updatedAt));
  }, []);

  useEffect(() => {
    loadAll();
    let unlisten: (() => void) | null = null;
    listenNotesUpdated(() => {
      loadAll();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, [loadAll]);

  const handleCloseArchive = useCallback(async () => {
    if (!isTauriRuntime() && onCloseBrowserArchive) {
      onCloseBrowserArchive();
      return;
    }
    await hideArchiveWindow();
  }, [onCloseBrowserArchive]);

  // 点击其他空白处或按任意键，取消“确认删除”状态；非确认态按 Esc 关闭列表窗口
  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (!confirmDeleteId) return;
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-confirm-delete="true"]')) {
        setConfirmDeleteId(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (confirmDeleteId) {
        setConfirmDeleteId(null);
        return;
      }
      if (e.key === "Escape") {
        handleCloseArchive();
      }
    };

    window.addEventListener("mousedown", handleMouseDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [confirmDeleteId, handleCloseArchive]);

  const filteredNotes = useMemo(() => {
    const kw = query.trim().toLowerCase();
    return notes.filter((n) => {
      if (tab !== "all" && n.status !== tab) return false;
      if (!kw) return true;
      return n.blocks.some((b) => b.text.toLowerCase().includes(kw));
    });
  }, [notes, query, tab]);

  const handleOpen = async (noteId: string) => {
    if (!isTauriRuntime() && onSelectBrowserNote) {
      await openNoteWindow(noteId);
      onSelectBrowserNote(noteId);
      return;
    }
    await openNoteWindow(noteId);
  };

  const handleRestore = async (noteId: string) => {
    await restoreNote(noteId);
    if (!isTauriRuntime() && onSelectBrowserNote) {
      onSelectBrowserNote(noteId);
    } else {
      await loadAll();
    }
  };

  const handleCreate = async () => {
    const created = await createNewNote();
    if (!isTauriRuntime() && onSelectBrowserNote) {
      onSelectBrowserNote(created.id);
    }
  };

  const handleDelete = async (noteId: string) => {
    await deleteNote(noteId);
    setConfirmDeleteId(null);
    await loadAll();
  };

  const formatTime = (ts: number) => {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(
      d.getMinutes()
    )}`;
  };

  return (
    <div className="w-full h-full p-1 box-border">
      <div className="mano-glass w-full h-full rounded-note flex flex-col overflow-hidden text-zinc-800 dark:text-zinc-100">
        {/* 标题与拖拽栏 */}
        <div
          data-tauri-drag-region
          className="h-11 px-4 flex items-center justify-between border-b border-black/5 dark:border-white/10 shrink-0"
        >
          <div data-tauri-drag-region className="flex items-center gap-2">
            <Archive className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
            <span className="text-sm font-medium">MANO 便签列表</span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleCreate}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 hover:opacity-90 transition-opacity"
            >
              <Plus className="w-3.5 h-3.5" />
              新建
            </button>
            <button
              type="button"
              onClick={handleCloseArchive}
              title="关闭列表窗口（Esc）"
              className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 搜索框与状态筛选 */}
        <div className="px-3.5 pt-3 pb-2 space-y-2 shrink-0">
          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-black/[0.04] dark:bg-white/[0.07] border border-black/[0.05] dark:border-white/[0.08]">
            <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索便签内容或待办…"
              className="w-full bg-transparent outline-none text-xs text-zinc-800 dark:text-zinc-100 placeholder:text-zinc-400"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 text-[11px]">
            {(
              [
                ["all", "全部"],
                ["active", "桌面显示"],
                ["hidden", "已隐藏"],
                ["archived", "已归档"],
              ] as [FilterTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`px-2.5 py-1 rounded-lg transition-colors ${
                  tab === key
                    ? "bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-900 font-medium"
                    : "text-zinc-500 dark:text-zinc-400 hover:bg-black/5 dark:hover:bg-white/10"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* 便签列表 */}
        <div className="flex-1 overflow-y-auto mano-scroll px-3.5 pb-3 space-y-2">
          {filteredNotes.length === 0 ? (
            <div className="h-40 flex flex-col items-center justify-center text-xs text-zinc-400">
              {query ? "没有找到匹配的便签" : "这里还没有便签"}
            </div>
          ) : (
            filteredNotes.map((n) => {
              const preview = getNotePreview(n);
              const isConfirming = confirmDeleteId === n.id;

              return (
                <div
                  key={n.id}
                  className="p-3 rounded-xl bg-black/[0.03] dark:bg-white/[0.05] border border-black/[0.05] dark:border-white/[0.07] hover:border-black/15 dark:hover:border-white/20 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium truncate">
                        {preview.title}
                      </div>
                      {preview.snippet && (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                          {preview.snippet}
                        </div>
                      )}
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-zinc-500 dark:text-zinc-400 shrink-0">
                      {STATUS_LABEL[n.status]}
                    </span>
                  </div>

                  <div className="mt-2.5 flex items-center justify-between text-[11px] text-zinc-400">
                    <div className="flex items-center gap-2">
                      <span>{formatTime(n.updatedAt)}</span>
                      {preview.todoTotal > 0 && (
                        <span>
                          待办 {preview.todoDone}/{preview.todoTotal}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      {n.status === "archived" ? (
                        <button
                          type="button"
                          onClick={() => handleRestore(n.id)}
                          title="恢复到桌面"
                          className="px-2 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-zinc-700 dark:text-zinc-200 hover:bg-black/10 dark:hover:bg-white/15 flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" />
                          恢复
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => handleOpen(n.id)}
                            title="弹出到桌面"
                            className="px-2 py-0.5 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-zinc-700 dark:text-zinc-200 hover:bg-black/10 dark:hover:bg-white/15 flex items-center gap-1"
                          >
                            <ExternalLink className="w-3 h-3" />
                            打开
                          </button>
                          <button
                            type="button"
                            onClick={() => archiveNote(n.id).then(loadAll)}
                            title="归档"
                            className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/10 text-zinc-500"
                          >
                            <Archive className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}

                      {!isConfirming ? (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(n.id)}
                          title="彻底删除"
                          className="p-1 rounded-md hover:bg-red-500/10 text-zinc-400 hover:text-red-500"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-confirm-delete="true"
                          onClick={() => handleDelete(n.id)}
                          className="px-2 py-0.5 rounded-md bg-red-500 text-white font-medium"
                        >
                          确认删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
