// Outil de conflits : pour chaque note modifiée des deux côtés, on montre les blocs en conflit
// (« Ma version » / « Version GitHub ») et on choisit en un clic. La synchro a déjà gardé notre
// version : ne rien faire est toujours sans danger.
import { App, Modal, Notice } from "obsidian";
import type { GitBase } from "./git";
import { asText, assemble, chunks, mergePreferOurs, type Chunk, type Conflict, type Pick } from "./conflicts";

export interface ConflictCtx {
  git: GitBase;
  /** Contenu actuel de la note dans le coffre (null si absente). */
  readNow: (path: string) => Promise<Uint8Array | null>;
  /** Écrit (ou supprime si null) la note dans le coffre. */
  write: (path: string, data: Uint8Array | null) => Promise<void>;
  /** Le conflit est traité : on l'oublie. */
  resolved: (c: Conflict) => Promise<void>;
  open: (path: string) => void;
}

const enc = (s: string) => new TextEncoder().encode(s);
const name = (p: string) => p.split("/").pop()!;
const CONTEXT = 2; // lignes communes montrées autour des blocs en conflit

/** Liste des conflits à vérifier. */
export class ConflictListModal extends Modal {
  constructor(app: App, readonly ctx: ConflictCtx, readonly list: () => Conflict[]) {
    super(app);
  }

