# Product

## Register

product

## Users

Utilisateur de référence : un novice qui a installé Plex Media Server (ou Jellyfin)
sur son portable Windows. Il n'est pas technicien : il ne connaît ni les conventions
de nommage de Plex, ni les ordres d'épisodes, ni les noms de release. Il arrive avec
un dossier de téléchargements hétérogène (noms de release, sous-dossiers incohérents,
plusieurs séries mélangées, quelques films) et veut simplement que tout soit bien
rangé et bien reconnu par Plex, sans renommer à la main ni faire confiance aveuglément
à l'outil. L'app doit se comprendre du premier coup, sans documentation.

L'app accompagne son évolution jusqu'au passionné de homelab (NAS en SFTP, Jellyfin,
ordres DVD ou absolus, bibliothèques de milliers de fichiers) : la même app, dont la
puissance se découvre au fil de l'usage, à un clic, sans jamais compliquer le chemin
du novice.

Le contexte d'usage est une session courte et attentive sur un portable. La tâche
touche des fichiers réels : l'utilisateur relit avant de valider et doit toujours
comprendre quels fichiers il touche. Tout reste restaurable.

## Product Purpose

Episort transforme un dossier brut en plan d'opérations fichier inspectable, puis
l'exécute. La chaîne est déterministe : scan → parsing par règles → résolution TMDB
→ revue d'identité → revue du plan exact → application journalisée.

Le succès n'est pas « l'app a rangé les fichiers » mais « l'utilisateur a compris
ce qui allait se passer avant que ça se passe, et a pu corriger en un clic ».
Deux validations explicites sont la colonne vertébrale du produit, pas une friction
à supprimer.

## Brand Personality

Précis, sûr, mécanique.

Ton factuel et vérifiable. L'interface énonce des faits — un chemin, un compte, un
statut — jamais une promesse. Pas d'emphase marketing, pas de félicitations, pas
d'anthropomorphisme. La confiance vient de la traçabilité : tout ce qui est affiché
provient d'un signal réel, et l'absence de donnée s'affiche `—` plutôt que d'être
comblée.

L'esthétique est celle d'une app de cinéma : affiches TMDB, cartes plutôt que
tableaux quand c'est possible, le dégradé du logo comme signature, un unique accent
(l'orange du logo) et Inter pour toute l'interface, en clair comme en sombre selon
le système. Les chemins, codes et mesures se distinguent par le poids, la couleur
et les nombres tabulaires plutôt que par une seconde famille typographique.

## Anti-references

- **Consumer media app (Plex, Netflix, Jellyfin).** Episort ne présente pas un
  catalogue. Pas de carrousels, pas de tuiles de jaquettes, pas de fond flouté tiré
  d'un backdrop (essayé et abandonné : halo, voile). Les visuels TMDB servent à
  *désambiguïser ou confirmer un match*, jamais à décorer : l'affiche est grande là
  où l'utilisateur choisit (réponses d'une question, comparées côte à côte), petite
  ailleurs avec un aperçu au survol, et l'image d'un épisode sert à reconnaître un
  épisode. C'est un outil de traitement par lot, pas une
  vitrine de bibliothèque.
- Corollaires hérités des lois du design system : pas de dashboard SaaS générique
  (grilles de cartes identiques, gros chiffre décoratif), pas de second accent, pas
  d'animation pulsante.
- **Fenêtres web superposées pour tout (modèle Discord).** Episort se comporte comme
  un logiciel de bureau : les confirmations sont des boîtes de dialogue natives du
  système (rattachées à la fenêtre, jamais toujours au premier plan), les choix de
  dossiers et de fichiers sont natifs, « À propos » suit la convention du système
  (panneau standard sur macOS, petite fenêtre rattachée sur Windows et Linux), les
  raccourcis clavier ouvrent une petite fenêtre séparée. Restent dans la fenêtre de
  l'app : le contenu riche lié à l'étape en cours (navigateur du serveur, détail d'un
  groupe, comparaison de copies) et les notifications brèves.

## Design Principles

1. **Rien n'est inventé.** Chaque valeur affichée trace vers un signal réel du
   view-model. Une donnée absente est `—`, jamais un texte plausible.
2. **Montrer avant d'agir.** L'utilisateur voit le plan exact source → destination
   avant toute écriture disque. Les deux portes de validation ne se contournent pas
   et ne se déguisent pas en étapes d'aperçu supplémentaires.
3. **Corriger un groupe coûte un clic.** L'unité de travail est le groupe détecté,
   pas le fichier. Corriger vingt-cinq fichiers doit coûter le même geste qu'un seul.
4. **Le refus passe par la désactivation, pas la disparition.** Une action
   indisponible reste visible et désactivée, avec la raison lisible à l'écran. On ne
   masque jamais un bouton pour empêcher une action.
5. **Un seul système visuel.** `docs/design-system.md` fait foi. Une nouvelle
   couleur, un nouvel espacement ou un nouveau composant se documentent dans le même
   changement, ou n'existent pas.

## Accessibility & Inclusion

Objectifs poursuivis au mieux, sans certification formelle :

- **Contraste WCAG AA** (4.5:1 texte courant, 3:1 grand texte) sur les fonds
  translucides réels, pas sur le fond nominal. Concerne en particulier
  `text.faint` et `text.muted`.
- **Navigation clavier complète** : indicateur de focus visible sur tout élément
  interactif, ordre de tabulation logique, `Échap` / `Entrée` cohérents dans les
  modales, aucun piège au clavier.
- **Mouvement réduit**. Les transitions non essentielles suivent
  `prefers-reduced-motion`.
- Interface bilingue FR/EN via les dictionnaires de `desktop/renderer/i18n/`.
