// Fusion de deux versions du coffre qui ne perd rien, commune à l'ordinateur et au téléphone.
// Travaille sur les objets git, sans toucher au disque : les notes ouvertes ne voient que le résultat.
import { conflictPath, isText, merge3 } from "./session";

export interface TreeEntry {
  mode: string;
  path: string;
  oid: string;
  type: string; // blob, tree ou commit (sous-module)
}

/** Accès aux objets git (programme `git` ou isomorphic-git). */
export interface ObjectStore {
  readTree(oid: string): Promise<TreeEntry[]>;
  readBlob(oid: string): Promise<Uint8Array>;
  writeBlob(data: Uint8Array): Promise<string>;
  writeTree(entries: TreeEntry[]): Promise<string>;
}

/** Un conflit résolu sans perte, à signaler. `copy` : fichier qui contient l'autre version. */
export interface Conflict {
  path: string;
  /** null : note supprimée d'un côté et modifiée de l'autre, la version modifiée est gardée. */
  copy: string | null;
}

/** Nom donné à la version venue de GitHub dans les copies « (conflit GitHub …) ». */
export const REMOTE_NAME = "GitHub";

/** Fichiers fusionnés ligne par ligne. Les autres (images, PDF…) ne sont jamais traités comme du texte. */
const LINES = /\.(json|css|js|ts|html|xml|ya?ml|gitignore|gitattributes)$/i;
const canMergeLines = (path: string) => isText(path) || LINES.test(path);
/** Texte libre : en cas de conflit on peut garder les lignes sans conflit des deux côtés. Pas un .canvas (JSON). */
const isProse = (path: string) => /\.(md|txt|csv)$/i.test(path);
/** Réglages (.obsidian, .collab…) : pas de copie, elle ne servirait à personne. */
const isHidden = (path: string) => path.split("/").some(s => s.startsWith("."));

const same = (a?: TreeEntry, b?: TreeEntry) => (a && b ? a.oid === b.oid && a.mode === b.mode : !a && !b);
const isTree = (e?: TreeEntry) => e?.type === "tree";

function decode(data: Uint8Array): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null; // pas du texte
  }
}

/**
 * Fusionne trois arbres git. En conflit, notre version reste dans la note et l'autre va dans une
 * copie à côté ; une note supprimée d'un côté et modifiée de l'autre est gardée.
 */
export async function mergeTrees(
  store: ObjectStore,
  ours: string,
  base: string | null,
  theirs: string,
): Promise<{ tree: string; conflicts: Conflict[] }> {
  const conflicts: Conflict[] = [];

  const list = async (e?: TreeEntry) => (e?.type === "tree" ? store.readTree(e.oid) : []);

  async function mergeLines(path: string, o: TreeEntry, b: TreeEntry | undefined, t: TreeEntry) {
    if (!canMergeLines(path) || [o, t].some(e => e.mode === "120000")) return null;
    if (b?.type !== "blob") return null;
    const [ot, bt, tt] = (await Promise.all([o, b, t].map(e => store.readBlob(e.oid)))).map(decode);
    if (ot === null || bt === null || tt === null) return null;
    const m = merge3(ot, bt, tt, true);
    if (!m.clean && !(isProse(path) && !isHidden(path))) return null;
    return { clean: m.clean, entry: { ...o, oid: await store.writeBlob(new TextEncoder().encode(m.text)) } };
  }

  async function mergeDir(prefix: string, o?: TreeEntry, b?: TreeEntry, t?: TreeEntry): Promise<string | null> {
    const [os, bs, ts] = await Promise.all([list(o), list(b), list(t)]);
    const [om, bm, tm] = [os, bs, ts].map(l => new Map(l.map(e => [e.path, e])));
    const names = new Set([...om.keys(), ...bm.keys(), ...tm.keys()]);
    const out: TreeEntry[] = [];
    const taken = new Set([...names].map(n => n.toLowerCase()));

    const keepBoth = (path: string, mine: TreeEntry, other: TreeEntry) => {
      out.push(mine);
      if (isHidden(path) || other.type === "commit") return;
      let copy = "";
      for (let n = 1; !copy || taken.has(copy.toLowerCase()); n++) copy = conflictPath(other.path, REMOTE_NAME, n);
      taken.add(copy.toLowerCase());
      out.push({ ...other, path: copy });
      conflicts.push({ path, copy: prefix + copy });
    };

    for (const name of names) {
      const [oe, be, te] = [om.get(name), bm.get(name), tm.get(name)];
      const path = prefix + name;
      let keep: TreeEntry | undefined;
      if (same(oe, te) || same(te, be)) keep = oe;
      else if (same(oe, be)) keep = te;
      else if ((isTree(oe) || !oe) && (isTree(te) || !te)) {
        const oid = await mergeDir(path + "/", oe, isTree(be) ? be : undefined, te);
        if (oid) keep = { mode: "040000", path: name, type: "tree", oid };
      } else if (oe && te) {
        const m = oe.type === "blob" && te.type === "blob" ? await mergeLines(path, oe, be, te) : null;
        if (m?.clean) keep = m.entry;
        else {
          keepBoth(path, m?.entry ?? oe, te);
          continue;
        }
      } else {
        // Supprimé d'un côté, modifié de l'autre : on garde la version modifiée.
        keep = oe ?? te;
        if (!isHidden(path)) conflicts.push({ path, copy: null });
      }
      if (keep) out.push(keep);
    }
    return out.length || !prefix ? store.writeTree(out) : null;
  }

  const root = (oid: string): TreeEntry => ({ mode: "040000", path: "", type: "tree", oid });
  const tree = await mergeDir("", root(ours), base ? root(base) : undefined, root(theirs));
  return { tree: tree!, conflicts };
}
