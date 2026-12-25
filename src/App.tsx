import { useEffect, useState } from "react";
import { ArchiveView } from "./components/ArchiveView";
import { StickyNoteView } from "./components/StickyNoteView";
import { isTauriRuntime } from "./lib/tauriBridge";

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const windowType = params.get("window") || "note";
  const initialNoteId = params.get("id") || "preview-default";

  // 仅在纯浏览器预览模式下支持单页切换归档视图
  const [browserArchiveOpen, setBrowserArchiveOpen] = useState(false);
  const [browserNoteId, setBrowserNoteId] = useState(initialNoteId);

  useEffect(() => {
    if (isTauriRuntime()) return;
    const toggle = () => setBrowserArchiveOpen((prev) => !prev);
    window.addEventListener("mano-browser-toggle-archive", toggle);
    return () =>
      window.removeEventListener("mano-browser-toggle-archive", toggle);
  }, []);

  if (windowType === "archive") {
    return <ArchiveView />;
  }

  if (!isTauriRuntime()) {
    return (
      <div className="w-screen h-screen flex items-center justify-center bg-gradient-to-br from-slate-200 via-zinc-100 to-sky-100 dark:from-zinc-950 dark:via-slate-900 dark:to-zinc-900 p-6">
        <div className="w-[320px] h-[420px] relative">
          {browserArchiveOpen ? (
            <ArchiveView
              onSelectBrowserNote={(id) => {
                setBrowserNoteId(id);
                setBrowserArchiveOpen(false);
              }}
              onCloseBrowserArchive={() => setBrowserArchiveOpen(false)}
            />
          ) : (
            <StickyNoteView noteId={browserNoteId} />
          )}
        </div>
      </div>
    );
  }

  return <StickyNoteView noteId={initialNoteId} />;
}
