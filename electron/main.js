const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  protocol,
  net,
} = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const http = require("http");
const nodeNet = require("net");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const { TabLibrary, isTabFile, readTabFile } = require("./tab-library");

const ROOT = path.join(__dirname, "..");
const VITE_DEV_PORT = 5173;
// Port choisi au premier démarrage du backend (port libre, 127.0.0.1 uniquement)
// et jeton aléatoire régénéré à chaque lancement : le backend refuse tout appel
// /api/* sans ce jeton. Les deux sont transmis au frontend via le preload.
let backendPort = null;
const BACKEND_TOKEN = crypto.randomBytes(32).toString("hex");
const IS_DEV = !app.isPackaged;
// En dev, STEMCUT_USE_DIST=1 charge frontend/dist (build Vite) au lieu du
// serveur Vite — pratique pour tester le build de prod sans packager.
const USE_VITE_DEV_SERVER = IS_DEV && !process.env.STEMCUT_USE_DIST;
const FRONTEND_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "frontend-dist")
  : path.join(ROOT, "frontend", "dist");
const APP_ORIGIN = "app://stemcut";

// Le frontend (build Vite statique) est servi via app://stemcut/ : origine
// stable pour le CORS du backend, et pas de serveur HTTP local à lancer.
// Doit être appelé avant app.ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

let mainWindow;
let backendProcess;
let frontendProcess; // serveur Vite (dev uniquement)

// ── Config ────────────────────────────────────────────────────────────────────

function getConfigPath() {
  return path.join(app.getPath("userData"), "stemcut-config.json");
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(getConfigPath(), "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(data) {
  fs.writeFileSync(getConfigPath(), JSON.stringify(data, null, 2), "utf8");
}

function getStorageDir() {
  const config = loadConfig();
  return (
    config.storageDir || path.join(app.getPath("appData"), "StemCut", "storage")
  );
}

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

// ── Backend ───────────────────────────────────────────────────────────────────

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = nodeNet.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startBackend(storageDir) {
  const storage = storageDir || getStorageDir();
  // Au redémarrage (changement de dossier de stockage), on garde le même port :
  // le frontend déjà chargé continue de pointer dessus.
  if (backendPort === null) backendPort = await findFreePort();
  const backendEnv = {
    STEMCUT_STORAGE: storage,
    STEMCUT_PORT: String(backendPort),
    STEMCUT_TOKEN: BACKEND_TOKEN,
  };
  let cmd, args, cwd, env;

  if (IS_DEV) {
    const pythonBin =
      process.platform === "win32"
        ? path.join(".venv", "Scripts", "python.exe")
        : path.join(".venv", "bin", "python");
    cmd = path.join(ROOT, pythonBin);
    args = [
      "-m",
      "uvicorn",
      "main:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(backendPort),
    ];
    cwd = path.join(ROOT, "backend");
    env = {
      ...process.env,
      HOME: app.getPath("home"),
      TMPDIR: app.getPath("temp"),
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      ...backendEnv,
    };
  } else if (process.platform === "win32") {
    const binDir = path.join(
      process.resourcesPath,
      "backend-bin",
      "stemcut-backend",
    );
    cmd = path.join(binDir, "stemcut-backend.exe");
    args = [];
    cwd = binDir;
    env = { ...process.env, ...backendEnv };
  } else {
    const binDir = path.join(
      process.resourcesPath,
      "backend-bin",
      "stemcut-backend",
    );
    cmd = path.join(binDir, "stemcut-backend");
    args = [];
    cwd = binDir;
    env = {
      ...process.env,
      HOME: app.getPath("home"),
      TMPDIR: app.getPath("temp"),
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      ...backendEnv,
    };
  }

  backendProcess = spawn(cmd, args, { cwd, env });

  const stderrLines = [];
  backendProcess.stdout?.on("data", (d) =>
    process.stdout.write("[backend] " + d),
  );
  backendProcess.stderr.on("data", (d) => {
    process.stdout.write("[backend] " + d);
    stderrLines.push(d.toString());
    if (stderrLines.length > 30) stderrLines.shift();
  });

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const TIMEOUT = 60_000;

    const onExit = (code) => {
      const detail = stderrLines.join("").trim() || "Aucun détail disponible.";
      reject(new Error(`Le backend s'est arrêté (code ${code}).\n\n${detail}`));
    };
    const onError = (err) => {
      backendProcess.removeListener("exit", onExit);
      reject(
        new Error(
          `Impossible de démarrer le backend.\n\n${err.message}\n\nFichier attendu : ${cmd}`,
        ),
      );
    };
    backendProcess.once("exit", onExit);
    backendProcess.once("error", onError);

    const check = () => {
      if (Date.now() - start > TIMEOUT) {
        backendProcess.removeListener("exit", onExit);
        reject(
          new Error("Le backend n'a pas répondu dans le délai imparti (60s)."),
        );
        return;
      }
      http
        // "/" n'exige pas de jeton (seules les routes /api/* sont protégées)
        .get(`http://127.0.0.1:${backendPort}/`, () => {
          backendProcess.removeListener("exit", onExit);
          backendProcess.removeListener("error", onError);
          resolve();
        })
        .on("error", () => setTimeout(check, 500));
    };
    check();
  });
}

