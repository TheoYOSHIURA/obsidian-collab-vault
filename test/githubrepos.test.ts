import { GithubGet, githubIdentity, isEmptyVault, isPluginRepo, listRepos } from "../src/githubrepos";

const assert = (c: unknown, m: string) => { if (!c) throw new Error("ÉCHEC : " + m); };

const repo = (i: number, extra: object = {}) => ({
  full_name: `moi/depot-${i}`,
  clone_url: `https://github.com/moi/depot-${i}.git`,
  private: i % 2 === 0,
  ...extra,
});

/** Faux GitHub : une liste de dépôts paginée par 100, et le compte. */
function fakeGithub(count: number, opts: { status?: number; user?: any } = {}) {
  const calls: string[] = [];
  const get: GithubGet = async (url, token) => {
    calls.push(url);
    if (token !== "bon-jeton-1234567890") return { status: 401, json: { message: "Bad credentials" } };
    if (opts.status) return { status: opts.status, json: null };
    if (url.endsWith("/user")) return { status: 200, json: opts.user ?? { login: "moi", id: 42, name: null } };
    const page = Number(new URL(url).searchParams.get("page"));
    const all = Array.from({ length: count }, (_, i) => repo(i));
    return { status: 200, json: all.slice((page - 1) * 100, page * 100) };
  };
  return { get, calls };
}

(async () => {
  // Liste simple
  let g = fakeGithub(3);
  let r = await listRepos(g.get, "bon-jeton-1234567890");
  assert("repos" in r && r.repos.length === 3, "3 dépôts");
  assert("repos" in r && r.repos[0].url === "https://github.com/moi/depot-0.git" && r.repos[0].private, "champs du dépôt");
  assert(g.calls.length === 1, "une seule page quand < 100");

  // Pagination
  g = fakeGithub(230);
  r = await listRepos(g.get, "bon-jeton-1234567890");
  assert("repos" in r && r.repos.length === 230 && g.calls.length === 3, "pagination sur 3 pages");

  // Le dépôt du plugin n'est jamais proposé
  const withPlugin: GithubGet = async () => ({
    status: 200,
    json: [repo(1), { full_name: "x/obsidian-collab-vault", clone_url: "https://github.com/x/obsidian-collab-vault.git" }],
  });
  r = await listRepos(withPlugin, "t");
  assert("repos" in r && r.repos.length === 1, "dépôt du plugin écarté");

  // Erreurs lisibles
  r = await listRepos(fakeGithub(1).get, "mauvais");
  assert("error" in r && /refuse ce jeton/.test(r.error), "jeton refusé : " + JSON.stringify(r));
  r = await listRepos(fakeGithub(1, { status: 403 }).get, "bon-jeton-1234567890");
  assert("error" in r && /refuse l'accès/.test(r.error), "403");
  r = await listRepos(async () => { throw new Error("net"); }, "t");
  assert("error" in r && /internet/.test(r.error), "hors ligne");

  // Identité : nom du compte (ou pseudo) et e-mail noreply
  let who = await githubIdentity(fakeGithub(0).get, "bon-jeton-1234567890");
  assert(who?.name === "moi" && who.email === "42+moi@users.noreply.github.com", "identité : " + JSON.stringify(who));
  who = await githubIdentity(fakeGithub(0, { user: { login: "moi", id: 7, name: "Théo" } }).get, "bon-jeton-1234567890");
  assert(who?.name === "Théo", "nom complet préféré");
  assert((await githubIdentity(fakeGithub(0).get, "mauvais")) === null, "identité sans jeton valable");

  // Coffre vide
  assert(isEmptyVault([]) && isEmptyVault(["Welcome.md"]) && isEmptyVault(["Bienvenue.md"]), "coffre vide");
  assert(!isEmptyVault(["Cours.md"]) && !isEmptyVault(["Welcome.md", "a.png"]) && !isEmptyVault(["dossier/Welcome.md"]), "coffre non vide");

  assert(isPluginRepo("https://github.com/x/obsidian-collab-vault.git") && !isPluginRepo("https://github.com/x/notes.git"), "isPluginRepo");
  console.log("githubrepos : OK");
})().catch(e => { console.error(e); process.exit(1); });
