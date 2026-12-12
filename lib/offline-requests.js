"use strict";

// Nova Prod — mode hors connexion, côté serveur : une saisie du terrain n'est jamais enregistrée deux fois.
//
// Le téléphone tire un identifiant (en-tête X-Nova-Request-Id) pour chaque saisie et le garde tant qu'elle
// n'est pas confirmée. Si le réseau coupe pendant l'envoi, ou si la file d'attente est rejouée au retour du
// réseau, le même identifiant revient : le serveur rend alors la réponse déjà donnée (X-Nova-Replay: 1)
// au lieu de créer une deuxième photo, un deuxième message ou une deuxième réserve.
// Une saisie refusée (droits, chantier clôturé…) peut être renvoyée telle quelle plus tard.
// Rien n'est effacé de ce journal ; il ne sert qu'à reconnaître les renvois.

const { httpError } = require("./security");

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STALE_MS = 2 * 60 * 1000; // un envoi « en cours » depuis plus longtemps a été interrompu
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH"]);

function capturedAt(value) {
  if (!value) return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  // Heure du téléphone : gardée pour mémoire, bornée (pas dans le futur, pas plus de 60 jours avant).
  const now = Date.now();
  if (date.getTime() > now + 5 * 60 * 1000 || date.getTime() < now - 60 * 24 * 3600 * 1000) return null;
  return date.toISOString();
}

function createOfflineRequests({ db, logger = console }) {
  // Enveloppe un traitement : `run()` rend true si la route a répondu.
  async function guard({ request, response, method, pathname, user }, run) {
    const requestId = request.headers["x-nova-request-id"];
    if (!requestId || !WRITE_METHODS.has(method)) return run();
    if (!REQUEST_ID.test(String(requestId))) throw httpError(400, "Identifiant de saisie invalide.");
    const id = String(requestId).toLowerCase();

    const [claimed] = await db.query(
      `INSERT INTO site_offline_requests (request_id, user_id, method, path, captured_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (request_id) DO NOTHING RETURNING request_id`,
      [id, user.id, method, pathname, capturedAt(request.headers["x-nova-captured-at"])],
    );
    if (!claimed) {
      const [existing] = await db.query("SELECT * FROM site_offline_requests WHERE request_id = $1", [id]);
      if (!existing || existing.user_id !== user.id || existing.method !== method || existing.path !== pathname) {
        throw httpError(409, "Cet identifiant de saisie est déjà utilisé par une autre action.", { code: "offline_conflict" });
      }
      if (existing.status === "done") {
        response.writeHead(existing.response_status || 200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Nova-Replay": "1" });
        response.end(JSON.stringify(existing.response ?? {}));
        return true;
      }
      // Refusée auparavant, ou interrompue (serveur redémarré pendant l'envoi) : on la reprend.
      const [retaken] = await db.query(
        `UPDATE site_offline_requests SET status = 'pending', attempts = attempts + 1, updated_at = now()
         WHERE request_id = $1 AND (status = 'failed' OR updated_at < now() - ($2::int * interval '1 millisecond'))
         RETURNING request_id`,
        [id, STALE_MS],
      );
      if (!retaken) throw httpError(409, "Cette saisie est déjà en cours d'envoi.", { code: "offline_in_progress" });
    }

    // La réponse est relevée au passage pour pouvoir la rendre à l'identique lors d'un renvoi.
    let body = null;
    const end = response.end.bind(response);
    response.end = (chunk, ...rest) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") body = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      return end(chunk, ...rest);
    };

    let handled = false;
    try {
      handled = await run();
    } catch (error) {
      await finish(id, "failed", error.status || 500, null);
      throw error;
    } finally {
      response.end = end;
    }
    const status = response.statusCode || 200;
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : {};
    } catch {
      parsed = null;
    }
    const ok = handled && status >= 200 && status < 300 && parsed !== null;
    await finish(id, ok ? "done" : "failed", status, ok ? parsed : null);
    return handled;
  }

  async function finish(id, status, responseStatus, payload) {
    try {
      await db.query(
        "UPDATE site_offline_requests SET status = $2, response_status = $3, response = $4, updated_at = now() WHERE request_id = $1",
        [id, status, responseStatus, payload === null ? null : JSON.stringify(payload)],
      );
    } catch (error) {
      // La saisie elle-même est faite : seul son repère de renvoi manque.
      logger.error?.(`[hors connexion] repère non enregistré pour ${id} : ${error.message}`);
    }
  }

  return { guard };
}

module.exports = { createOfflineRequests, REQUEST_ID };
