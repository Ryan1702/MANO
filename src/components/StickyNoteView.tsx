import {
  Archive,
  Check,
  CheckSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  archiveNote,
  createNewNote,
  deleteNote,
  getNoteById,
  hideNoteWindow,
  listenDockStateChanged,
  listenNotesUpdated,
  openArchiveWindow,
  saveNoteContent,
  setDockPeek,
  setNoteEditing,
  setNotePinned,
  undockNote,
} from "../lib/tauriBridge";
import { createBlock, type DockEdge, type Note, type NoteBlock } from "../types/note";

interface StickyNoteViewProps {
  noteId: string;
}

export function StickyNoteView({ noteId }: StickyNoteViewProps) {
  const [note, setNote] = useState<Note | null>(null);
  const [blocks, setBlocks] = useState<NoteBlock[]>([createBlock("text", "")]);
  const [pinned, setPinned] = useState(true);
  const [dockedEdge, setDockedEdge] = useState<DockEdge>(null);
  const [isCollapsed, setIsCollapsed] = useState(false);

  const [headerHovered, setHeaderHovered] = useState(false);
  const [footerHovered, setFooterHovered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isEditingRef = useRef(false);
  const [isEditing, setIsEditing] = useState(false);
  const collapseTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const textareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const loadNote = useCallback(async () => {
    const loaded = await getNoteById(noteId);
    if (loaded) {
      setNote(loaded);
      setBlocks(
        loaded.blocks.length > 0 ? loaded.blocks : [createBlock("text", "")]
      );
      setPinned(loaded.pinned);
      setDockedEdge(loaded.dockedEdge);
    }
  }, [noteId]);

  useEffect(() => {
    loadNote();
  }, [loadNote]);

  useEffect(() => {
    let unlistenNotes: (() => void) | null = null;
    let unlistenDock: (() => void) | null = null;

    listenNotesUpdated(() => {
      if (!isEditingRef.current) {
        loadNote();
      }
    }).then((fn) => {
      unlistenNotes = fn;
    });

    listenDockStateChanged((payload) => {
      if (payload.noteId === noteId) {
        setDockedEdge(payload.dockedEdge);
        setIsCollapsed(payload.collapsed);
      }
    }).then((fn) => {
      unlistenDock = fn;
    });

    return () => {
      unlistenNotes?.();
      unlistenDock?.();
    };
  }, [noteId, loadNote]);

  // 点击其他空白处或按任意键，自动取消“确认删除”状态并收起外部点击的菜单
  useEffect(() => {
    if (!confirmDelete && !menuOpen) return;

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (confirmDelete && !target?.closest('[data-confirm-delete="true"]')) {
        setConfirmDelete(false);
      }
      if (menuOpen && !target?.closest('[data-note-menu="true"]')) {
        setMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (confirmDelete) {
        setConfirmDelete(false);
      }
      if (e.key === "Escape" && menuOpen) {
        setMenuOpen(false);
      }
    };

    window.addEventListener("mousedown", handleMouseDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [confirmDelete, menuOpen]);

  // 将编辑/菜单状态同步给 Rust 系统级光标监听，防止输入或操作菜单时误缩回
  useEffect(() => {
    setNoteEditing(noteId, isEditing || menuOpen).catch(console.error);
  }, [noteId, isEditing, menuOpen]);

  // 自动调整 textarea 高度
  const resizeTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };

  useEffect(() => {
    blocks.forEach((b) => resizeTextarea(textareaRefs.current[b.id]));
  }, [blocks]);

  const scheduleSave = useCallback(
    (nextBlocks: NoteBlock[]) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveNoteContent(noteId, nextBlocks).catch(console.error);
      }, 220);
    },
    [noteId]
  );

  const updateBlocks = useCallback(
    (updater: (prev: NoteBlock[]) => NoteBlock[]) => {
      setBlocks((prev) => {
        const next = updater(prev);
        const safe = next.length > 0 ? next : [createBlock("text", "")];
        scheduleSave(safe);
        return safe;
      });
    },
    [scheduleSave]
  );

  const focusBlock = (blockId: string, cursorAtEnd = true) => {
    requestAnimationFrame(() => {
      const el = textareaRefs.current[blockId];
      if (!el) return;
      el.focus();
      if (cursorAtEnd) {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
  };

  const handleTextChange = (blockId: string, rawValue: string) => {
    updateBlocks((prev) =>
      prev.map((block) => {
        if (block.id !== blockId) return block;
        // 在行首输入 "- " / "[] " / "[ ] " 自动转为可勾选待办
        if (
          block.type === "text" &&
          /^(- |\[ \] |\[\] )/.test(rawValue)
        ) {
          const stripped = rawValue.replace(/^(- |\[ \] |\[\] )/, "");
          return { ...block, type: "todo", text: stripped, checked: false };
        }
        return { ...block, text: rawValue };
      })
    );
  };

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    index: number,
    block: NoteBlock
  ) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      // 空待办回车转为普通文本行
      if (block.type === "todo" && block.text.trim() === "") {
        updateBlocks((prev) =>
          prev.map((b) =>
            b.id === block.id ? { ...b, type: "text", checked: undefined } : b
          )
        );
        return;
      }
      const nextBlock = createBlock(block.type === "todo" ? "todo" : "text", "");
      updateBlocks((prev) => {
        const copy = [...prev];
        copy.splice(index + 1, 0, nextBlock);
        return copy;
      });
      focusBlock(nextBlock.id);
      return;
    }

    if (
      e.key === "Backspace" &&
      block.text === "" &&
      !e.nativeEvent.isComposing
    ) {
      if (block.type === "todo") {
        e.preventDefault();
        updateBlocks((prev) =>
          prev.map((b) =>
            b.id === block.id ? { ...b, type: "text", checked: undefined } : b
          )
        );
        return;
      }
      if (index > 0) {
        e.preventDefault();
        const prevId = blocks[index - 1].id;
        updateBlocks((prev) => prev.filter((b) => b.id !== block.id));
        focusBlock(prevId, true);
      }
    }
  };

  const toggleTodo = (blockId: string) => {
    updateBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId ? { ...b, checked: !b.checked } : b
      )
    );
  };

  const appendTodoBlock = () => {
    const newTodo = createBlock("todo", "");
    updateBlocks((prev) => {
      if (
        prev.length === 1 &&
        prev[0].type === "text" &&
        prev[0].text.trim() === ""
      ) {
        return [newTodo];
      }
      return [...prev, newTodo];
    });
    focusBlock(newTodo.id);
  };

  const handleTogglePin = async () => {
    const next = !pinned;
    setPinned(next);
    await setNotePinned(noteId, next);
  };

  const handleNewNote = async () => {
    await createNewNote();
  };

  const handleHide = async () => {
    await hideNoteWindow(noteId);
  };

  const handleArchive = async () => {
    setMenuOpen(false);
    await archiveNote(noteId);
  };

  const handleDelete = async () => {
    setMenuOpen(false);
    setConfirmDelete(false);
    await deleteNote(noteId);
  };

  const handleUndock = async () => {
    setMenuOpen(false);
    setDockedEdge(null);
    setIsCollapsed(false);
    await undockNote(noteId);
  };

  // 贴边自动滑出 / 缩回控制
  const handleMouseEnterWindow = () => {
    if (collapseTimerRef.current) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (dockedEdge && isCollapsed) {
      setIsCollapsed(false);
      setDockPeek(noteId, true).catch(console.error);
    }
  };

  const handleMouseLeaveWindow = () => {
    setHeaderHovered(false);
    setFooterHovered(false);
    if (!dockedEdge || isEditingRef.current || menuOpen) return;
    collapseTimerRef.current = window.setTimeout(() => {
      if (!isEditingRef.current && !menuOpen) {
        setIsCollapsed(true);
        setDockPeek(noteId, false).catch(console.error);
      }
    }, 260);
  };

  const showToolbar = headerHovered || menuOpen;

  // 贴边收起时的极细半透明边缘条（同时支持悬停与点击作为兜底，主触发由 Rust 系统级光标监听保障）
  if (dockedEdge && isCollapsed) {
    return (
      <div
        onMouseEnter={handleMouseEnterWindow}
        onClick={handleMouseEnterWindow}
        className={`w-full h-full flex items-center ${
          dockedEdge === "left" ? "justify-end pr-0.5" : "justify-start pl-0.5"
        }`}
      >
        <div
          title="移入展开 MANO 便签"
          className={`mano-dock-pill w-2.5 h-28 flex items-center justify-center cursor-pointer transition-all duration-200 hover:w-3.5 ${
            dockedEdge === "left" ? "rounded-r-full" : "rounded-l-full"
          }`}
        >
          <div className="w-0.5 h-10 rounded-full bg-zinc-500/50 dark:bg-zinc-300/50" />
        </div>
      </div>
    );
  }

  return (
    <div
      onMouseEnter={handleMouseEnterWindow}
      onMouseLeave={handleMouseLeaveWindow}
      className="w-full h-full p-1 box-border"
    >
      <div className="mano-glass w-full h-full rounded-note flex flex-col overflow-hidden text-zinc-800 dark:text-zinc-100 relative">
        {/* 顶部极致沉浸悬停工具栏（平时完全透明隐藏，移入淡入） */}
        <div
          onMouseEnter={() => setHeaderHovered(true)}
          onMouseLeave={() => {
            if (!menuOpen) setHeaderHovered(false);
          }}
          data-tauri-drag-region
          className="h-9 px-2.5 flex items-center justify-between shrink-0 relative z-20"
        >
          <div
            data-tauri-drag-region
            className={`flex items-center gap-1 transition-opacity duration-200 ${
              showToolbar
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none"
            }`}
          >
            <button
              type="button"
              onClick={handleTogglePin}
              title={pinned ? "已置顶（点击取消置顶）" : "未置顶（点击置顶）"}
              className={`p-1.5 rounded-lg transition-colors ${
                pinned
                  ? "text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20"
                  : "text-zinc-500 dark:text-zinc-400 hover:bg-black/5 dark:hover:bg-white/10"
              }`}
            >
              {pinned ? <Pin className="w-3.5 h-3.5" /> : <PinOff className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              onClick={handleNewNote}
              title="新建便签"
              className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => openArchiveWindow()}
              title="归档与历史列表"
              className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
            >
              <Archive className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* 中间留白用于拖动 */}
          <div data-tauri-drag-region className="flex-1 h-full cursor-grab active:cursor-grabbing" />

          <div
            className={`flex items-center gap-0.5 transition-opacity duration-200 ${
              showToolbar
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none"
            }`}
          >
            <div className="relative" data-note-menu="true">
              <button
                type="button"
                onClick={() => {
                  setMenuOpen((prev) => !prev);
                  setConfirmDelete(false);
                }}
                title="更多操作"
                className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
              >
                <MoreHorizontal className="w-3.5 h-3.5" />
              </button>

              {menuOpen && (
                <div className="absolute right-0 top-8 w-36 rounded-xl bg-white/95 dark:bg-zinc-800/95 border border-black/10 dark:border-white/10 shadow-xl backdrop-blur-xl py-1 z-30 text-xs">
                  {dockedEdge && (
                    <button
                      type="button"
                      onClick={handleUndock}
                      className="w-full px-3 py-1.5 text-left hover:bg-black/5 dark:hover:bg-white/10 flex items-center gap-2 text-zinc-700 dark:text-zinc-200"
                    >
                      取消贴边隐藏
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleArchive}
                    className="w-full px-3 py-1.5 text-left hover:bg-black/5 dark:hover:bg-white/10 flex items-center gap-2 text-zinc-700 dark:text-zinc-200"
                  >
                    <Archive className="w-3.5 h-3.5 opacity-70" />
                    归档此便签
                  </button>
                  {!confirmDelete ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="w-full px-3 py-1.5 text-left hover:bg-red-500/10 flex items-center gap-2 text-red-600 dark:text-red-400"
                    >
                      <Trash2 className="w-3.5 h-3.5 opacity-80" />
                      删除此便签
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-confirm-delete="true"
                      onClick={handleDelete}
                      className="w-full px-3 py-1.5 text-left bg-red-500/15 hover:bg-red-500/25 flex items-center gap-2 text-red-600 dark:text-red-400 font-medium"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      确认彻底删除？
                    </button>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={handleHide}
              title="暂时隐藏（不删除内容）"
              className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* 编辑内容区域 */}
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className="flex-1 overflow-y-auto mano-scroll px-4 pb-8 pt-0.5 space-y-1.5 select-text"
        >
          {blocks.map((block, index) => (
            <div key={block.id} className="flex items-start gap-2 group">
              {block.type === "todo" && (
                <button
                  type="button"
                  onClick={() => toggleTodo(block.id)}
                  aria-label={block.checked ? "取消完成" : "标记完成"}
                  className={`mt-[3px] w-4 h-4 rounded-[5px] border flex items-center justify-center shrink-0 transition-all ${
                    block.checked
                      ? "bg-zinc-700 border-zinc-700 dark:bg-zinc-200 dark:border-zinc-200 text-white dark:text-zinc-900"
                      : "border-zinc-400/70 dark:border-zinc-500 hover:border-zinc-700 dark:hover:border-zinc-300"
                  }`}
                >
                  {block.checked && <Check className="w-3 h-3 stroke-[2.8]" />}
                </button>
              )}

              <textarea
                ref={(el) => {
                  textareaRefs.current[block.id] = el;
                  resizeTextarea(el);
                }}
                rows={1}
                value={block.text}
                placeholder={
                  index === 0 && blocks.length === 1
                    ? "记点什么…（输入 - 加空格可建待办）"
                    : block.type === "todo"
                    ? "待办事项…"
                    : ""
                }
                onFocus={() => {
                  isEditingRef.current = true;
                  setIsEditing(true);
                  if (menuOpen) setMenuOpen(false);
                }}
                onBlur={() => {
                  isEditingRef.current = false;
                  setIsEditing(false);
                }}
                onChange={(e) => {
                  handleTextChange(block.id, e.target.value);
                  resizeTextarea(e.target);
                }}
                onKeyDown={(e) => handleKeyDown(e, index, block)}
                className={`w-full bg-transparent resize-none outline-none text-[14px] leading-relaxed placeholder:text-zinc-400/70 dark:placeholder:text-zinc-500/70 overflow-hidden ${
                  block.type === "todo" && block.checked
                    ? "line-through text-zinc-400 dark:text-zinc-500"
                    : "text-zinc-800 dark:text-zinc-100"
                }`}
              />
            </div>
          ))}
        </div>

        {/* 底部右下角悬停快捷插入待办按钮 */}
        <div
          onMouseEnter={() => setFooterHovered(true)}
          onMouseLeave={() => setFooterHovered(false)}
          className="h-7 px-3 flex items-center justify-end shrink-0"
        >
          <button
            type="button"
            onClick={appendTodoBlock}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/10 transition-opacity duration-200 ${
              footerHovered || headerHovered
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none"
            }`}
          >
            <CheckSquare className="w-3 h-3" />
            待办
          </button>
        </div>

        {/* 隐藏状态提示（仅方便类型检查使用 note） */}
        {note?.status === "archived" && (
          <div className="px-3 py-1 text-[11px] text-center bg-black/5 dark:bg-white/5 text-zinc-500">
            此便签已归档
          </div>
        )}
      </div>
    </div>
  );
}
