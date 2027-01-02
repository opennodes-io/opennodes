# 06 — OpenNodes pour le Canada (résumé d'une page)

*Décembre 2026; état de l'appel mis à jour le 2 janvier 2027. Version Web : https://opennodes.io/ca/fr · English version: [06-canada-brief.md](06-canada-brief.md)*

## En un paragraphe

OpenNodes est un protocole ouvert (ONP, CC-BY-4.0) et un registre à code source ouvert (Apache-2.0) pour **trouver et vérifier des points d'accès d'inférence d'IA**. Chaque fournisseur publie une autodescription signée (qui l'exploite, dans quel pays, quel modèle, à quel prix, selon quelle politique de données); les registres vérifient automatiquement ces déclarations; les clients appellent directement le fournisseur, de sorte qu'**OpenNodes n'est jamais sur le chemin des données**. Pour le Canada, le registre consigne **d'où chaque fournisseur sert**, avec les preuves, et les clients peuvent filtrer et acheminer uniquement vers un service au Canada.

## Le problème canadien

« Canadien » peut désigner une entreprise canadienne, un modèle conçu au Canada ou un modèle **servi depuis un centre de données au Canada**, et ces trois sens diffèrent souvent. L'API hébergée d'un développeur canadien peut tourner dans une région infonuagique américaine; un modèle offert dans une région canadienne peut être traité dans un autre pays par routage interrégional. Les acheteurs qui ont besoin d'un traitement au Canada, y compris les demandeurs du Fonds d'accès à une capacité de calcul pour l'IA, dont le taux dépend du fournisseur, n'avaient aucun moyen ouvert de faire la différence.

## Où les modèles tournent au Canada

Une sélection de sites de service au Canada (régions des grands fournisseurs infonuagiques, nuages et fournisseurs GPU de propriété canadienne, services d'inférence canadiens), chacun avec les modèles qu'il sert dans la région et un niveau de preuve : **déclaré** (déclarations du fournisseur, presse), **documenté** (pages datées du fournisseur), **mesuré** (sondes du registre) ou **attesté** (fiche signée). Les modèles atteints seulement par routage interrégional ne sont pas inscrits. Carte : https://registry.opennodes.io/#/where · données : `/v0/locations?country=CA` (JSON, CSV, GeoJSON). Corrections par demande de tirage dans `impl/packages/registry/src/data/locations-ca.json`.

## Fonds d'accès à une capacité de calcul pour l'IA : l'essentiel

D'après le guide du programme d'ISDE (version du 26 novembre 2026; le guide prévaut) :

- **Jusqu'à 80 %** des coûts admissibles auprès d'un fournisseur de capacité de calcul **souveraine** (infrastructure, traitement et stockage des données au Canada; constitué au Canada; de propriété canadienne; gouvernance et pouvoir décisionnel au Canada); **jusqu'à 50 %** auprès d'un fournisseur de capacité de calcul **basée au Canada** (les trois premiers critères); **rien** pour la capacité de calcul hors du Canada. Le taux suit le fournisseur; on peut combiner des fournisseurs; l'aide gouvernementale totale est plafonnée à 100 % des coûts admissibles.
- Demandeurs : organisations au Canada de moins de 500 ÉTP qui développent des produits d'IA (la section 1.2 du guide donne tous les critères). L'inférence est admissible. Projets de 100 000 $ à 5 M$ se terminant au plus tard le 31 mars 2030; une demande par numéro d'entreprise.
- Appel dans le secteur des sciences de la santé et de la vie : les déclarations d'intérêt étaient reçues jusqu'au **17 décembre 2026** et ne sont plus acceptées; les demandes complètes, sur invitation d'ISDE seulement, se terminent le **4 janvier 2027 à 23 h 59 (HE)**. Aucun nouvel appel n'est annoncé; ISDE les annonce sur la page du programme, où l'on peut s'inscrire pour en être informé.
- Non admissibles, entre autres : TPS/TVH, paiements anticipés au-delà de l'accord, intérêts, plans de soutien, frais juridiques, amendes, migration de données autre que vers un fournisseur souverain, capacité de calcul autofournie. Aucuns honoraires de réussite ou conditionnels pour l'obtention du financement.
- **Questions non tranchées** par le guide : la tarification au jeton comme contrat de service; un routeur ou un revendeur comme fournisseur; les frais d'un routeur. Tant qu'ISDE n'a pas répondu, présumez un contrat direct avec le fournisseur qui exploite l'infrastructure.

OpenNodes aide avec la carte et ses sources, le filtre `jurisdiction=ca` et le nom de modèle `auto-ca`, et les reçus signés pour chaque réponse des nœuds Node Kit. Il ne décide pas de l'admissibilité et n'est pas affilié à ISDE. Là où la version française du guide diffère de l'anglaise, la version anglaise a été suivie. Sources : https://ised-isde.canada.ca/site/isde/fr/strategie-canada-puissance-calcul-souveraine-pour-lia/fonds-dacces-capacite-calcul-pour-lia (page du programme, guide du programme, guide de présentation des demandes).

## Agents : où leur mémoire est conservée

L'inférence peut être sans état; la mémoire d'un agent est stockée par définition. Avant de confier la mémoire d'un agent à un fournisseur, demandez : où le contenu stocké est conservé; **où sont conservées les sauvegardes et les copies** (l'écart transfrontalier le plus fréquent); comment la suppression fonctionne et combien de temps elle prend, sauvegardes comprises; le chiffrement au repos et qui détient les clés; comment les clients sont isolés; si le contenu stocké sert à l'entraînement. Traitez le contenu relu dans la mémoire comme une entrée non fiable (empoisonnement de la mémoire). Les magasins de mémoire ne figurent pas encore dans le registre; un **type d'inscription pour la mémoire est prévu** dans le protocole.

