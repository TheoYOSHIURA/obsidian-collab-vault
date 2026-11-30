// Assistant « Nouveau coffre » : un dossier, un dépôt GitHub privé, le plugin déjà installé dedans,
// la collaboration activée, puis on l'ouvre dans Obsidian.
import { App, Modal, Notice, requestUrl, Setting } from "obsidian";
import { lastLine, run } from "./gitsetup";

const node = <T>(m: string): T => require(m);
const fs = () => node<typeof import("fs")>("fs");
const path = () => node<typeof import("path")>("path");

/** Fichiers du plugin recopiés dans le nouveau coffre. */
const PLUGIN_FILES = ["main.js", "manifest.json", "styles.css"];

export interface NewVaultOptions {
  name: string;
  parent: string;
  private: boolean;
  github: boolean;
  collab: boolean;
}

export interface NewVaultContext {
  gitBin: string;
  /** Dossier du plugin dans le coffre actuel (absolu). */
  pluginDir: string;
  /** Chemin du plugin relatif au coffre (ex. .obsidian/plugins/collab-vault). */
  pluginRel: string;
  /** Lignes du .gitignore (réglages propres à chaque machine). */
  ignored: string[];
  /** Réglages à recopier (nom, couleur, chemin de git…). */
  settings: Record<string, unknown>;
  /** Identité des commits du coffre actuel (peut n'être réglée que pour lui). */
  identity: { name: string; email: string };
  newRoom: () => { room: string; secret: string };
}

/** Nom de dossier / dépôt acceptable partout (Windows, GitHub). */
export function validName(name: string) {
  return /^[\w.\- ]+$/.test(name) && !/^\.+$/.test(name) && name.length <= 100;
}

/** Nom de dépôt GitHub : espaces et caractères spéciaux remplacés par des tirets. */
export function repoName(name: string) {
  return name.trim().replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "coffre";
}

/** Jeton GitHub enregistré sur l'ordinateur (Git Credential Manager ouvre la connexion s'il n'y en a pas). */
async function githubCredential(bin: string) {
  const query = "protocol=https\nhost=github.com\n\n";
  const fill = await run(bin, ["credential", "fill"], { input: query, timeoutMs: 5 * 60 * 1000 });
  const token = fill.out.match(/^password=(.*)$/m)?.[1];
  if (!fill.ok || !token) return null;
  return { token, raw: fill.out };
}

async function createGithubRepo(bin: string, name: string, priv: boolean): Promise<{ url: string } | { error: string }> {
  const cred = await githubCredential(bin);
  if (!cred) {
    return { error: "Pas de connexion GitHub sur cet ordinateur. Ouvre « Configurer git et la connexion GitHub » puis réessaie." };
  }
  const res = await requestUrl({
    url: "https://api.github.com/user/repos",
    method: "POST",
    headers: { Authorization: `Bearer ${cred.token}`, Accept: "application/vnd.github+json" },
    contentType: "application/json",
    body: JSON.stringify({ name, private: priv, auto_init: false, description: "Coffre Obsidian (Collab Vault)" }),
    throw: false,
  });
  if (res.status === 201) {
    await run(bin, ["credential", "approve"], { input: cred.raw + "\n", quiet: true });
    return { url: res.json.clone_url as string };
  }
  if (res.status === 422) return { error: `Un dépôt « ${name} » existe déjà sur ton compte GitHub : choisis un autre nom.` };
  if (res.status === 401) {
    await run(bin, ["credential", "reject"], { input: cred.raw + "\n", quiet: true });
    return { error: "GitHub a refusé la connexion enregistrée. Reconnecte-toi avec l'assistant git puis réessaie." };
  }
  if (res.status === 403 || res.status === 404) {
    return { error: "La connexion GitHub de cet ordinateur n'a pas le droit de créer des dépôts. Décoche « Créer le dépôt GitHub » et crée-le à la main." };
  }
  return { error: `GitHub a répondu ${res.status} : ${res.json?.message ?? res.text}` };
}

