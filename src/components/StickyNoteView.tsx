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

// 轻量判断光标是否在 textarea 的第一或最后视觉行（单行 O(1) 直接返回，多行精确判断）
function isCaretAtVisualBoundary(
  el: HTMLTextAreaElement,
  boundary: "first" | "last"
): boolean {
  const pos = el.selectionStart;
  const val = el.value;
  if (val.length === 0) return true;
  if (boundary === "first" && pos === 0) return true;
  if (boundary === "last" && pos === val.length) return true;

  const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 22;
  // 绝大多数便签行都是单行，直接 O(1) 返回
  if (el.clientHeight <= lineHeight * 1.5) return true;

  // 多行文本：检测光标前/后是否已经跨视觉行
  if (boundary === "first") {
    if (val.slice(0, pos).includes("\n")) return false;
  } else {
    if (val.slice(pos).includes("\n")) return false;
  }

  const mirror = document.createElement("div");
  const style = getComputedStyle(el);
  mirror.style.position = "fixed";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordBreak = "break-word";
  mirror.style.overflowWrap = "anywhere";
  mirror.style.font = style.font;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.width = `${el.clientWidth}px`;

  if (boundary === "first") {
    mirror.textContent = val.slice(0, pos) || " ";
    document.body.appendChild(mirror);
    const h = mirror.offsetHeight;
    document.body.removeChild(mirror);
    return h <= lineHeight * 1.4;
  } else {
    mirror.textContent = val.slice(0, pos);
    const marker = document.createElement("span");
    marker.textContent = "\u200b";
    mirror.appendChild(marker);
    mirror.appendChild(document.createTextNode(val.slice(pos) || " "));
    document.body.appendChild(mirror);
    const totalH = mirror.offsetHeight;
    const markerBottom = marker.offsetTop + marker.offsetHeight;
    document.body.removeChild(mirror);
    return totalH - markerBottom < lineHeight * 0.6;
  }
}