## Correspondance avec les exigences canadiennes

| Besoin | Réponse d'ONP | État |
|---|---|---|
| Savoir où vont les renseignements personnels (LPRPDE; évaluations exigées par la Loi 25 avant une communication hors du Québec) | Découverte limitée aux métadonnées; chaque inscription indique où elle sert, avec preuve et source | En service |
| Choisir les fournisseurs selon le territoire | Pays de l'exploitant déclaré et vérification du point d'entrée du serveur; filtre Canada dans la recherche, le conseiller, les outils MCP, la passerelle (`onp/auto-ca`) et le routeur Ollama (`auto-ca`) | En service comme déclaration vérifiée; la preuve de résidence exige des attestations (prévues) |
| Renseignements personnels confiés seulement à des exploitants de confiance | Bassin de confiance (UE/EEE et Canada par défaut) : pays déclaré, vérification du serveur réussie, niveau vérifié, lignée déclarée, ni conservation ni entraînement | En service; bassin hébergé vide tant qu'aucun nœud vérifié n'est admissible |
| Politiques sur l'origine des modèles | Lignée déclarée; `exclude_lineage`, `lineage=declared` | En service |
| Données gouvernementales (Protégé B et autres) | Preuves de l'endroit où un fournisseur sert; l'autorisation de sécurité reste au ministère | Preuves seulement |
| Traçabilité de l'utilisation et des coûts | Reçus signés pour chaque réponse (nœuds Node Kit) | En service pour les nœuds Node Kit |
| Résidence de la mémoire des agents | Inscriptions de mémoire : lieu, sauvegardes, suppression, clés | Prévu |

OpenNodes ne certifie pas la conformité à la LPRPDE, à la Loi 25 ni à aucune politique fédérale.

## État et prochaines étapes

Registre hébergé à https://registry.opennodes.io avec environ 10 000 offres importées (non vérifiées jusqu'à leur revendication) et des sélections de sites de service pour le Canada, l'Europe et le monde. Prochaines étapes : inscriptions de mémoire et attestations dans le protocole; exploitants canadiens inscrivant leurs propres nœuds avec des fiches signées, pour être mesurés et non seulement déclarés. Contact : operators@opennodes.io
