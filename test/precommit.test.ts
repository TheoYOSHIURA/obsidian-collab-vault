// Avant de commiter : le plugin regarde s'il y a vraiment un changement, ici et sur GitHub.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync, spawn } from "child_process";
import http from "isomorphic-git/http/node";
import { Git, GitBase } from "../src/git";
import { MobileGit } from "../src/mobilegit";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cv-precommit-"));
const PORT = 18500 + Math.floor(Math.random() * 400);
const TOKEN = "jeton-test";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let failed = 0;
const check = (name: string, ok: boolean, info?: unknown) => {
  console.log((ok ? "✔ " : "✘ ") + name, ok ? "" : info ?? "");
  if (!ok) failed++;
};
const LINES = Array.from({ length: 12 }, (_, i) => `ligne ${i + 1}`);
const note = (edit: Record<number, string> = {}) => LINES.map((l, i) => edit[i + 1] ?? l).join("\n") + "\n";

async function scenario(kind: "ordinateur" | "téléphone") {
  const dir = path.join(ROOT, kind === "ordinateur" ? "pc" : "tel");
  fs.mkdirSync(dir);
  const remote = path.join(dir, "remote.git");
  const other = path.join(dir, "autre");
  const vault = path.join(dir, "coffre");
  const config = (d: string, name: string) => {
    for (const [k, v] of [["user.name", name], ["user.email", "t@t"], ["core.autocrlf", "false"]]) g(d, "config", k, v);
  };
  g(dir, "init", "-q", "--bare", "-b", "main", "remote.git");
  g(dir, "clone", "-q", "-c", "core.autocrlf=false", remote, "autre");
  config(other, "Autre");
  g(other, "checkout", "-q", "-B", "main");
  fs.writeFileSync(`${other}/a.md`, note());
  fs.writeFileSync(`${other}/b.md`, note());
  fs.writeFileSync(`${other}/c.md`, note());
  g(other, "add", "-A");
  g(other, "commit", "-qm", "Départ");
  g(other, "push", "-q", "-u", "origin", "main");

  const errors: string[] = [];
  const conflicts: string[] = [];
  const settings = () => ({ commitMessage: "vault ({{count}})", push: true, pullBeforePush: true });
  let git: GitBase;
  const url = `http://127.0.0.1:${PORT}/${path.basename(dir)}/remote.git`;
  if (kind === "ordinateur") {
    g(dir, "clone", "-q", "-c", "core.autocrlf=false", remote, "coffre");
    config(vault, "Moi");
    git = new Git(vault, "git", settings, () => {}, m => errors.push(m), l => conflicts.push(...l.map(c => c.path)));
  } else {
    fs.mkdirSync(vault);
    const m = new MobileGit(
      { fs, http, dir: vault, token: () => TOKEN, author: () => ({ name: "Moi", email: "t@t" }) },
      settings, () => {}, m => errors.push(m), l => conflicts.push(...l.map(c => c.path)),
    );
    await m.connect(url);
    git = m;
  }
  const t = (s: string) => `${kind} : ${s}`;
  const head = () => g(remote, "rev-parse", "main");
  const merges = () => Number(g(remote, "rev-list", "--count", "--merges", "main"));
  const count = () => Number(g(remote, "rev-list", "--count", "main"));
  const show = (f: string) => g(remote, "show", `main:${f}`) + "\n";
  const write = (f: string, s: string) => fs.writeFileSync(`${vault}/${f}`, s);
  const read = (f: string) => fs.readFileSync(`${vault}/${f}`, "utf8");
  const remoteEdit = (fn: () => void) => {
    g(other, "pull", "-q", "--ff-only");
    fn();
    g(other, "add", "-A");
    g(other, "commit", "-qm", "Ailleurs");
    g(other, "push", "-q");
  };
  const local = () => g(vault, "rev-parse", "main");

  // 1. Rien à sauvegarder
  let before = head();
  await git.sync(true);
  check(t("aucun changement, aucun commit"), head() === before && local() === before);
  write("a.md", note({ 1: "essai" }));
  await sleep(20);
  write("a.md", note());
  await git.sync(true);
  check(t("modif annulée, aucun commit"), head() === before && local() === before);

  // 2. Modif annulée alors qu'elle était déjà préparée (synchro interrompue)
  write("a.md", note({ 1: "essai" }));
  g(vault, "add", "a.md");
  await sleep(20);
  write("a.md", note());
  await git.sync(true);
  check(t("modif préparée puis annulée, aucun commit vide"), head() === before && local() === before, g(vault, "log", "--oneline"));

  // 3. Une autre note a changé sur GitHub : récupérée avant, pas de fusion
  remoteEdit(() => fs.writeFileSync(`${other}/b.md`, note({ 2: "b ailleurs" })));
  let n = count();
  write("a.md", note({ 1: "a ici" }));
  await git.sync();
  check(t("notes différentes : un seul commit, sans fusion"), count() === n + 1 && merges() === 0, g(remote, "log", "--oneline", "--graph"));
  check(t("notes différentes : tout est là"), read("b.md").includes("b ailleurs") && show("a.md").includes("a ici") && show("b.md").includes("b ailleurs"));

  // 4. Même changement des deux côtés : rien à commiter
  remoteEdit(() => fs.writeFileSync(`${other}/c.md`, note({ 3: "pareil" })));
  before = head();
  write("c.md", note({ 3: "pareil" }));
  await git.sync();
  check(t("même changement des deux côtés, aucun commit"), head() === before && local() === before, g(remote, "log", "--oneline", "--graph"));

  // 5. Même note, lignes différentes : les deux modifs gardées
  remoteEdit(() => fs.writeFileSync(`${other}/c.md`, note({ 3: "pareil", 11: "bas ailleurs" })));
  write("c.md", note({ 1: "haut ici", 3: "pareil" }));
  await git.sync();
  check(t("même note : les deux modifs gardées"), ["haut ici", "bas ailleurs"].every(x => show("c.md").includes(x) && read("c.md").includes(x)));
  check(t("même note : pas de conflit"), conflicts.length === 0, conflicts);

  // 6. Supprimée ici, modifiée sur GitHub : la modif n'est pas perdue, et on le dit
  remoteEdit(() => fs.writeFileSync(`${other}/b.md`, note({ 2: "b encore" })));
  fs.rmSync(`${vault}/b.md`);
  await git.sync();
  check(t("supprimée ici, modifiée ailleurs : gardée et signalée"), read("b.md").includes("b encore") && conflicts.includes("b.md"), conflicts);

  // 7. Même ligne : les deux versions gardées
  conflicts.length = 0;
  remoteEdit(() => fs.writeFileSync(`${other}/a.md`, note({ 1: "a ailleurs" })));
  write("a.md", note({ 1: "a toujours ici" }));
  await git.sync();
  check(t("même ligne : deux versions gardées"), read("a.md").includes("a toujours ici") && fs.readdirSync(vault).some(f => /^a \(conflit/.test(f) && read(f).includes("a ailleurs")), fs.readdirSync(vault));
  check(t("aucune erreur"), errors.length === 0, errors);

  // 8. Hors ligne : le commit se fait quand même
  const at = local();
  g(vault, "config", "remote.origin.url", kind === "ordinateur" ? path.join(dir, "absent.git") : "http://127.0.0.1:1/absent.git");
  write("a.md", note({ 1: "hors ligne" }));
  await git.sync();
  check(t("hors ligne : modif commitée sur l'appareil"), local() !== at && g(vault, "show", "main:a.md").includes("hors ligne"));
  check(t("hors ligne : problème signalé"), errors.length === 1, errors);
  g(vault, "config", "remote.origin.url", kind === "ordinateur" ? remote : url);
  remoteEdit(() => fs.writeFileSync(`${other}/d.md`, "d\n"));
  await git.sync(true);
  check(t("retour en ligne : tout est envoyé"), show("a.md").includes("hors ligne") && read("d.md") === "d\n" && head() === local());
  check(t("coffre propre à la fin"), g(vault, "status", "--porcelain") === "", g(vault, "status", "--porcelain"));
}

(async () => {
  const server = spawn("node", ["tools/e2e/githttp.mjs", ROOT, String(PORT), TOKEN], { stdio: "ignore" });
  try {
    await sleep(500);
    await Promise.all([scenario("ordinateur"), scenario("téléphone")]);
  } finally {
    server.kill();
    await sleep(200);
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log(failed ? `${failed} ÉCHEC(S)` : "Tout est OK");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
