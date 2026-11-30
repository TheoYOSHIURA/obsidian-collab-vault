import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { createVault, repoName, validName } from "../src/newvault";

const assert = (c: unknown, m: string) => { if (!c) throw new Error("ÉCHEC : " + m); };

(async () => {
  assert(repoName("Mon coffre!") === "Mon-coffre", "repoName");
  assert(validName("Mon coffre") && !validName("a/b") && !validName(".."), "validName");

  const root = mkdtempSync(join(tmpdir(), "cv-newvault-"));
  const plugin = join(root, "src-plugin");
  mkdirSync(plugin);
  writeFileSync(join(plugin, "main.js"), "//");
  writeFileSync(join(plugin, "manifest.json"), JSON.stringify({ id: "collab-vault" }));
  const ctx = {
    gitBin: "git",
    pluginDir: plugin,
    pluginRel: ".obsidian/plugins/collab-vault",
    ignored: [".obsidian/workspace.json", ".obsidian/plugins/collab-vault/data.json"],
    settings: { name: "test" },
    identity: { name: "Test", email: "test@example.com" },
    newRoom: () => ({ room: "r", secret: "s" }),
  };
  const dir = await createVault(ctx, { name: "Nouveau", parent: root, private: true, github: false, collab: true }, () => {});
  const p = (f: string) => join(dir, f);
  assert(existsSync(p(".obsidian/plugins/collab-vault/main.js")), "plugin copié");
  assert(JSON.parse(readFileSync(p(".obsidian/community-plugins.json"), "utf8"))[0] === "collab-vault", "plugin activé");
  assert(JSON.parse(readFileSync(p(".collab/room.json"), "utf8")).room === "r", "room.json");
  const tracked = execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" });
  assert(!tracked.includes("data.json"), "data.json ignoré");
  assert(tracked.includes("Bienvenue.md") && tracked.includes(".collab/room.json"), "commit initial");
  assert(execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim() === "main", "branche main");
  let threw = false;
  try { await createVault(ctx, { name: "Nouveau", parent: root, private: true, github: false, collab: false }, () => {}); } catch { threw = true; }
  assert(threw, "refuse un dossier existant");
  console.log("newvault : OK");
})().catch(e => { console.error(e); process.exit(1); });
