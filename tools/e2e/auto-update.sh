#!/bin/bash
# Mise à jour automatique dans un vrai Obsidian :
#  A. une version plus récente arrive sur le disque (comme par un pull git) → rechargement ;
#  B. une release plus récente (simulée) → téléchargement, écriture, rechargement ;
#  C. l'API GitHub réelle répond, et la release actuelle n'est pas réinstallée.
cd "$(dirname "$0")"; T=$PWD; E=$T/../../.build/e2e; ROOT=$T/../..
c() { timeout 60 node $T/cdp.mjs "$@"; }
ok=0; ko=0
check() { if [ "$2" = "$3" ]; then echo "✔ $1"; ok=$((ok+1)); else echo "✘ $1 (attendu « $3 », obtenu « $2 »)"; ko=$((ko+1)); fi; }
for p in $(pgrep -i obsidian); do grep -qa 'e2e/userdata' /proc/$p/cmdline 2>/dev/null && kill $p; done; sleep 2
./setup.sh >/dev/null
("${OBSIDIAN:-$HOME/AppImages/Obsidian-1.15.1.AppImage}" --user-data-dir=$E/userdata --remote-debugging-port=9333 > $E/obsidian.log 2>&1 &)
for i in $(seq 1 30); do curl -s http://127.0.0.1:9333/json 2>/dev/null | grep -q '"page"' && break; sleep 1; done; sleep 4
c v1 'app.plugins.setEnable(true); return 1' >/dev/null
for i in $(seq 1 30); do [ "$(c v1 'return String(!!app.plugins.plugins["collab-vault"]?.session?.seeded)')" = true ] && break; sleep 1; done
CUR=$(node -p "require('$ROOT/manifest.json').version")
check "version chargée au départ" "$(c v1 'return app.plugins.plugins["collab-vault"].manifest.version')" "$CUR"

# Fabrique une version « $1 » du plugin dans le dossier $2 (main.js marqué).
make() {
  mkdir -p $2
  { cat $ROOT/main.js; echo; echo "globalThis.__cvMarker = \"$1\";"; } > $2/main.js
  cp $ROOT/styles.css $2/
  node -e "const m=require('$ROOT/manifest.json'); m.version='$1'; require('fs').writeFileSync('$2/manifest.json', JSON.stringify(m,null,2))"
}
state() { c v1 'const p=app.plugins.plugins["collab-vault"]; return [p?.manifest.version, globalThis.__cvMarker ?? "-", String(!!p?.session)].join(" ")'; }
waitfor() { for i in $(seq 1 ${2:-90}); do [ "$(state)" = "$1" ] && break; sleep 1; done; state; }

echo "A. nouvelle version arrivée sur le disque"
make 9.9.1 $E/rel-a
cp $E/rel-a/main.js $E/rel-a/styles.css $E/rel-a/manifest.json $E/v1/.obsidian/plugins/collab-vault/
check "rechargé en 9.9.1, nouveau code, session relancée" "$(waitfor '9.9.1 9.9.1 true')" "9.9.1 9.9.1 true"
check "une seule instance du plugin" "$(c v1 'return String(document.querySelectorAll(".status-bar-item.plugin-collab-vault").length)')" "1"

echo "B. release plus récente (API simulée)"
make 9.9.2 $E/rel-b
c v1 "const p=app.plugins.plugins['collab-vault']; const io=p.updateIO(); const fs=require('fs');
  p.updateIO=()=>({...io,
    getJson: async()=>({tag_name:'9.9.2', draft:false, prerelease:false, assets:['main.js','manifest.json','styles.css'].map(n=>({name:n, browser_download_url:'$E/rel-b/'+n}))}),
    getBytes: async u=>{const b=fs.readFileSync(u); return b.buffer.slice(b.byteOffset, b.byteOffset+b.byteLength);}});
  await p.checkReleaseUpdate(); return 1" >/dev/null
check "rechargé en 9.9.2 depuis la release" "$(waitfor '9.9.2 9.9.2 true' 30)" "9.9.2 9.9.2 true"
check "fichiers écrits dans le coffre" "$(node -p "require('$E/v1/.obsidian/plugins/collab-vault/manifest.json').version")" "9.9.2"
check "main.js identique à la release" "$(cmp -s $E/rel-b/main.js $E/v1/.obsidian/plugins/collab-vault/main.js && echo oui)" "oui"

echo "C. vraie API GitHub"
TAG=$(c v1 'return (await app.plugins.plugins["collab-vault"].updateIO().getJson("https://api.github.com/repos/TheoYOSHIURA/obsidian-collab-vault/releases/latest")).tag_name')
echo "  dernière release : $TAG"
check "l'API répond" "$([ -n "$TAG" ] && [ "${TAG#ERREUR}" = "$TAG" ] && echo oui)" "oui"
c v1 'await app.plugins.plugins["collab-vault"].checkReleaseUpdate(); return 1' >/dev/null; sleep 3
check "pas de retour en arrière depuis 9.9.2" "$(state)" "9.9.2 9.9.2 true"

echo "D. réglage désactivé"
c v1 'const p=app.plugins.plugins["collab-vault"]; p.settings.autoUpdate=false; await p.saveData(p.settings); return 1' >/dev/null
make 9.9.3 $E/rel-d; cp $E/rel-d/* $E/v1/.obsidian/plugins/collab-vault/; sleep 75
check "rien ne bouge quand c'est désactivé" "$(state)" "9.9.2 9.9.2 true"

for p in $(pgrep -i obsidian); do grep -qa 'e2e/userdata' /proc/$p/cmdline 2>/dev/null && kill $p; done
echo "$ok OK, $ko échec(s)"; [ $ko = 0 ]
