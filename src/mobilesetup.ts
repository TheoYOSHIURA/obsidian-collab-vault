// Assistant git sur téléphone : jeton GitHub, choix du dépôt dans la liste, puis branchement du coffre
// (dans un coffre vide, c'est un clone : les notes du dépôt sont téléchargées).
import { App, DropdownComponent, Modal, Notice, requestUrl, Setting, TextComponent } from "obsidian";
import { MobileGit } from "./mobilegit";
import { obsidianHttp } from "./obsfs";
import { GithubGet, GithubRepo, githubIdentity, isPluginRepo, listRepos } from "./githubrepos";

export interface MobileSetupCtx {
  repo: string;
  token: string;
  name: string;
  email: string;
  /** Coffre sans notes : l'assistant sert à y récupérer un coffre depuis GitHub. */
  emptyVault: boolean;
  /** Enregistre les réglages et branche le coffre sur le dépôt. */
  save: (v: { repo: string; token: string; name: string; email: string }, onProgress: (s: string) => void) => Promise<void>;
  disconnect: () => Promise<void>;
  connected: boolean;
}

const githubGet: GithubGet = async (url, token) => {
  const r = await requestUrl({
    url,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    throw: false,
  });
  let json: any = null;
  try {
    json = r.json;
  } catch {
    /* pas du JSON */
  }
  return { status: r.status, json };
};

/** Même dépôt, que l'adresse finisse par .git ou non. */
const sameRepo = (a: string, b: string) => a.trim().replace(/\.git\/?$|\/$/, "").toLowerCase() === b.trim().replace(/\.git\/?$|\/$/, "").toLowerCase();

export class MobileGitSetupModal extends Modal {
  private lookup = 0;
  private timer = 0;

  constructor(app: App, readonly ctx: MobileSetupCtx) {
    super(app);
  }

  onOpen() {
    const ctx = this.ctx;
    const fresh = ctx.emptyVault && !ctx.connected;
    this.titleEl.setText(fresh ? "Récupérer un coffre depuis GitHub" : "Sauvegarde git sur ce téléphone");
    const el = this.contentEl;
    el.addClass("cv-mobile-setup");
    const v = { repo: ctx.repo, token: ctx.token, name: ctx.name, email: ctx.email };

    el.createEl("p", {
      text: fresh
        ? "Ce coffre est vide. Colle ton jeton GitHub puis choisis le dépôt qui contient tes notes : elles seront téléchargées ici, et ce téléphone les sauvegardera ensuite sur GitHub."
        : "Seul, le téléphone envoie lui-même ses modifications sur GitHub. Dès qu'un ordinateur est dans la session, c'est lui qui sauvegarde.",
    });
    if (ctx.connected) el.createEl("p", { text: "✅ Ce coffre est branché sur le dépôt.", cls: "cv-ok" });

    // 1. Jeton
    const tokenSetting = new Setting(el).setName("1. Jeton GitHub").addText(t => {
      t.inputEl.type = "password";
      t.setPlaceholder("github_pat_…").setValue(v.token).onChange(x => {
        v.token = x.trim();
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void loadRepos(), 600);
      });
    });
    const desc = tokenSetting.descEl;
    desc.appendText("Jeton « fine-grained » limité au dépôt de tes notes, avec le droit ");
    desc.createEl("b", { text: "Contents : Read and write" });
    desc.appendText(". ");
    const a = desc.createEl("a", { text: "Créer un jeton", href: "https://github.com/settings/personal-access-tokens/new" });
    a.setAttr("target", "_blank");
    desc.appendText(" (il reste sur ce téléphone, jamais dans le dépôt).");

    // 2. Dépôt : liste quand le jeton est bon, adresse à la main sinon
    let dropdown: DropdownComponent;
    let urlInput: TextComponent;
    let repos: GithubRepo[] = [];
    const repoSetting = new Setting(el).setName("2. Dépôt de tes notes").addDropdown(d => {
      dropdown = d;
      d.onChange(url => {
        if (!url) return;
        v.repo = url;
        urlInput.setValue(url);
      });
    });
    const repoDesc = repoSetting.descEl.createDiv();
    const showList = (show: boolean) => dropdown.selectEl.toggle(show);
    const manual = new Setting(el)
      .setName("Adresse du dépôt")
      .setDesc("Remplie toute seule quand tu choisis dans la liste. Ex. https://github.com/pseudo/coffre.git")
      .addText(t => {
        urlInput = t;
        t.setPlaceholder("https://github.com/…").setValue(v.repo).onChange(x => {
          v.repo = x.trim();
          dropdown.setValue(repos.find(r => sameRepo(r.url, v.repo))?.url ?? "");
        });
      });
    manual.settingEl.addClass("cv-repo-url");

