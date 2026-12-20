"use strict";

// Droits par rôle (cahier des charges, « Droits d'accès »). Source unique côté serveur ;
// l'interface reçoit la liste des droits de l'utilisateur pour masquer ce qu'il ne peut pas faire.

const { httpError } = require("./security");

const ALL = ["admin", "direction_commerciale", "commercial", "conducteur_travaux", "secretariat", "comptabilite"];

const RULES = {
  // Bibliothèque d'ouvrages
  "library.read": ALL,
  "library.write": ["admin", "direction_commerciale", "conducteur_travaux"],
  "library.margins": ["admin"], // taux de marge par défaut, par lot et par ouvrage
  // Sous-traitants et grilles
  "st.read": ["admin", "direction_commerciale", "conducteur_travaux", "secretariat", "comptabilite"], // pas la commerciale : prix ST = coûts (§ 3.2)
  "st.write": ["admin", "conducteur_travaux", "secretariat"],
  // Dossiers et devis ; un commercial ne voit que ses dossiers (filtre appliqué dans lib/quotes.js)
  "quotes.read_all": ["admin", "direction_commerciale", "conducteur_travaux", "secretariat", "comptabilite"],
  "quotes.read_own": ["commercial"],
  "quotes.write": ["admin", "direction_commerciale", "commercial", "conducteur_travaux"],
  "quotes.force": ["admin"], // signer malgré une ligne sans prix ST validé
  // Coûts, ST et marges en € ; la commerciale et l'assistante n'ont que la jauge (cahier des charges § 3.2).
  "quotes.costs": ["admin", "direction_commerciale", "conducteur_travaux"],
  "quotes.exceptions_report": ["admin", "direction_commerciale"],
  // Budget ST par lot en € : le cahier des charges (§ 3.2) le réservait au patron ; ouvert au chargé de
  // projet le 17/12/2026 à la demande d'Anis (retour de Hans), à revoir si Otar en décide autrement.
  "quotes.st_budget": ["admin", "conducteur_travaux"],
  "quotes.margin_approve": ["admin"], // valider un devis sous la marge minimum
  "commissions.all": ["admin"], // taux et commissions de chacun ; les autres ne voient que les leurs
  "receptions.write": ["admin", "conducteur_travaux", "secretariat"],
  "orders.read": ["admin", "conducteur_travaux", "secretariat", "comptabilite"],
  // Attribution des lots aux ST (cahier des charges § 3.2 et § 6) : l'assistante prépare, le patron valide.
  "st.assign": ["admin", "conducteur_travaux", "secretariat"],
  "st.assign_validate": ["admin"],
  // Paiements et trésorerie (§ 8) : l'assistante et la comptable saisissent, le patron valide les sorties.
  "payments.read": ["admin", "secretariat", "comptabilite"],
  "payments.record": ["admin", "secretariat", "comptabilite"],
  "payments.validate": ["admin"],
  "boss.view": ["admin"], // vue patron (§ 11)
  // Devis et factures des sous-traitants par chantier (retour HSM du 17/12, Hans ; réponses d'Anis du 17/12) :
  // le chargé de projet, le secrétariat et la comptabilité saisissent ; le patron donne le bon à payer ;
  // le paiement se note par le patron ou ceux qui paient (pas le chargé de projet).
  "st_billing.read": ["admin", "conducteur_travaux", "secretariat", "comptabilite"],
  "st_billing.write": ["admin", "conducteur_travaux", "secretariat", "comptabilite"],
  "st_billing.approve": ["admin"],
  "st_billing.pay": ["admin", "secretariat", "comptabilite"],
  // CRM (module 5) ; un commercial ne voit que ses leads (filtre appliqué dans lib/crm.js)
  "crm.read_all": ["admin", "direction_commerciale", "secretariat"],
  "crm.read_own": ["commercial"],
  "crm.write": ["admin", "direction_commerciale", "commercial", "secretariat"],
  "crm.assign": ["admin", "direction_commerciale", "secretariat"],
  "crm.settings": ["admin", "direction_commerciale"], // tour de rôle, délais de relance, motifs de perte
  "crm.team_stats": ["admin", "direction_commerciale"], // tableau par commercial et par source
  "crm.integrations": ["admin"], // branchements Meta, Google Ads, site
  "goals.view": ["admin", "direction_commerciale", "commercial"], // objectif, jauge, classement
  "goals.manage": ["admin"], // frais fixes, point mort, bénéfice visé, objectifs, paliers
  // Nova Prod (terrain) : avancement des lots et photos. Le chargé de projet et le patron saisissent ;
  // le bureau consulte (photos à l'appui des factures d'acompte).
  "terrain.read": ["admin", "direction_commerciale", "conducteur_travaux", "secretariat", "comptabilite"],
  "terrain.write": ["admin", "conducteur_travaux"],
  // Fil de messages du chantier : tout le bureau qui suit le terrain écrit (la secrétaire répond au client).
  "terrain.messages": ["admin", "direction_commerciale", "conducteur_travaux", "secretariat", "comptabilite"],
  "terrain.invite": ["admin", "conducteur_travaux", "secretariat"],
  // Supprimer un chantier : l'administrateur toujours ; ces rôles seulement un chantier vide ou un devis
  // importé depuis moins de 14 jours qui n'a encore aucune donnée (règle dans lib/state-store.js).
  "projects.delete_draft": ["admin", "direction_commerciale", "conducteur_travaux", "secretariat"],
};

function can(user, action) {
  return Boolean(user && RULES[action]?.includes(user.role));
}

function require_(user, action, message = "Action non autorisée pour votre rôle.") {
  if (!can(user, action)) throw httpError(403, message);
}

function grantsFor(user) {
  return Object.keys(RULES).filter((action) => can(user, action));
}

module.exports = { RULES, can, require: require_, grantsFor };
