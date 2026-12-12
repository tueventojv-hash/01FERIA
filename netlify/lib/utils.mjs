import crypto from "node:crypto";

const PBKDF2_ITERATIONS = 120_000;
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/;
const MAX_IMAGE_DATA_LEN = 900_000;

export function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const dk = crypto.pbkdf2Sync(
    Buffer.from(String(password), "utf-8"),
    Buffer.from(salt, "hex"),
    PBKDF2_ITERATIONS,
    32,
    "sha256"
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt}$${dk.toString("hex")}`;
}

export function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || "").split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
    const iterations = parseInt(parts[1], 10);
    const salt = parts[2];
    const expectedHex = parts[3];
    if (!iterations || !salt || !expectedHex) return false;
    const dk = crypto.pbkdf2Sync(
      Buffer.from(String(password ?? ""), "utf-8"),
      Buffer.from(salt, "hex"),
      iterations,
      32,
      "sha256"
    );
    const a = Buffer.from(dk.toString("hex"), "utf-8");
    const b = Buffer.from(expectedHex, "utf-8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function generateToken(nbytes = 24) {
  return crypto.randomBytes(nbytes).toString("base64url");
}

export function sha256Short(text) {
  return crypto.createHash("sha256").update(String(text), "utf-8").digest("hex").slice(0, 28);
}

/**
 * Normaliza cualquier documento/cédula:
 * - Convierte notación científica de Excel ('1.02030405E9' -> '1020304050')
 * - Convierte floats como '10203045.0' -> '10203045'
 * - Elimina espacios, puntos, comas, guiones y deja mayúsculas alfanuméricas.
 */
export function normalizarCedula(valor) {
  if (valor === null || valor === undefined) return "";
  let texto = String(valor).trim();

  if (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(texto)) {
    const match = texto.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
    if (match && match[1] !== "-") {
      const intPart = match[2];
      const fracPart = match[3] || "";
      const exp = parseInt(match[4], 10);
      const digits = intPart + fracPart;
      const zerosNeeded = exp - fracPart.length;
      if (zerosNeeded >= 0 && zerosNeeded <= 30) {
        texto = digits + "0".repeat(zerosNeeded);
      }
    }
  } else if (/^\d+\.0+$/.test(texto)) {
    texto = texto.split(".")[0];
  }

  return texto
    .replace(/[\s.,\-_'"]+/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function validarImagenData(dataUrl) {
  if (dataUrl === undefined || dataUrl === null) return null;
  const limpio = String(dataUrl).trim();
  if (limpio === "") return "";
  if (limpio.length > MAX_IMAGE_DATA_LEN) {
    throw bad("La imagen es demasiado pesada. Intenta con una imagen más liviana.");
  }
  if (!DATA_IMAGE_RE.test(limpio)) {
    throw bad("Formato de imagen no permitido. Usa PNG, JPG o WEBP.");
  }
  return limpio.replace(/\s+/g, "");
}

export class BizError extends Error {}
export class CooldownError extends Error {}

export function bad(msg) {
  return new BizError(msg);
}

/** Equivalente a int() de Python: vacío -> valor por defecto; inválido -> error 400. */
export function toInt(v, def = 0) {
  if (v === undefined || v === null || v === "") return def;
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n)) throw bad(`Valor numérico inválido: '${v}'.`);
  return Math.trunc(n);
}

export function validarUrlBaseQr(url) {
  const limpia = String(url || "").trim().replace(/\/+$/, "");
  if (!limpia) return "";
  if (limpia.length > 140) throw bad("La dirección base para QR es demasiado larga (máximo 140 caracteres).");
  if (!(limpia.startsWith("http://") || limpia.startsWith("https://"))) {
    throw bad("La dirección base para QR debe comenzar con http:// o https://");
  }
  return limpia;
}

export function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
