import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useTranslations } from "use-intl";
import { ArrowLeft, ChevronRight, FileMusic, Guitar, Search, Trash2 } from "lucide-react";
import {
  addTab, deleteTab, getSavedTabFile, listTabs, saveTabTrack, TAB_EXTENSIONS, type SavedTab,
} from "@/lib/api";

const TabPlayer = lazy(() => import("@/components/TabPlayer"));

const SEARCH_FROM = 8;

const tabName = (tab: SavedTab) => tab.title || tab.filename;

/** « Mes tablatures » et leur lecteur autonome : le synthé, sans morceau séparé. */
export default function TabsPage() {
  const navigate = useNavigate();
  const t = useTranslations("tabs");
  const [tabs, setTabs] = useState<SavedTab[] | null>(null);
  const [opened, setOpened] = useState<{ data: Uint8Array; tab: SavedTab } | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [listFailed, setListFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setTabs(await listTabs());
      setListFailed(false);
    } catch {
      setTabs((prev) => prev ?? []);
      setListFailed(true);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  /** Ajoute les fichiers à la liste ; un fichier seul est ouvert aussitôt. */
  const add = async (files: File[]) => {
    if (!files.length || busy) return;
    setBusy(true);
    setError("");
    const failed: string[] = [];
    let last: { data: Uint8Array; tab: SavedTab } | null = null;
    try {
      const { importer } = await import("@coderline/alphatab");
      for (const file of files) {
        try {
          const data = new Uint8Array(await file.arrayBuffer());
          // Lu d'abord : un fichier invalide n'entre pas dans la liste.
          const score = importer.ScoreLoader.loadScoreFromBytes(data.slice());
          last = { data, tab: await addTab(file, score.title, score.artist) };
        } catch {
          failed.push(file.name);
        }
      }
      if (files.length === 1 && last) setOpened(last);
      if (failed.length) setError(t("addError", { files: failed.join(", ") }));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const open = async (tab: SavedTab) => {
    setError("");
    try {
      setOpened({ data: await getSavedTabFile(tab.id), tab });
    } catch {
      setError(t("openError", { name: tabName(tab) }));
    }
  };

  const remove = async (tab: SavedTab) => {
    try {
      await deleteTab(tab.id);
    } catch {
      setError(t("removeError", { name: tabName(tab) }));
    }
    await refresh();
  };

  const close = () => {
    setOpened(null);
    setError("");
    void refresh(); // la dernière ouverte passe en tête, avec sa piste
  };

  const query = search.trim().toLowerCase();
  const shown = (tabs ?? []).filter((tab) =>
    `${tab.title} ${tab.artist} ${tab.filename}`.toLowerCase().includes(query),
  );

  return (
    <div className="h-screen flex flex-col" style={{ background: "var(--bg)" }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); void add([...e.dataTransfer.files]); }}>
      <header className="flex items-center gap-4 px-6 py-4 flex-shrink-0"
        style={{ borderBottom: "1px solid var(--line)", paddingTop: "48px" }}>
        <button onClick={() => (opened ? close() : navigate("/"))}
          aria-label={opened ? t("myTabs") : t("back")} title={opened ? t("myTabs") : t("back")}
          className="no-drag p-2 rounded-lg text-gray-400 hover:text-ink hover:bg-control">
          <ArrowLeft size={18} />
        </button>
        <h1 className="flex-1 text-ink font-semibold text-sm">{t("myTabs")}</h1>
        <label className="no-drag cursor-pointer flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-white"
          style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)", opacity: busy ? 0.6 : 1 }}>
          <FileMusic size={14} /> {t("add")}
          <input type="file" multiple accept={TAB_EXTENSIONS.join(",")} className="hidden" disabled={busy}
            onChange={(e) => { void add([...(e.target.files ?? [])]); e.target.value = ""; }} />
        </label>
      </header>

      {(error || listFailed) && (
        <p role="alert" className="px-6 py-2 text-red-400 text-xs flex-shrink-0">
          {error || t("loadListError")}
        </p>
      )}

      <div className="flex-1 min-h-0">
        {opened ? (
          <Suspense fallback={null}>
            <TabPlayer key={opened.tab.id} data={opened.data} filename={opened.tab.filename}
              initialTrack={opened.tab.track}
              onTrackChange={(track) => { saveTabTrack(opened.tab.id, track).catch(() => {}); }}
              onClose={close} />
          </Suspense>
        ) : tabs && tabs.length === 0 ? (
          <div className="h-full flex items-center justify-center text-gray-500 text-sm">
            {t("dropHint")}
          </div>
        ) : (
          <div className="h-full overflow-y-auto">
            <div className="max-w-2xl mx-auto py-8 px-4">
              {(tabs?.length ?? 0) >= SEARCH_FROM && (
                <div className="relative mb-5">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
                  <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("searchPlaceholder")}
                    className="w-full bg-surface border border-line rounded-xl pl-8 pr-3 py-2 text-sm text-ink placeholder-gray-600 outline-none focus:border-violet-500/50" />
                </div>
              )}
              {tabs && shown.length === 0 && (
                <p className="text-center py-10 text-gray-500 text-sm">{t("noMatch")}</p>
              )}
              <ul className="flex flex-col gap-2">
                {shown.map((tab) => (
                  <li key={tab.id} data-tab={tab.id}
                    className="flex items-center rounded-2xl pr-4 transition-colors bg-surface hover:bg-hover border border-line">
                    <button onClick={() => void open(tab)} className="flex-1 min-w-0 flex items-center gap-4 px-5 py-4 text-left">
                      <span className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 text-white"
                        style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)" }}>
                        <Guitar size={18} />
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="block text-ink font-medium text-sm truncate">{tabName(tab)}</span>
                        <span className="block text-gray-500 text-xs mt-0.5 truncate">
                          {[tab.artist, tab.title && tab.filename].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      <ChevronRight size={18} className="text-gray-600 flex-shrink-0" />
                    </button>
                    <button onClick={() => void remove(tab)} aria-label={t("remove", { name: tabName(tab) })}
                      title={t("removeTitle")}
                      className="p-1.5 rounded-lg text-gray-600 hover:text-red-400 hover:bg-red-400/10 transition-colors">
                      <Trash2 size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
