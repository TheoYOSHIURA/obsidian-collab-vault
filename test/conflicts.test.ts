// Conflits avec GitHub : rien ne se perd, rien ne bloque. Mêmes scénarios pour le moteur de
// l'ordinateur (programme git) et celui du téléphone (isomorphic-git, vrai serveur HTTP).
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import http from "isomorphic-git/http/node";
import { conflictMessage, differingLines, keptCopyPath, parseConflictCopy } from "../src/conflictfiles";
import { Git, GitBase } from "../src/git";
import { MobileGit } from "../src/mobilegit";
import { conflictPath, merge3 } from "../src/session";
import type { Conflict } from "../src/treemerge";
import { check, sleep, failed } from "./fakes";

const ROOT = path.resolve(".build/conflicts-test");
const PORT = 18766;
const TOKEN = "jeton-de-test";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const PNG = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, n]);
const NOTE = "l1\nl2\nl3\nl4\nl5\nl6\nl7\n";
const settings = () => ({ commitMessage: "vault: {{date}}", push: true, pullBeforePush: true });

function identity(dir: string) {
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
}

/** Un dépôt, un autre appareil (`pc`) et l'appareil testé (`dir`), tous à jour. */
async function setup(name: string, mobile: boolean) {
  const bare = path.join(ROOT, name + ".git");
  const pc = path.join(ROOT, name + "-pc");
  const dir = path.join(ROOT, name);
  git(ROOT, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "http.receivepack", "true");
  git(ROOT, "init", "-q", "-b", "main", pc);
  identity(pc);
  git(pc, "remote", "add", "origin", bare);
  fs.mkdirSync(`${pc}/Été`);
  fs.writeFileSync(`${pc}/Été/Cours.md`, NOTE);
  fs.writeFileSync(`${pc}/image.png`, PNG(0));
  fs.writeFileSync(`${pc}/plan.canvas`, '{\n"a": 0\n}\n');
  fs.mkdirSync(`${pc}/.obsidian`);
  fs.writeFileSync(`${pc}/.obsidian/app.json`, '{"v": 0}\n');
  git(pc, "add", "-A");
  git(pc, "commit", "-qm", "init");
  git(pc, "push", "-q", "-u", "origin", "main");

  const errors: string[] = [];
  const conflicts: Conflict[] = [];
  const onError = (m: string) => errors.push(m);
  const onConflicts = (l: Conflict[]) => conflicts.push(...l);
  let g: GitBase;
  if (mobile) {
    fs.mkdirSync(dir);
    const m = new MobileGit(
      { fs, http, dir, token: () => TOKEN, author: () => ({ name: "Tel", email: "tel@t" }) },
      settings, () => {}, onError, onConflicts,
    );
    await m.connect(`http://127.0.0.1:${PORT}/${name}.git`);
    g = m;
  } else {
    git(ROOT, "-c", "core.autocrlf=false", "clone", "-q", bare, dir);
    identity(dir);
    g = new Git(dir, "git", settings, () => {}, onError, onConflicts);
  }
  const push = () => {
    git(pc, "add", "-A");
    git(pc, "commit", "-qm", "autre appareil");
    git(pc, "push", "-q");
  };
  const read = (f: string) => fs.readFileSync(`${dir}/${f}`, "utf8");
  const ok = () => !errors.length && !g.lastError && git(bare, "rev-parse", "main") === git(dir, "rev-parse", "HEAD") && !git(dir, "status", "--porcelain");
  return { g, pc, dir, bare, errors, conflicts, push, read, ok };
}

