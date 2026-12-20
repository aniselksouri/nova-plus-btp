"use strict";

// Archive ZIP écrite au fil de l'eau (photos du chantier à télécharger d'un coup).
// Les photos sont déjà compressées (JPEG, WebP, PNG) : elles sont rangées telles quelles (méthode « store »),
// sans tout charger en mémoire. Chaque fichier est suivi de son descripteur (CRC et taille connus après lecture),
// les noms sont en UTF-8 (accents des lots et des dossiers). Format ZIP classique (< 4 Go), lu par Windows,
// macOS, iOS (Fichiers) et Android.

const fs = require("node:fs");
const { once } = require("node:events");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer, previous = 0) {
  let crc = ~previous >>> 0;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// Date et heure « DOS » du fichier, à l'heure de Paris (celle qu'affiche l'écran).
function dosTime(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
      .formatToParts(date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date())
      .map((part) => [part.type, Number(part.value)]),
  );
  const year = Math.min(Math.max(parts.year, 1980), 2107);
  return {
    time: ((parts.hour % 24) << 11) | (parts.minute << 5) | Math.floor(parts.second / 2),
    date: ((year - 1980) << 9) | (parts.month << 5) | parts.day,
  };
}

const FLAGS = 0x0808; // bit 3 : descripteur après les données ; bit 11 : noms en UTF-8.
const LIMIT = 0xffffffff;

// entries : [{ name, path?, buffer?, date? }] ; out : flux inscriptible (réponse HTTP).
async function writeZip(out, entries) {
  let offset = 0;
  const central = [];
  const write = async (chunk) => {
    offset += chunk.length;
    if (offset > LIMIT) throw new Error("Archive trop lourde (4 Go maximum).");
    if (!out.write(chunk)) await once(out, "drain");
  };

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const { time, date } = dosTime(entry.date ? new Date(entry.date) : new Date());
    const start = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt16LE(name.length, 26);
    await write(local);
    await write(name);

    let crc = 0;
    let size = 0;
    const chunks = entry.buffer ? [entry.buffer] : fs.createReadStream(entry.path, { highWaterMark: 256 * 1024 });
    for await (const chunk of chunks) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      await write(chunk);
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    await write(descriptor);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(size, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(start, 42);
    central.push(header, name);
  }

  const directoryStart = offset;
  for (const part of central) await write(part);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - directoryStart, 12);
  end.writeUInt32LE(directoryStart, 16);
  await write(end);
}

// Nom de fichier lisible partout (Windows compris) : ni / \ : * ? " < > |, ni caractères de contrôle.
function safeName(value, max = 80) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, max)
    .trim();
}

module.exports = { writeZip, crc32, safeName, dosTime };
