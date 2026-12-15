# Nova Prod — plan de construction (v3, allégé)

Date : 07/12/2026 · Branche `feature/nova-prod` · Base : Nova+ en production (commit 08d204b).
Sources : cahier Nova Prod d'Otar (30/09/2026) et cahier Nova+ (§ 7, § 11).

## 1. Le principe

**Nova Prod n'est pas un deuxième logiciel. C'est la fiche chantier de Nova+, sortie du bureau et mise dans la poche du chargé de projet, plus un planning.**

- **Un seul objet central : le chantier.** Tout s'y rattache : lots, ST, dates, photos, messages, documents, réserves.
- **Chaque fonction vit à un seul endroit.** Une information est saisie une fois, là où elle naît. Les autres la voient en résultat (un badge, une colonne, une ligne « à envoyer »), jamais par un écran de plus.
- **Le bureau décide et paie, le terrain constate.**
  - Bureau (Nova+, ordinateur) : vendre, chiffrer, commander, facturer, payer.
  - Terrain (Nova Prod, téléphone) : planifier, avancer, photographier, échanger, faire valider.
- **On réutilise les moteurs existants** au lieu d'en créer : signature, relances, Brevo, droits, échéances ST, paiements.
- **Le cahier dit quoi obtenir, pas combien d'écrans faire.** Chaque besoin d'Otar est couvert, mais par le geste le plus court.

## 2. Où chaque fonction du cahier est rangée