async function scenarios(label: string, mobile: boolean) {
  const t = (s: string) => `${label} : ${s}`;
  const id = mobile ? "tel" : "ordi";

  {
    const s = await setup(id + "-lignes", mobile);
    fs.writeFileSync(`${s.pc}/Été/Cours.md`, NOTE.replace("l1", "l1 PC").replace("l7", "l7 PC"));
    s.push();
    fs.writeFileSync(`${s.dir}/Été/Cours.md`, NOTE.replace("l1", "l1 ici").replace("l4", "l4 ici"));
    await s.g.sync(true);
    check(t("même ligne : notre ligne gardée, les autres modifs fusionnées"), s.read("Été/Cours.md") === "l1 ici\nl2\nl3\nl4 ici\nl5\nl6\nl7 PC\n", s.read("Été/Cours.md"));
    const c = s.conflicts[0];
    check(t("même ligne : un conflit signalé avec sa copie"), s.conflicts.length === 1 && c.path === "Été/Cours.md" && parseConflictCopy(c.copy ?? "")?.path === "Été/Cours.md", s.conflicts);
    check(t("même ligne : l'autre version est entière dans la copie"), !!c?.copy && s.read(c.copy) === NOTE.replace("l1", "l1 PC").replace("l7", "l7 PC"));
    check(t("même ligne : tout est envoyé, sans erreur"), s.ok(), s.errors);
    await s.g.sync(true);
    check(t("même ligne : pas de nouvelle copie ensuite"), s.conflicts.length === 1 && fs.readdirSync(`${s.dir}/Été`).length === 2);
  }
  for (const here of [true, false]) {
    const s = await setup(`${id}-suppr-${here ? "ici" : "la-bas"}`, mobile);
    const [deleted, edited] = here ? [s.dir, s.pc] : [s.pc, s.dir];
    fs.rmSync(`${deleted}/Été/Cours.md`);
    fs.writeFileSync(`${edited}/Été/Cours.md`, NOTE + "ajout\n");
    s.push();
    await s.g.sync(true);
    const what = here ? "supprimée ici, modifiée ailleurs" : "modifiée ici, supprimée ailleurs";
    check(t(`${what} : note gardée`), fs.existsSync(`${s.dir}/Été/Cours.md`) && s.read("Été/Cours.md") === NOTE + "ajout\n");
    check(t(`${what} : signalée, envoyée, pas bloquée`), s.ok() && s.conflicts.length === 1 && s.conflicts[0].copy === null, [s.errors, s.conflicts]);
  }
  {
    const s = await setup(id + "-fichiers", mobile);
    fs.writeFileSync(`${s.pc}/image.png`, PNG(1));
    fs.writeFileSync(`${s.pc}/plan.canvas`, '{\n"a": 1\n}\n');
    fs.writeFileSync(`${s.pc}/.obsidian/app.json`, '{"v": 1}\n');
    fs.writeFileSync(`${s.pc}/Jour.md`, "PC\n");
    s.push();
    fs.writeFileSync(`${s.dir}/image.png`, PNG(2));
    fs.writeFileSync(`${s.dir}/plan.canvas`, '{\n"a": 2\n}\n');
    fs.writeFileSync(`${s.dir}/.obsidian/app.json`, '{"v": 2}\n');
    fs.writeFileSync(`${s.dir}/Jour.md`, "ici\n");
    await s.g.sync(true);
    const copy = (p: string) => s.conflicts.find(c => c.path === p)?.copy ?? "absent";
    check(t("image : la nôtre intacte"), fs.readFileSync(`${s.dir}/image.png`).equals(PNG(2)));
    check(t("image : l'autre intacte dans la copie"), fs.existsSync(`${s.dir}/${copy("image.png")}`) && fs.readFileSync(`${s.dir}/${copy("image.png")}`).equals(PNG(1)));
    check(t("canvas : notre version entière (JSON valide)"), JSON.parse(s.read("plan.canvas")).a === 2 && JSON.parse(s.read(copy("plan.canvas"))).a === 1);
    check(t("même note créée des deux côtés : les deux gardées"), s.read("Jour.md") === "ici\n" && s.read(copy("Jour.md")) === "PC\n");
    check(t("réglages .obsidian : notre version, sans copie"), s.read(".obsidian/app.json") === '{"v": 2}\n' && fs.readdirSync(`${s.dir}/.obsidian`).length === 1);
    check(t("plusieurs fichiers : tout est envoyé"), s.ok() && s.conflicts.length === 3, [s.errors, s.conflicts]);
  }
}

async function main() {
  // Fusion de texte
  check("merge3 favorLocal : nos lignes en conflit, les autres fusionnées", merge3("A\nb\nc\nd\n", "a\nb\nc\nd\n", "X\nb\nc\nD\n", true).text === "A\nb\nc\nD\n");

  // Noms des copies
  const copy = conflictPath("Dossier/Ma note.md", "Tel (2)");
  const parsed = parseConflictCopy(copy);
  check("copie reconnue à son nom", parsed?.path === "Dossier/Ma note.md" && parsed.from === "Tel (2)", parsed);
  check("copie numérotée reconnue", parseConflictCopy(conflictPath("a.md", "GitHub", 2))?.path === "a.md");
  check("fichier sans extension", parseConflictCopy(conflictPath("v1.2/LISEZMOI", "GitHub"))?.path === "v1.2/LISEZMOI");
  check("note ordinaire ignorée", parseConflictCopy("Réunion (conflit avec Paul).md") === null);
  const kept = keptCopyPath(parsed!, () => false);
  check("« garder les deux » : quitte la liste", parseConflictCopy(kept) === null && kept.startsWith("Dossier/Ma note (autre version"), kept);
  check("« garder les deux » : nom libre", keptCopyPath(parsed!, p => p === kept) !== kept);
  check("aperçu : seulement ce qui diffère", JSON.stringify(differingLines("a\nb\nc", "a\nX\nc")) === '[["b"],["X"]]');
  check("message : nom de la note", conflictMessage([{ path: "d/Cours.md", copy: "x" }]).includes("« Cours »"));

  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  const server = spawn("node", ["tools/e2e/githttp.mjs", ROOT, String(PORT), TOKEN], { stdio: "ignore" });
  await sleep(500);
  try {
    await scenarios("ordinateur", false);
    await scenarios("téléphone", true);

    // Frappe pendant la récupération : rien n'est écrasé, et les modifs des autres ne sont pas annulées.
    const s = await setup("tel-frappe", true);
    fs.writeFileSync(`${s.pc}/Été/Cours.md`, NOTE.replace("l1", "l1 PC"));
    s.push();
    const m = s.g as any;
    const fetchBranch = m.fetchBranch.bind(m);
    m.fetchBranch = async (b: string) => {
      await fetchBranch(b);
      fs.writeFileSync(`${s.dir}/Été/Cours.md`, NOTE + "en cours de frappe\n");
    };
    await s.g.sync(true);
    check("téléphone, frappe pendant la récupération : texte intact", s.read("Été/Cours.md") === NOTE + "en cours de frappe\n" && !s.errors.length, s.errors);
    m.fetchBranch = fetchBranch;
    await s.g.sync(true);
    check("téléphone, synchro suivante : les deux modifs réunies", s.read("Été/Cours.md") === NOTE.replace("l1", "l1 PC") + "en cours de frappe\n" && s.ok(), s.read("Été/Cours.md"));
  } finally {
    server.kill();
  }
  console.log(failed() ? `\n${failed()} échec(s)` : "\nTout est OK");
  process.exit(failed() ? 1 : 0);
}
void main();
