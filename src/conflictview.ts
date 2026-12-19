// Écran « Conflits » : compare les deux versions d'une note et laisse choisir. Pensé d'abord pour le téléphone.
import { App, Modal, Notice, TFile } from "obsidian";
import { ConflictCopy, differingLines, keptCopyPath, parseConflictCopy } from "./conflictfiles";
import { isText } from "./session";

const PREVIEW_LINES = 12;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

/** Conflits en attente dans le coffre. */
export function listConflicts(app: App): ConflictCopy[] {
  return app.vault
    .getFiles()
    .map(f => parseConflictCopy(f.path))
    .filter((c): c is ConflictCopy => !!c)
    .sort((a, b) => b.date.localeCompare(a.date) || a.path.localeCompare(b.path));
}

export class ConflictsModal extends Modal {
  private busy = false;

  constructor(app: App, readonly onChange: () => void) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("cv-conflicts");
    void this.render();
  }
  onClose() {
    this.contentEl.empty();
  }

  private file(path: string) {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  private async render() {
    const list = listConflicts(this.app);
    // Construit à part puis affiché d'un coup : pas de clignotement ni de saut de défilement.
    const el = createDiv();
    el.createEl("h3", { text: "Conflits" });
    if (!list.length) {
      el.createEl("p", { text: "✅ Aucun conflit : il n'y a rien à vérifier." });
    } else {
      el.createEl("p", {
        cls: "cv-muted",
        text: "Ces fichiers ont été modifiés à deux endroits en même temps. Les deux versions sont gardées : choisis celle que tu veux. La version écartée va dans la corbeille.",
      });
    }
    for (const c of list) await this.card(el, c);
    this.contentEl.empty();
    this.contentEl.append(...Array.from(el.childNodes));
  }

  private async card(parent: HTMLElement, c: ConflictCopy) {
    const note = this.file(c.path);
    const copy = this.file(c.copy);
    if (!copy) return;
    const card = parent.createDiv("cv-card");
    card.createDiv({ cls: "cv-conflict-title", text: c.path.split("/").pop()!.replace(/\.md$/, "") });
    const dir = c.path.split("/").slice(0, -1).join("/");
    card.createDiv({ cls: "cv-muted", text: [dir, c.date].filter(Boolean).join(" · ") });

    const current = this.version(card, "Version actuelle", note);
    const other = this.version(card, `Autre version (${c.from})`, copy);
    if (!note) {
      current.setText("Le fichier d'origine n'existe plus (supprimé ou renommé).");
      await this.preview(other, copy);
    } else if (isText(c.path)) {
      const [a, b] = differingLines(await this.app.vault.read(note), await this.app.vault.read(copy));
      if (!a.length && !b.length) {
        current.setText("Les deux versions sont identiques.");
        other.setText("Les deux versions sont identiques.");
      } else {
        this.lines(current, a);
        this.lines(other, b);
      }
    } else {
      await this.preview(current, note);
      await this.preview(other, copy);
    }

    const actions = card.createDiv("cv-choices");
    const button = (text: string, done: string, fn: () => Promise<unknown>) => {
      const b = actions.createEl("button", { text });
      b.onclick = async () => {
        if (this.busy) return;
        this.busy = true;
        actions.querySelectorAll("button").forEach(x => (x.disabled = true));
        try {
          await fn();
          new Notice(done);
        } catch (e: any) {
          console.error("[collab-vault] conflit", e);
          new Notice("Collab Vault : impossible d'appliquer ce choix.\n" + e.message, 10000);
        } finally {
          this.busy = false;
        }
        this.onChange();
        await this.render();
      };
    };
    if (!note) {
      // Une seule version reste : pas de « version actuelle » à garder.
      button("Restaurer ce fichier", "Fichier restauré.", () => this.keepOther(c, note, copy));
      button("Mettre à la corbeille", "Fichier mis à la corbeille.", () => this.app.fileManager.trashFile(copy));
      return;
    }
    button("Garder la version actuelle", "Version actuelle gardée.", () => this.app.fileManager.trashFile(copy));
    button("Garder l'autre version", "Autre version gardée.", () => this.keepOther(c, note, copy));
    button("Garder les deux", "Les deux versions sont gardées.", () =>
      this.app.vault.rename(copy, keptCopyPath(c, p => !!this.app.vault.getAbstractFileByPath(p))),
    );
  }

  /** L'autre version prend la place de la note ; l'ancien contenu part à la corbeille avec la copie. */
  private async keepOther(c: ConflictCopy, note: TFile | null, copy: TFile) {
    const { vault, fileManager } = this.app;
    if (!note) return vault.rename(copy, c.path);
    if (isText(c.path)) {
      const [mine, other] = [await vault.read(note), await vault.read(copy)];
      await vault.modify(note, other);
      await vault.modify(copy, mine);
    } else {
      const [mine, other] = [await vault.readBinary(note), await vault.readBinary(copy)];
      await vault.modifyBinary(note, other);
      await vault.modifyBinary(copy, mine);
    }
    await fileManager.trashFile(copy);
  }

  /** Un bloc par version ; le titre ouvre le fichier. */
  private version(card: HTMLElement, label: string, file: TFile | null) {
    const box = card.createDiv("cv-version");
    const head = box.createDiv("cv-version-head");
    head.createSpan({ text: label });
    if (file) {
      const open = head.createEl("a", { text: "Ouvrir", cls: "cv-link" });
      open.onclick = () => {
        this.close();
        void this.app.workspace.getLeaf(false).openFile(file);
      };
    }
    return box.createDiv("cv-version-body");
  }

  private async preview(el: HTMLElement, f: TFile) {
    if (isText(f.path)) return this.lines(el, (await this.app.vault.read(f)).split("\n"));
    if (IMAGE.test(f.path)) el.createEl("img", { attr: { src: this.app.vault.getResourcePath(f), alt: "" } });
    el.createDiv({ cls: "cv-muted", text: `${Math.max(1, Math.round(f.stat.size / 1024))} Ko` });
  }

  private lines(el: HTMLElement, lines: string[]) {
    if (!lines.length) return void el.createDiv({ cls: "cv-muted", text: "(ce passage n'y est pas)" });
    el.createDiv({ cls: "cv-text", text: lines.slice(0, PREVIEW_LINES).join("\n") || " " });
    const more = lines.length - PREVIEW_LINES;
    if (more > 0) el.createDiv({ cls: "cv-muted", text: `… et ${more} ligne(s) de plus` });
  }
}