/** Crée le coffre. Ne touche à rien si le dossier existe déjà. */
export async function createVault(ctx: NewVaultContext, o: NewVaultOptions, progress: (s: string) => void): Promise<string> {
  const p = path();
  const dir = p.join(o.parent, o.name.trim());
  if (!fs().existsSync(o.parent)) throw new Error(`Le dossier « ${o.parent} » n'existe pas.`);
  if (fs().existsSync(dir)) throw new Error(`Le dossier « ${dir} » existe déjà.`);

  // 1. Le dépôt GitHub d'abord : s'il échoue, rien n'a été créé sur l'ordinateur.
  let remote = "";
  if (o.github) {
    progress("Création du dépôt sur GitHub…");
    const r = await createGithubRepo(ctx.gitBin, repoName(o.name), o.private);
    if ("error" in r) throw new Error(r.error);
    remote = r.url;
  }

  // 2. Le dossier, avec le plugin installé et activé.
  progress("Création du coffre…");
  const pluginDest = p.join(dir, ctx.pluginRel);
  fs().mkdirSync(pluginDest, { recursive: true });
  for (const f of PLUGIN_FILES) {
    const src = p.join(ctx.pluginDir, f);
    if (fs().existsSync(src)) fs().copyFileSync(src, p.join(pluginDest, f));
  }
  fs().writeFileSync(p.join(pluginDest, "data.json"), JSON.stringify({ ...ctx.settings, gitSetupOffered: true }, null, 2));
  const manifestId = JSON.parse(fs().readFileSync(p.join(ctx.pluginDir, "manifest.json"), "utf8")).id;
  fs().writeFileSync(p.join(dir, ".obsidian", "community-plugins.json"), JSON.stringify([manifestId], null, 2));
  fs().writeFileSync(p.join(dir, ".gitignore"), "# Collab Vault : réglages propres à chaque machine\n" + ctx.ignored.join("\n") + "\n");
  fs().writeFileSync(p.join(dir, ".gitattributes"), "* text=auto\n");
  fs().writeFileSync(p.join(dir, "Bienvenue.md"), `# ${o.name.trim()}\n\nCoffre créé avec Collab Vault.\n`);
  if (o.collab) {
    fs().mkdirSync(p.join(dir, ".collab"));
    const room = { ...ctx.newRoom(), ...(remote ? { repo: remote } : {}) };
    fs().writeFileSync(p.join(dir, ".collab", "room.json"), JSON.stringify(room, null, 2) + "\n");
  }

  // 3. git : premier commit, puis envoi sur GitHub.
  progress("Premier commit…");
  const git = async (args: string[], timeoutMs = 60000) => {
    const r = await run(ctx.gitBin, args, { cwd: dir, quiet: true, timeoutMs });
    if (!r.ok) throw new Error(`git ${args[0]} : ${lastLine(r.err || r.out)}`);
    return r;
  };
  const init = await run(ctx.gitBin, ["init", "-b", "main"], { cwd: dir, quiet: true });
  if (!init.ok) {
    await git(["init"]);
    await git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  }
  if (ctx.identity.name) await git(["config", "user.name", ctx.identity.name]);
  if (ctx.identity.email) await git(["config", "user.email", ctx.identity.email]);
  await git(["add", "-A"]);
  await git(["commit", "-m", "Nouveau coffre (Collab Vault)"]);
  if (remote) {
    progress("Envoi sur GitHub…");
    await git(["remote", "add", "origin", remote]);
    // Pas « quiet » : si besoin, Git Credential Manager peut ouvrir la connexion.
    const push = await run(ctx.gitBin, ["push", "-u", "origin", "main"], { cwd: dir, timeoutMs: 5 * 60 * 1000 });
    if (!push.ok) throw new Error(`Coffre créé dans ${dir}, mais l'envoi sur GitHub a échoué : ${lastLine(push.err)}`);
  }
  return dir;
}

/** Ouvre un dossier comme coffre (même mécanisme que le sélecteur de coffres d'Obsidian). */
export function openVault(dir: string): boolean {
  try {
    const r = node<any>("electron").ipcRenderer.sendSync("vault-open", dir, false);
    return r === true;
  } catch (e) {
    console.warn("[collab-vault] ouverture du coffre", e);
    return false;
  }
}

export class NewVaultModal extends Modal {
  private busy = false;
  private o: NewVaultOptions;

  constructor(app: App, readonly ctx: NewVaultContext, parent: string) {
    super(app);
    this.o = { name: "", parent, private: true, github: true, collab: true };
  }

  onOpen() {
    this.titleEl.setText("Nouveau coffre");
    const el = this.contentEl;
    el.createEl("p", {
      cls: "cv-muted",
      text: "Crée un dossier, un dépôt GitHub, installe Collab Vault dedans (sauvegarde git + collaboration) et l'ouvre dans Obsidian.",
    });
    new Setting(el).setName("Nom du coffre").addText(t =>
      t.setPlaceholder("Mon coffre").onChange(v => (this.o.name = v)).inputEl.focus(),
    );
    new Setting(el)
      .setName("Dossier parent")
      .setDesc("Le coffre sera créé dans ce dossier.")
      .addText(t => {
        t.setValue(this.o.parent).onChange(v => (this.o.parent = v.trim().replace(/^"|"$/g, "")));
        t.inputEl.style.width = "100%";
      });
    new Setting(el)
      .setName("Créer le dépôt GitHub")
      .setDesc("Avec le compte GitHub connecté sur cet ordinateur.")
      .addToggle(t => t.setValue(this.o.github).onChange(v => (this.o.github = v)));
    new Setting(el).setName("Dépôt privé").addToggle(t => t.setValue(this.o.private).onChange(v => (this.o.private = v)));
    new Setting(el)
      .setName("Activer la collaboration")
      .setDesc("Prêt à inviter des gens dès l'ouverture.")
      .addToggle(t => t.setValue(this.o.collab).onChange(v => (this.o.collab = v)));

    const status = new Setting(el);
    status.addButton(b =>
      b
        .setButtonText("Créer le coffre")
        .setCta()
        .onClick(async () => {
          if (this.busy) return;
          const name = this.o.name.trim();
          if (!name) return new Notice("Donne un nom au coffre.");
          if (!validName(name)) return new Notice("Nom invalide : lettres, chiffres, espaces, - _ . seulement.");
          this.busy = true;
          b.setDisabled(true);
          try {
            const dir = await createVault(this.ctx, { ...this.o, name }, s => status.setDesc(s));
            status.setDesc(`✅ Coffre créé : ${dir}`);
            new Notice(`Coffre « ${name} » créé.`, 8000);
            this.close();
            if (!openVault(dir)) {
              new Notice(`Ouvre-le avec « Ouvrir un dossier comme coffre » : ${dir}`, 0);
            }
          } catch (e: any) {
            status.setDesc(`❌ ${e.message}`);
            new Notice(e.message, 10000);
            b.setDisabled(false);
          } finally {
            this.busy = false;
          }
        }),
    );
  }

  onClose() {
    this.contentEl.empty();
  }
}
