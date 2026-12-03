// Conflits ordinateur ↔ téléphone : la synchro ne bloque jamais, chaque conflit est signalé
// avec de quoi relire les deux versions, et « annuler mes modifs » revient à GitHub.
import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import http from "isomorphic-git/http/node";
import { MobileGit } from "../src/mobilegit";
import { Git, GitBase } from "../src/git";
import { assemble, asText, chunks, type Conflict } from "../src/conflicts";
import { check, sleep, failed } from "./fakes";

const ROOT = path.resolve(".build/cf-test");
const TOKEN = "jeton";
const PORT = 18766;
const URL = `http://127.0.0.1:${PORT}/remote.git`;
const shell = process.platform === "win32" ? "bash" : "/bin/sh";
const sh = (cmd: string, cwd = ROOT) => execSync(cmd, { cwd, stdio: "pipe", shell }).toString().trim();
const read = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);

/** Écriture comme le ferait le plugin (ici directement sur le disque). */
const writer = (dir: string) => async (p: string, data: Uint8Array | null) => {
  const full = path.join(dir, p);
  if (!data) return fs.rmSync(full, { force: true });
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
};

async function main() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  sh("git init -q --bare -b main remote.git && git -C remote.git config http.receivepack true");
  sh("git clone -q remote.git pc 2>/dev/null; true");
  const pc = path.join(ROOT, "pc");
  sh("git config user.email pc@t && git config user.name PC && git config core.autocrlf false", pc);
  for (const n of ["a", "b", "c", "d", "e"]) fs.writeFileSync(`${pc}/${n}.md`, `titre ${n}\nligne 2\nligne 3\n`);
  fs.mkdirSync(`${pc}/dossier/sous`, { recursive: true });
  fs.writeFileSync(`${pc}/dossier/sous/f.md`, "note f\n");
  fs.writeFileSync(`${pc}/img.png`, Buffer.from([1, 2, 3, 0]));
  sh("git add -A && git commit -qm init && git push -q origin HEAD:main", pc);

  const server = spawn("node", ["tools/e2e/githttp.mjs", ROOT, String(PORT), TOKEN], { stdio: "ignore" });
  await sleep(500);
  try {
    const settings = () => ({ commitMessage: "{{date}} ({{count}})", push: true, pullBeforePush: true });
    const pcConf: Conflict[] = [];
    const telConf: Conflict[] = [];
    const errors: string[] = [];
    const pg = new Git(pc, "git", settings, () => {}, m => errors.push("pc: " + m));
    pg.onConflicts = c => pcConf.push(...c);
    const phone = path.join(ROOT, "phone");
    fs.mkdirSync(phone);
    const tg = new MobileGit({ fs, http, dir: phone, token: () => TOKEN, author: () => ({ name: "Tel", email: "t@t" }) }, settings, () => {}, m =>
      errors.push("tel: " + m),
    );
    tg.onConflicts = c => telConf.push(...c);
    await tg.connect(URL);

    // --- téléphone : PC supprime a, le téléphone modifie a (bloquait la synchro pour toujours)
    fs.rmSync(`${pc}/a.md`);
    await pg.sync(true);
    fs.writeFileSync(`${phone}/a.md`, "titre a\nligne 2 tel\nligne 3\n");
    await tg.sync(true);
    check("tel, supprimé sur GitHub : pas d'erreur", tg.lastError === null, tg.lastError);
    check("tel, supprimé sur GitHub : note gardée", read(`${phone}/a.md`)?.includes("ligne 2 tel") === true);
    check("tel, supprimé sur GitHub : conflit signalé", telConf.some(c => c.path === "a.md" && c.kind === "deletedByThem"), telConf);
    check("tel, supprimé sur GitHub : envoyé", sh("git show main:a.md", path.join(ROOT, "remote.git")).includes("ligne 2 tel"));

    // --- téléphone : même ligne modifiée des deux côtés, + une ligne différente
    await pg.sync(true);
    fs.writeFileSync(`${pc}/b.md`, "titre b PC\nligne 2\nligne 3\n");
    fs.writeFileSync(`${pc}/c.md`, "titre c\nligne 2\nligne 3 PC\n");
    await pg.sync(true);
    fs.writeFileSync(`${phone}/b.md`, "titre b TEL\nligne 2\nligne 3\n");
    fs.writeFileSync(`${phone}/c.md`, "titre c TEL\nligne 2\nligne 3\n");
    telConf.length = 0;
    await tg.sync(true);
    check("tel, même ligne : notre version gardée", read(`${phone}/b.md`) === "titre b TEL\nligne 2\nligne 3\n", read(`${phone}/b.md`));
    check("tel, lignes différentes : fusion propre", read(`${phone}/c.md`) === "titre c TEL\nligne 2\nligne 3 PC\n", read(`${phone}/c.md`));
    const cb = telConf.find(c => c.path === "b.md");
    check("tel, même ligne : un seul conflit (b)", telConf.length === 1 && cb?.kind === "text", telConf);
    if (cb) {
      const ours = asText(await tg.readAt(cb.ours, cb.path))!;
      const theirs = asText(await tg.readAt(cb.theirs, cb.path))!;
      const base = asText(cb.base ? await tg.readAt(cb.base, cb.path) : null) ?? "";
      const parts = chunks(ours, base, theirs);
      check("outil : un bloc en conflit", parts.filter(p => "conflict" in p).length === 1, parts);
      check("outil : prendre GitHub", assemble(parts, ["theirs"]) === "titre b PC\nligne 2\nligne 3\n");
      check("outil : garder les deux", assemble(parts, ["both"]) === "titre b TEL\ntitre b PC\nligne 2\nligne 3\n");
    }
    check("tel, sous-dossiers intacts après fusion", read(`${phone}/dossier/sous/f.md`) === "note f\n");

    // --- ordinateur : même ligne, le téléphone a poussé avant
    await pg.sync(true);
    fs.writeFileSync(`${phone}/d.md`, "titre d TEL\nligne 2\nligne 3\n");
    await tg.sync(true);
    fs.writeFileSync(`${pc}/d.md`, "titre d PC\nligne 2\nligne 3\n");
    fs.writeFileSync(`${pc}/img.png`, Buffer.from([9, 0]));
    fs.writeFileSync(`${phone}/img.png`, Buffer.from([7, 0]));
    await tg.sync(true);
    pcConf.length = 0;
    await pg.sync(true);
    check("pc, même ligne : pas d'erreur", pg.lastError === null, pg.lastError);
    check("pc, même ligne : notre version gardée", read(`${pc}/d.md`) === "titre d PC\nligne 2\nligne 3\n");
    check("pc : conflits texte et image signalés", pcConf.some(c => c.path === "d.md" && c.kind === "text") && pcConf.some(c => c.path === "img.png" && c.kind === "binary"), pcConf);
    const cd = pcConf.find(c => c.path === "d.md");
    check("pc : version GitHub relisible", cd ? asText(await pg.readAt(cd.theirs, "d.md")) === "titre d TEL\nligne 2\nligne 3\n" : false);

    // --- ordinateur : supprimé ici, modifié sur GitHub
    await tg.sync(true);
    fs.writeFileSync(`${phone}/e.md`, "titre e\nligne 2 TEL\nligne 3\n");
    await tg.sync(true);
    fs.rmSync(`${pc}/e.md`);
    pcConf.length = 0;
    await pg.sync(true);
    check("pc, supprimé ici : pas d'erreur", pg.lastError === null, pg.lastError);
    check("pc, supprimé ici : note remise", read(`${pc}/e.md`)?.includes("ligne 2 TEL") === true);
    check("pc, supprimé ici : conflit signalé", pcConf.some(c => c.path === "e.md" && c.kind === "deletedByUs"), pcConf);
    check("pc : dépôt propre", sh("git status --porcelain", pc) === "", sh("git status --porcelain", pc));

    // --- annuler mes modifs
    for (const [name, g, dir] of [["pc", pg, pc], ["tel", tg, phone]] as [string, GitBase, string][]) {
      await g.sync(true);
      await tg.sync(true);
      await pg.sync(true);
      const before = sh("git show main:b.md", path.join(ROOT, "remote.git"));
      fs.writeFileSync(`${dir}/b.md`, "brouillon à jeter\n");
      fs.writeFileSync(`${dir}/nouvelle.md`, "à jeter aussi\n");
      fs.writeFileSync(`${dir}/c.md`, "à garder\n");
      const changes = (await g.info()).changes;
      await g.discard(changes.filter(c => c.path === "b.md"), writer(dir));
      check(`${name}, annuler un fichier : b revient`, read(`${dir}/b.md`) === before + "\n", read(`${dir}/b.md`));
      check(`${name}, annuler un fichier : le reste intact`, read(`${dir}/c.md`) === "à garder\n");
      // commits locaux pas encore envoyés + fichiers modifiés : tout revient à GitHub
      const gitOnly = g as any;
      await gitOnly.exclusive(async () => {
        if (g instanceof Git) await g.run(["add", "-A"]).then(() => g.run(["commit", "-qm", "local"]));
      });
      await g.discard("all", writer(dir));
      const info = await g.info();
      check(`${name}, tout annuler : rien en attente`, info.changes.length === 0 && info.ahead === 0, info.changes);
      check(`${name}, tout annuler : nouvelle note supprimée`, !fs.existsSync(`${dir}/nouvelle.md`));
      check(`${name}, tout annuler : c revient`, read(`${dir}/c.md`) === sh("git show main:c.md", path.join(ROOT, "remote.git")) + "\n");
    }
    check("aucune erreur", errors.length === 0, errors);
  } finally {
    server.kill();
  }
  if (failed()) process.exit(1);
  console.log("\nconflits : OK");
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
