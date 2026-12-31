# gh-actions

Les actions GitHub réutilisables. Un dossier par action, versionnées ensemble
par des tags `vX.Y.Z` plus un tag majeur mobile `vX`.

| Action | Ce qu'elle fait |
| --- | --- |
| [`pr-review`](#pr-review) | **Aristarque** relit une pull request en trois passes, chacune sur le modèle qui lui convient, puis poste un commentaire de synthèse. |

## pr-review

À l'ouverture d'une PR, un modèle la relit avec les conventions du dépôt sous les yeux et poste
un commentaire signé **Aristarque**. Ce qu'elle cherche est ce qu'un linter ne peut pas voir : les
règles propres au projet, les régressions fonctionnelles, les fuites de données.

Le nom vient d'Aristarque de Samothrace, qui relisait Homère au deuxième siècle avant notre ère en
portant dans la marge des signes de sévérité : l'obèle pour le vers qu'il tenait pour faux,
l'astérisque pour le doublon. C'est déjà « Bloquant », « À corriger » et la déduplication que fait
ici la passe de fusion. Le mot a fini par désigner en français un critique sévère.

La lecture est découpée en **trois passes indépendantes**, puis fusionnée : voir
[Trois passes plutôt qu'une](#trois-passes-plutôt-quune). Chaque passe choisit son provider, son
modèle et son niveau de raisonnement : voir [Le mix par passe](#le-mix-par-passe).

**Elle ne fait jamais échouer le job.** Une review est un avis, pas un gate. Quota épuisé, panne
du provider, clé absente : c'est dit dans un commentaire quand c'est possible, et le job sort en 0.
La seule chose qu'on refuse est le silence, qui laisserait une PR non relue passer pour une PR
jugée irréprochable.

### Installation dans un dépôt

Le workflow de référence est [`pr-review/templates/pr-review.yml`](pr-review/templates/pr-review.yml).
Pour l'installer dans un autre dépôt, sans clone (tout passe par `gh api`) :

```bash
scripts/deploy.sh aristarque <owner>/<repo> [--skip '<glob>']... [--doctrine <chemin>]... [--gate] [--force] [--dry-run]
```

Le script ouvre une PR `ci/aristarque-pr-review` qui ajoute le workflow (épinglé sur `@main`, auteur
autorisé = le login `gh` courant), détecte la doctrine du dépôt, refuse d'écraser une installation
existante sans `--force`, et pose le secret `OLLAMA_API_KEY` depuis 1Password. `--gate` rend le
statut `aristarque/review` obligatoire sur la branche par défaut. `--dry-run` n'écrit rien.
À la main : `gh secret set OLLAMA_API_KEY --repo <owner>/<repo>`.

**Sur quel runner.** Les minutes GitHub ne se paient que sur un dépôt privé. Quand un runner
portant le label `avolo` est enregistré sur le dépôt cible et que ce dépôt est privé, le script
écrit `runs-on: [self-hosted, linux, x64, avolo]` ; sinon `ubuntu-latest`. Un dépôt public n'y va
jamais : ses minutes sont gratuites, et la PR d'un inconnu y exécuterait son code sur le serveur.
Un workflow déjà installé ne bouge pas tout seul : changer la ligne `runs-on`, ou relancer le
script avec `--force`. Le runner doit fournir `git` et `gh`. Un runner ne prend qu'un job à la
fois : une review de plusieurs minutes y fait attendre les tests du même dépôt, d'où l'intérêt
d'une seconde instance quand les deux tournent sur chaque PR.

Aucune dépendance à installer : l'action n'importe que des builtins Node et pilote GitHub par le
CLI `gh`, déjà présent sur le runner. Le job reste donc vert même quand le lockfile de la branche
est cassé, c'est-à-dire précisément quand une review sert.

⚠️ **Une PR en conflit ne déclenche aucun workflow `pull_request`.** GitHub ne sait pas calculer
son commit de merge, donc il n'émet pas l'événement. Copilot, lui, passe par un autre mécanisme et
tourne quand même, ce qui rend l'asymétrie déroutante. Si la review ne part pas sur une PR neuve,
vérifier `gh pr view <n> --json mergeable` avant de suspecter le YAML : rebaser suffit. Corollaire,
`synchronize` n'étant pas dans les types écoutés, relancer la review après un rebase demande une
mention : voir [Déclencher une review à la demande](#déclencher-une-review-à-la-demande).

### Déclencher une review à la demande

Commenter `@aristarque review` sur une pull request relance la lecture. C'est le chemin qui manquait
pour une deuxième passe : `synchronize` n'est pas écouté, donc pousser des corrections ne rejoue
rien, et l'aller-retour brouillon (`gh pr ready --undo <n> && gh pr ready <n>`) marche mais laisse
deux événements parasites dans l'historique de la PR.

La mention passe outre le brouillon, contrairement aux deux autres déclencheurs. La règle du
brouillon existe pour ne pas dépenser de quota sans qu'on l'ait demandé, pas pour empêcher de le
demander.

**La garde sur l'auteur n'est pas optionnelle.** `issue_comment` s'exécute avec les secrets du dépôt
et un jeton en écriture, sur commentaire de n'importe qui. Sur un dépôt public, sans allowlist, un
inconnu déclenche la review en boucle et vide la clé Ollama. L'exemple ci-dessus filtre sur un login
unique ; `github.event.comment.author_association` comparé à `OWNER`, `MEMBER` ou `COLLABORATOR`
convient mieux à un dépôt qui a plusieurs mainteneurs.

**La concurrence descend au niveau du job**, et c'est la même histoire. Un run entre dans son
groupe de concurrence à sa création, avant que la garde `if` du job soit évaluée. Laissée au niveau
du workflow, elle faisait entrer dans le groupe le run né du commentaire de n'importe qui, qui
annulait la review en cours via `cancel-in-progress` puis se faisait écarter. La garde sur l'auteur
empêchait de lancer une review, pas d'en tuer une, ce qui rendait le déni de service trivial. Un job
écarté, lui, n'entre jamais dans le groupe.

Deux choses surprennent la première fois. GitHub n'exécute que la version du workflow présente sur
la branche par défaut, donc le déclencheur ne marche qu'une fois mergé, jamais depuis la PR qui
l'introduit. Et un run lancé par commentaire n'apparaît pas comme check sur la PR, seulement dans
l'onglet Actions : d'où la réaction `eyes` posée sur le commentaire déclencheur, qui coûte la permission
`issues: write`, un commentaire de conversation de PR étant un commentaire d'issue au sens de l'API.
Cette étape est en `continue-on-error` : un accusé de réception qui ferait échouer le job emporterait
la review avec lui, et il ne resterait alors ni réaction ni commentaire, donc aucun retour.

### Ne pas lancer une review qu'on va remplacer

Les trois passes partent en parallèle, chacune avec le contexte entier. L'entrée est donc dépensée
dans les secondes qui suivent le lancement, pas au fil du raisonnement : entre 150 000 et 270 000
tokens selon la PR, engagés d'un coup. Annuler un run devenu obsolète ne récupère que le
raisonnement et la sortie, jamais l'entrée. **La seule décision qui coûte est le lancement.**

Mesuré sur un dépôt piloté par plusieurs agents en parallèle : sur 43 runs réellement partis, 23 ont
été annulés par un lancement plus récent sur la même PR. Environ quatre millions de tokens d'entrée
pour des reviews que personne n'a lues.

D'où la répartition des rôles. Copilot relit chaque push tout seul, en trois minutes et sans rien
coûter : c'est lui qui porte le cycle corriger, pousser, relire, autant de fois qu'il le faut.
Aristarque se lance **une fois**, quand ce cycle a convergé, c'est-à-dire quand la relecture
automatique ne rend plus rien de neuf et qu'aucun correctif n'est en attente. Il est le seul à lire
la doctrine du dépôt, donc il doit voir l'état final et non les états intermédiaires qu'il n'aura
pas le temps de relire.

Corollaire, si un correctif manque alors que la review est déjà partie : le pousser, mais ne pas
redemander de review tout de suite. Attendre que le premier rapport tombe ou soit annulé, sinon la
même lecture est payée deux fois.

Le `cancel-in-progress: true` de l'exemple reste utile pour ce cas : il évite qu'un run condamné
finisse de brûler son raisonnement. Il ne rattrape pas le lancement de trop.

### Inputs

Seul `pr` est obligatoire.

| Input | Défaut | |
| --- | --- | --- |
| `pr` | — | Numéro de la PR à relire. |
| `enable` | `true` | `false` : l'action sort sans rien lire ni appeler. Coupe la review sans démonter le workflow. |
| `announce` | `true` | Poste « review en cours » **avant** les appels, que le rapport remplace en place. `false` : rien avant le rapport. |
| `status-check` | `false` | Pose le statut de commit qui fait attendre la review. Demande `statuses: write`. Voir ci-dessous. |
| `status-context` | `aristarque/review` | Nom du statut, à recopier tel quel dans la protection de branche. |
| `mode` | `review` | `abort` : ne rien lire ni appeler, seulement conclure ce qu'un run tué a laissé en suspens. |
| `ollama-api-key` | `''` | Clé Ollama Cloud. Vide : review ignorée sans bruit, job vert. |
| `deepseek-api-key` | `''` | Clé DeepSeek. Fait passer le [mix](#le-mix-par-passe) par l'API directe, qui **ajoute un cache de préfixe**. Vide : le même modèle, servi par Ollama. |
| `openai-api-key` | `''` | Clé du provider `openai` générique. Inutile sans `openai-base-url`. |
| `openai-base-url` | `''` | Base d'un endpoint OpenAI-compatible quelconque (Fireworks, Z.ai, OpenRouter…). |
| `openai-prefix-cache` | `false` | `true` si cet endpoint cache les préfixes. Sinon ses passes ne sont jamais séquencées. |
| `github-token` | `${{ github.token }}` | Jeton du CLI `gh`. Le jeton du job suffit, avec `pull-requests: write`. |
| `provider` | `ollama` | Provider des passes qui n'en désignent pas d'autre : `ollama`, `deepseek`, `openai`. |
| `model` | `glm-5.4:cloud` | Modèle du provider global, et de la seule passe « régression ». ⚠️ L'écrire **remet les quatre appels dessus** : voir ci-dessous. |
| `<passe>-provider` | `''` | Provider d'une passe : `regression`, `doctrine`, `data`, `merge`. |
| `<passe>-model` | `''` | Modèle d'une passe. |
| `<passe>-thinking` | `''` | Raisonnement d'une passe. Écrit ici, il **échappe au cran** d'`effort`. |
| `effort` | `balanced` | Ampleur des coupes dans ce qui est envoyé : `full`, `balanced`, `lean`. Voir ci-dessous. |
| `passes` | `''` | Passes à lancer (`regression`, `doctrine`, `data`), une par ligne. Vide : `effort` décide. |
| `thinking` | `max` | Effort de raisonnement des trois passes : `low`, `medium`, `high`, `max`, `off`. Un modèle qui refuse est relancé sans, un niveau refusé au défaut du modèle. ⚠️ `off` ne coupe rien sur GLM 5.3 et suivants, dont le minimum est `low`. |
| `merge-thinking` | `low` | Idem pour la fusion, qui confronte les trouvailles à des extraits du dépôt puis trie. `high` quand le mix est écarté. |
| `temperature` | `1` | **Ne pas mettre 0** : voir ci-dessous. |
| `seed` | `1` | Graine, pour que deux lectures du même diff se ressemblent. `off` rend sa variance au modèle. |
| `doctrine` | voir ci-dessous | Fichiers de conventions injectés dans le prompt, un chemin par ligne. |
| `skip` | `''` | Motifs de fichiers à ne pas relire, un par ligne. **S'ajoutent** au socle intégré. |
| `project-summary` | `''` | Deux ou trois lignes situant le projet, si la doctrine ne le fait pas. |
| `soft-sections` | `false` | Publier « Suggestions » et « À vérifier ». Éteint, le rapport s'arrête aux rubriques actionnables. |
| `max-findings` | `20` | Plafond de puces pour Bloquant, À corriger et Suggestions. « À vérifier » a son propre plafond de cinq, et les deux dernières rubriques ne comptent que si `soft-sections` est allumé. |
| `budget-chars` | `500000` | Plafond du contenu intégral des fichiers **touchés**. |
| `per-file-chars` | `80000` | Plafond par fichier. |
| `window-min-lines` | selon le cran | Taille à partir de laquelle un fichier part par extraits. `0` : jamais. |
| `imports-budget-chars` | `300000` | Plafond de ce qui est **importé**, joint en contexte. `0` : ni imports, ni usages des symboles modifiés. `120000` au cran `lean`. |
| `timeout-minutes` | `15` | Délai d'**une** requête. Le mur du job vaut « la plus longue chaîne en cache, plus la fusion » ; voir ci-dessous. |
| `max-output-tokens` | *(vide)* | Plafond de tokens de **sortie** d'une requête ; `budget-chars` borne l'entrée. Vide : le plafond du modèle. Le poser borne ce que coûte un appel qui part en boucle de raisonnement. |
| `dry-run` | `false` | `true` : la review part dans les logs, rien n'est posté. |

### Faire attendre la review

Un commentaire ne bloque rien. `mergeStateStatus` ne le voit pas, et un auto-merge armé part
par-dessus une review encore en cours : mesuré sur `avolo-shorts`, une PR mergée dix minutes après
le lancement d'une review qui en demandait quinze, et dont le run tournait encore sur une PR déjà
fermée.

Poser `status-check: true` fait poser à l'action un **statut de commit** sur la tête de la PR :

| Moment | État | Ce que ça dit |
| --- | --- | --- |
| au démarrage, avant tout appel | `pending` | une review est prévue, et elle n'est pas finie |
| rapport posté | `success` | la PR a été relue |
| aucune passe lançable, ou aucune qui aboutit | `failure` | la PR n'a **pas** été relue |
| run annulé ou délai dépassé (étape `mode: abort`) | `error` | la review a été interrompue |

**Le statut ne juge pas le contenu.** Un rapport plein de « Bloquant » sort en `success` : il
atteste qu'elle a été lue, pas qu'elle est propre. La doctrine tient — une review est un avis, pas
un gate — et ce qu'on gate est l'existence de la lecture, pas son verdict.

Il reste à le déclarer requis, côté dépôt, une fois pour toutes : `scripts/deploy.sh aristarque
<owner>/<repo> --gate`, ou à la main (la branche doit déjà avoir une protection) :

```
echo '["aristarque/review"]' | gh api -X POST \
  repos/<owner>/<repo>/branches/main/protection/required_status_checks/contexts --input -
```

Ce qui fait la valeur de ce mécanisme est le cas qu'un check ordinaire ne couvre pas : **un statut
requis mais absent bloque aussi le merge.** Toujours sur `avolo-shorts`, une PR passée en « prêt »
n'a produit *aucun run* — l'événement `ready_for_review` figure bien dans la timeline, le workflow
n'a jamais démarré. Un check requis y aurait bloqué le merge ; un commentaire absent, lui, ne se
distingue pas d'une PR jugée irréprochable. C'est le pendant du piège documenté plus haut : une PR
en conflit n'émet aucun événement `pull_request`, donc aucune review, donc aucun signal.

⚠️ **N'activer `status-check` que là où la clé est posée.** Sans clé, l'action sort avant de rien
poser (c'est le silence promis aux PR venues d'un fork, qui n'ont pas les secrets) : le check reste
absent, et le merge reste bloqué sans recours. Sur un dépôt qui reçoit des contributions
extérieures, laisser `false`.

### Dire qu'une review arrive

`announce` est allumée par défaut. Avant le premier appel au modèle, Aristarque pose un commentaire
« review en cours » qui nomme les passes qui partent et lie le run ; le rapport final **remplace ce
commentaire en place**, par le marqueur `<!-- aristarque -->` et un tag propre à ce run.

Ça lève une ambiguïté qui coûtait cher. Une PR sans commentaire ne distinguait pas quatre choses :
la review n'a pas été déclenchée, elle tourne encore, la clé est absente (l'action est alors
*totalement silencieuse*), ou il n'y avait rien à relire. Une annonce répond du deuxième cas, et le
statut ci-dessus des trois autres.

Chaque run pose désormais **son propre commentaire** : une PR relue plusieurs fois — `@aristarque
review` après corrections — porte un rapport par run, chacun remplaçant sa propre annonce en place.
Dès qu'un rapport aboutit, les rapports des runs précédents sont repliés (« minimized ») comme
périmés, pour que le courant reste seul visible sans effacer l'historique. Aucune permission
supplémentaire au-delà de `pull-requests: write`, déjà requise pour poster.

### Le mix par passe

Les quatre appels d'une review ne demandent pas le même modèle. « Régression fonctionnelle » trace
des appelants et des chemins d'erreur : c'est une recherche, et la valeur de GLM-5.2 y a été observée
sur de vraies PR ; GLM-5.4, qui lui succède au même tarif, n'y a pas encore été mesuré. « Doctrine du dépôt » applique des règles écrites qu'elle a sous les yeux. La
fusion confronte une trentaine de puces à des extraits déjà choisis. Payer les quatre au même tarif revient à
payer trois fois pour une profondeur dont une seule se sert.

Trois appels sur quatre partent donc sur `deepseek-v4.1-flash:1214-cloud`, **sans rien configurer** :

| Appel | Modèle | `thinking` |
| --- | --- | --- |
| régression fonctionnelle | `glm-5.4:cloud` | `max` |
| doctrine du dépôt | `deepseek-v4.1-flash:1214-cloud` | `false` |
| données et accès | `deepseek-v4.1-flash:1214-cloud` | `high` |
| fusion | `deepseek-v4.1-flash:1214-cloud` | `low` |

Doctrine tourne sans raisonnement : en `high`, elle épuisait ses 65 536 tokens de sortie sans
répondre dans 9 reviews sur 10 mesurées sur avolo-shorts (et `medium` aussi, sur #99), là où le repli
en `false` aboutissait.

Ollama Cloud facture désormais **au token**, comme DeepSeek, et non plus au temps GPU par niveau
d'usage. Relevé le 31 décembre 2026 sur ollama.com/pricing, prix par million de tokens : `glm-5.4`
entrée 1,40 $ / sortie 4,40 $ (comme `glm-5.2`), contre `deepseek-v4.1-flash` entrée 0,30 $ / sortie
1,20 $ de 12:00 à 18:00 UTC en semaine, et moitié prix le reste du temps. Déplacer
trois appels sur quatre reste largement payant, avec la seule clé Ollama et sans compte à ouvrir.

Le tag DeepSeek est daté exprès : chez Ollama, `deepseek-v4.1-flash:cloud` pointe encore sur une
version antérieure à celle du 14 décembre 2026. GLM-5.4, lui, ne sait pas couper son raisonnement :
s'il y épuise sa sortie, il est rejoué en `low`, là où les autres modèles le sont en `false`.

Deux façons de ne pas prendre ce mix : écrire `model:` à la main, ce qui remet les quatre appels
sur le modèle nommé, ou désigner un `provider:` autre qu'`ollama`, auquel cas le dépôt a pris la
main et on ne le renvoie pas ailleurs dans son dos.

#### Ce que le mix ne fait pas : envoyer moins de tokens

Le réagencement des prompts a déplacé du texte, il n'en a retiré aucun. Mesuré sur la même PR, à
contenu de disque identique :

| | avant | après |
| --- | --- | --- |
| entrée totale des trois passes | 1 580 701 car. | 1 580 669 car. |

Trente-deux caractères d'écart, soit 0,002 %. **Le mix ne réduit pas ce qui part, il change qui le
lit.** Sur la review de la PR #8, cela déplace 66 % des tokens d'entrée et 58 % des tokens de sortie
du modèle flagship vers un modèle d'un niveau d'usage en dessous.

Pour réduire ce qui part, le levier reste [le cran d'effort](#le-cran-deffort), mesuré à -13,5 % sur
une PR comparable. Et le premier poste de dépense n'est plus l'entrée : la passe de régression a
rendu 41 681 tokens de sortie, dont 98 % de raisonnement.

#### Une clé DeepSeek achète le cache de préfixe

Le même modèle, servi en direct par `api.deepseek.com`, facture le cache de préfixe **cinquante
fois moins cher** que l'entrée fraîche (0,006 $/M contre 0,30 $/M en heure pleine). Ollama Cloud
affiche lui aussi un tarif pour l'entrée en cache, mais l'action n'enchaîne pas les appels pour en
profiter : ce cache-là ne joue que sur la route DeepSeek directe. Poser `deepseek-api-key` suffit
à basculer les trois appels sur cette route.

⚠️ DeepSeek est passé le **16 août 2026** d'un tarif plat à un tarif horaire : heures pleines de
01:00 à 04:00 et de 06:00 à 10:00 UTC, du lundi au vendredi, moitié prix le reste du temps.
`estimateCost` applique le régime de l'heure de l'appel. Toute table de prix antérieure à cette
date est fausse d'un facteur trois.

« Doctrine » et « données » visent volontairement le **même couple provider + modèle**, ce qui leur
permet de partager ce cache. Deux conditions, que l'action tient toutes les deux :

1. **Le préfixe doit être identique octet pour octet.** Le prompt système ne porte plus que le
   préambule commun ; l'objectif de la passe est passé en dernier message. Les fichiers importés
   sont rendus en fin de contexte, si bien que le prompt de « doctrine », qui ne les reçoit pas au
   cran `balanced`, est un préfixe **strict** de celui de « données ». Un test unitaire épingle
   cette propriété, sans appeler personne.
2. **Le second appel doit partir après le premier**, un cache s'écrivant à la fin de l'entrée qui
   l'a produit. Les passes qui partagent une destination **s'enchaînent** donc, la plus courte
   d'abord.

#### Seul un provider qui cache justifie d'enchaîner

Chez un provider sans cache, deux appels au même modèle partent en parallèle : la mise en file
n'y achète rien. La théorie inverse (#9) reposait sur trois runs `avolo-shorts` où deux appels
Ollama simultanés au même modèle rendaient un contenu vide. Mesuré depuis sur dix reviews de plus,
la théorie ne tient pas : le vide revient quand la passe tourne seule sur le compte (runs
34038476695, 33952385660, 33928073765), et une passe aboutit en parallèle d'une autre (run
33932084324). La cause est l'épuisement des tokens de sortie en raisonnement, pas la concurrence.
Enchaîner sans cache n'achetait donc qu'un mur de job plus long : sur les dix mêmes reviews, la
chaîne doctrine→données finissait après la régression dans 7 cas sur 10, de 90 à 435 s.

⚠️ **Le séquencement change l'arithmétique du `timeout-minutes` du job.** Le mur vaut
`(taille du plus gros groupe séquencé + 1) × timeout-minutes`, la fusion étant le `+ 1`. Seul un
provider qui cache les préfixes justifie d'enchaîner : un `model:` explicite sur un provider
Ollama garde les passes en parallèle, alors que `provider: deepseek` les met toutes sur une seule
route qui cache.

| Configuration | Plus gros groupe | Mur théorique |
| --- | --- | --- |
| mix par défaut, sans clé DeepSeek (Ollama) | 1 (tout en parallèle) | 2 × 15 = **30 min** |
| mix par défaut, avec clé DeepSeek | 2 (doctrine puis données, régression en parallèle) | 3 × 15 = **45 min** |
| `model:` explicite, provider Ollama | 1 (un seul modèle, mais non cacheable) | 2 × 15 = **30 min** |
| `provider: deepseek`, un seul modèle | 3 (les trois passes enchaînées) | 4 × 15 = **60 min** |

La dernière ligne est le piège : poser `provider: deepseek` remet les quatre appels sur une seule
route qui cache, donc les trois passes dans le même groupe. Un `timeout-minutes: 45` y couperait la
review pendant la fusion, sans laisser le temps de poster le commentaire d'échec. Baisse
`timeout-minutes` ou monte le budget du job.

Mesuré sur cette PR, on est loin du pire cas, la régression pesant à elle seule cinq fois les deux
autres réunies :

| Appel | Modèle | Durée |
| --- | --- | --- |
| données et accès | `deepseek-v4-flash:cloud` | 67 s |
| doctrine du dépôt | `deepseek-v4-flash:cloud` | 89 s |
| régression fonctionnelle | `glm-5.2:cloud` | **470 s** |
| fusion | `deepseek-v4-flash:cloud` | 18 s |

Rien dans le code ne garantit pourtant ce rapport.

Mesuré sur la PR #7 de ce dépôt, ~140 000 tokens d'entrée par passe : la seconde passe a reçu
**141 694 tokens en cache sur 149 831**, et son coût est tombé de 0,0628 $ à 0,0057 $.
`--count-only` mesure le préfixe partagé avant tout appel, et prévient s'il s'effondre :

```
« doctrine du dépôt » puis « données et accès » : même destination,
donc lancées à la suite pour que la seconde rejoue le préfixe de la première en cache.
préfixe commun : 487 202 caractères, ~139 201 tokens réutilisables.
```

#### Régler autrement

- **Une passe seulement** : `data-model: deepseek-v4-pro` est la première escalade prévue si le
  recall de « données et accès » baisse sur de vraies PR. ⚠️ Cela la sépare de « doctrine », qui
  perd alors leur cache commun.
- **Un autre endpoint** : `provider: openai` avec `openai-base-url` et `openai-api-key` vise
  n'importe quelle API OpenAI-compatible. Nomme aussi un `model` : cet endpoint n'a pas de
  catalogue connu, donc aucun défaut. Et `openai-prefix-cache: true` si tu sais qu'il cache les
  préfixes, ce qu'« OpenAI-compatible » ne garantit pas : par défaut on ne séquence rien chez lui,
  pour ne pas payer du temps contre une économie imaginaire.
- **Le raisonnement** : un `<passe>-thinking` écrit à la main échappe au cran d'`effort`, pour que
  deux mécanismes ne se disputent pas la même valeur.

Une passe dont le provider n'a pas de clé retombe sur le provider global, avec un avertissement.
Si celui-ci n'en a pas non plus, la passe n'est pas lancée et le pied de page le déclare : le job
reste vert dans tous les cas.

⚠️ **`seed` n'est pas transmis à DeepSeek en direct**, qui ne le documente pas : ces passes varient
d'une exécution à l'autre. L'action le dit une fois dans le journal.

### Le cran d'effort

L'entrée d'une review se dépense d'un coup, dans les secondes qui suivent le lancement. L'input
`effort` règle son ampleur, et rien n'est économisé en douce : tout ce qu'un cran retire est
déclaré dans le pied de page du commentaire.

| | `full` | `balanced` (défaut) | `lean` |
| --- | --- | --- | --- |
| Fichiers touchés | entiers | par extraits au-delà de 250 lignes | par extraits au-delà de 120 lignes |
| Fichiers importés | entiers, aux trois passes | déclarations nommées par le diff, pas à « doctrine » | idem, à « régression » seule, budget 120 000 |
| Usages des symboles modifiés | aux trois passes | pas à « doctrine » | à « régression » seule |
| Passes | les trois | une passe qu'une PR ne peut pas déclencher n'est pas lancée | idem |
| `thinking` | inchangé | inchangé | deux crans plus bas sur « doctrine », un sur « données » |

`full` reproduit le comportement d'avant ce réglage, à trois exceptions près qui valent à tous les
crans : [les usages des symboles modifiés](#ce-qui-est-envoyé-au-modèle) s'ajoutent, les doublons purs ne partent plus (contenu d'un fichier seulement renommé, corps du diff
d'un fichier neuf dont le contenu numéroté suit), et la passe « doctrine » ne tourne pas sans
doctrine. Aucune de ces coupes ne retire au modèle quoi que ce soit qu'il n'ait déjà.

Deux garde-fous que le cran ne lève jamais. **La passe « données et accès » tourne toujours** : un
README fuit une clé aussi bien qu'un `.ts`, et une doc d'API publie un endpoint interne. Une
fuite coûte incomparablement plus cher qu'une passe. Et **aucun cran ne supprime un axe** :
`lean` rétrécit le contexte, il ne repasse pas à deux passes, parce qu'un modèle qui porte
plusieurs axes à la fois expédie les derniers.

La passe « doctrine » ne tourne pas sur un dépôt qui ne fournit aucun fichier de doctrine, à
tous les crans y compris `full` : son prompt lui dicte alors sa sortie mot pour mot, et la lancer
reviendrait à payer un contexte entier pour une réponse écrite d'avance.

Mesuré sur ce dépôt, à contenu de disque identique, entrée par review :

| PR | avant | `full` | `balanced` | `lean` |
| --- | --- | --- | --- | --- |
| 18 fichiers, 5 importés | 841 060 car. | -11,0 % | -13,5 % | -16,0 % |
| README seul | 108 115 car. | -0,3 % | **-33,7 %** | -33,7 % |
| 2 fichiers, aucun import | 229 780 car. | -0,1 % | -0,1 % | -0,1 % |

Le `-33,7 %` d'une PR de documentation est la passe « régression fonctionnelle » qu'on ne lance
pas : elle ne pouvait rendre que « rien ». Le `-0,1 %` de la dernière ligne est honnête aussi : une
PR sans fichier neuf, sans renommage et sans import n'a rien à rendre. Le cran ne l'invente pas.

Ce que ces chiffres ne montrent pas, c'est le fenêtrage, qui vaut **zéro sur ce dépôt**. Ses
fenêtres y couvrent 100 % de chaque fichier assez gros pour être candidat, donc il renonce et
envoie le fichier entier. Avec soixante lignes de marge de part et d'autre, un seul hunk en couvre
déjà cent vingt : sous quatre cents lignes, il n'y a rien à gagner. Le gain est à attendre d'un
dépôt applicatif, dont les fichiers de mille lignes reçoivent des retouches localisées. Le garde-fou
est là pour ça : mieux vaut un fichier entier qu'un fichier haché pour trois pour cent.

### Ce qu'une review coûterait, avant de la lancer

`--count-only` assemble le contexte, construit les prompts, imprime la ventilation et **n'appelle
rien**. Ni clé ni quota : l'entrée est déterministe, donc elle se compte.

```
pr-review 154 --count-only
```

```
  appel                           destination                     consignes    contexte       total    ≈ tokens
  passe régression fonctionnelle  ollama/glm-5.2:cloud                8 208     520 705     528 913    ~151 118
  passe doctrine du dépôt         ollama/deepseek-v4-flash:cloud      7 828     495 127     502 955    ~143 701
  passe données et accès          ollama/deepseek-v4-flash:cloud      8 092     520 705     528 797    ~151 085
  ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  total entrée                                                                            1 560 665    ~445 904
  dont : diff 36 % · fichiers touchés 56 % · imports 5 % · système 2 % · reste 1 %
```

La ventilation est ce qui dit où couper, et elle ne se devine pas : sur ce dépôt le diff pèse
entre 10 et 37 % de l'entrée selon la PR, et les fichiers importés entre 0 et 11 %. Les tokens
sont estimés à partir des caractères ; les caractères, eux, sont exacts.

« consignes » regroupe le préambule commun **et** l'objectif de la passe, où que le message les
porte. Une colonne « ≈ entrée » apparaît en plus quand le tarif du modèle est connu, ce qui n'est
pas encore le cas d'Ollama Cloud : il facture au token, mais ses prix ne sont pas dans `PRICES`.
Elle ne chiffre que l'entrée, au tarif plein et sans cache, la sortie n'étant pas devinable avant
l'appel.

Une review dont au moins une passe aboutit imprime aussi une ligne `::stats::{…}` en JSON,
greppable dans un journal de CI, qui porte les compteurs. `--count-only`, qui n'appelle rien, n'en
imprime pas. Chaque appel y porte désormais son provider, son modèle, sa part d'entrée servie par
le cache, son coût estimé et ses tokens de raisonnement quand le provider les expose. Les
compteurs `promptTokens` et `evalTokens` s'y appellent maintenant `inputTokens` et `outputTokens` :
un dépouillement écrit contre l'ancien nom est à reprendre.

**Les trouvailles brutes n'y figurent qu'en local**, sous `--dry-run`. La passe « données et
accès » cherche des secrets : une trouvaille qui en cite un le recopierait dans le journal d'un
runner. Comparer deux réglages sur leurs trouvailles est un geste de réglage, qui se fait depuis un
poste ; en CI la ligne garde les compteurs, qui ne citent rien. Et c'est bien sur les trouvailles
qu'il faut comparer : les tokens disent lequel est le moins cher, jamais lequel a perdu quelque
chose.

### Rejouer la fusion

Régler le prompt de fusion ou essayer un modèle moins cher pour trier ne devrait pas coûter trois
passes à chaque essai. `--replay-merge` rejoue **seulement** la fusion, sur les trouvailles d'un
dump produit une seule fois :

```
gh pr checkout 154
pr-review 154 --dry-run > "${TMPDIR:-/tmp}/pr-154.dump"
pr-review 154 --replay-merge "${TMPDIR:-/tmp}/pr-154.dump"
pr-review 154 --replay-merge "${TMPDIR:-/tmp}/pr-154.dump" --merge-model deepseek-flash --merge-thinking low
```

Le `gh pr checkout` d'abord : `--dry-run` ne fait que **prévenir** quand le contenu lu ne
correspond pas à la tête de la PR, il ne checkoute rien lui-même. Le dump s'écrit hors du dépôt
pour qu'un `git add -A` ne puisse jamais le commettre. Les appels suivants relisent ce dump et
n'appellent que la fusion, avec exactement le même prompt que `review()` aurait construit : les
extraits joints aux trouvailles sont relus sur le disque, donc le checkout sert aussi au rejeu.
Ailleurs que sur la tête de la PR, la fusion est rejouée sans eux, et le pied de page le dit.
`--merge-model` et `--merge-thinking` valent aussi hors rejeu : ce sont les mêmes réglages que
les inputs `merge-model` / `merge-thinking`, avec la priorité de la ligne de commande.

**Un dump contient les trouvailles brutes de la passe « données et accès »**, donc potentiellement
un secret cité par une trouvaille : il reste local, ne se commit jamais et ne s'attache jamais à un
run de CI. Le rejeu refuse aussi un dump dont la tête a bougé depuis : si la PR a reçu un nouveau
commit entre le `--dry-run` et le `--replay-merge`, il faut recréer le dump.

### Pourquoi pas une review agentique

Le runner sort bien le dépôt, et `glm-5.4:cloud` accepte les outils : rien n'empêche techniquement
de donner au modèle un `read_file` et de le laisser chercher au lieu de tout lui envoyer.

L'arithmétique, si. Un aller-retour agentique ne renvoie pas la question, il renvoie tout ce qui
précède. Sans cache de prompt, `n` tours coûtent `n` fois le socle : avec un socle de 50 000 tokens
et huit tours de lecture, l'addition passe 400 000 tokens là où l'envoi glouton en coûte 65 000.
Plus le relecteur travaille bien, plus il coûte.

Or Ollama Cloud ne sert pas de cache de prompt ([#15600](https://github.com/ollama/ollama/issues/15600),
[#16714](https://github.com/ollama/ollama/issues/16714)). Un LSP n'y changerait rien non plus,
puisqu'il rétrécit les réponses des outils, pas le socle renvoyé à chaque tour.

Le raccourci symétrique, lui, a fini par exister ailleurs : chez un provider qui cache les
préfixes, faire partager aux passes un préfixe identique **fait** rejouer le socle à un
trente-et-unième du tarif. C'est ce que fait [le mix par passe](#le-mix-par-passe) avec une clé
DeepSeek. Une review agentique resterait hors de portée pour autant : elle renverrait un socle qui
**grossit** à chaque tour, là où deux passes partagent un socle figé. Le cache amortit la
répétition, pas l'accumulation.

L'essentiel du bénéfice, ouvrir le bon fichier au bon moment, s'obtient sans la boucle : une passe
nomme ce qui trancherait son doute, un script l'ouvre, et la fusion lit la réponse. Voir
[La fusion cherche à démentir](#la-fusion-cherche-à-démentir).

À rouvrir le jour où le mode agentique tournera chez un provider dont le cache couvre aussi les
tours intermédiaires.

### Pourquoi la température n'est pas à zéro

Le réflexe, sur une tâche qui doit être reproductible, est `temperature: 0`. Sur un modèle de
raisonnement c'est un mauvais calcul : le décodage glouton raccourcit la chaîne de pensée et la
fait tourner en rond, et on paie en profondeur d'analyse une reproductibilité que le cloud ne
garantit de toute façon pas. La stabilité d'un jour à l'autre est confiée à `seed`, qui la sert
sans rien coûter.

Corollaire pour relire une PR sous un autre angle : `seed: off` plutôt que de toucher à la
température. Deux passages donneront deux lectures différentes, ce qui est le but.

### Trois passes plutôt qu'une

La review tenait en un seul appel : la doctrine du dépôt, six axes de recherche, les règles de
rédaction et le gabarit de sortie, le tout pendant que le modèle lit quatre-vingt-dix kilo-octets
de code. Les axes cités en dernier étaient ceux qu'il honorait le moins.

Trois lectures indépendantes tournent donc sur le même contexte, avec un seul objectif chacune :

1. **Régression fonctionnelle** : côté appelant, chemins d'erreur, entrées limites, état et
   ordonnancement, ce que le changement a oublié.
2. **Doctrine du dépôt** : ce que disent `CLAUDE.md` et consorts, et rien d'autre.
3. **Données et accès** : frontières de rôle, secrets, données personnelles.

Une quatrième requête les fusionne : elle [cherche à les démentir](#la-fusion-cherche-à-démentir),
déduplique, arbitre les sévérités, applique `max-findings` et rédige les rubriques. Elle ne reçoit
pas tout le code, seulement les extraits que les trouvailles citent, et son prompt le lui dit : un
modèle qui complète de mémoire une trouvaille trop courte l'invente.

Ce que ça coûte : le contexte part trois fois, et une fois seulement là où le cache de préfixe le
rejoue (voir [Le mix par passe](#le-mix-par-passe)). Ce que ça évite : un axe expédié parce que deux
autres tenaient la tête du modèle. Le mur du job vaut « le groupe le plus lent plus la fusion », pas
la somme des passes, d'où le `timeout-minutes: 40` de l'exemple.

Une passe qui échoue n'annule pas les autres : deux lectures sur trois valent mieux que rien, et le
pied de page du commentaire dit laquelle manque. Si c'est la fusion qui échoue, les trouvailles
brutes sont postées telles quelles, sans tri, plutôt que jetées.

### La fusion cherche à démentir

La fusion triait sans voir le code. Relevé sur les huit derniers rapports de ce dépôt (PR 12 à 19) :
sur 58 trouvailles publiées comme actionnables, 30 étaient des doutes, et 13 de ceux-là étaient
démentis par un fichier présent sur le runner. Ne pouvant ni confirmer ni écarter, elle publiait la
question. La PR 17 n'a reçu qu'une trouvaille, un import « peut-être oublié » qui était ligne 82.

Entre les passes et la fusion, un script ouvre donc le dépôt. Aucun appel n'est ajouté :

1. Une passe qui n'a pas pu voir quelque chose ajoute une ligne « voir : » sous sa puce, avec le
   fichier et les lignes, ou le nom du symbole, qui trancheraient.
2. Le script numérote les trouvailles et joint vingt-cinq lignes de part et d'autre de chaque
   citation, puis ce que « voir » demande : la plage, la définition du symbole, la liste de ses
   usages. Il dit aussi ce qu'il n'a pas pu montrer, et pourquoi.
3. La fusion tente de **démentir** chaque trouvaille. Démentie, elle tombe. Confirmée, elle est
   écrite comme un fait. Non tranchée, elle reste si la passe l'affirmait ; si ce n'était qu'un
   doute, elle va sous « À vérifier » quand `soft-sections` est allumé, et sort du rapport sinon.

Démentir et non approuver : un modèle à qui on demande si une trouvaille est juste lui donne
raison. Et ce qu'un extrait ne montre pas ne dément rien : il montre le fichier **après** le
changement, donc jamais ce que la PR a retiré.

Le pied de page compte les trouvailles démenties, confirmées et non tranchées, et la ligne
`::stats::` aussi, sous `triage`. Une review qui n'a rien pu confronter le dit.

Ce que ça pèse, rejoué sur ces huit rapports : 750 à 5 400 tokens pour les seules citations, jusqu'à
11 700 avec trois symboles par puce, 14 000 au plafond. ⚠️ L'effet sur les rapports eux-mêmes n'est
pas encore mesuré. Ce qui l'est : sur onze doutes rejoués avec une ligne « voir » écrite à la main,
l'extrait joint contient chaque fois la ligne qui tranche. Reste à voir ce que les passes y écrivent.

Deux garde-fous. Les chemins viennent d'un modèle qui a lu le texte de l'auteur de la PR : seuls les
fichiers **suivis par git** sont ouverts, jamais `.git/config`, qui porte le jeton du job, ni la cible
d'un lien symbolique qui sort du dépôt. Et sur un checkout qui n'est pas la tête de la PR, rien n'est
joint : les lignes d'un autre commit démentiraient des trouvailles justes.

Conséquence à connaître : un `merge-provider` différent des autres reçoit désormais ces extraits de
code, là où il ne recevait que des puces.

### Ce que le modèle est censé rendre

Trois rubriques par défaut : Verdict, Bloquant, À corriger. Deux autres, Suggestions et
**À vérifier**, ne sont publiées que si `soft-sections` vaut `true`.

Le défaut vient d'une mesure. Sur les vingt dernières PR d'`avolo-shorts`, Aristarque a rendu
55 trouvailles, dont 15 actionnables : les 40 autres tombaient dans ces deux rubriques. Elles
ne sont pas fausses, mais leur tri se paie à chaque passe, et il se paie chez le relecteur
humain ou l'agent qui reprend la PR, pas chez le modèle qui les a écrites.

Les passes de lecture, elles, continuent de produire suggestions et doutes quel que soit
l'input. La fusion en a besoin pour arbitrer une sévérité : une « suggestion » qui s'avère
perdre des données remonte en « Bloquant », et un doute que le dépôt confirme devient un constat. Éteindre les rubriques molles ne change que ce qui est
publié. Le prompt interdit d'ailleurs de sauver une trouvaille molle en la promouvant, sans
quoi on aurait troqué du bruit contre une inflation de sévérité, qui coûte plus cher.

« À vérifier » est là pour un motif précis. Un prompt qui réclame de la certitude obtient des
sections vides : le modèle cherche, trouve quelque chose qu'il ne peut pas prouver avec les
fichiers qu'on lui a donnés, et le jette. « À vérifier » lui donne où le mettre, ce qui coûte
bien moins cher qu'un bug passé en silence. Le prompt lui interdit en revanche d'y ranger ce
qu'il aurait pu démontrer, fichiers importés compris, et lui demande, quand il écrit « Rien à
signaler », de dire dans la même ligne ce qu'il a vérifié pour l'affirmer.

### La doctrine

Le prompt système ne contient **aucune** règle de projet : il injecte les fichiers que le dépôt
désigne. Une seule source de vérité, partagée avec les autres relecteurs qui lisent déjà ces
fichiers (Copilot lit `.github/copilot-instructions.md`, Claude Code lit `CLAUDE.md`). Une règle
recopiée dans le prompt finirait par diverger de celle du dépôt.

Par défaut l'action cherche `.github/copilot-instructions.md`, `CLAUDE.md` et `AGENTS.md`. Ceux
qui n'existent pas sont ignorés sans bruit. Si aucun n'est trouvé, le modèle est prévenu qu'il
juge sur des critères génériques, pour qu'il ne présente pas une remarque comme une règle maison.

Un bon fichier de doctrine dit ce qui est propre à ce dépôt et coûte cher quand on l'oublie : la
règle métier que le code n'exprime pas, la frontière d'import, la liste de ce qu'il ne faut pas
relire. Il ne redit pas ce que le linter attrape déjà.

### Ce qui est envoyé au modèle

Le diff **et** le contenu intégral des fichiers touchés, lignes numérotées. Un diff seul ne
montre pas le voisinage, et c'est le voisinage qui dit si une chaîne française est de l'éditorial
en dur ou un libellé technique, ou si une requête franchit une frontière de rôle.

S'y ajoutent deux sections à part. D'abord **ce que ces fichiers importent**. Sans cela, un doute
légitime ne pouvait que finir sous « À vérifier » : « l'enum `OrderStatus` couvre-t-il bien ces six
valeurs ? », « `truncate` compte-t-il des caractères ou des octets ? ». Avec la déclaration sous les
yeux, c'est une trouvaille ou ce n'est rien. Seules partent les déclarations exportées que le diff
nomme, sauf au cran `full` ; un fichier que l'action ne sait pas lire (JSON, CSS, barrel, CommonJS)
part entier.

Ensuite **les usages de ce que la PR change**. Une signature modifiée casse ceux qui l'appellent, pas
ce qu'elle importe, et c'est pourtant vers les imports que la passe « régression » était renvoyée.
Une recherche dans les fichiers suivis par git trouve chaque usage d'un export modifié ou retiré, et
joint les huit lignes qui l'entourent, sauf s'il est déjà visible plus haut. JavaScript et TypeScript
seulement, par expressions régulières : un alias de paquet ou un ré-export lui échappe.

Mesuré en rejouant onze PR de ce dépôt, sur le contexte des passes qui reçoivent ces sections :
744 600 tokens avant, 562 500 après, soit **-24,5 %**, de 0 à -67 % selon la PR. Les imports entiers
pesaient 25 000 tokens par passe sur les sept PR de retouche, dont 1 600 de déclarations nommées par
le diff, alors que 39 % des usages des symboles modifiés n'étaient montrés nulle part.

Avant le diff, trois faits que le runner connaît déjà : la date, les fichiers exclus, et ce que la CI
exécute sur chaque PR, lu dans `.github/workflows/`. Un test qui échouerait peut-être, ou un bundle
peut-être périmé, n'est pas une trouvaille quand un job le vérifie ; quatre rapports de ce dépôt
l'avaient publié.

Un seul niveau d'import, les chemins relatifs et le préfixe `@/` (tenté sur `src/`, la racine, puis
`app/`). Ce n'est pas un résolveur de modules : un `tsconfig.json` n'est pas lu, et **une
résolution ratée est ignorée en silence**, parce qu'elle doit dégrader la review, jamais l'annuler.
Le prompt étiquette ces fichiers comme non modifiés par la PR et interdit d'y relever des défauts :
ils servent à juger le changement, pas à être jugés.

Toute troncature est déclarée dans le pied du commentaire, et le nombre de fichiers importés aussi.
Une review silencieusement partielle se lit exactement comme une review complète, c'est le pire des
deux mondes ; et une review qui a vu plus que la PR doit le dire.

### Exclusions

Un socle non désactivable couvre les lockfiles, `node_modules`, les binaires et les fichiers
minifiés : ce sont des artefacts mécaniques, une review qui les commente perd son temps et celui
du lecteur. L'input `skip` s'y ajoute, en syntaxe `.gitignore` :

- un motif **sans** barre oblique porte sur le nom de fichier, à toute profondeur (`*.snap`) ;
- un motif **avec** barre oblique est ancré à la racine du dépôt (`src/generated/**`) ;
- un motif finissant par `/` vaut pour tout son contenu ;
- `*` ne franchit pas une barre oblique, `**` la franchit.

### La review est en français

Les titres de section du gabarit (`## Verdict`, `## Bloquant`, `## À corriger`, `## Suggestions`)
servent aussi de repères d'analyse : le rendu coupe la réponse du modèle à la dernière occurrence
de `## Verdict`, seul moyen fiable de séparer le raisonnement de la review. Les traduire par un
input casserait l'extraction, c'est pourquoi il n'y en a pas.

### Régler un prompt en local

Sans rien installer dans le dépôt relu, depuis sa racine :

```bash
npx --yes -p 'github:JulienCr/gh-actions#v3' pr-review 154 --dry-run
npx --yes -p 'github:JulienCr/gh-actions#v3' pr-review 154 --model qwen3-coder:480b-cloud --dry-run
```

Le `#v3` n'est pas décoratif : sans lui, npx prend la branche par défaut, et un réglage validé en
local tournerait sur un prompt différent de celui de la CI. Épingle la même version des deux côtés.

Corollaire utile : une version passée sert de point de comparaison. `#v1.1.0` est la dernière à
relire en un seul appel et sans contexte importé ; la lancer sur la même PR, à graine égale, dit
si un changement de prompt a rapporté des trouvailles ou seulement du bruit.

Chaque clé se prend dans `<PROVIDER>_API_KEY`, sinon dans 1Password à la référence
`<PROVIDER>_API_KEY_REF`, pour qu'elle ne traîne ni dans un `.env` ni dans l'historique du shell :

| Provider | Variable | Référence 1Password par défaut |
| --- | --- | --- |
| `ollama` | `OLLAMA_API_KEY` | `op://Personal/Ollama/add more/api_key` |
| `deepseek` | `DEEPSEEK_API_KEY` | `op://Personal/DeepSeek/api_key` |

Seuls les providers que la review va réellement solliciter sont cherchés : faire clignoter
1Password pour une clé dont aucune passe n'a besoin serait du bruit.

Avant de régler quoi que ce soit : `gh pr checkout <n>`. Le diff vient de GitHub, le contenu
intégral vient du disque ; sur une PR déjà mergée, le modèle reçoit le diff d'hier et les
fichiers d'aujourd'hui, et conclut de travers sur des lignes qui ont bougé. La moitié des
« hallucinations » d'un réglage venaient de là, pas du modèle. L'action prévient quand elle
détecte l'écart.

## Développer

```bash
pnpm install
pnpm test          # vitest
pnpm typecheck
pnpm build         # régénère les bundles dans <action>/dist/
```

`<action>/dist/index.mjs` est **committé** : le runner l'exécute tel quel, sans jamais installer
ni builder. La CI vérifie que le bundle correspond aux sources ; sans cette garde, une
modification de `src/` publiée sans rebuild ferait distribuer l'ancien bundle par le tag majeur, en
silence et à tous les dépôts.

### Publier une version

```bash
git tag v3.0.0 && git push origin v3.0.0
```

Le workflow `release.yml` rejoue les tests et la garde du bundle, puis déplace le tag majeur
`v3`. Les dépôts épinglés sur `@v3` prennent la correction à leur prochaine PR, sans rien
changer chez eux. `@v3.0.0` pour figer une version précise.

Une rupture de compatibilité (input retiré ou renommé, comportement par défaut inversé) passe au
majeur suivant : le précédent reste où il est et les dépôts migrent quand ils veulent.

### Migrer de `v1` à `v2`

`v1` relit en un seul appel et n'envoie que les fichiers touchés. `v2` découpe en trois passes plus
une fusion, et joint les fichiers importés. Deux choses à changer dans le workflow du dépôt :

```yaml
    timeout-minutes: 40                        # 25 ne suffit plus
    steps:
      - uses: JulienCr/gh-actions/pr-review@v2 # au lieu de @v1
```

Le `timeout-minutes` n'est pas optionnel : le mur vaut désormais « passe la plus lente plus la
fusion », et un job resté à 25 minutes se fait tuer à mi-review. Aucun input n'a été retiré ni
renommé, le reste de la configuration se reprend tel quel. Compter environ quatre fois plus de
tokens en entrée par PR : c'est le prix du découpage, le contexte partant à chaque passe.

Pour rester sur l'ancien comportement, `@v1` continue de fonctionner et ne bougera plus.

### Migrer de `v2` à `v3`

`v2` envoyait les quatre appels au même modèle. `v3` en déplace trois sur `deepseek-v4-flash`, qui
est à un niveau d'usage moindre chez Ollama, et peut passer par l'API DeepSeek pour y gagner un
cache de préfixe. Voir [Le mix par passe](#le-mix-par-passe).

Rien n'est à changer dans un workflow existant, hormis le tag :

```yaml
      - uses: JulienCr/gh-actions/pr-review@v3 # au lieu de @v2
```

Ce qui change quand même, et qu'il vaut mieux savoir :

- **trois des quatre appels changent de modèle.** Un dépôt qui tient à `glm-5.2:cloud` partout
  écrit `model: glm-5.2:cloud`, ce qui remet les quatre dessus ;
- **la ligne `::stats::` a renommé deux compteurs**, `promptTokens` et `evalTokens` devenant
  `inputTokens` et `outputTokens`. Un dépouillement écrit contre les anciens noms est à reprendre ;
- **le pied de page ne nomme plus un modèle unique** mais chaque destination, avec la part servie
  par le cache et le coût estimé quand le tarif est connu.

Aucun input n'a été retiré ni renommé, et `@v2` continue de fonctionner.
