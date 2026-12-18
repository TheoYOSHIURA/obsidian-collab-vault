import { diskVersion, installLatest, newer, RELEASE_API, UpdateIO } from "../src/updater";

const assert = (c: unknown, m: string) => { if (!c) throw new Error("ÉCHEC : " + m); };
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

function fakeIO(release: any, disk: Record<string, string> = {}, assets: Record<string, string> = {}) {
  const written: string[] = [];
  const fs = { ...disk };
  const io: UpdateIO = {
    dir: ".obsidian/plugins/collab-vault",
    getJson: async url => { assert(url === RELEASE_API, "url API"); return release; },
    getBytes: async url => { if (!(url in assets)) throw new Error("404 " + url); return enc(assets[url]); },
    read: async p => fs[p] ?? null,
    write: async (p, d) => { written.push(p); fs[p] = dec(d); },
  };
  return { io, fs, written };
}

function release(tag: string, files = ["main.js", "manifest.json", "styles.css"]) {
  return { tag_name: tag, draft: false, prerelease: false, assets: files.map(n => ({ name: n, browser_download_url: `https://dl/${tag}/${n}` })) };
}
function assets(tag: string, id = "collab-vault"): Record<string, string> {
  return {
    [`https://dl/${tag}/main.js`]: "// main " + tag,
    [`https://dl/${tag}/styles.css`]: "/* css */",
    [`https://dl/${tag}/manifest.json`]: JSON.stringify({ id, version: tag }),
  };
}
const M = ".obsidian/plugins/collab-vault/manifest.json";

(async () => {
  assert(newer("0.4.10", "0.4.9") && !newer("0.4.9", "0.4.10") && !newer("0.4.10", "0.4.10"), "newer");
  assert(newer("1.0", "0.9.9") && newer("0.4.10.1", "0.4.10") && !newer("0.4", "0.4.0"), "newer longueurs");

  // Release plus récente : tout est écrit, manifest en dernier.
  let t = fakeIO(release("0.4.11"), { [M]: JSON.stringify({ version: "0.4.10" }) }, assets("0.4.11"));
  assert((await installLatest(t.io, "collab-vault", "0.4.10")) === "0.4.11", "installe 0.4.11");
  assert(t.written.at(-1) === M && t.written.length === 3, "manifest écrit en dernier");
  assert((await diskVersion(t.io)) === "0.4.11", "version disque à jour");

  // Pas de retour en arrière ni de réinstallation.
  t = fakeIO(release("0.4.10"), {}, assets("0.4.10"));
  assert((await installLatest(t.io, "collab-vault", "0.4.10")) === null && !t.written.length, "même version : rien");
  assert((await installLatest(t.io, "collab-vault", "0.5.0")) === null, "build de dev plus récent gardé");

  // Déjà sur le disque (arrivé par git) : pas de téléchargement, le rechargement s'en charge.
  t = fakeIO(release("0.4.11"), { [M]: JSON.stringify({ version: "0.4.11" }) }, assets("0.4.11"));
  assert((await installLatest(t.io, "collab-vault", "0.4.10")) === null && !t.written.length, "déjà sur le disque");

  // Release incomplète, pré-release, ou manifest d'un autre plugin : rien n'est écrit.
  t = fakeIO(release("0.4.11", ["manifest.json"]), {}, assets("0.4.11"));
  assert((await installLatest(t.io, "collab-vault", "0.4.10")) === null && !t.written.length, "sans main.js");
  t = fakeIO({ ...release("0.4.11"), prerelease: true }, {}, assets("0.4.11"));
  assert((await installLatest(t.io, "collab-vault", "0.4.10")) === null, "pré-release ignorée");
  t = fakeIO(release("0.4.11"), {}, assets("0.4.11", "autre"));
  let threw = false;
  try { await installLatest(t.io, "collab-vault", "0.4.10"); } catch { threw = true; }
  assert(threw && !t.written.length, "manifest étranger refusé");

  // Téléchargement raté au milieu : rien d'écrit.
  const a = assets("0.4.11");
  delete a["https://dl/0.4.11/manifest.json"];
  t = fakeIO(release("0.4.11"), {}, a);
  threw = false;
  try { await installLatest(t.io, "collab-vault", "0.4.10"); } catch { threw = true; }
  assert(threw && !t.written.length, "téléchargement raté : rien d'écrit");

  console.log("updater : OK");
})().catch(e => { console.error(e); process.exit(1); });
