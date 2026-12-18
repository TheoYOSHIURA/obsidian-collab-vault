// Mise à jour automatique : depuis la dernière release GitHub, ou quand la synchro git du
// coffre apporte une version plus récente du plugin. Jamais de retour en arrière (un build
// de développement plus récent que la release est gardé).

export const RELEASE_API = "https://api.github.com/repos/TheoYOSHIURA/obsidian-collab-vault/releases/latest";
const FILES = ["main.js", "styles.css", "manifest.json"] as const; // manifest en dernier

export interface UpdateIO {
  /** Dossier du plugin, relatif au coffre. */
  dir: string;
  getJson(url: string): Promise<any>;
  getBytes(url: string): Promise<ArrayBuffer>;
  read(path: string): Promise<string | null>;
  write(path: string, data: ArrayBuffer): Promise<void>;
}

/** a > b pour des versions « 1.2.3 » (parties manquantes = 0). */
export function newer(a: string, b: string) {
  const pa = a.split(".").map(n => parseInt(n, 10) || 0);
  const pb = b.split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/** Version du plugin actuellement sur le disque (peut venir d'un pull git). */
export async function diskVersion(io: UpdateIO): Promise<string | null> {
  try {
    const raw = await io.read(`${io.dir}/manifest.json`);
    return raw ? (JSON.parse(raw).version ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Installe la dernière release si elle est plus récente que `current` et que ce qui est déjà
 * sur le disque. Renvoie la version installée, ou null s'il n'y avait rien à faire.
 */
export async function installLatest(io: UpdateIO, id: string, current: string): Promise<string | null> {
  const rel = await io.getJson(RELEASE_API);
  const tag = String(rel?.tag_name ?? "").replace(/^v/, "");
  if (!tag || rel.draft || rel.prerelease || !newer(tag, current)) return null;
  const disk = await diskVersion(io);
  if (disk && !newer(tag, disk)) return null;

  const urls = new Map<string, string>((rel.assets ?? []).map((a: any) => [a.name, a.browser_download_url]));
  if (!urls.has("main.js") || !urls.has("manifest.json")) return null;
  // Tout est téléchargé et vérifié avant d'écrire quoi que ce soit.
  const data = new Map<string, ArrayBuffer>();
  for (const f of FILES) {
    const url = urls.get(f);
    if (url) data.set(f, await io.getBytes(url));
  }
  const manifest = JSON.parse(new TextDecoder().decode(data.get("manifest.json")));
  if (manifest.id !== id || manifest.version !== tag) throw new Error(`release ${tag} : manifest inattendu`);
  if (!data.get("main.js")!.byteLength) throw new Error(`release ${tag} : main.js vide`);
  for (const f of FILES) {
    const d = data.get(f);
    if (d) await io.write(`${io.dir}/${f}`, d);
  }
  return tag;
}
