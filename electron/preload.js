// Preload sandboxé (contextIsolation + sandbox) : la page n'a accès qu'à ce
// qui est exposé ici via contextBridge, jamais à ipcRenderer ni à Node.
const { contextBridge, ipcRenderer } = require("electron");

// URL du backend (port libre choisi au lancement) + jeton d'authentification.
const backend = ipcRenderer.sendSync("get-backend-config");

contextBridge.exposeInMainWorld("electronAPI", {
  backend,
  getStorageDir: () => ipcRenderer.invoke("get-storage-dir"),
  chooseStorageDir: () => ipcRenderer.invoke("choose-storage-dir"),
  openPath: (p) => ipcRenderer.invoke("open-path", p),
  saveDownload: (base64Data, filename) =>
    ipcRenderer.invoke("save-download", base64Data, filename),
  getDownloadsDir: () => ipcRenderer.invoke("get-downloads-dir"),
  migrateStorageData: (fromDir, toDir) =>
    ipcRenderer.invoke("migrate-storage-data", fromDir, toDir),
  tabLibrary: {
    status: () => ipcRenderer.invoke("tab-library-status"),
    choose: () => ipcRenderer.invoke("tab-library-choose"),
    refresh: () => ipcRenderer.invoke("tab-library-refresh"),
    forget: () => ipcRenderer.invoke("tab-library-forget"),
    search: (query) => ipcRenderer.invoke("tab-library-search", query),
    read: (file) => ipcRenderer.invoke("tab-library-read", file),
  },
  hasTabsToOpen: () => ipcRenderer.invoke("has-tabs-to-open"),
  takeTabsToOpen: () => ipcRenderer.invoke("take-tabs-to-open"),
  onTabsToOpen: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("tabs-to-open", listener);
    return () => ipcRenderer.removeListener("tabs-to-open", listener);
  },
});
