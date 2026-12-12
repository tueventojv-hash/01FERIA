/**
 * Capa de almacenamiento para Netlify:
 * - En Netlify usa Netlify Blobs (gratis, integrado, persistente) con consistencia fuerte.
 * - Localmente (pruebas) usa archivos JSON si existe la variable FERIA_LOCAL_STORE_DIR.
 *
 * Las transacciones usan control optimista por ETag (onlyIfMatch): si dos logísticos
 * escriben al mismo tiempo, una de las escrituras se reintenta con datos frescos,
 * garantizando que nunca haya saldos negativos ni stock menor a 0.
 */
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BizError } from "./utils.mjs";

let backendPromise = null;

function createFileBackend(dir) {
  const fileFor = (key) => path.join(dir, encodeURIComponent(key) + ".json");
  const etagOf = (text) => crypto.createHash("sha1").update(text).digest("hex");
  // Candado en memoria para simular la escritura condicional atómica del servicio real
  let chain = Promise.resolve();
  const lock = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };
  return {
    async getWithEtag(key) {
      try {
        const text = await fs.readFile(fileFor(key), "utf-8");
        return { data: JSON.parse(text), etag: etagOf(text) };
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    },
    async setIf(key, data, etag) {
      return lock(async () => {
        await fs.mkdir(dir, { recursive: true });
        let currentText = null;
        try {
          currentText = await fs.readFile(fileFor(key), "utf-8");
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        if (etag ? currentText === null || etagOf(currentText) !== etag : currentText !== null) {
          return false;
        }
        await fs.writeFile(fileFor(key), JSON.stringify(data), "utf-8");
        return true;
      });
    },
    async getText(key) {
      try {
        return await fs.readFile(fileFor(key), "utf-8");
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    },
    async setText(key, text) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(fileFor(key), text, "utf-8");
    },
    async del(key) {
      await fs.rm(fileFor(key), { force: true });
    },
  };
}

async function createBlobsBackend() {
  const { getStore } = await import("@netlify/blobs");
  const store = getStore({ name: "app-feria", consistency: "strong" });
  return {
    async getWithEtag(key) {
      const r = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
      if (!r || r.data === null || r.data === undefined) return null;
      return { data: r.data, etag: r.etag };
    },
    async setIf(key, data, etag) {
      const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
      const r = await store.setJSON(key, data, opts);
      return !r || r.modified !== false;
    },
    async getText(key) {
      return await store.get(key, { type: "text", consistency: "strong" });
    },
    async setText(key, text) {
      await store.set(key, text);
    },
    async del(key) {
      await store.delete(key);
    },
  };
}

export function backend() {
  if (!backendPromise) {
    const localDir = process.env.FERIA_LOCAL_STORE_DIR;
    backendPromise = localDir ? Promise.resolve(createFileBackend(localDir)) : createBlobsBackend();
  }
  return backendPromise;
}

/** Solo para pruebas locales: reinicia el backend (ej. al cambiar de carpeta temporal). */
export function _resetBackendForTests() {
  backendPromise = null;
  imageCache.clear();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const NO_WRITE = Symbol("NO_WRITE");

/** Lee un documento (o el valor inicial si aún no existe). */
export async function readDoc(key, initFn) {
  const be = await backend();
  const cur = await be.getWithEtag(key);
  return cur ? cur.data : initFn();
}

export async function docExists(key) {
  const be = await backend();
  return (await be.getWithEtag(key)) !== null;
}

/**
 * Transacción atómica optimista sobre un documento.
 * mutator(doc) modifica el documento y retorna el resultado.
 * Si retorna { [NO_WRITE]: true, value }, no se escribe nada.
 */
export async function transact(key, initFn, mutator) {
  const be = await backend();
  for (let intento = 0; intento < 12; intento++) {
    const cur = await be.getWithEtag(key);
    const doc = cur ? cur.data : initFn();
    const result = await mutator(doc);
    if (result && result[NO_WRITE]) return result.value;
    const ok = await be.setIf(key, doc, cur ? cur.etag : null);
    if (ok) return result;
    await sleep(15 + Math.floor(Math.random() * 40 * (intento + 1)));
  }
  throw new BizError("El sistema está atendiendo muchas operaciones al mismo tiempo. Intenta de nuevo en unos segundos.");
}

export async function deleteDoc(key) {
  const be = await backend();
  await be.del(key);
}

// ---------------------------------------------------------------------------
// Imágenes (logos y fotos de premios) guardadas aparte para mantener los
// documentos livianos y rápidos. Se referencian como "imgref:<clave>".
// ---------------------------------------------------------------------------
const imageCache = new Map();
const IMG_FIELDS = new Set(["logo_data", "imagen_data", "feria_logo"]);

export async function guardarImagen(dataUrl) {
  if (dataUrl === null || dataUrl === undefined) return null;
  if (dataUrl === "") return "";
  const hash = crypto.createHash("sha256").update(dataUrl).digest("hex").slice(0, 40);
  const key = `img/${hash}`;
  const be = await backend();
  if (!imageCache.has(key)) {
    await be.setText(key, dataUrl);
    imageCache.set(key, dataUrl);
  }
  return `imgref:${key}`;
}

async function cargarImagen(ref) {
  const key = ref.slice("imgref:".length);
  if (imageCache.has(key)) return imageCache.get(key);
  const be = await backend();
  const val = (await be.getText(key)) || "";
  if (imageCache.size > 300) imageCache.clear();
  imageCache.set(key, val);
  return val;
}

/** Reemplaza recursivamente las referencias de imagen por su contenido real (data:image/...). */
export async function resolverImagenes(value) {
  const pendientes = [];
  const visitar = (obj) => {
    if (Array.isArray(obj)) {
      obj.forEach(visitar);
    } else if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) {
        if (IMG_FIELDS.has(k) && typeof v === "string" && v.startsWith("imgref:")) {
          pendientes.push(cargarImagen(v).then((data) => (obj[k] = data)));
        } else if (v && typeof v === "object") {
          visitar(v);
        }
      }
    }
  };
  visitar(value);
  await Promise.all(pendientes);
  return value;
}
