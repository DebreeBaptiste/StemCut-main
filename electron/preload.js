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
});
