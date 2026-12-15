"use strict";

// Échéancier client d'un chantier (cahier Nova Prod : « Palier → facture d'acompte » et « Tableau de bord :
// colonnes %, retard, prochaine facture »). Fichier partagé : chargé par le serveur (require) et par le
// navigateur (/billing-steps.js → window.NovaBilling), pour que l'accueil et Paiements suivent la même règle.
//
// Une échéance devient à facturer :
//   - la 1re (acompte) à sa date, qui est celle de la signature ;
//   - les intermédiaires quand l'avancement atteint leur palier (réparti jusqu'à 100 % : 30/30/30/10 → 50 % puis 100 %),
//     ou le palier propre à l'échéance (progressAt) s'il est défini ;
//   - la dernière (solde) à la signature du PV de réception.
// La date d'une échéance qui suit l'avancement reste une indication : dépassée alors que le palier n'est pas
// atteint, elle n'est pas un retard de facturation. Elle est rappelée à côté de l'échéance, sans alerte.
// Avec moins de 3 échéances, la date seule fait foi.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NovaBilling = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const DAY = 86400000;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const toTime = (iso) => Date.parse(`${iso}T00:00:00Z`);
  const daysBetween = (from, to) => Math.round((toTime(to) - toTime(from)) / DAY);
  const isoOrNull = (value) => (value && ISO.test(String(value).slice(0, 10)) ? String(value).slice(0, 10) : null);

  // Même règle que Paiements (lib/payments.js).
  function progressThreshold(schedule, index) {
    const count = schedule.length;
    if (count < 3 || index === 0 || index === count - 1) return null;
    const own = Number(schedule[index]?.progressAt);
    if (Number.isFinite(own) && own > 0 && own <= 100) return own;
    return Math.round((100 * index) / (count - 2));
  }

  // steps : échéancier du chantier ({ label, percent, date, status: "pending" | "done", progressAt? }).
  // Renvoie, pour chaque échéance, son déclencheur et son état :
  //   sent     facture envoyée (cochée par le bureau)
  //   late     échéance à date dépassée, facture pas envoyée
  //   to_send  à envoyer maintenant (date du jour, palier atteint ou PV signé)
  //   soon     échéance à date dans les `warningDays` prochains jours
  //   waiting  pas encore exigible (overdueDays : jours écoulés depuis la date indicative, s'il y en a)
  function classify(steps, { progress = 0, receivedOn = null, today, warningDays = 0 } = {}) {
    const list = Array.isArray(steps) ? steps : [];
    const byProgress = list.length >= 3;
    const current = Math.max(0, Math.min(100, Number(progress) || 0));
    return list.map((step, index) => {
      const date = isoOrNull(step?.date);
      const diff = date && today ? daysBetween(today, date) : null;
      const isLast = index === list.length - 1;
      let trigger = "date";
      let threshold = null;
      let reached = diff === null || diff <= 0;
      if (byProgress && index > 0 && isLast) {
        trigger = "reception";
        reached = Boolean(receivedOn);
      } else if (byProgress && index > 0) {
        trigger = "progress";
        threshold = progressThreshold(list, index);
        reached = current >= threshold;
      }
      let state;
      if (step?.status === "done") state = "sent";
      else if (trigger === "date" && diff !== null && diff < 0) state = "late";
      else if (reached) state = "to_send";
      else if (trigger === "date" && diff !== null && diff <= Number(warningDays || 0)) state = "soon";
      else state = "waiting";
      return {
        index, label: String(step?.label || "Facture"), percent: Number(step?.percent) || 0, date, trigger, threshold, state,
        daysLate: state === "late" ? -diff : 0,
        dueIn: state === "soon" ? diff : null,
        overdueDays: state === "waiting" && diff !== null && diff < 0 ? -diff : 0,
      };
    });
  }

  // Première échéance pas encore envoyée, dans l'ordre de l'échéancier.
  function nextStep(classified) {
    return (classified || []).find((step) => step.state !== "sent") || null;
  }

  return { progressThreshold, classify, nextStep, daysBetween };
});
