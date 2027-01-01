import type { TabAnchor, WrittenTab } from "@/lib/tabSync";

// Dans Electron (prod : app://stemcut, dev : serveur Vite), le preload expose
// l'URL du backend (port libre choisi au lancement) et un jeton à joindre à
// chaque appel. Hors Electron (navigateur), /api/* passe par le proxy Vite,
// sans jeton.
const backend =
  typeof window !== "undefined" ? window.electronAPI?.backend : undefined;
const API_BASE = backend?.url ?? "";
const API_TOKEN = backend?.token ?? "";

/** fetch vers le backend, avec le jeton d'authentification si présent. */
function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (API_TOKEN) headers.set("X-StemCut-Token", API_TOKEN);
  return fetch(`${API_BASE}${path}`, { ...init, headers });
}

/**
 * URL absolue utilisable directement par <audio> / wavesurfer, qui ne peuvent
 * pas envoyer d'en-têtes : le jeton passe en paramètre de requête.
 */
function mediaUrl(path: string): string {
  if (!API_TOKEN) return `${API_BASE}${path}`;
  const sep = path.includes("?") ? "&" : "?";
  return `${API_BASE}${path}${sep}token=${encodeURIComponent(API_TOKEN)}`;
}

export interface Job {
  job_id: string;
  created_at: number;
  has_original: boolean;
  stems_ready: boolean;
  size_bytes: number;
  size_mb: number;
  name?: string | null;
  favorite?: boolean;
  duration_s?: number | null;
  mode?: SeparationModeId;
}

/** Piste → URL de streaming, dans l'ordre d'affichage (4 ou 6 pistes selon le mode). */
export type Stems = Record<string, string>;

export type SeparationModeId = "fast" | "hq" | "six" | "studio";

export interface SeparationMode {
  id: SeparationModeId;
  stems: string[];
  /** Modèle déjà téléchargé : sinon ~download_mb Mo au premier usage. */
  cached: boolean;
  download_mb: number;
}

export async function getModes(): Promise<{
  default: SeparationModeId;
  modes: SeparationMode[];
}> {
  const res = await apiFetch(`/api/modes`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export interface DownloadPayload {
  blob: Blob;
  filename: string;
}

function getFilenameFromResponse(res: Response, fallback: string): string {
  const cd = res.headers.get("content-disposition") || "";
  const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    return decodeURIComponent(utf8Match[1]);
  }
  const asciiMatch = cd.match(/filename="?([^";]+)"?/i);
  if (asciiMatch?.[1]) {
    return asciiMatch[1];
  }
  return fallback;
}