function waitForPort(port, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (Date.now() - start > timeout) {
        reject(
          new Error(`Le frontend n'a pas répondu dans le délai imparti (30s).`),
        );
        return;
      }
      http
        .get(`http://127.0.0.1:${port}`, () => resolve())
        .on("error", () => setTimeout(check, 500));
    };
    check();
  });
}

function registerAppProtocol() {
  const root = path.resolve(FRONTEND_DIR);
  protocol.handle("app", (request) => {
    const { pathname } = new URL(request.url);
    const rel = decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html";
    const filePath = path.resolve(root, rel);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      return new Response("Forbidden", { status: 403 });
    }
    return net.fetch(pathToFileURL(filePath).toString());
  });
}

// Retourne l'URL à charger dans la fenêtre.
async function startFrontend() {
  if (!USE_VITE_DEV_SERVER) {
    if (!fs.existsSync(path.join(FRONTEND_DIR, "index.html"))) {
      throw new Error(
        `Frontend introuvable : ${FRONTEND_DIR}\n\nLance "npm run build" dans frontend/.`,
      );
    }
    return `${APP_ORIGIN}/index.html`;
  }

  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  frontendProcess = spawn(npm, ["run", "dev"], {
    cwd: path.join(ROOT, "frontend"),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "" },
    shell: process.platform === "win32",
  });
  frontendProcess.stdout?.on("data", (d) =>
    process.stdout.write("[frontend] " + d),
  );
  frontendProcess.stderr?.on("data", (d) =>
    process.stdout.write("[frontend] " + d),
  );

  await waitForPort(VITE_DEV_PORT);
  return `http://127.0.0.1:${VITE_DEV_PORT}`;
}

async function createWindow() {
  console.log("Starting backend...");
  await startBackend();
  console.log("Backend ready.");

  console.log("Starting frontend...");
  const frontendUrl = await startFrontend();
  console.log("Frontend ready:", frontendUrl);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    icon: path.join(
      __dirname,
      "icons",
      process.platform === "darwin" ? "icon.icns" : "icon.png",
    ),
    webPreferences: {
      // La page n'a accès ni à Node ni à ipcRenderer : uniquement à l'API
      // minimale exposée par preload.js via contextBridge.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    show: false,
  });

  // Jamais de nouvelle fenêtre ni de navigation hors de l'app : les liens
  // externes (http/https) s'ouvrent dans le navigateur par défaut.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault();
  });

  mainWindow.loadURL(frontendUrl);
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// Ouvre la fenêtre, ou ramène au premier plan celle qui existe. Un double-clic
// et « activate » peuvent arriver ensemble : un seul démarrage à la fois.
let opening = null;
function openWindow() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (opening) return;
  opening = createWindow()
    .catch((err) => {
      const logPath = path.join(getStorageDir(), "stemcut.log");
      dialog.showErrorBox(
        "StemCut — Erreur au démarrage",
        `L'application n'a pas pu démarrer.\n\n${err.message}\n\nJournal : ${logPath}`,
      );
      app.quit();
    })
    .finally(() => {
      opening = null;
    });
}

function killAll() {
  if (backendProcess) backendProcess.kill();
  if (frontendProcess) frontendProcess.kill();
}

// ── IPC handlers ──────────────────────────────────────────────────────────────

// Origines autorisées à parler au process principal : le frontend packagé,
// et le serveur Vite en développement.
function isTrustedUrl(url) {
  try {
    const u = new URL(url);
    // Pas u.origin : pour un schéma non standard comme app://, Node renvoie "null".
    if (u.protocol === "app:" && u.host === "stemcut") return true;
    return (
      USE_VITE_DEV_SERVER &&
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      u.port === String(VITE_DEV_PORT)
    );
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  const url = event.senderFrame?.url ?? "";
  if (!isTrustedUrl(url)) {
    throw new Error(`IPC refusé depuis une origine non autorisée : ${url}`);
  }
}

// Enregistre un handler IPC qui rejette les appels d'origines non autorisées.
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedSender(event);
    return fn(event, ...args);
  });
}

// Lu de façon synchrone par preload.js au chargement de la page.
ipcMain.on("get-backend-config", (event) => {
  try {
    assertTrustedSender(event);
    event.returnValue = {
      url: `http://127.0.0.1:${backendPort}`,
      token: BACKEND_TOKEN,
    };
  } catch {
    event.returnValue = null;
  }
});

handle("get-storage-dir", () => getStorageDir());

handle("choose-storage-dir", async () => {
  const oldDir = getStorageDir();
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"],
    title: "Choisir le répertoire de stockage",
    defaultPath: oldDir,
  });
  if (result.canceled || !result.filePaths.length) return null;

  const newDir = result.filePaths[0];
  const config = loadConfig();
  config.storageDir = newDir;
  saveConfig(config);

  // Restart backend with new storage dir
  if (backendProcess) {
    backendProcess.kill();
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  await startBackend(newDir);

  return { newDir, oldDir };
});

