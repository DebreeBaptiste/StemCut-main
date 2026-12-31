// Bibliothèque de tablatures : un dossier choisi par l'utilisateur, lu sur
// place. On ne retient que les chemins (rien n'est copié ni modifié) ; la
// recherche se fait sur le nom du fichier et de ses dossiers.
const fs = require("fs");
const path = require("path");

const TAB_EXTENSIONS = new Set([
  ".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".musicxml", ".mxl", ".xml",
]);
const TAB_MAX_BYTES = 20 * 1024 * 1024;
const MAX_RESULTS = 100;
const PARALLEL_READS = 8;
const byName = new Intl.Collator(undefined, { numeric: true });

const isTabFile = (file) => TAB_EXTENSIONS.has(path.extname(file).toLowerCase());

/** Minuscules, sans accents ni ponctuation : « AC/DC » se trouve avec « acdc » ou « ac dc ». */
function fold(text) {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’_.]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Contenu d'une tablature, pour la page. Lève une erreur si ce n'en est pas une. */
async function readTabFile(file) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile() || !isTabFile(file) || stat.size > TAB_MAX_BYTES) {
    throw new Error("Not a tab file");
  }
  return { name: path.basename(file), data: await fs.promises.readFile(file) };
}

class TabLibrary {
  /** indexFile : où garder la liste entre deux lancements. */
  constructor(indexFile) {
    this.indexFile = indexFile;
    this.dir = null;
    this.entries = [];
    this.scanning = null; // { found } pendant la lecture du dossier
    this.scanId = 0;
    this.offline = false;
    try {
      const saved = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      this.dir = saved.dir;
      this.complete = saved.complete;
      this.entries = saved.files.map(toEntry);
    } catch {
      // Pas encore de bibliothèque
    }
  }

  status() {
    // Lecture interrompue par la fermeture de l'app : on la reprend.
    if (this.dir && !this.complete && !this.scanning && !this.offline) void this.scan();
    return {
      dir: this.dir,
      count: this.scanning ? this.scanning.found : this.entries.length,
      scanning: !!this.scanning,
      offline: this.offline,
    };
  }

  setDir(dir) {
    this.scanId += 1; // abandonne une lecture en cours
    this.scanning = null;
    this.dir = dir;
    this.entries = [];
    this.complete = false;
    this.offline = false;
    if (dir) {
      this.save();
      void this.scan();
    } else {
      fs.rmSync(this.indexFile, { force: true });
    }
  }

  save() {
    const tmp = `${this.indexFile}.tmp`;
    const files = this.complete ? this.entries.map((e) => e.file) : [];
    fs.writeFileSync(tmp, JSON.stringify({ dir: this.dir, complete: this.complete, files }), "utf8");
    fs.renameSync(tmp, this.indexFile);
  }

  /** Relit le dossier. L'ancienne liste reste utilisable jusqu'à la fin. */
  async scan() {
    if (!this.dir || this.scanning) return;
    const id = ++this.scanId;
    const root = this.dir;
    const progress = (this.scanning = { found: 0 });
    const first = !this.complete;
    this.offline = false;
    const found = [];
    const queue = [""];
    let failed = false;

    const readOne = async (rel) => {
      const children = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
      for (const child of children) {
        if (child.name.startsWith(".")) continue; // dont les « ._ » de macOS
        const childRel = path.join(rel, child.name);
        if (child.isDirectory()) queue.push(childRel);
        else if (child.isFile() && isTabFile(child.name)) {
          const entry = toEntry(childRel);
          found.push(entry);
          // Premier passage : on peut déjà chercher dans ce qui est lu.
          if (first && id === this.scanId) this.entries.push(entry);
        }
      }
      progress.found = found.length;
    };

    while (queue.length && id === this.scanId) {
      const batch = queue.splice(-PARALLEL_READS);
      const results = await Promise.allSettled(batch.map(readOne));
      if (results.some((r) => r.status === "rejected")) {
        // Un sous-dossier illisible est ignoré ; un disque débranché arrête tout.
        failed = !(await isReadable(root));
        if (failed) break;
      }
    }
    if (id !== this.scanId) return;
    this.scanning = null;
    this.offline = failed;
    if (failed) return;
    this.entries = found;
    this.complete = true;
    this.save();
  }

  search(query) {
    const words = fold(query).split(" ").filter(Boolean);
    if (!words.length) return { total: 0, results: [] };
    const compact = words.join("");
    const hits = this.entries.filter(
      (e) => words.every((w) => e.text.includes(w)) || e.compact.includes(compact),
    );
    hits.sort((a, b) => byName.compare(a.name, b.name));
    return {
      total: hits.length,
      results: hits.slice(0, MAX_RESULTS).map(({ file, name }) => ({ file, name })),
    };
  }

  /** Fichier de la bibliothèque, ou { error } : "offline" (dossier absent) ou "missing". */
  async read(file) {
    // Seulement un chemin de la liste : la page ne peut pas lire autre chose.
    if (!this.dir || !this.entries.some((e) => e.file === file)) return { error: "missing" };
    try {
      const tab = await readTabFile(path.join(this.dir, file));
      this.offline = false;
      return tab;
    } catch {
      this.offline = !(await isReadable(this.dir));
      return { error: this.offline ? "offline" : "missing" };
    }
  }
}

function toEntry(file) {
  const name = path.basename(file, path.extname(file));
  const text = fold(file.slice(0, file.length - path.extname(file).length));
  return { file, name, text, compact: fold(name).replaceAll(" ", "") };
}

async function isReadable(dir) {
  try {
    await fs.promises.readdir(dir);
    return true;
  } catch {
    return false;
  }
}

module.exports = { TabLibrary, isTabFile, readTabFile };
