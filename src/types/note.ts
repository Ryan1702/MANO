export type NoteStatus = "active" | "hidden" | "archived";
export type DockEdge = "left" | "right" | null;

export interface NoteBlock {
  id: string;
  type: "text" | "todo";
  text: string;
  checked?: boolean;
}

export interface Note {
  id: string;
  blocks: NoteBlock[];
  pinned: boolean;
  status: NoteStatus;
  x: number;
  y: number;
  width: number;
  height: number;
  dockedEdge: DockEdge;
  createdAt: number;
  updatedAt: number;
}

export function createBlock(
  type: "text" | "todo" = "text",
  text = "",
  checked = false
): NoteBlock {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    text,
    checked: type === "todo" ? checked : undefined,
  };
}

export function getNotePreview(note: Note): {
  title: string;
  snippet: string;
  todoDone: number;
  todoTotal: number;
} {
  const nonEmpty = note.blocks.filter((b) => b.text.trim().length > 0);
  const title = nonEmpty[0]?.text.trim() || "空白便签";
  const snippet = nonEmpty
    .slice(1, 3)
    .map((b) => (b.type === "todo" ? `${b.checked ? "☑" : "☐"} ${b.text}` : b.text))
    .join(" · ");
  const todos = note.blocks.filter((b) => b.type === "todo");
  const todoDone = todos.filter((b) => b.checked).length;
  return { title, snippet, todoDone, todoTotal: todos.length };
}
