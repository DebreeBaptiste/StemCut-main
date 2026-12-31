// Bibliothèque de tablatures (dossier de l'utilisateur) et fichiers ouverts
// depuis le système. Gérés par le process principal d'Electron : absents dans
// un navigateur.

export interface TabLibraryStatus {
  /** Dossier choisi, ou null */
  dir: string | null;
  count: number;
  scanning: boolean;
  /** Dossier injoignable : disque débranché, dossier déplacé... */
  offline: boolean;
}

export interface TabLibraryHit {
  /** Chemin dans la bibliothèque */
  file: string;
  name: string;
}

export interface TabLibraryApi {
  status: () => Promise<TabLibraryStatus>;
  choose: () => Promise<TabLibraryStatus>;
  refresh: () => Promise<TabLibraryStatus>;
  forget: () => Promise<TabLibraryStatus>;
  search: (query: string) => Promise<{ total: number; results: TabLibraryHit[] }>;
  read: (
    file: string,
  ) => Promise<{ name: string; data: Uint8Array<ArrayBuffer> } | { error: "offline" | "missing" }>;
}

export interface OpenedTab {
  name: string;
  /** null : fichier illisible */
  data: Uint8Array<ArrayBuffer> | null;
}

export const tabLibrary =
  typeof window !== "undefined" ? window.electronAPI?.tabLibrary : undefined;