| Besoin du cahier | Existe dans Nova+ | Où ça vit | Ce qu'on ajoute (le minimum) |
|---|---|---|---|
| Fiche chantier | Oui (#chantiers) | **La même fiche**, refaite pour le téléphone | Rien de neuf côté données |
| Planning ST (Gantt, vue ST) | Calendrier déduit, sans lots | **Planning** remplace le Calendrier : un seul calendrier | Dates début/fin par lot, saisies une fois et reprises dans la fiche D du contrat ST |
| Dépendances | — | L'**ordre des lots** = l'ordre d'exécution | Si un lot glisse : bouton « décaler la suite ». Pas d'éditeur de dépendances |
| Lots incompatibles | — | **Supprimé** | Inutile : l'ordre des lots l'évite déjà |
| Chevauchement d'un ST | — | Alerte dans le Planning | Pastille rouge sur la barre, au moment où on place les dates |
| Confirmation du ST | — | Espace ST (lien) | Un bouton « je confirme ». « En cours » et « terminé » se déduisent de l'avancement, pas de statut à tenir à la main |
| Glisser-déposer | — | Planning, sur tablette et ordinateur | Sur téléphone : modifier les dates par un formulaire |
| Livraisons matériel | Oui (Suivi commande) | **Reste au bureau** (commander = bureau) | Sur le lot côté terrain : « matériel livré ? » ; démarrage signalé si non livré |
| Avancement par lot | Oui (% saisi au bureau) | **Saisi uniquement sur le terrain** (chargé de projet ou ST), en lecture au bureau | Paliers 25 %, photo jointe |
| Avancement global pondéré | — | Calculé, affiché dans la liste Chantiers et la Vue patron | Une colonne, pas un tableau de bord |
| Palier → facture d'acompte | Oui (Paiements, badge) | **Paiements** : l'acompte passe en « à envoyer » avec ses photos | Aucun écran neuf. La secrétaire voit le badge qu'elle connaît déjà |
| Lot terminé → paiement ST | Oui (échéances ST) | **Paiements** | Rien, c'est le déclencheur prévu depuis la phase 2 |
| Tableau de bord | Accueil + Vue patron | **Existant** | Colonnes %, retard, prochaine facture. ✅ (15/12/2026, accueil : colonne « Retard » lue dans le planning (lots dont la fin prévue est passée, « Pas planifié », « Réceptionné ») ; colonne « Prochaine facture » (montant HT et déclencheur) ; l'échéancier suit la règle de Paiements, partagée dans `lib/billing-steps.js` : acompte à sa date, situations au palier d'avancement, solde au PV signé. « Facture en retard » ne sonne plus sur une date théorique : 21 chantiers en rouge en prod avant, 3 vrais retards d'acompte et 2 factures à envoyer après ; date dépassée sans palier atteint → « Avancement à vérifier » ou « Réception à prévoir ». Devis non signé : rien à facturer. Vue patron inchangée : elle ne lit que les devis du module Devis) |
| Reportage photo | — | **Une seule galerie par chantier** | Photo d'avancement, de réserve ou de visite = la même photo, étiquetée (lot, pièce, interne/visible client) |
| Plans Visuary, photo par pièce | — | Onglet « Plans » du chantier (pièce sur les photos) | ✅ Import Visuary par l'API publique, bouton dans « Ajouter un plan » |
| **Socle Archireport** : compte rendu de visite (observations, photos annotées, avancement), PDF envoyé au client et aux ST | — | **Bouton « Visite » de la fiche chantier** | Une visite = une sélection de photos et d'observations du chantier. Chaque observation est attribuée à un lot, donc au ST. PDF en un clic, envoyé par Brevo. Annotation (flèche, texte) directement sur la photo |
| Signatures à distance | **Oui (moteur en prod)** | **Moteur Nova+ unique** | Sur le terrain : un bouton « Faire signer » sur un document. Pas de module signature |
| Blocage commande menuiserie sans plan signé | Commandes | Bureau | Une règle sur la commande, pas un écran |
| Réserves et PV de réception | PV ST dans les contrats ST | **Un seul parcours de réception** qui produit le PV client et les PV ST | Réserve = une photo + un lot. Le ST responsable se déduit du lot |
| PV signé → solde 10 % + solde ST | Paiements | **Paiements** | Même logique que les paliers |
| Messagerie par chantier | — | **Un seul fil par chantier** | Chaque message a une audience (Client / Équipe / Interne) choisie à l'envoi, au lieu de trois boîtes. Répondre sur une photo ou une réserve = un message lié, dans le même fil. Une case « à faire » transforme un message en tâche |
| @mentions, vocaux, résumé quotidien | — | Messagerie | Plus tard (résumé : avec la clé Brevo) |
| Accès ST et client | **Oui (lien sécurisé de signature)** | **Même mécanisme de lien** | L'invité voit **la même fiche chantier, filtrée** par ses droits. Pas d'appli à part |
| Documents chantier | Oui (menu Production) | **Onglet de la fiche chantier** | Plus d'entrée de menu à part |
| Fournisseurs | Oui | Bureau | Rien |
| Multi-entreprise | Non (une seule entreprise) | Reporté à la commercialisation (§ 6 bis) | Rien maintenant |
| Modules par abonnement | — | Réglage par entreprise | Nova Prod seul = mêmes écrans, sans les groupes Commercial, Argent et Bibliothèque |
| Inscription, essai, paiement en ligne | — | — | Quand un 2e client existe |

## 3. Ce que voit chaque personne

**Chargé de projet (Hans), sur son téléphone**
- Accueil : « Mes chantiers ».
- Fiche chantier avec 5 onglets : **Planning · Avancement · Photos · Messages · Documents**.
- Un seul bouton « + » : photo, avancement, message, réserve, **visite** (compte rendu).

**Secrétaire, au bureau** : rien de nouveau à apprendre. Les factures d'acompte et de solde arrivent dans **Paiements**, au bon moment, avec les photos.

**Patron** : la liste Chantiers et la Vue patron gagnent l'avancement, le retard et la prochaine facture. Le Planning montre tous les chantiers.

**Sous-traitant, par lien** : ses lots et ses dates (bouton « je confirme »), son avancement avec photo, ses réserves, le fil Équipe, son bon de commande. Jamais un prix client, une marge ou un autre ST.

**Client, par lien** : l'avancement, les photos visibles, les documents à signer, le fil Client.

## 4. Le menu après Nova Prod

| Avant | Après |
|---|---|
| Chantiers : Chantiers, Devis PDF | Chantiers : **Chantiers, Planning**, Devis PDF |
| Production (« Bientôt ») : Calendrier, Suivi commande, Documents chantier, Fournisseurs | **Achats : Commandes, Fournisseurs** |

- Le Calendrier est remplacé par le Planning.
- Documents chantier devient un onglet de la fiche chantier.
- **Bilan : une entrée de menu en moins, et le groupe « Bientôt dans Nova Prod » disparaît.**

## 5. Ce que j'enlève volontairement du cahier (à valider avec Otar)

1. **Lots incompatibles et éditeur de dépendances** : l'ordre des lots et le bouton « décaler la suite » couvrent 95 % des cas.
2. **Quatre statuts saisis à la main** : on garde proposé / confirmé ; « en cours » et « terminé » viennent de l'avancement.
3. **Trois messageries séparées** : un seul fil, avec une audience par message.
4. **Tableau de bord Nova Prod** : des colonnes dans les écrans existants.
5. **Module signature Nova Prod** : le moteur Nova+ existe déjà.
6. **Pour plus tard** : messages vocaux, @mentions, résumé quotidien, inscription et paiement en ligne.

**Non négociable (fonctions Archireport, cahier p. 1)** : compte rendu de visite en PDF, observations attribuées aux ST, photos annotées, réserves et PV de réception, observations placées sur le plan. Elles restent rangées dans le chantier : pas de module « rapports » à part.

## 6. Découpage

**Lot 0 — Socle, sur mesure HSM (décision d'Anis du 07/12/2026)**
- Construit pour HSM seul : pas de multi-entreprise ni d'abonnements maintenant.
- Appli installable sur téléphone et tablette (PWA) : manifeste, icônes, page « pas de réseau ». Aucune donnée en cache, donc jamais de chantier ou de montant périmé à l'écran.
- Menu réorganisé : Chantiers (Chantiers, Calendrier, Documents chantier, Devis PDF), Achats (Suivi commande, Fournisseurs). Le groupe « Bientôt dans Nova Prod » disparaît.
- Règle pour tout le code Nova Prod : aucun réglage HSM écrit en dur. Tout passe par les réglages de l'entreprise, pour que la commercialisation n'oblige pas à réécrire.

**Prod 1 — Le chantier sur le terrain**
- Fiche chantier mobile en 5 onglets.
- Planning (dates par lot, Gantt, vue par ST, chevauchement, « décaler la suite »).
- Avancement par paliers avec photo → Paiements.
- Galerie photo avec annotation (flèche, cercle, texte). ✅ (11/12/2026, dans les visites : la photo d'origine n'est jamais retouchée, la version annotée est un fichier à part)
- **Compte rendu de visite** (socle Archireport) : observations attribuées aux lots et aux ST, PDF envoyé au client et aux ST. ✅ (11/12/2026 : onglet « Visites », niveaux Constat / À faire / Urgent, clôture = PDF figé, envoi Brevo au client (adresse du dossier du devis) et aux ST des lots observés ; observation retirée d'un brouillon = marquée, jamais effacée ; migration 016, tables site_visits et site_visit_items dans la sauvegarde)
- Fil de messages. ✅ (11/12/2026 : onglet « Messages », un seul fil, audience Client / Équipe / Interne choisie à l'envoi, « Interne » par défaut ; photo jointe ou « Commenter dans le fil » depuis la galerie ; réponses qui ne s'adressent jamais à plus de monde que l'original ; case « à faire » ; non-lus par personne ; aucun message effacé ; migration 017)
- Liens ST et client. ✅ (11/12/2026 : bouton « Accès ST et client » sur la fiche chantier ; lien personnel par personne, sans compte, même mécanisme que la signature (jeton 256 bits, empreinte seule en base), valable 6 mois, un nouveau lien désactive l'ancien, désactivation à tout moment, envoi par e-mail ou partage (WhatsApp, SMS). ST : ses lots et ses dates (« Je confirme »), son avancement déclaré avec photo puis **validé par le chargé de projet** (l'avancement déclenche factures et paiements), photos de ses lots, fil Équipe. Client : avancement global et par lot, photos visibles, comptes rendus de visite en PDF, fil Client. Jamais un prix, une marge, un autre ST ni une note interne. Photos et PDF par adresses signées qui expirent ; migration 018)
- Reste pour les invités : documents à signer côté client (avec « Faire signer », Prod 2), bon de commande ST, réserves (parcours de réception).

**Prod 2 — Valider et clôturer**
- ✅ « Faire signer » depuis le terrain et règle menuiserie (branche `feature/nova-prod-2`) : onglet Docs de la fiche chantier, bouton « Faire signer » (nouveau document : PDF ou photo du plan ; ou document déjà rangé par le bureau, présenté tel quel). Type : plan menuiserie, plan / métré, choix de matériaux, bon de modification, autre. Moteur Nova+ inchangé (lien personnel par e-mail, code par SMS ou e-mail, signature à main levée, certificat eIDAS) : nouveau type `site_document`. Deux façons : sur ce téléphone (le client signe sur place, code sur son propre mobile) ou à distance. Relancer, annuler (gardé en historique), exemplaire signé + certificat envoyé au client, visible dans son espace. Commandes (bureau) : une ligne Menuiserie ne passe pas de « À commander » à un autre statut tant qu'aucun plan menuiserie n'est signé (bandeau + blocage). Migration 020 (site_sign_documents, dans la sauvegarde). Limite : règle appliquée dans l'écran Commandes, pas au niveau du serveur.
- ✅ Parcours de réception (branche `feature/nova-prod-2`) : onglet « Réception » de la fiche chantier. Réserve = lot (donc ST) + photo annotable + délai ; PV signé par le client sur le téléphone, figé en PDF ; extrait des réserves pour chaque ST (PDF, lien, e-mail) ; levée déclarée par le ST avec photo, validée ou refusée par le chargé de projet (ou levée directe) ; Paiements : solde client exigible au PV signé, solde ST débloqué quand ses réserves sont levées. Rien ne s'efface (brouillon annulé, réserve retirée, historique des levées gardé). Le suivi du bureau n'est pas écrit.
- ✅ Garantie de parfait achèvement (PR #23, en production le 14/12/2026) : pendant un an après le PV signé, le client signale un défaut par son lien, photo obligatoire ; le chargé de projet le qualifie (lot donc ST, délai, e-mail au ST) ou le classe hors garantie avec un motif que le client voit ; il peut aussi saisir un désordre lui-même (appel du client, constat), y compris hors connexion. Le ST voit les désordres de ses lots sur son lien et déclare la reprise avec photo, le chargé de projet valide. Désordres numérotés à part (D1, D2…), jamais dans le PV, les extraits ST ni Paiements. Migration 023 : colonnes ajoutées à `site_reserves` (phase, date de signalement, lien du client), statuts « à qualifier » et « hors garantie ». Rien ne s'efface.
- ✅ PV de réception signé à distance (branche `feature/nova-pv-a-distance`, pas en production) : client absent le jour de la réception → bouton « Client absent : lui envoyer le PV à signer ». Le client reçoit le PV par le moteur de signature Nova+ (lien personnel 30 jours, code par SMS ou e-mail, mention « bon pour réception » qui cite le nombre de réserves, signature à main levée), puis son exemplaire signé avec certificat en dernière page. Tant que l'envoi court, le PV est figé (il signe exactement ce qu'il a reçu) ; relance = nouveau lien, même PV ; « Annuler l'envoi » rouvre le brouillon. Une fois signé : même suite qu'une signature sur place (PV figé, ST relus, solde client exigible, garantie). Migration 025 : trois colonnes ajoutées à `site_receptions`, type `site_reception` accepté par `signature_requests`. Rien ne s'efface (envoi annulé gardé avec son historique).
- ✅ Relance automatique des ST (branche `feature/relance-st-retard`, pas en production) : nouveau réglage « Retards des sous-traitants sur les chantiers » dans Paiements › Relances, coupé par défaut. Réserve ou désordre non levé à la date prévue (PV signé, réserve ni levée ni déclarée levée) : e-mail au ST le lendemain, puis chaque semaine, 3 fois au plus ; un nouveau délai relance une nouvelle série. Dates du planning proposées et pas encore confirmées : rappel 7 jours puis 2 jours avant le début. Un seul e-mail par ST et par jour, qui regroupe tout ; ST sans e-mail signalé dans la liste. Même moteur que les autres relances (jours ouvrés, 9 h, jamais deux fois, journal) ; aucune migration, aucune donnée chantier écrite. Les lots du planning en retard ne sont pas relancés : tant que l'avancement n'est pas saisi sur le terrain, le ST recevrait des reproches injustifiés.
- ✅ Nova Prod visible depuis le bureau : PR #25, en production le 14/12/2026.
  Détail : constat du 14/12, le bureau ne voyait pas Nova Prod (une ligne « Terrain » perdue dans le menu). Groupe « Terrain · Nova Prod » en tête du menu (Mes chantiers, Planning), étiquette « Nouveau » jusqu'à la première visite, compteur « à traiter » (avancements déclarés par un ST, réserves déclarées levées, désordres à qualifier) qui se relit après chaque action ; carte « Terrain · Nova Prod » sur l'accueil du bureau (à traiter, activité des 7 derniers jours, chantiers concernés avec lien direct) ; pastille « à traiter » sur chaque chantier du terrain ; lien « Voir au bureau » sur la fiche terrain. Aucune adresse changée, aucune migration, lecture seule (`GET /api/terrain/a-traiter`). Le conducteur arrivait déjà sur le terrain à la connexion. Limite connue (antérieure) : l'accueil du bureau n'est pas prévu pour les écrans étroits.
- ✅ Plans du logement (15/12/2026, socle Archireport, sans attendre Visuary) : onglet « Plans » du chantier, un plan par niveau. Import direct du PDF de l'architecte (lu sur le téléphone avec pdf.js, choix de la page, rotation), d'une photo ou d'une capture ; origine obligatoire (architecte, client, relevé, Visuary) avec auteur/indice, PDF d'origine gardé tel quel. Observations, réserves et désordres placés au doigt avec loupe de visée et zoom à deux doigts, rattachés à une pièce ; pièce aussi sur les photos. Onglet : filtres (à traiter, réserves, désordres, observations), points numérotés et listés par pièce, visionneuse plein écran avec point précédent/suivant. PDF (compte rendu, PV, extrait ST) : page plan en paysage si besoin, origine du plan, pastilles numérotées et légende ; au-delà d'une douzaine de points, liste complète sur la page suivante. Plan retiré = marqué, jamais effacé. Migration 026, table site_plans dans la sauvegarde.
- ✅ Import Visuary (15/12/2026, branche `feature/import-visuary`, pas en production) : bouton « Importer depuis Visuary » dans « Ajouter un plan », par l'API publique de Visuary (dev.visuary.com), en lecture seule. On choisit le plan du compte Visuary de l'entreprise, plan coté ou plan 2D, un niveau ou tous ; le PDF arrive sur le téléphone comme un PDF d'architecte (page, rotation), origine « Visuary » remplie (nom et n° du plan, type, version) et PDF d'origine gardé. Plan déjà importé ou modifié dans Visuary depuis l'import : signalé dans la liste. Jeton personnel Visuary dans la variable `VISUARY_TOKEN` (jamais envoyé au téléphone) ; sans jeton, le bouton n'apparaît pas. Aucune migration. Limites : pas de mise à jour automatique (Visuary n'a pas de webhook : on réimporte) ; la liste des pièces et surfaces (export CSV) demande l'abonnement Intégral et n'est pas reprise ; essai sur staging avec le vrai jeton HSM le 15/12/2026 : liste des plans OK (30 plans, formats conformes à la doc), mais tous les exports (PDF, SVG, DXF, plan coté) refusés par Visuary, « subscription required for this export » : le compte relié n'a pas l'abonnement qui ouvre les exports. Nova+ l'affiche tel quel. À régler chez Visuary avant la mise en production.
- ✅ Hors connexion : la fiche chantier et ses rubriques s'ouvrent sans réseau (dernière version vue, datée par un bandeau) ; photo, avancement, message, visite, observation et réserve sont gardés sur le téléphone et partent seuls au retour du réseau, chacun avec un identifiant : jamais enregistrés deux fois (migration 021, journal `site_offline_requests`). Limites : envoi quand Nova+ est ouvert (pas d'envoi en arrière-plan sur iPhone) ; signature, PV, planning, clôture et envois restent en ligne ; une page jamais ouverte sur le téléphone n'est pas disponible (préchargement de la fiche, des visites et de la réception au plus tous les quarts d'heure).

## 6 bis. Commercialisation, plus tard

Décision d'Anis : on fait d'abord du sur-mesure pour HSM, et on commercialise ensuite. Le chemin est déjà vérifié :
- **Une entreprise = un schéma séparé dans la même base.** Les données HSM restent dans le schéma actuel, sans migration ni copie. Chaque nouvelle entreprise reçoit son propre schéma, ses fichiers et ses sauvegardes.
- C'est faisable sans réécriture : les migrations ne nomment aucun schéma en dur (elles sont déjà rejouées dans un schéma temporaire pour les tests de restauration). Et la base locale exécute chaque transaction seule, donc il n'y a pas de mélange possible entre entreprises.
- Il faudra alors : retrouver l'entreprise à la connexion, des liens de signature propres à chaque entreprise, l'activation des modules, un espace d'administration, puis l'inscription et le paiement en ligne. Charge : 6 à 9 jours, puis le tunnel d'abonnement.
- **Avant toute vente**, à trancher par écrit avec Otar : le cahier demande que le code et les comptes soient au nom de HSM. Si PIXTYSE commercialise, ce point doit être réglé avant.

## 7. Charge estimée (fourchettes pour le devis, décision d'Anis)

| Bloc | Charge |
|---|---|
| Lot 0 (HSM seul) | 1 à 2 j |
| Prod 1 | 18 à 24 j, compte rendu de visite compris (22 à 30 j dans la v2) |
| Prod 2 | 12 à 17 j, hors Visuary |
| Visuary | 4 à 8 j |

La baisse vient de la réutilisation de Nova+ et des coupes du § 5.

## 8. Positions techniques (inchangées depuis la v2)

- **PWA** plutôt qu'une appli des stores. Limite à annoncer : sur iPhone, les envois en attente partent à la réouverture de l'appli.
- **Photos** dans un stockage objet en France (~40 Go sur 10 ans pour HSM). Vérifier la région Railway.
- **Messagerie** faite sur mesure, simple.
- **Propriété du code** : cession de droits écrite, effective au paiement complet. Décision d'Anis.

## 9. À obtenir d'Otar

1. Accord sur le principe « un chantier, un endroit par fonction » et sur les coupes du § 5.
2. Rôle qui reçoit les paliers (secrétaire par défaut).
3. Clé Brevo, accès iPaidThat, jeton personnel Visuary (Settings › API Access › Personal tokens) et abonnement Visuary (Essentiel ou Intégral).
4. Propriété du code : modalités.

## 10. Méthode
- Tests automatiques, dont des tests d'isolation entre entreprises.
- Revue visuelle sur téléphone, tablette et ordinateur.
- Répétition sur staging avec une copie de la production et des empreintes avant/après.
- Sauvegarde sur le SSD avant chaque mise en production, sur accord explicite.
- Aucune donnée HSM supprimée ni écrasée.
