// Dans Electron (prod : app://stemcut, dev : serveur Vite), on appelle le backend
// directement sur :8000 (CORS autorisé). window.__ELECTRON__ est posé par preload.js.
// Hors Electron (navigateur), /api/* passe par le proxy Vite.
const API_BASE =
  typeof window !== "undefined" &&
  (window as unknown as Record<string, unknown>).__ELECTRON__
    ? "http://localhost:8000"
    : "";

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
}

export interface Stems {
  vocals: string;
  drums: string;
  bass: string;
  other: string;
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

export async function uploadFile(file: File): Promise<{ job_id: string }> {
  const formData = new FormData();
  formData.append("file", file);
  const res = await fetch(`${API_BASE}/api/input`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function importYoutube(url: string): Promise<{ job_id: string }> {
  const formData = new FormData();
  formData.append("youtube_url", url);
  const res = await fetch(`${API_BASE}/api/input`, {
    method: "POST",
    body: formData,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function getStems(jobId: string): Promise<{ stems: Stems }> {
  const res = await fetch(`${API_BASE}/api/tracks/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  const data: { stems: Stems } = await res.json();
  // Le backend renvoie des chemins relatifs (/api/stream/...). Dans Electron la
  // page est servie depuis app://stemcut : il faut les préfixer par le backend.
  const stems = Object.fromEntries(
    Object.entries(data.stems).map(([k, p]) => [
      k,
      p.startsWith("/") ? `${API_BASE}${p}` : p,
    ]),
  ) as unknown as Stems;
  return { stems };
}

export interface JobStatus {
  status: "processing" | "completed" | "error";
  progress: number;
  /** Clé d'étape traduite côté front : home.progress.<step> */
  step?: string;
  params?: { percent?: number; device?: string; stem?: string; error?: string };
  /** Détail technique (erreurs) ou ancien message en clair (anciens jobs) */
  message: string;
}

export async function getStatus(jobId: string): Promise<JobStatus> {
  const res = await fetch(`${API_BASE}/api/status/${jobId}`);
  if (!res.ok) throw new Error("Status fetch failed");
  return res.json();
}

export async function getBpm(
  jobId: string,
): Promise<{ bpm: number; first_beat: number }> {
  const res = await fetch(`${API_BASE}/api/bpm/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function listJobs(): Promise<{ jobs: Job[] }> {
  const res = await fetch(`${API_BASE}/api/jobs`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function renameJob(jobId: string, name: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/jobs/${jobId}/name`, {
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
  const res = await fetch(`${API_BASE}/api/jobs/${jobId}/favorite`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite }),
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function deleteJob(jobId: string): Promise<void> {
  await fetch(`${API_BASE}/api/jobs/${jobId}`, { method: "DELETE" });
}

export async function exportMix(
  jobId: string,
  mutedStems: string[],
): Promise<DownloadPayload> {
  const res = await fetch(`${API_BASE}/api/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobId, muted_stems: mutedStems }),
  });
  if (!res.ok) throw new Error(await res.text());
  return {
    blob: await res.blob(),
    filename: getFilenameFromResponse(
      res,
      `stemcut_mix_${jobId.slice(0, 8)}.mp3`,
    ),
  };
}

export async function exportDawPack(jobId: string): Promise<DownloadPayload> {
  const res = await fetch(`${API_BASE}/api/export/daw/${jobId}`);
  if (!res.ok) throw new Error(await res.text());
  return {
    blob: await res.blob(),
    filename: getFilenameFromResponse(
      res,
      `stemcut_daw_${jobId.slice(0, 8)}.zip`,
    ),
  };
}

export function stemStreamUrl(jobId: string, stem: string): string {
  return `${API_BASE}/api/stream/${jobId}/${stem}.mp3`;
}