export async function uploadFile(
  file: File,
  mode: SeparationModeId,
): Promise<{ job_id: string }> {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("mode", mode);
  const res = await apiFetch(`/api/input`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function importYoutube(
  url: string,
  mode: SeparationModeId,
): Promise<{ job_id: string }> {
  const formData = new FormData();
  formData.append("youtube_url", url);
  formData.append("mode", mode);
  const res = await apiFetch(`/api/input`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function getStems(
  jobId: string,
): Promise<{ stems: Stems; mode: SeparationModeId }> {
  const res = await apiFetch(`/api/tracks/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  const data: { stems: Stems; mode: SeparationModeId } = await res.json();
  // Le backend renvoie des chemins relatifs (/api/stream/...). Dans Electron la
  // page est servie depuis app://stemcut : il faut les préfixer par le backend
  // et y joindre le jeton.
  const stems = Object.fromEntries(
    Object.entries(data.stems).map(([k, p]) => [
      k,
      p.startsWith("/") ? mediaUrl(p) : p,
    ]),
  );
  return { stems, mode: data.mode };
}

export interface JobStatus {
  status: "queued" | "processing" | "completed" | "error";
  progress: number;
  /** Clé d'étape traduite côté front : home.progress.<step> */
  step?: string;
  params?: {
    percent?: number;
    device?: string;
    stem?: string;
    error?: string;
    /** Taille du modèle en cours de téléchargement (Mo) */
    size?: number;
  };
  /** Détail technique (erreurs) ou ancien message en clair (anciens jobs) */
  message: string;
}

/** Morceau de la file d'attente des imports (traités un par un). */
export interface QueueItem extends JobStatus {
  job_id: string;
  /** Nom du fichier, titre de la vidéo, ou lien tant que le titre est inconnu. */
  name: string | null;
  mode: SeparationModeId;
}

export async function getQueue(): Promise<QueueItem[]> {
  const res = await apiFetch(`/api/queue`);
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).items;
}

/** Un morceau terminé quitte seulement la liste ; en attente ou en échec, il est supprimé. */
export async function removeFromQueue(jobId: string): Promise<void> {
  const res = await apiFetch(`/api/queue/${jobId}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await res.text());
}

export async function retryImport(jobId: string): Promise<void> {
  const res = await apiFetch(`/api/queue/${jobId}/retry`, { method: "POST" });
  if (!res.ok) throw new Error(await res.text());
}

export async function getBpm(
  jobId: string,
): Promise<{ bpm: number; first_beat: number }> {
  const res = await apiFetch(`/api/bpm/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export interface MusicKey {
  /** Classe de hauteur de la tonique : 0 = do, 1 = do♯/ré♭… */
  tonic: number;
  mode: "major" | "minor";
  /** Nom anglais, ex. "A minor" */
  name: string;
  score: number;
  margin: number;
  /** false : résultat à prendre avec précaution (morceau modal, modulation…) */
  confident: boolean;
}

export async function getKey(jobId: string): Promise<MusicKey> {
  const res = await apiFetch(`/api/key/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function listJobs(): Promise<{ jobs: Job[] }> {
  const res = await apiFetch(`/api/jobs`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function renameJob(jobId: string, name: string): Promise<void> {
  const res = await apiFetch(`/api/jobs/${jobId}/name`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function setFavorite(
  jobId: string,
  favorite: boolean,
): Promise<void> {
  const res = await apiFetch(`/api/jobs/${jobId}/favorite`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite }),
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function deleteJob(jobId: string): Promise<void> {
  await apiFetch(`/api/jobs/${jobId}`, { method: "DELETE" });
}

export type ExportFormat = "mp3" | "wav";

/**
 * Exporte le mix tel qu'il est réglé dans le Mixer.
 * `gains` : gain linéaire par piste (1 = niveau d'origine, 0 = exclue),
 * mute et solo déjà appliqués.
 */
export async function exportMix(
  jobId: string,
  gains: Record<string, number>,
  semitones = 0,
  format: ExportFormat = "mp3",
): Promise<DownloadPayload> {
  const res = await apiFetch(`/api/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobId, gains, semitones, format }),
  });
  if (!res.ok) throw new Error(await res.text());
  return {
    blob: await res.blob(),
    filename: getFilenameFromResponse(
      res,
      `stemcut_mix_${jobId.slice(0, 8)}.${format}`,
    ),
  };
}

export async function exportDawPack(
  jobId: string,
  semitones = 0,
): Promise<DownloadPayload> {
  const res = await apiFetch(`/api/export/daw/${jobId}?semitones=${semitones}`);
  if (!res.ok) throw new Error(await res.text());
  return {
    blob: await res.blob(),
    filename: getFilenameFromResponse(
      res,
      `stemcut_daw_${jobId.slice(0, 8)}.zip`,
    ),
  };
}

/** Limite de transposition, en demi-tons (identique au backend). */
export const MAX_SEMITONES = 6;

/**
 * Pistes transposées de `semitones` demi-tons (batterie inchangée). Le premier
 * rendu d'un intervalle prend quelques secondes, les suivants sont en cache.
 */
export async function transposeStems(
  jobId: string,
  semitones: number,
): Promise<Stems> {
  const res = await apiFetch(`/api/transpose`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobId, semitones }),
  });
  if (!res.ok) throw new Error(await res.text());
  const data: { stems: Stems } = await res.json();
  return Object.fromEntries(
    Object.entries(data.stems).map(([k, p]) => [k, mediaUrl(p)]),
  );
}

export function stemStreamUrl(jobId: string, stem: string): string {
  return mediaUrl(`/api/stream/${jobId}/${stem}.mp3`);
}

// ── Tablature attachée à un morceau ───────────────────────────────────────────

export const TAB_EXTENSIONS = [".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".musicxml", ".mxl", ".xml"];

export interface TabMeta {
  filename: string;
  track: number | null;
  anchors: TabAnchor[];
}

/** Tablature du morceau, ou null s'il n'y en a pas. */
export async function getTab(
  jobId: string,
): Promise<{ data: Uint8Array; meta: TabMeta } | null> {
  const res = await apiFetch(`/api/jobs/${jobId}/tab`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await res.text());
  const meta: TabMeta = await res.json();
  const file = await apiFetch(`/api/jobs/${jobId}/tab/file`);
  if (!file.ok) throw new Error(await file.text());
  return { data: new Uint8Array(await file.arrayBuffer()), meta };
}

export async function uploadTab(jobId: string, file: File): Promise<TabMeta> {
  const body = new FormData();
  body.append("file", file);
  const res = await apiFetch(`/api/jobs/${jobId}/tab`, { method: "PUT", body });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function saveTabMeta(
  jobId: string,
  patch: Partial<Pick<TabMeta, "track" | "anchors">>,
): Promise<void> {
  const res = await apiFetch(`/api/jobs/${jobId}/tab`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(await res.text());
}

/** Instant (s) de chaque mesure dans le morceau, ou null si la tablature n'y ressemble pas. */
export async function alignTab(jobId: string, tab: WrittenTab): Promise<number[] | null> {
  const res = await apiFetch(`/api/jobs/${jobId}/tab/align`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(tab),
  });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).times;
}

// ── « Mes tablatures » : tablatures seules, sans morceau ──────────────────────

export interface SavedTab {
  id: string;
  filename: string;
  title: string;
  artist: string;
  track: number | null;
}

export async function listTabs(): Promise<SavedTab[]> {
  const res = await apiFetch(`/api/tabs`);
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).tabs;
}

export async function addTab(file: File, title: string, artist: string): Promise<SavedTab> {
  const body = new FormData();
  body.append("file", file);
  body.append("title", title);
  body.append("artist", artist);
  const res = await apiFetch(`/api/tabs`, { method: "POST", body });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function getSavedTabFile(id: string): Promise<Uint8Array> {
  const res = await apiFetch(`/api/tabs/${id}/file`);
  if (!res.ok) throw new Error(await res.text());
  return new Uint8Array(await res.arrayBuffer());
}

export async function saveTabTrack(id: string, track: number): Promise<void> {
  const res = await apiFetch(`/api/tabs/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ track }),
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function deleteTab(id: string): Promise<void> {
  const res = await apiFetch(`/api/tabs/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await res.text());
}
