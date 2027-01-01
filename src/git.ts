// Sauvegarde git du coffre (ex-« Auto Git Sync »). Pendant une session, seul le
// responsable git (le plus ancien membre qui a git) commit et push.
// Modules Node chargés à la demande : ils n'existent pas sur Android/iOS.
import { Conflict, mergeTrees, ObjectStore } from "./treemerge";

const node = <T>(m: string): T => require(m);
const cp = () => node<typeof import("child_process")>("child_process");
const fsm = () => node<typeof import("fs")>("fs");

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
    /** Conflits résolus en gardant les deux versions. */
    readonly onConflicts: (list: Conflict[]) => void = () => {},
  ) {}

  abstract isRepo(): Promise<boolean>;
  abstract remoteUrl(): Promise<string>;
  abstract ensureIgnored(paths: string[]): Promise<void>;
  abstract info(): Promise<GitInfo>;
  abstract commitFiles(hash: string): Promise<Change[]>;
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

  /** Se résout quand les opérations git en cours sont terminées. */
  idle() {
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
    onConflicts?: (list: Conflict[]) => void,
  ) {
    super(settings, onStatus, onError, onConflicts);
  }

  run(args: string[]): Promise<string> {
    return this.runRaw(args).then(s => s.trim());
  }

  /** Sortie brute (sans trim : indispensable pour les formats -z / porcelain). */
  runRaw(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, ...QUIET_ENV };
      cp().execFile(this.bin, args, { cwd: this.cwd, env, maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(new Error((stderr || stdout || err.message).trim()), { code: err.code }));
        else resolve(stdout);
      });
    });
  }

  /** Commande qui lit ou écrit des octets (images comprises). */
  private runBytes(args: string[], input?: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, ...QUIET_ENV };
      const child = cp().execFile(
        this.bin,
        args,
        { cwd: this.cwd, env, maxBuffer: 200 * 1024 * 1024, windowsHide: true, encoding: "buffer" },
        (err, stdout, stderr) => (err ? reject(new Error(stderr.toString().trim() || err.message)) : resolve(stdout)),
      );
      child.stdin?.on("error", () => {}); // git a déjà quitté : l'erreur utile est la sienne
      child.stdin?.end(input);
    });
  }

  private objects(): ObjectStore {
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    return {
      readTree: async oid =>
        text(await this.runBytes(["ls-tree", "-z", oid]))
          .split("\0")
          .filter(Boolean)
          .map(l => {
            const tab = l.indexOf("\t");
            const [mode, type, id] = l.slice(0, tab).split(" ");
            return { mode, type, oid: id, path: l.slice(tab + 1) };
          }),
      readBlob: oid => this.runBytes(["cat-file", "blob", oid]),
      writeBlob: async data => text(await this.runBytes(["hash-object", "-w", "--stdin"], data)).trim(),
      writeTree: async entries =>
        text(
          await this.runBytes(
            ["mktree", "-z"],
            new TextEncoder().encode(entries.map(e => `${e.mode} ${e.type} ${e.oid}\t${e.path}\0`).join("")),
          ),
        ).trim(),
    };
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
  private async integrate(fetched = false) {
    if (!fetched) await this.run(["fetch", "--quiet"]);
    if ((await this.run(["rev-list", "--count", "HEAD..@{u}"])) === "0") return; // rien de nouveau
    const ahead = await this.run(["rev-list", "--count", "@{u}..HEAD"]);
    // Une note pas encore commitée serait écrasée : git refuse sans rien toucher. On réessaie
    // au tour suivant, une fois la note commitée (la synchro commit avant de récupérer).
    const postponed = (e: any) => {
      if (!/would be overwritten|untracked working tree files/i.test(e.message)) return false;
      console.log("[collab-vault] récupération reportée : une note est en cours d'écriture");
      return true;
    };
    // Que des nouveautés côté GitHub : avance rapide. Sinon : fusion (pas de réécriture de nos commits).
    if (ahead === "0" || !(await this.willConflict())) {
      try {
        await this.run(ahead === "0" ? ["merge", "--ff-only", "--quiet", "@{u}"] : ["merge", "--no-edit", "--quiet", "@{u}"]);
        return;
      } catch (e: any) {
        await this.run(["merge", "--abort"]).catch(() => {});
        if (postponed(e)) return;
        if (ahead === "0") throw e;
      }
    }
    // Modifié des deux côtés : on garde les deux versions (voir treemerge.ts). Le résultat est préparé
    // à part, puis écrit d'un coup : jamais de « <<<<<<< » dans une note ouverte.
    const [ours, theirs] = [await this.run(["rev-parse", "HEAD"]), await this.run(["rev-parse", "@{u}"])];
    const base = (await this.run(["merge-base", ours, theirs]).catch(() => "")) || null;
    const tree = (c: string) => this.run(["rev-parse", c + "^{tree}"]);
    const merged = await mergeTrees(this.objects(), await tree(ours), base && (await tree(base)), await tree(theirs));
    const name = await this.run(["rev-parse", "--abbrev-ref", "@{u}"]);
    const commit = await this.run(["commit-tree", merged.tree, "-p", ours, "-p", theirs, "-m", `Fusion de ${name}`]);
    try {
      await this.run(["merge", "--ff-only", "--quiet", commit]);
    } catch (e: any) {
      if (postponed(e)) return;
      throw e;
    }
    if (merged.conflicts.length) this.onConflicts(merged.conflicts);
  }

  /** La fusion aurait-elle des conflits ? Calculé sans toucher au disque (git ≥ 2.38, sinon on essaie). */
  private async willConflict() {
    try {
      await this.run(["merge-tree", "--write-tree", "HEAD", "@{u}"]);
      return false;
    } catch (e: any) {
      return e.code === 1;
    }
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
      if (tracked) await this.run(["rm", "--cached", "-q", "--", p]).catch(() => {});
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

  /** Fichiers qui changeraient vraiment dans un commit (après `git add -A`). */
  private async stagedCount() {
    return (await this.run(["diff", "--cached", "--name-only"])).split("\n").filter(Boolean).length;
  }

  /**
   * Avant de commiter : si GitHub a avancé et qu'on n'a aucun commit en attente, on se place d'abord
   * sur sa dernière version, et notre commit vient après (pas de commit « Fusion de… »). Nos modifs
   * sont déjà dans l'index : si l'une touche un fichier changé là-bas, git refuse sans rien écrire
   * et `integrate` fusionnera les deux après le commit.
   */
  private async advance() {
    if ((await this.run(["rev-list", "--count", "HEAD..@{u}"])) === "0") return;
    if ((await this.run(["rev-list", "--count", "@{u}..HEAD"])) !== "0") return;
    await this.run(["-c", "merge.autoStash=false", "merge", "--ff-only", "--quiet", "@{u}"]).catch(() => {});
  }

  protected async doSync(alwaysPull: boolean) {
    const s = this.settings();
    await this.run(["add", "-A"]);
    // Quoi de neuf sur GitHub ? Regardé avant de commiter. Hors ligne, on commite quand même.
    let fetched = false;
    let fetchError: unknown = null;
    if (s.push && (alwaysPull || (s.pullBeforePush && (await this.stagedCount()))) && (await this.upstream())) {
      this.set("git: pull…");
      try {
        await this.run(["fetch", "--quiet"]);
        fetched = true;
        await this.advance();
      } catch (e) {
        fetchError = e;
      }
    }
    // Compté après : si GitHub avait déjà le même changement, il n'y a plus rien à commiter.
    const count = await this.stagedCount();
    if (count) {
      this.set("git: commit…");
      await this.run(["commit", "-m", this.commitMessage(count)]);
    }
    if (fetchError) throw fetchError;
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
        await this.integrate(fetched);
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
