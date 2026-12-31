import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useTranslations } from "use-intl";
import {
  ArrowLeft, ChevronRight, FileMusic, FolderOpen, FolderSearch, Guitar, RefreshCw, Search, Trash2, X,
} from "lucide-react";
import {
  addTab, deleteTab, getSavedTabFile, listTabs, saveTabTrack, TAB_EXTENSIONS, type SavedTab,
} from "@/lib/api";
import { tabLibrary, type TabLibraryHit, type TabLibraryStatus } from "@/lib/tabLibrary";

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
  const [library, setLibrary] = useState<TabLibraryStatus | null>(null);
  const [found, setFound] = useState<{ total: number; results: TabLibraryHit[] }>({ total: 0, results: [] });
  const [toOpen, setToOpen] = useState(true); // au montage : l'app a pu être lancée par un fichier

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

  // Fichiers ouverts depuis le système (double-clic)
  useEffect(() => window.electronAPI?.onTabsToOpen?.(() => setToOpen(true)), []);
  useEffect(() => {
    if (!toOpen || busy) return;
    setToOpen(false);
    window.electronAPI?.takeTabsToOpen?.().then((files) => {
      // Un fichier illisible part vide : « add » le signale comme les autres.
      if (files.length) void add(files.map((f) => new File(f.data ? [f.data] : [], f.name)));
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toOpen, busy]);

  useEffect(() => { tabLibrary?.status().then(setLibrary).catch(() => {}); }, []);
  const scanning = library?.scanning ?? false;
  useEffect(() => {
    if (!scanning) return;
    const timer = setInterval(() => { tabLibrary?.status().then(setLibrary).catch(() => {}); }, 500);
    return () => clearInterval(timer);
  }, [scanning]);

  const query = search.trim().toLowerCase();
  const libraryDir = library?.dir ?? null;
  // Pendant la lecture du dossier, les résultats se complètent au fur et à mesure.
  const libraryCount = library?.count ?? 0;
  useEffect(() => {
    if (!tabLibrary || !libraryDir || !query) {
      setFound({ total: 0, results: [] });
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      tabLibrary!.search(query).then((r) => { if (!stale) setFound(r); }).catch(() => {});
    }, 120);
    return () => { stale = true; clearTimeout(timer); };
  }, [query, libraryDir, libraryCount]);

  /** L'ouvre comme un fichier ajouté : elle rejoint « Mes tablatures ». */
  const openFromLibrary = async (hit: TabLibraryHit) => {
    if (!tabLibrary || busy) return;
    setError("");
    try {
      const tab = await tabLibrary.read(hit.file);
      if ("error" in tab) {
        // Dossier injoignable : déjà signalé sous le champ de recherche.
        if (tab.error === "missing") setError(t("libraryMissing", { name: hit.name }));
        setLibrary(await tabLibrary.status());
        return;
      }
      await add([new File([tab.data], tab.name)]);
    } catch {
      setError(t("openError", { name: hit.name }));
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
        {tabLibrary && library && !libraryDir && !opened && (
          <button onClick={() => { tabLibrary!.choose().then(setLibrary).catch(() => {}); }} title={t("libraryChooseTitle")}
            className="no-drag flex items-center gap-2 px-4 py-2 rounded-xl text-sm text-ink bg-control border border-line hover:bg-hover">
            <FolderSearch size={14} /> {t("libraryChoose")}
          </button>
        )}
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
        ) : tabs && tabs.length === 0 && !libraryDir ? (
          <div className="h-full flex items-center justify-center text-gray-500 text-sm">
            {t("dropHint")}
          </div>
        ) : (
          <div className="h-full overflow-y-auto">
            <div className="max-w-2xl mx-auto py-8 px-4">
              {(libraryDir || search || (tabs?.length ?? 0) >= SEARCH_FROM) && (
                <div className="relative mb-3">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
                  <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("searchPlaceholder")}
                    className="w-full bg-surface border border-line rounded-xl pl-8 pr-3 py-2 text-sm text-ink placeholder-gray-600 outline-none focus:border-violet-500/50" />
                </div>
              )}
              {library && libraryDir && (
                <div data-library className="flex items-center gap-1 mb-6 pl-3 text-xs text-gray-500">
                  <p className="flex-1 min-w-0 truncate" title={libraryDir}>
                    {library.offline
                      ? <span className="text-red-400">{t("libraryOffline")}</span>
                      : t(scanning ? "libraryScanning" : "libraryCount", { count: libraryCount })}
                  </p>
                  {([
                    [RefreshCw, t("libraryRefresh"), tabLibrary!.refresh, scanning],
                    [FolderOpen, t("libraryChange"), tabLibrary!.choose, false],
                    [X, t("libraryForget"), tabLibrary!.forget, false],
                  ] as const).map(([Icon, label, action, disabled]) => (
                    <button key={label} onClick={() => { action().then(setLibrary).catch(() => {}); }}
                      disabled={disabled} aria-label={label} title={label}
                      className="p-1.5 rounded-lg text-gray-500 hover:text-ink hover:bg-control disabled:hover:bg-transparent">
                      <Icon size={14} className={disabled ? "animate-spin" : ""} />
                    </button>
                  ))}
                </div>
              )}
              {tabs && shown.length === 0 && found.total === 0 && (query || !libraryDir) && (
                <p className="text-center py-10 text-gray-500 text-sm">{t("noMatch")}</p>
              )}
              {found.total > 0 && shown.length > 0 && (
                <h2 className="text-gray-500 text-xs font-semibold mb-2 pl-3">{t("myTabs")}</h2>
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
              {found.total > 0 && (
                <section className={shown.length ? "mt-6" : ""}>
                  <h2 className="text-gray-500 text-xs font-semibold mb-2 pl-3">{t("libraryResults")}</h2>
                  <ul className="rounded-2xl bg-surface border border-line overflow-hidden">
                    {found.results.map((hit) => (
                      <li key={hit.file} className="border-b border-line last:border-b-0">
                        <button onClick={() => void openFromLibrary(hit)} disabled={busy} title={hit.file}
                          className="w-full flex items-center gap-3 px-5 py-2.5 text-left hover:bg-hover">
                          <span className="flex-1 min-w-0 truncate text-ink text-sm">{hit.name}</span>
                          <span className="text-gray-500 text-xs uppercase flex-shrink-0">{hit.file.split(".").pop()}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {found.total > found.results.length && (
                    <p className="text-center py-4 text-gray-500 text-xs">
                      {t("libraryMore", { shown: found.results.length, total: found.total })}
                    </p>
                  )}
                </section>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