// Limité au dossier de stockage : shell.openPath sur un chemin arbitraire
// pourrait lancer un exécutable.
handle("open-path", (_event, filePath) => {
  const storage = path.resolve(getStorageDir());
  const target = path.resolve(String(filePath));
  if (target !== storage && !target.startsWith(storage + path.sep)) {
    throw new Error("Chemin non autorisé.");
  }
  return shell.openPath(target);
});

handle("get-downloads-dir", () => app.getPath("downloads"));

handle("save-download", async (_event, base64Data, filename) => {
  const downloadsDir = app.getPath("downloads");
  // basename : un nom comme "../../x" ne doit pas sortir du dossier Téléchargements
  const safeName = path.basename(String(filename)) || "stemcut-export";
  const targetPath = path.join(downloadsDir, safeName);
  const buffer = Buffer.from(base64Data, "base64");
  fs.writeFileSync(targetPath, buffer);
  return targetPath;
});

handle("migrate-storage-data", async (_event, fromDir, toDir) => {
  if (!fromDir || !toDir) {
    throw new Error("Dossiers source et destination requis.");
  }

  const source = path.resolve(String(fromDir));
  const target = path.resolve(String(toDir));

  if (source === target) {
    return { movedJobs: 0, source, target };
  }
  if (!fs.existsSync(source)) {
    throw new Error(`Dossier source introuvable: ${source}`);
  }

  fs.mkdirSync(target, { recursive: true });

  const jobDirs = fs
    .readdirSync(source, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  let movedJobs = 0;
  for (const jobName of jobDirs) {
    const srcJob = path.join(source, jobName);
    const dstJob = path.join(target, jobName);
    if (jobName === "tabs") {
      // « Mes tablatures » : complète la liste si le dossier cible en a déjà une
      copyDirRecursive(srcJob, dstJob);
      continue;
    }
    if (!fs.existsSync(dstJob)) {
      copyDirRecursive(srcJob, dstJob);
      movedJobs += 1;
    }
  }

  return { movedJobs, source, target };
});

// ── Bibliothèque de tablatures ────────────────────────────────────────────────

let tabLibrary = null;
function getTabLibrary() {
  tabLibrary ??= new TabLibrary(
    path.join(app.getPath("userData"), "tab-library.json"),
  );
  return tabLibrary;
}

handle("tab-library-status", () => getTabLibrary().status());
handle("tab-library-search", (_event, query) =>
  getTabLibrary().search(String(query)),
);
handle("tab-library-read", (_event, file) => getTabLibrary().read(String(file)));
handle("tab-library-refresh", () => {
  void getTabLibrary().scan();
  return getTabLibrary().status();
});
handle("tab-library-forget", () => {
  getTabLibrary().setDir(null);
  return getTabLibrary().status();
});
handle("tab-library-choose", async () => {
  const library = getTabLibrary();
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"],
    defaultPath: library.dir ?? undefined,
  });
  if (!result.canceled && result.filePaths.length) {
    library.setDir(result.filePaths[0]);
  }
  return library.status();
});

// ── Tablatures ouvertes depuis le Finder ou l'Explorateur ─────────────────────

let filesToOpen = [];

function openTabFiles(files) {
  const tabs = files.filter(isTabFile);
  filesToOpen.push(...tabs);
  if (!app.isReady()) return; // au lancement : la page les demandera
  openWindow();
  if (tabs.length) mainWindow?.webContents.send("tabs-to-open");
}

handle("has-tabs-to-open", () => filesToOpen.length > 0);
handle("take-tabs-to-open", async () => {
  const files = filesToOpen;
  filesToOpen = [];
  return Promise.all(
    files.map((file) =>
      readTabFile(file).catch(() => ({ name: path.basename(file), data: null })),
    ),
  );
});

// macOS ; peut arriver avant « ready »
app.on("open-file", (event, file) => {
  event.preventDefault();
  openTabFiles([file]);
});

// ── App lifecycle ─────────────────────────────────────────────────────────────

app.setName("StemCut");

// Windows : le double-clic relance l'app avec le fichier en argument. La
// seconde instance passe la main à la première et s'arrête.
const isFirstInstance =
  process.platform === "darwin" || app.requestSingleInstanceLock();
if (process.platform !== "darwin") {
  openTabFiles(process.argv.slice(1));
  app.on("second-instance", (_event, argv, cwd) => {
    openTabFiles(argv.slice(1).map((arg) => path.resolve(cwd, arg)));
  });
}
if (!isFirstInstance) app.quit();

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  if (process.platform === "darwin") {
    app.dock.setIcon(path.join(__dirname, "icons", "icon.png"));
  }
  registerAppProtocol();
  openWindow();
});

app.on("window-all-closed", () => {
  killAll();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", killAll);

app.on("activate", () => {
  if (app.isReady() && !mainWindow) openWindow();
});
