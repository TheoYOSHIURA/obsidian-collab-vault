// Sauvegarde git du coffre (ex-« Auto Git Sync »). Pendant une session, seul le
// responsable git (le plus ancien membre qui a git) commit et push.
// Modules Node chargés à la demande : ils n'existent pas sur Android/iOS.
const node = <T>(m: string): T => require(m);
const cp = () => node<typeof import("child_process")>("child_process");
const fsm = () => node<typeof import("fs")>("fs");
import type { Conflict } from "./conflicts";

/** Écrit (ou supprime si null) un fichier du coffre : fourni par le plugin (API du coffre, corbeille). */
export type WriteFile = (path: string, data: Uint8Array | null) => Promise<void>;

/** Environnement des commandes en arrière-plan : jamais de question dans un terminal invisible. */
export const QUIET_ENV = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };

/** L'erreur ressemble-t-elle à un problème de connexion / de droits GitHub ? */
export function isAuthError(msg: string) {
  return /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied|Repository not found|returned error: 40[13]|denied to|Invalid username or password|GCM_INTERACTIVE|cannot prompt/i.test(
    msg,
  );
}

/** Compare deux chemins de dossier (Windows : insensible à la casse et aux / ou \\). */
export function samePath(a: string, b: string) {
  const fs = fsm();
  const norm = (p: string) => {
    let r = p;
    try {
      r = fs.realpathSync.native(p);
    } catch {}
    r = r.replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

export interface GitSettings {
  commitMessage: string;
  push: boolean;
  pullBeforePush: boolean;
}

export type ChangeKind = "M" | "A" | "D" | "R" | "?";
export interface Change {
  kind: ChangeKind;
  path: string;
  from?: string;
}
export interface Commit {
  hash: string;
  author: string;
  at: number; // ms
  subject: string;
  pushed: boolean;
}
export interface GitInfo {
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Différences entre le disque et ce qui est sur le dépôt distant. */
  changes: Change[];
  log: Commit[];
}

/**
 * Partie commune aux deux moteurs git (programme `git` sur ordinateur, isomorphic-git sur
 * téléphone) : opérations une par une, statut, erreurs, regroupement des synchros.
 */
export abstract class GitBase {
  private chain: Promise<void> = Promise.resolve();
  private syncQueued = false;
  private queuedAlwaysPull = false;
  status = "git: ok";
  /** Appelé quand une fusion avec GitHub a dû choisir à la place de la personne. */
  onConflicts: (c: Conflict[]) => void = () => {};
  lastError: { message: string; at: number; auth: boolean } | null = null;
  lastOk: number | null = null;
  /** Description affichée (chemin de git, ou « git intégré »). */
  abstract readonly label: string;
  /** true pour le moteur téléphone : on préfère qu'un ordinateur sauvegarde. */
  abstract readonly mobile: boolean;

  constructor(
    readonly settings: () => GitSettings,
    readonly onStatus: (s: string) => void,
    readonly onError: (msg: string, auth: boolean) => void,
  ) {}

  abstract isRepo(): Promise<boolean>;
  abstract remoteUrl(): Promise<string>;
  abstract ensureIgnored(paths: string[]): Promise<void>;
  abstract info(): Promise<GitInfo>;
  abstract commitFiles(hash: string): Promise<Change[]>;
  /** Contenu d'un fichier dans un commit (null s'il n'y existe pas). */
  abstract readAt(commit: string, path: string): Promise<Uint8Array | null>;
  /** Commit de la branche suivie sur GitHub (null si le coffre n'est pas relié). */
  abstract upstreamOid(): Promise<string | null>;
  /** Commit actuel du coffre. */
  abstract headOid(): Promise<string | null>;
  /** Branche + index alignés sur `oid`, sans toucher aux fichiers (`git reset --mixed`). */
  protected abstract resetTo(oid: string): Promise<void>;
  protected abstract doSync(alwaysPull: boolean): Promise<void>;
  protected abstract doPull(): Promise<void>;
  protected abstract doAdopt(): Promise<void>;
  protected abstract doFetch(): Promise<void>;

  protected set(s: string) {
    this.status = s;
    if (s.startsWith("git: ok")) {
      this.lastOk = Date.now();
      this.lastError = null;
    }
    this.onStatus(s);
  }

  /** Les opérations git passent une par une, dans l'ordre. `quiet` : pas de notification d'erreur. */
  protected exclusive(fn: () => Promise<void>, quiet = false): Promise<void> {
    this.chain = this.chain.then(async () => {
      try {
        await fn();
      } catch (e: any) {
        if (quiet) return console.warn("[collab-vault]", e);
        const auth = isAuthError(e.message);
        this.lastError = { message: e.message, at: Date.now(), auth };
        this.set(auth ? "git: connexion GitHub ⚠" : "git: erreur ⚠");
        this.onError(e.message, auth);
        console.error("[collab-vault]", e);
      }
    });
    return this.chain;
  }

  /** Met à jour la vue du dépôt distant (sans toucher aux fichiers). */
  fetch() {
    return this.exclusive(() => this.doFetch(), true);
  }

  pull() {
    return this.exclusive(async () => {
      this.set("git: pull…");
      await this.doPull();
      this.set("git: ok " + time());
    });
  }

  /** Commit des changements, puis pull + push. `alwaysPull` : récupère aussi s'il n'y a rien à pousser. */
  sync(alwaysPull = false) {
    this.queuedAlwaysPull ||= alwaysPull;
    if (this.syncQueued) return this.chain; // une synchro est déjà prévue, elle prendra tout
    this.syncQueued = true;
    return this.exclusive(async () => {
      this.syncQueued = false;
      const pull = this.queuedAlwaysPull;
      this.queuedAlwaysPull = false;
      await this.doSync(pull);
      this.set("git: ok " + time());
    });
  }

  /**
   * On devient responsable git après avoir été simple invité : le disque reflète déjà
   * la session (plus récent que tout), on aligne juste l'historique sur le distant sans
   * toucher aux fichiers, puis on commit la différence.
   */
  adopt() {
    return this.exclusive(async () => {
      this.set("git: reprise…");
      await this.doAdopt();
      this.set("git: ok");
    }).then(() => this.sync());
  }

  /**
   * Annule des modifications pas encore sur GitHub : chaque fichier reprend sa version GitHub
   * (supprimé s'il n'y existe pas). `all` : on revient exactement à GitHub, commits locaux compris.
   * Les fichiers passent par `write` (API du coffre) : l'éditeur et la session suivent.
   */
  discard(changes: Change[] | "all", write: WriteFile, keep: (path: string) => boolean = () => false) {
    return this.exclusive(async () => {
      this.set("git: annulation…");
      await this.doFetch().catch(() => {});
      const ref = (await this.upstreamOid()) ?? (await this.headOid());
      if (!ref) throw new Error("rien à quoi revenir : le coffre n'a encore aucune sauvegarde.");
      let list: Change[];
      if (changes === "all") {
        await this.resetTo(ref);
        list = (await this.info()).changes;
      } else list = changes;
      for (const c of list) {
        if (c.kind === "R" && c.from) await write(c.from, await this.readAt(ref, c.from));
        if (keep(c.path)) continue;
        await write(c.path, await this.readAt(ref, c.path));
      }
      this.set("git: ok " + time());
    });
  }

  protected commitMessage(count: number) {
    return this.settings().commitMessage.replace("{{date}}", date()).replace("{{count}}", String(count));
  }
}

export class Git extends GitBase {
  readonly mobile = false;
  get label() {
    return this.bin;
  }

  constructor(
    readonly cwd: string,
    readonly bin: string,
    settings: () => GitSettings,
    onStatus: (s: string) => void,
    onError: (msg: string, auth: boolean) => void,
  ) {
    super(settings, onStatus, onError);
  }

  run(args: string[]): Promise<string> {
    return this.runRaw(args).then(s => s.trim());
  }

  /** Sortie brute (sans trim : indispensable pour les formats -z / porcelain). */
  /** Sortie binaire (contenu d'un fichier). */
  runBuffer(args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, ...QUIET_ENV };
      cp().execFile(this.bin, args, { cwd: this.cwd, env, encoding: "buffer", maxBuffer: 200 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr?.toString() || err.message).trim()));
        else resolve(stdout);
      });
    });
  }

  async readAt(commit: string, path: string) {
    const exists = await this.run(["ls-tree", "--name-only", commit, "--", path]).catch(() => "");
    if (!exists) return null;
    return new Uint8Array(await this.runBuffer(["show", `${commit}:${path}`]));
  }

  async upstreamOid() {
    return (await this.run(["rev-parse", "--verify", "--quiet", "@{u}"]).catch(() => "")) || null;
  }

  async headOid() {
    return (await this.run(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")) || null;
  }

  protected async resetTo(oid: string) {
    await this.run(["reset", "--mixed", "--quiet", oid]);
  }

  runRaw(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, ...QUIET_ENV };
      cp().execFile(this.bin, args, { cwd: this.cwd, env, maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim()));
        else resolve(stdout);
      });
    });
  }

  /** Lecture seule, sans prendre de verrou (ne gêne pas un commit en cours). */
  private ro(args: string[]) {
    return this.runRaw(["--no-optional-locks", "-c", "core.quotePath=false", ...args]);
  }

  /** Le coffre est-il la racine d'un dépôt ? (pas juste un sous-dossier d'un autre dépôt) */
  async isRepo() {
    try {
      // --show-cdup est vide à la racine du dépôt. On évite de comparer des chemins : un git
      // MSYS2/Cygwin répond /c/Users/… au lieu de C:\Users\…, et le coffre passait pour « sans git ».
      const inside = await this.run(["rev-parse", "--is-inside-work-tree"]);
      return inside === "true" && (await this.run(["rev-parse", "--show-cdup"])) === "";
    } catch {
      return false;
    }
  }

  async remoteUrl() {
    return this.run(["remote", "get-url", "origin"]).catch(() => "");
  }

  protected async doFetch() {
    if (!(await this.remoteUrl())) return;
    await this.run(["fetch", "--quiet"]);
  }

  async info(): Promise<GitInfo> {
    const branch = (await this.ro(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const upstream = (await this.ro(["rev-parse", "--abbrev-ref", "@{u}"]).catch(() => "")).trim() || null;
    let ahead = 0;
    let behind = 0;
    const changes: Change[] = [];
    if (upstream) {
      const [a, b] = (await this.ro(["rev-list", "--left-right", "--count", "HEAD...@{u}"])).trim().split(/\s+/);
      ahead = Number(a) || 0;
      behind = Number(b) || 0;
      // disque (fichiers suivis) comparé au dépôt distant
      const parts = (await this.ro(["diff", "-M", "--name-status", "-z", "@{u}", "--"])).split("\0");
      for (let i = 0; i < parts.length - 1; ) {
        const code = parts[i++];
        if (!code) continue;
        if (code[0] === "R" || code[0] === "C") {
          const from = parts[i++];
          changes.push({ kind: "R", from, path: parts[i++] });
        } else {
          changes.push({ kind: (code[0] === "A" || code[0] === "D" ? code[0] : "M") as ChangeKind, path: parts[i++] });
        }
      }
    } else {
      const parts = (await this.ro(["status", "--porcelain", "-z", "--untracked-files=no"])).split("\0");
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (p.length < 4) continue;
        const code = p.slice(0, 2);
        if (code.includes("R")) {
          changes.push({ kind: "R", path: p.slice(3), from: parts[++i] });
        } else {
          changes.push({ kind: code.includes("D") ? "D" : code.includes("A") ? "A" : "M", path: p.slice(3) });
        }
      }
    }
    for (const p of (await this.ro(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0")) {
      if (p) changes.push({ kind: "?", path: p });
    }

    const refs = upstream ? ["HEAD", "@{u}"] : ["HEAD"];
    const unpushed = new Set(
      upstream ? (await this.ro(["rev-list", "HEAD", "^@{u}"])).split("\n").filter(Boolean) : [],
    );
    const log = (await this.ro(["log", "-n", "30", "--format=%H%x1f%an%x1f%at%x1f%s%x1e", ...refs]).catch(() => ""))
      .split("\x1e")
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => {
        const [hash, author, at, subject] = l.split("\x1f");
        return { hash, author, at: Number(at) * 1000, subject, pushed: upstream ? !unpushed.has(hash) : false };
      });
    return { branch, upstream, ahead, behind, changes, log };
  }

  /** Fichiers modifiés par un commit. */
  async commitFiles(hash: string): Promise<Change[]> {
    const parts = (await this.ro(["show", "-M", "--name-status", "-z", "--format=", hash])).split("\0");
    const out: Change[] = [];
    for (let i = 0; i < parts.length - 1; ) {
      const code = parts[i++].trim();
      if (!code) continue;
      if (code[0] === "R" || code[0] === "C") {
        const from = parts[i++];
        out.push({ kind: "R", from, path: parts[i++] });
      } else out.push({ kind: (code[0] === "A" || code[0] === "D" ? code[0] : "M") as ChangeKind, path: parts[i++] });
    }
    return out;
  }

  /**
   * Récupère GitHub en n'écrivant sur le disque que la version finale de chaque fichier.
   * Pas de rebase ni de stash : ils passent par des états intermédiaires (la note revient à son
   * ancienne version puis repart), qu'Obsidian recharge dans l'éditeur ouvert : un « rollback »
   * visible, que la session pouvait même envoyer aux autres.
   */
  private async integrate() {
    await this.run(["fetch", "--quiet"]);
    if ((await this.run(["rev-list", "--count", "HEAD..@{u}"])) === "0") return; // rien de nouveau
    const ahead = await this.run(["rev-list", "--count", "@{u}..HEAD"]);
    let conflicts: Conflict[] = [];
    try {
      // Que des nouveautés côté GitHub : avance rapide. Sinon : fusion (pas de réécriture de nos commits).
      await this.run(ahead === "0" ? ["merge", "--ff-only", "--quiet", "@{u}"] : ["merge", "--no-edit", "--quiet", "@{u}"]);
      return;
    } catch (e: any) {
      // Une note pas encore commitée serait écrasée : git refuse sans rien toucher. On réessaie
      // au tour suivant, une fois la note commitée (la synchro commit avant de récupérer).
      if (/would be overwritten|untracked working tree files/i.test(e.message)) {
        await this.run(["merge", "--abort"]).catch(() => {});
        console.log("[collab-vault] récupération reportée : une note est en cours d'écriture");
        return;
      }
      conflicts = await this.unmerged().catch(() => []);
      await this.run(["merge", "--abort"]).catch(() => {});
    }
    // Mêmes lignes modifiées des deux côtés : on garde notre version (notre disque = l'état de
    // la session, le plus récent) pour que la sauvegarde ne reste jamais bloquée. La version de
    // GitHub reste lisible dans l'historique : l'outil de conflits permet de la reprendre.
    try {
      await this.run(["merge", "--no-commit", "--no-ff", "--quiet", "-X", "ours", "@{u}"]).catch(async e => {
        // Supprimée d'un côté, modifiée de l'autre : -X ours ne tranche pas. On garde la
        // version qui existe encore (jamais de perte de texte).
        const left = await this.run(["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => "");
        if (!left) throw e;
        for (const p of left.split("\0").filter(Boolean)) {
          const hasOurs = await this.run(["ls-files", "--stage", "--", p]).then(o => /\s2\t/.test(o)).catch(() => false);
          await this.run(["checkout", hasOurs ? "--ours" : "--theirs", "--", p]);
          await this.run(["add", "--", p]);
        }
      });
      await this.run(["commit", "--no-edit", "--quiet"]);
    } catch (e: any) {
      await this.run(["merge", "--abort"]).catch(() => {});
      throw new Error("pull impossible (conflit) : " + e.message);
    }
    if (conflicts.length) this.onConflicts(conflicts);
  }

  /** Fichiers en conflit pendant une fusion (avec de quoi relire chaque version). */
  private async unmerged(): Promise<Conflict[]> {
    const ours = await this.run(["rev-parse", "HEAD"]);
    const theirs = await this.run(["rev-parse", "MERGE_HEAD"]);
    const base = (await this.run(["merge-base", ours, theirs]).catch(() => "")) || null;
    const stages = new Map<string, Set<number>>();
    for (const line of (await this.runRaw(["ls-files", "-u", "-z"])).split("\0")) {
      const m = line.match(/^\d+ [0-9a-f]+ (\d)\t(.+)$/);
      if (!m) continue;
      if (!stages.has(m[2])) stages.set(m[2], new Set());
      stages.get(m[2])!.add(Number(m[1]));
    }
    const at = Date.now();
    const out: Conflict[] = [];
    for (const [path, st] of stages) {
      const kind = !st.has(2) ? "deletedByUs" : !st.has(3) ? "deletedByThem" : /\.(md|txt|canvas|json|css|js|base|csv)$/i.test(path) ? "text" : "binary";
      out.push({ path, kind, base, ours, theirs, at });
    }
    return out;
  }

  /** Fichiers propres à chaque machine : jamais versionnés, sinon conflits entre amis. */
  async ensureIgnored(paths: string[]) {
    const fs = fsm();
    const file = this.cwd + "/.gitignore";
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const lines = new Set(current.split(/\r?\n/).map(l => l.trim()));
    const missing = paths.filter(p => !lines.has(p));
    if (missing.length) {
      const sep = current && !current.endsWith("\n") ? "\n" : "";
      fs.writeFileSync(file, current + sep + "# Collab Vault : réglages propres à chaque machine\n" + missing.join("\n") + "\n");
    }
    for (const p of paths) {
      const tracked = await this.run(["ls-files", "--", p]).catch(() => "");
      if (tracked) await this.run(["rm", "-r", "--cached", "-q", "--", p]).catch(() => {});
    }
  }

  /** Branche distante suivie (ex. origin/main), ou "" si aucune. */
  upstream() {
    return this.run(["rev-parse", "--abbrev-ref", "@{u}"]).catch(() => "");
  }

  protected async doPull() {
    if (!(await this.upstream())) return; // rien à récupérer tant que le coffre n'est pas relié
    await this.integrate();
  }

  protected async doSync(alwaysPull: boolean) {
    const s = this.settings();
    await this.run(["add", "-A"]);
    const status = await this.run(["status", "--porcelain"]);
    if (status) {
      this.set("git: commit…");
      await this.run(["commit", "-m", this.commitMessage(status.split("\n").length)]);
    }
    if (!s.push) return;
    // Pas encore relié à GitHub : on garde les commits en local, sans erreur.
    if (!(await this.remoteUrl())) return;
    // Pas de branche suivie : si GitHub a déjà cette branche, on s'y relie (puis pull/push
    // normaux) ; sinon c'est le tout premier envoi. Un push -u direct serait refusé si
    // GitHub a des commits qu'on n'a pas encore.
    if (!(await this.upstream())) {
      const branch = await this.run(["rev-parse", "--abbrev-ref", "HEAD"]);
      await this.run(["fetch", "--quiet", "origin"]);
      const remoteHas = await this.run(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).catch(() => "");
      if (!remoteHas) {
        this.set("git: push…");
        await this.run(["push", "-u", "origin", "HEAD"]);
        return;
      }
      await this.run(["branch", `--set-upstream-to=origin/${branch}`]);
      alwaysPull = true;
    }
    const ahead = await this.run(["rev-list", "--count", "@{u}..HEAD"]).catch(() => "1");
    if (ahead !== "0" || alwaysPull) {
      if (s.pullBeforePush || alwaysPull) {
        this.set("git: pull…");
        await this.integrate();
      }
      const aheadNow = await this.run(["rev-list", "--count", "@{u}..HEAD"]).catch(() => "1");
      if (aheadNow !== "0") {
        this.set("git: push…");
        await this.run(["push"]);
      }
    }
  }

  protected async doAdopt() {
    if (!(await this.upstream())) return;
    await this.run(["fetch"]);
    await this.run(["reset", "--mixed", "@{u}"]);
  }
}

export const pad = (n: number) => String(n).padStart(2, "0");
export const time = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const date = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time(d)}`;
