// Conflits entre ce coffre et GitHub : la synchro ne bloque jamais (on garde notre version),
// mais chaque conflit est noté pour que la personne puisse choisir ensuite, bloc par bloc.
import { diff3Merge } from "node-diff3";

export type ConflictKind =
  /** Mêmes lignes modifiées des deux côtés (ou note créée des deux côtés). */
  | "text"
  /** Image, PDF… modifié des deux côtés. */
  | "binary"
  /** Supprimée sur GitHub, modifiée ici : on a gardé la note. */
  | "deletedByThem"
  /** Supprimée ici, modifiée sur GitHub : on a remis la note. */
  | "deletedByUs";

export interface Conflict {
  path: string;
  kind: ConflictKind;
  /** Commits d'où relire chaque version (rien n'est copié dans les réglages). */
  base: string | null;
  ours: string;
  theirs: string;
  at: number;
}

export type Chunk = { ok: string[] } | { conflict: { ours: string[]; theirs: string[] } };

const SEP = /\n/;

/** Découpe la fusion à trois en morceaux : communs, ou en conflit (ma version / celle de GitHub). */
export function chunks(ours: string, base: string, theirs: string): Chunk[] {
  const out: Chunk[] = [];
  for (const r of diff3Merge(ours, base, theirs, { excludeFalseConflicts: true, stringSeparator: SEP })) {
    if (r.ok) {
      const last = out[out.length - 1];
      if (last && "ok" in last) last.ok.push(...r.ok);
      else out.push({ ok: [...r.ok] });
    } else if (r.conflict) out.push({ conflict: { ours: r.conflict.a, theirs: r.conflict.b } });
  }
  return out;
}

export type Pick = "ours" | "theirs" | "both";

/** Recompose le texte selon les choix faits pour chaque bloc en conflit (dans l'ordre). */
export function assemble(parts: Chunk[], picks: Pick[]): string {
  const lines: string[] = [];
  let i = 0;
  for (const p of parts) {
    if ("ok" in p) {
      lines.push(...p.ok);
      continue;
    }
    const pick = picks[i++] ?? "ours";
    if (pick !== "theirs") lines.push(...p.conflict.ours);
    if (pick !== "ours") lines.push(...p.conflict.theirs);
  }
  return lines.join("\n");
}

/** Fusion à trois où notre version gagne sur les lignes en conflit (comme `git merge -X ours`). */
export function mergePreferOurs(ours: string, base: string, theirs: string): { text: string; clean: boolean } {
  const parts = chunks(ours, base, theirs);
  const clean = parts.every(p => "ok" in p);
  return { text: assemble(parts, []), clean };
}

/** Le contenu ressemble-t-il à du texte ? (pas d'octet nul, UTF-8 valide) */
export function asText(data: Uint8Array | null): string | null {
  if (!data) return null;
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

/** Ajoute des conflits à une liste existante (un seul par fichier : le plus récent). */
export function addConflicts(list: Conflict[], added: Conflict[]): Conflict[] {
  const byPath = new Map(list.map(c => [c.path, c]));
  for (const c of added) byPath.set(c.path, c);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}