export function StickyNoteView({ noteId }: StickyNoteViewProps) {
  const [note, setNote] = useState<Note | null>(null);
  const [blocks, setBlocks] = useState<NoteBlock[]>([
    createBlock("text", ""),
    createBlock("text", ""),
  ]);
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
      const normalized =
        loaded.blocks.length === 0
          ? [createBlock("text", ""), createBlock("text", "")]
          : loaded.blocks.length === 1 && loaded.blocks[0].type === "text"
          ? [loaded.blocks[0], createBlock("text", "")]
          : loaded.blocks;
      setBlocks(normalized);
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

  const scheduleSave = useCallback(
    (nextBlocks: NoteBlock[]) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveNoteContent(noteId, nextBlocks).catch(console.error);
      }, 260);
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

  const focusBlockAt = useCallback(
    (blockId: string, position: number | "end" = "end") => {
      requestAnimationFrame(() => {
        const el = textareaRefs.current[blockId];
        if (!el) return;
        el.focus();
        const pos =
          position === "end"
            ? el.value.length
            : Math.max(0, Math.min(position, el.value.length));
        el.setSelectionRange(pos, pos);
      });
    },
    []
  );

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

  const handlePaste = (
    e: React.ClipboardEvent<HTMLTextAreaElement>,
    index: number,
    block: NoteBlock
  ) => {
    const pasted = e.clipboardData.getData("text/plain");
    if (!pasted.includes("\n")) return;

    e.preventDefault();
    const el = e.currentTarget;
    const selStart = el.selectionStart;
    const selEnd = el.selectionEnd;
    const before = block.text.slice(0, selStart);
    const after = block.text.slice(selEnd);
    const lines = pasted.replace(/\r\n/g, "\n").split("\n");

    const parseLine = (line: string): NoteBlock => {
      if (/^- \[x\] /i.test(line)) {
        return createBlock("todo", line.replace(/^- \[x\] /i, ""), true);
      }
      if (/^(- \[ \] |- |\[\] )/.test(line)) {
        return createBlock("todo", line.replace(/^(- \[ \] |- |\[\] )/, ""), false);
      }
      return createBlock("text", line);
    };

    const newBlocks = lines.slice(1).map((line, i) => {
      const text = i === lines.length - 2 ? line + after : line;
      return parseLine(text);
    });
    const lastInserted = newBlocks[newBlocks.length - 1];
    const lastCursorPos = lastInserted.text.length - after.length;

    updateBlocks((prev) => {
      const copy = [...prev];
      copy[index] = { ...block, text: before + lines[0] };
      copy.splice(index + 1, 0, ...newBlocks);
      return copy;
    });

    focusBlockAt(lastInserted.id, lastCursorPos);
  };

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    index: number,
    block: NoteBlock
  ) => {
    if (e.nativeEvent.isComposing) return;

    const el = e.currentTarget;
    const selStart = el.selectionStart;
    const selEnd = el.selectionEnd;
    const hasSelection = selStart !== selEnd;
    const noMod = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;

    // Cmd/Ctrl + Enter：一键切换待办完成状态（普通行则转为待办）
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      updateBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== block.id) return b;
          if (b.type === "todo") {
            return { ...b, checked: !b.checked };
          }
          return { ...b, type: "todo", checked: false };
        })
      );
      return;
    }

    // 方向键左：行首无缝跳到上一行末尾
    if (e.key === "ArrowLeft" && noMod && !hasSelection && selStart === 0 && index > 0) {
      e.preventDefault();
      focusBlockAt(blocks[index - 1].id, "end");
      return;
    }

    // 方向键右：行尾无缝跳到下一行开头
    if (
      e.key === "ArrowRight" &&
      noMod &&
      !hasSelection &&
      selEnd === block.text.length &&
      index < blocks.length - 1
    ) {
      e.preventDefault();
      focusBlockAt(blocks[index + 1].id, 0);
      return;
    }

    // 方向键上：第一视觉行无缝跳到上一行并保持列偏移
    if (e.key === "ArrowUp" && noMod && index > 0) {
      if (isCaretAtVisualBoundary(el, "first")) {
        e.preventDefault();
        const prevBlock = blocks[index - 1];
        focusBlockAt(prevBlock.id, Math.min(selStart, prevBlock.text.length));
        return;
      }
    }

    // 方向键下：最后视觉行无缝跳到下一行并保持列偏移
    if (e.key === "ArrowDown" && noMod && index < blocks.length - 1) {
      if (isCaretAtVisualBoundary(el, "last")) {
        e.preventDefault();
        const nextBlock = blocks[index + 1];
        const colInLastLine =
          selStart - (block.text.lastIndexOf("\n", selStart - 1) + 1);
        focusBlockAt(nextBlock.id, Math.min(colInLastLine, nextBlock.text.length));
        return;
      }
    }

    // Enter：按光标位置精准拆分行（空待办回车取消待办框；标题行尾回车若正文为空则直接跳入正文行）
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (block.type === "todo" && block.text.trim() === "") {
        updateBlocks((prev) =>
          prev.map((b) =>
            b.id === block.id ? { ...b, type: "text", checked: undefined } : b
          )
        );
        focusBlockAt(block.id, 0);
        return;
      }
      const before = block.text.slice(0, selStart);
      const after = block.text.slice(selEnd);
      if (
        index === 0 &&
        block.type === "text" &&
        after === "" &&
        blocks.length === 2 &&
        blocks[1].type === "text" &&
        blocks[1].text === ""
      ) {
        focusBlockAt(blocks[1].id, 0);
        return;
      }
      const nextBlock = createBlock(
        block.type === "todo" ? "todo" : "text",
        after,
        false
      );
      updateBlocks((prev) => {
        const copy = [...prev];
        copy[index] = { ...block, text: before };
        copy.splice(index + 1, 0, nextBlock);
        return copy;
      });
      focusBlockAt(nextBlock.id, 0);
      return;
    }

    // Backspace（Mac Delete 键）：
    // 1) 待办行首（无论有没有文字）→ 直接删掉待办复选框，保留文字
    // 2) 普通行首 → 合并到上一行末尾，光标留在拼接处
    if (e.key === "Backspace" && !hasSelection && selStart === 0) {
      if (block.type === "todo") {
        e.preventDefault();
        updateBlocks((prev) =>
          prev.map((b) =>
            b.id === block.id ? { ...b, type: "text", checked: undefined } : b
          )
        );
        focusBlockAt(block.id, 0);
        return;
      }
      if (index > 0) {
        e.preventDefault();
        const prevBlock = blocks[index - 1];
        const joinPos = prevBlock.text.length;
        updateBlocks((prev) => {
          const copy = [...prev];
          copy[index - 1] = {
            ...prevBlock,
            text: prevBlock.text + block.text,
          };
          copy.splice(index, 1);
          return copy;
        });
        focusBlockAt(prevBlock.id, joinPos);
        return;
      }
    }

    // 前向 Delete（Mac Fn+Delete / Windows Delete）：行尾合并下一行
    if (
      e.key === "Delete" &&
      !hasSelection &&
      selEnd === block.text.length &&
      index < blocks.length - 1
    ) {
      e.preventDefault();
      const nextBlock = blocks[index + 1];
      const keepPos = block.text.length;
      updateBlocks((prev) => {
        const copy = [...prev];
        copy[index] = { ...block, text: block.text + nextBlock.text };
        copy.splice(index + 1, 1);
        return copy;
      });
      focusBlockAt(block.id, keepPos);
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
        prev.length === 2 &&
        prev[1].type === "text" &&
        prev[1].text.trim() === ""
      ) {
        return [prev[0], newTodo];
      }
      if (
        prev.length === 1 &&
        prev[0].type === "text" &&
        prev[0].text.trim() === ""
      ) {
        return [newTodo];
      }
      return [...prev, newTodo];
    });
    focusBlockAt(newTodo.id, 0);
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

        {/* 编辑内容区域（点击底部空白自动聚焦最后一行末尾） */}
        <div
          onClick={(e) => {
            if (menuOpen) setMenuOpen(false);
            if (e.target === e.currentTarget && blocks.length > 0) {
              focusBlockAt(blocks[blocks.length - 1].id, "end");
            }
          }}
          className="flex-1 overflow-y-auto mano-scroll px-4 pb-8 pt-0.5 space-y-1.5 select-text cursor-text"
        >
          {(() => {
            const bodyIsEmpty = blocks.slice(1).every((b) => b.text === "");
            return blocks.map((block, index) => {
              const isTitleLine = index === 0 && block.type === "text";
              const placeholder =
                block.type === "todo"
                  ? "写一条待办…"
                  : isTitleLine
                  ? "写个标题…"
                  : index === 1 && bodyIsEmpty
                  ? "写下正文或想法…（输入 - 加空格可建待办）"
                  : "";
              return (
                <div
                  key={block.id}
                  className={`flex items-start gap-2 group ${
                    isTitleLine ? "mb-1.5" : ""
                  }`}
                >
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

                  <div
                    className={`mano-autogrow ${
                      isTitleLine
                        ? "text-[16.5px] font-semibold tracking-[-0.01em] leading-snug"
                        : "text-[14px] leading-relaxed"
                    }`}
                    data-value={block.text}
                  >
                    <textarea
                      ref={(el) => {
                        textareaRefs.current[block.id] = el;
                      }}
                      rows={1}
                      value={block.text}
                      placeholder={placeholder}
                      onFocus={() => {
                        isEditingRef.current = true;
                        setIsEditing(true);
                        if (menuOpen) setMenuOpen(false);
                      }}
                      onBlur={() => {
                        isEditingRef.current = false;
                        setIsEditing(false);
                      }}
                      onChange={(e) => handleTextChange(block.id, e.target.value)}
                      onPaste={(e) => handlePaste(e, index, block)}
                      onKeyDown={(e) => handleKeyDown(e, index, block)}
                      className={`bg-transparent outline-none placeholder:text-zinc-400/65 dark:placeholder:text-zinc-500/70 ${
                        block.type === "todo" && block.checked
                          ? "line-through text-zinc-400 dark:text-zinc-500"
                          : isTitleLine
                          ? "text-zinc-900 dark:text-zinc-50"
                          : "text-zinc-800 dark:text-zinc-100"
                      }`}
                    />
                  </div>
                </div>
              );
            });
          })()}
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

        {note?.status === "archived" && (
          <div className="px-3 py-1 text-[11px] text-center bg-black/5 dark:bg-white/5 text-zinc-500">
            此便签已归档
          </div>
        )}
      </div>
    </div>
  );
}