  onOpen() {
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();
    el.addClass("cv-conflicts");
    const list = this.list();
    this.titleEl.setText(list.length ? `Conflits à vérifier (${list.length})` : "Aucun conflit");
    if (!list.length) {
      el.createEl("p", { text: "Tout est réglé ✅" });
      return;
    }
    el.createEl("p", {
      cls: "cv-muted",
      text: "Ces notes ont été modifiées ici et sur GitHub en même temps. La sauvegarde a gardé ta version : tu peux la laisser, ou reprendre ce qui venait de GitHub.",
    });
    for (const c of list) {
      const row = el.createDiv("cv-conflict-row");
      const left = row.createDiv("cv-conflict-name");
      left.createDiv({ text: name(c.path) });
      left.createDiv({ cls: "cv-muted", text: describe(c) });
      const b = row.createEl("button", { text: "Voir", cls: "mod-cta" });
      b.onclick = () => new ConflictModal(this.app, this.ctx, c, () => this.render()).open();
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

function describe(c: Conflict) {
  switch (c.kind) {
    case "text":
      return "Mêmes lignes modifiées des deux côtés";
    case "binary":
      return "Fichier modifié des deux côtés";
    case "deletedByThem":
      return "Supprimée sur GitHub, modifiée ici";
    case "deletedByUs":
      return "Supprimée ici, modifiée sur GitHub";
  }
}

/** Un conflit : choix bloc par bloc, ou d'un coup. */
export class ConflictModal extends Modal {
  private picks: Pick[] = [];

  constructor(app: App, readonly ctx: ConflictCtx, readonly c: Conflict, readonly onDone: () => void) {
    super(app);
  }

  async onOpen() {
    const { c, ctx } = this;
    const el = this.contentEl;
    el.addClass("cv-conflicts");
    this.titleEl.setText(name(c.path));
    el.createDiv({ cls: "cv-muted", text: c.path });
    const loading = el.createDiv({ cls: "cv-muted", text: "Chargement…" });
    const [ours, theirs, base, now] = await Promise.all([
      ctx.git.readAt(c.ours, c.path),
      ctx.git.readAt(c.theirs, c.path),
      c.base ? ctx.git.readAt(c.base, c.path) : Promise.resolve(null),
      ctx.readNow(c.path),
    ]);
    loading.remove();

    if (c.kind === "deletedByThem" || c.kind === "deletedByUs") {
      el.createEl("p", {
        text:
          c.kind === "deletedByThem"
            ? "Cette note a été supprimée sur GitHub (par un autre appareil), mais tu l'avais modifiée ici. Elle a été gardée."
            : "Tu avais supprimé cette note ici, mais elle a été modifiée sur GitHub. Elle a été remise.",
      });
      this.buttons([
        ["Garder la note", "mod-cta", async () => {}],
        ["La supprimer", "mod-warning", async () => ctx.write(c.path, null)],
        ["Ouvrir", "", async () => ctx.open(c.path), false],
      ]);
      return;
    }

    const o = asText(ours);
    const t = asText(theirs);
    const b = asText(base) ?? "";
    if (o === null || t === null) {
      el.createEl("p", { text: "Ce fichier (image, PDF…) a été modifié ici et sur GitHub. Ta version a été gardée." });
      this.buttons([
        ["Garder la mienne", "mod-cta", async () => {}],
        ["Prendre celle de GitHub", "", async () => ctx.write(c.path, theirs)],
      ]);
      return;
    }

    const parts = chunks(o, b, t);
    const nConflicts = parts.filter(p => "conflict" in p).length;
    this.picks = parts.filter(p => "conflict" in p).map(() => "ours" as Pick);
    const nowText = asText(now);
    if (nowText !== null && nowText !== mergePreferOurs(o, b, t).text) {
      el.createDiv({
        cls: "cv-warn",
        text: "⚠ La note a changé depuis. Appliquer des choix remplacera ces changements récents : garde « Tout garder à moi » pour ne rien perdre.",
      });
    }
    el.createEl("p", {
      cls: "cv-muted",
      text: nConflicts
        ? `${nConflicts} passage(s) modifié(s) des deux côtés. Pour chacun, choisis la version à garder.`
        : "Les deux versions se fusionnent sans conflit.",
    });

    const body = el.createDiv("cv-diff");
    let i = 0;
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k];
      if ("ok" in p) {
        this.context(body, p.ok, k === 0, k === parts.length - 1);
        continue;
      }
      this.block(body, p, i++);
    }

    this.buttons([
      ["Tout garder à moi", "", async () => {}],
      ["Tout prendre de GitHub", "", async () => ctx.write(c.path, enc(t))],
      ["Appliquer mes choix", "mod-cta", async () => ctx.write(c.path, enc(assemble(parts, this.picks)))],
    ]);
  }

  /** Lignes communes : seulement celles autour des blocs en conflit. */
  private context(parent: HTMLElement, lines: string[], first: boolean, last: boolean) {
    const box = parent.createDiv("cv-ctx");
    const head = first ? [] : lines.slice(0, CONTEXT);
    const tail = last ? [] : lines.slice(Math.max(head.length, lines.length - CONTEXT));
    const hidden = lines.length - head.length - tail.length;
    for (const l of head) box.createDiv({ cls: "cv-line", text: l || " " });
    if (hidden > 0) box.createDiv({ cls: "cv-muted cv-skip", text: `… ${hidden} ligne(s) identique(s) …` });
    for (const l of tail) box.createDiv({ cls: "cv-line", text: l || " " });
  }

  private block(parent: HTMLElement, p: Extract<Chunk, { conflict: unknown }>, i: number) {
    const box = parent.createDiv("cv-block");
    const sides = box.createDiv("cv-sides");
    const side = (title: string, lines: string[], key: Pick) => {
      const s = sides.createDiv({ cls: "cv-side", attr: { "data-side": key } });
      s.createDiv({ cls: "cv-side-title", text: title });
      const txt = s.createDiv("cv-side-text");
      if (!lines.length) txt.createDiv({ cls: "cv-muted", text: "(rien : lignes supprimées)" });
      for (const l of lines) txt.createDiv({ cls: "cv-line", text: l || " " });
      s.onclick = () => set(key);
      return s;
    };
    const mine = side("Ma version", p.conflict.ours, "ours");
    const gh = side("Version GitHub", p.conflict.theirs, "theirs");
    const row = box.createDiv("cv-choice");
    const btns: Record<Pick, HTMLButtonElement> = {
      ours: row.createEl("button", { text: "Garder la mienne" }),
      theirs: row.createEl("button", { text: "Prendre GitHub" }),
      both: row.createEl("button", { text: "Garder les deux" }),
    };
    const set = (k: Pick) => {
      this.picks[i] = k;
      for (const [key, b] of Object.entries(btns)) b.toggleClass("mod-cta", key === k);
      mine.toggleClass("cv-picked", k !== "theirs");
      gh.toggleClass("cv-picked", k !== "ours");
    };
    for (const [key, b] of Object.entries(btns)) b.onclick = () => set(key as Pick);
    set("ours");
  }

  private buttons(list: [string, string, () => Promise<void>, boolean?][]) {
    const row = this.contentEl.createDiv("cv-actions cv-modal-actions");
    for (const [text, cls, fn, closes = true] of list) {
      const b = row.createEl("button", { text, cls });
      b.onclick = async () => {
        b.disabled = true;
        try {
          await fn();
          if (!closes) return;
          await this.ctx.resolved(this.c);
          new Notice(`« ${name(this.c.path)} » réglé ✅`);
          this.close();
          this.onDone();
        } catch (e: any) {
          new Notice("Collab Vault : " + (e?.message ?? e));
        } finally {
          b.disabled = false;
        }
      };
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}
