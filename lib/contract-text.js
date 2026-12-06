"use strict";

// Texte du contrat de sous-traitance (modèle « Contrat_sous-traitance_a_remplir.docx » du cahier des
// charges, § 7). Seule la fiche (rubriques A à E) est remplie par Nova+ ; le reste ne se modifie pas.
// Modèle générique de marché privé (loi n° 75-1334), à faire valider par le conseil juridique de l'entreprise.

const TITLE = "CONTRAT DE SOUS-TRAITANCE";
const SUBTITLE = "Travaux de bâtiment — marché privé (loi n° 75-1334 du 31 décembre 1975)";
const PREAMBLE = [
  "Entre l'entreprise désignée en A de la fiche, ci-après « l'Entrepreneur principal », et l'entreprise désignée en B, ci-après « le Sous-traitant ».",
  "L'Entrepreneur principal a conclu avec le client désigné en C (le Maître d'ouvrage) un marché de travaux. Il confie au Sous-traitant, qui l'accepte, l'exécution d'une partie de ces travaux dans les conditions ci-après. La fiche du contrat (page 1) et ses annexes font partie du contrat."
];
const ARTICLES = [
  {
    "title": "Article 1 — Objet",
    "paragraphs": [
      "1.1 Le Sous-traitant réalise les travaux du ou des lots indiqués en D, tels que décrits dans le descriptif de l'annexe 3 (ouvrages, quantités, prescriptions), selon le type de prestation coché en D.",
      "1.2 Les pièces contractuelles sont, par ordre de priorité : le présent contrat et sa fiche ; le descriptif (annexe 3) ; les plans et documents du chantier remis par l'Entrepreneur principal ; les normes, DTU et règles de l'art en vigueur.",
      "1.3 Toute modification des travaux fait l'objet d'un avenant écrit signé des deux parties avant exécution. À défaut, aucun supplément ne peut être réclamé."
    ]
  },
  {
    "title": "Article 2 — Prix",
    "paragraphs": [
      "2.1 Les travaux sont réalisés pour le prix forfaitaire, global et non révisable indiqué en D. Il comprend la main-d'œuvre, le petit matériel, les déplacements, la protection des ouvrages, l'évacuation des déchets de ses travaux et toutes sujétions nécessaires à leur parfaite exécution.",
      "2.2 Les travaux relevant de la sous-traitance dans le bâtiment, la TVA est autoliquidée par l'Entrepreneur principal. Le Sous-traitant facture hors taxes avec la mention « Autoliquidation »."
    ]
  },
  {
    "title": "Article 3 — Fournitures",
    "paragraphs": [
      "Si « Pose seule » est coché : les matériaux et équipements sont fournis par l'Entrepreneur principal. Le Sous-traitant vérifie à la livraison leur conformité et leur quantité, signale par écrit toute anomalie sous 48 heures, puis en assure le stockage sur le chantier et la bonne mise en œuvre. Il ne peut refuser une fourniture conforme au descriptif.",
      "Si « Fourniture et pose » est coché : le Sous-traitant fournit les matériaux et équipements conformes au descriptif et aux références de l'annexe 3, neufs et dans les délais. Ils sont compris dans le prix. Toute substitution de produit exige l'accord écrit préalable de l'Entrepreneur principal."
    ]
  },
  {
    "title": "Article 4 — Délais et pénalités",
    "paragraphs": [
      "4.1 Les travaux sont exécutés entre les dates indiquées en D. Le délai n'est prolongé qu'en cas d'intempéries constatées, de force majeure ou de retard imputable à l'Entrepreneur principal ou au client.",
      "4.2 En cas de retard imputable au Sous-traitant, une pénalité de 1/1000e du prix HT par jour calendaire de retard s'applique après mise en demeure restée sans effet sous 48 heures, dans la limite de 5 % du prix HT. Elle est déduite des sommes dues."
    ]
  },
  {
    "title": "Article 5 — Exécution, sécurité et propreté",
    "paragraphs": [
      "5.1 Le Sous-traitant exécute les travaux selon les règles de l'art, les DTU et les prescriptions des fabricants. Il organise librement ses moyens sous sa propre autorité.",
      "5.2 Il respecte les règles d'hygiène et de sécurité du chantier ; son personnel porte les équipements de protection et la carte d'identification professionnelle BTP.",
      "5.3 Il protège les ouvrages existants, nettoie ses zones chaque jour et évacue ses déchets. À défaut, après mise en demeure restée sans effet sous 48 heures, le nettoyage est fait à ses frais.",
      "5.4 Il ne peut sous-traiter tout ou partie des travaux sans l'accord écrit préalable de l'Entrepreneur principal."
    ]
  },
  {
    "title": "Article 6 — Assurances",
    "paragraphs": [
      "Le Sous-traitant est assuré en responsabilité civile professionnelle et en responsabilité décennale pour les activités confiées, auprès des assureurs indiqués en B. Il remet ses attestations à jour avant le début des travaux et à chaque renouvellement. Sans attestation valide, l'Entrepreneur principal peut suspendre les travaux et les paiements."
    ]
  },
  {
    "title": "Article 7 — Obligations sociales",
    "paragraphs": [
      "Conformément aux articles L. 8222-1 et D. 8222-5 du Code du travail, le Sous-traitant remet à la signature, puis tous les six mois jusqu'à la fin du contrat : une attestation de vigilance URSSAF de moins de six mois, un Kbis ou une carte d'artisan de moins de trois mois et, le cas échéant, la liste nominative de ses salariés étrangers soumis à autorisation de travail. À défaut, les paiements sont suspendus."
    ]
  },
  {
    "title": "Article 8 — Facturation et paiement",
    "paragraphs": [
      "8.1 Le prix est payé selon l'échéancier de la fiche (E) : 30 % au démarrage des travaux, 30 % à 50 % d'avancement constaté contradictoirement, 30 % à l'achèvement des travaux, et le solde de 10 % dans les conditions de l'article 9.",
      "8.2 Chaque facture rappelle le numéro du contrat et la référence du chantier, est établie hors taxes avec la mention « Autoliquidation », et est émise au format électronique lorsque la réglementation l'impose.",
      "8.3 Chaque facture est payée par virement dans un délai de 30 jours à compter de sa date d'émission. Tout retard de paiement entraîne les pénalités de retard légales et l'indemnité forfaitaire de 40 € pour frais de recouvrement (article L. 441-10 du Code de commerce)."
    ]
  },
  {
    "title": "Article 9 — Fin de chantier et paiement du solde",
    "paragraphs": [
      "9.1 À l'achèvement de ses travaux, le Sous-traitant le signale par écrit. Les deux parties font ensemble, dans les 15 jours, une visite contradictoire des travaux et signent le procès-verbal de fin de chantier (modèle en annexe 2), avec ou sans réserves.",
      "9.2 Le solde de 10 % est facturé après la signature de ce procès-verbal sans réserve, ou après la levée de toutes les réserves constatée par écrit. Les réserves sont levées dans le délai fixé au procès-verbal, à défaut sous 15 jours. Passé ce délai et après mise en demeure restée sans effet, l'Entrepreneur principal peut les faire lever par une autre entreprise et en déduire le coût du solde.",
      "9.3 Le Sous-traitant intervient à la demande de l'Entrepreneur principal pour tout désordre relevant de ses travaux pendant l'année de parfait achèvement."
    ]
  },
  {
    "title": "Article 10 — Relation avec le client et confidentialité",
    "paragraphs": [
      "10.1 Le Sous-traitant n'accepte du client aucune commande de travaux sans l'accord écrit de l'Entrepreneur principal ; toute demande du client lui est transmise.",
      "10.2 Pendant le chantier et 12 mois après sa fin, le Sous-traitant s'interdit de proposer directement ses services au client pour des travaux sur le même bien, sauf accord écrit de l'Entrepreneur principal.",
      "10.3 Il garde confidentiels les prix, plans, coordonnées du client et documents du chantier."
    ]
  },
  {
    "title": "Article 11 — Résiliation",
    "paragraphs": [
      "En cas de manquement grave du Sous-traitant (abandon de chantier, malfaçons non reprises, défaut d'assurance ou de documents sociaux, non-respect répété des règles de sécurité), l'Entrepreneur principal peut résilier le contrat par lettre recommandée, 8 jours après une mise en demeure restée sans effet. Les travaux exécutés et conformes sont payés au prorata, déduction faite des pénalités et du surcoût d'achèvement."
    ]
  },
  {
    "title": "Article 12 — Litiges",
    "paragraphs": [
      "Le contrat est soumis au droit français. Les parties recherchent d'abord un accord amiable ; à défaut sous 30 jours, le litige est porté devant le tribunal de commerce du siège de l'Entrepreneur principal."
    ]
  }
];
const ANNEX_LIST = "Annexes : 1. Acceptation du sous-traitant par le client · 2. Procès-verbal de fin de chantier · 3. Descriptif des travaux · 4. Attestations (vigilance, Kbis, assurances)";
const ANNEX1 = [
  "En application de l'article 3 de la loi n° 75-1334 du 31 décembre 1975, l'Entrepreneur principal présente au client le sous-traitant désigné dans la fiche du contrat, pour les travaux, le montant et les conditions de paiement qui y figurent (rubriques B, D et E).",
  "Cette présentation ne change ni le prix ni les conditions du marché du client, et l'Entrepreneur principal reste son seul interlocuteur et responsable de l'ensemble des travaux.",
  "Bon pour acceptation du sous-traitant et agrément de ses conditions de paiement."
];
const PAYMENT_NOTE = "Chaque échéance est payée dans les 30 jours suivant la date d'émission de la facture correspondante (article 8).";

module.exports = { TITLE, SUBTITLE, PREAMBLE, ARTICLES, ANNEX_LIST, ANNEX1, PAYMENT_NOTE };
