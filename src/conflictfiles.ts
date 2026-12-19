// Copies « Note (conflit GitHub 2026-12-19 17h05).md » : reconnues à leur nom, donc visibles sur
// tous les appareils et après un redémarrage, sans rien enregistrer à part.

export interface ConflictCopy {
  copy: string;
  /** Note d'origine. */
  path: string;
  /** D'où vient la version mise de côté : « GitHub » ou le nom d'un appareil. */
  from: string;
  /** Date lisible, ex. « 2026-12-19 17h05 ». */
  date: string;
}

const COPY = /^(.+) \(conflit (.+) (\d{4}-\d\d-\d\d \d\dh\d\d)(?: \d+)?\)(\.[^./]+)?$/;

export function parseConflictCopy(copy: string): ConflictCopy | null {
  const slash = copy.lastIndexOf("/") + 1;
  const m = copy.slice(slash).match(COPY);
  return m ? { copy, path: copy.slice(0, slash) + m[1] + (m[4] ?? ""), from: m[2], date: m[3] } : null;
}

/** Nom d'une copie qu'on décide de garder pour de bon (elle quitte la liste des conflits). */
export function keptCopyPath(c: ConflictCopy, exists: (p: string) => boolean): string {
  const slash = c.path.lastIndexOf("/") + 1;
  const dot = c.path.lastIndexOf(".");
  const [stem, ext] = dot > slash ? [c.path.slice(0, dot), c.path.slice(dot)] : [c.path, ""];
  for (let n = 1; ; n++) {
    const p = `${stem} (autre version ${c.date}${n > 1 ? " " + n : ""})${ext}`;
    if (!exists(p)) return p;
  }
}

/** Partie différente de deux textes (sans les lignes identiques du début et de la fin), pour l'aperçu. */
export function differingLines(a: string, b: string): [string[], string[]] {
  const x = a.replace(/\r/g, "").split("\n");
  const y = b.replace(/\r/g, "").split("\n");
  const min = Math.min(x.length, y.length);
  let pre = 0;
  while (pre < min && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < min - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  return [x.slice(pre, x.length - suf), y.slice(pre, y.length - suf)];
}

/** Message affiché quand des conflits viennent d'être résolus. */
export function conflictMessage(list: { path: string; copy: string | null }[]): string {
  const name = (p: string) => `« ${p.split("/").pop()!.replace(/\.md$/, "")} »`;
  const two = list.filter(c => c.copy);
  const kept = list.filter(c => !c.copy);
  const out: string[] = [];
  if (two.length === 1) out.push(`${name(two[0].path)} a été modifié à deux endroits : les 2 versions ont été gardées.`);
  else if (two.length) out.push(`${two.length} fichiers ont été modifiés à deux endroits : les 2 versions de chacun ont été gardées.`);
  if (kept.length === 1) out.push(`${name(kept[0].path)} a été supprimé sur un appareil mais modifié sur un autre : il a été gardé.`);
  else if (kept.length) {
    const more = kept.length > 5 ? "…" : "";
    out.push(`${kept.length} fichiers supprimés sur un appareil mais modifiés sur un autre ont été gardés : ${kept.slice(0, 5).map(k => name(k.path)).join(", ")}${more}`);
  }
  return out.join("\n");
}