    // 3. Identité
    let nameInput: TextComponent;
    let emailInput: TextComponent;
    new Setting(el)
      .setName("3. Ton nom pour les sauvegardes")
      .setDesc("Rempli d'après ton compte GitHub ; l'e-mail proposé est l'adresse privée « noreply » de GitHub.")
      .addText(t => (nameInput = t).setPlaceholder("Prénom").setValue(v.name).onChange(x => (v.name = x.trim())))
      .addText(t => (emailInput = t).setPlaceholder("e-mail").setValue(v.email).onChange(x => (v.email = x.trim())));

    const loadRepos = async () => {
      const id = ++this.lookup;
      const token = v.token;
      showList(false);
      if (token.length < 20) {
        repoDesc.setText("Colle d'abord le jeton : tes dépôts s'afficheront ici.");
        return;
      }
      repoDesc.setText("Recherche de tes dépôts…");
      const [res, who] = await Promise.all([listRepos(githubGet, token), githubIdentity(githubGet, token)]);
      if (id !== this.lookup) return; // le jeton a changé entre-temps
      if ("error" in res) {
        repoDesc.setText("❌ " + res.error + " Tu peux aussi coller l'adresse du dépôt ci-dessous.");
        return;
      }
      repos = res.repos;
      if (who) {
        if (!v.name) nameInput.setValue((v.name = who.name));
        if (!v.email) emailInput.setValue((v.email = who.email));
      }
      if (!repos.length) {
        repoDesc.setText("Ce jeton ne donne accès à aucun dépôt. Vérifie « Repository access » sur la page du jeton.");
        return;
      }
      dropdown.selectEl.empty();
      dropdown.addOption("", "Choisis un dépôt…");
      for (const r of repos) dropdown.addOption(r.url, r.fullName + (r.private ? " (privé)" : ""));
      const current = repos.find(r => sameRepo(r.url, v.repo)) ?? (repos.length === 1 && !v.repo ? repos[0] : undefined);
      if (current) {
        v.repo = current.url;
        urlInput.setValue(current.url);
      }
      dropdown.setValue(current?.url ?? "");
      showList(true);
      repoDesc.setText(repos.length === 1 ? "Le jeton donne accès à ce dépôt :" : `${repos.length} dépôts trouvés.`);
    };

    // 4. Action
    const status = el.createDiv({ cls: "cv-muted" });
    new Setting(el)
      .addButton(b => {
        if (!ctx.connected) return b.buttonEl.hide();
        b.setButtonText("Débrancher").setWarning().onClick(async () => {
          await ctx.disconnect();
          new Notice("Sauvegarde git désactivée sur ce téléphone (le dossier .git est conservé).");
          this.close();
        });
      })
      .addButton(b =>
        b
          .setButtonText(ctx.connected ? "Enregistrer" : fresh ? "Télécharger mes notes" : "Brancher sur le dépôt")
          .setCta()
          .onClick(async () => {
            if (!v.token) return new Notice("Colle un jeton GitHub.");
            if (!/^https?:\/\//.test(v.repo)) return new Notice("Choisis un dépôt dans la liste (ou colle son adresse en https://).");
            if (isPluginRepo(v.repo)) return new Notice("C'est le dépôt du plugin : choisis celui qui contient tes notes.");
            if (!v.name || !v.email) return new Notice("Indique un nom et un e-mail.");
            b.setDisabled(true);
            status.setText("Vérification du jeton…");
            const access = await MobileGit.checkAccess(obsidianHttp, v.repo, v.token);
            if (!access.ok) {
              status.setText("❌ " + access.message);
              b.setDisabled(false);
              return;
            }
            try {
              await ctx.save(v, s => status.setText(s));
              new Notice(fresh ? "Notes téléchargées : ce coffre est relié au dépôt ✅" : "Coffre branché sur le dépôt ✅");
              this.close();
            } catch (e: any) {
              status.setText("❌ " + (e?.message ?? e));
              b.setDisabled(false);
            }
          }),
      );

    void loadRepos();
  }

  onClose() {
    this.lookup++;
    window.clearTimeout(this.timer);
    this.contentEl.empty();
  }
}
