// Téléphone : retrouver les dépôts GitHub accessibles avec le jeton (pour les choisir dans une liste
// au lieu de taper l'adresse) et l'identité du compte (pour pré-remplir nom et e-mail).

/** Requête GET à l'API GitHub avec le jeton ; json est null si la réponse n'en est pas. */
export type GithubGet = (url: string, token: string) => Promise<{ status: number; json: any }>;

export interface GithubRepo {
  fullName: string;
  url: string;
  private: boolean;
}

const API = "https://api.github.com";
const MAX_PAGES = 5;

/** Adresse du dépôt du plugin, collée par erreur à la place de celle des notes. */
export const isPluginRepo = (url: string) => /\/obsidian-collab-vault(\.git)?\/?$/i.test(url.trim());

function refusal(status: number) {
  if (status === 401) return "GitHub refuse ce jeton : vérifie qu'il est copié en entier et qu'il n'a pas expiré.";
  if (status === 403) return "GitHub refuse l'accès (jeton sans droits suffisants, ou trop de requêtes : réessaie dans un moment).";
  return `GitHub a répondu ${status}.`;
}

/**
 * Dépôts que le jeton peut lire, les plus récemment modifiés d'abord. Un jeton « fine-grained »
 * ne voit que les dépôts choisis à sa création. Le dépôt du plugin est écarté : ce n'est jamais un coffre.
 */
export async function listRepos(get: GithubGet, token: string): Promise<{ repos: GithubRepo[] } | { error: string }> {
  const repos: GithubRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let r: { status: number; json: any };
    try {
      r = await get(`${API}/user/repos?per_page=100&sort=pushed&page=${page}`, token);
    } catch (e: any) {
      return { error: "Impossible de joindre GitHub : vérifie la connexion internet." };
    }
    if (r.status !== 200 || !Array.isArray(r.json)) return { error: refusal(r.status) };
    for (const x of r.json) {
      const url = String(x?.clone_url ?? "");
      if (!url || isPluginRepo(url)) continue;
      repos.push({ fullName: String(x.full_name ?? url), url, private: !!x.private });
    }
    if (r.json.length < 100) break;
  }
  return { repos };
}

/**
 * Nom et e-mail à proposer pour les sauvegardes. L'e-mail est l'adresse « noreply » de GitHub :
 * les commits sont rattachés au compte sans exposer l'adresse réelle.
 */
export async function githubIdentity(get: GithubGet, token: string): Promise<{ name: string; email: string } | null> {
  try {
    const r = await get(`${API}/user`, token);
    const login = r.json?.login;
    if (r.status !== 200 || !login) return null;
    const id = r.json.id;
    return {
      name: String(r.json.name || login),
      email: id ? `${id}+${login}@users.noreply.github.com` : `${login}@users.noreply.github.com`,
    };
  } catch {
    return null;
  }
}

/** Coffre sans notes (la note d'accueil d'Obsidian ne compte pas) : on propose d'y récupérer un dépôt. */
export function isEmptyVault(paths: string[]) {
  return paths.every(p => /^(Welcome|Bienvenue)\.md$/i.test(p));
}
