/**
 * Capa de almacenamiento para Netlify:
 * - En Netlify usa Netlify Blobs (gratis, integrado, persistente) con importación estática
 *   para que el empaquetador de Netlify inyecte automáticamente el contexto por petición.
 * - Localmente (pruebas) usa archivos JSON si existe la variable FERIA_LOCAL_STORE_DIR.
 */
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BizError } from "./utils.mjs";

const STORE_NAME = "app-feria";
let localFileBackendCache = null;
let localFileBackendDir = null;

function createFileBackend(dir) {
  const fileFor = (key) => path.join(dir, encodeURIComponent(key) + ".json");
  const etagOf = (text) => crypto.createHash("sha1").update(text).digest("hex");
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

/**
 * Obtiene un Store fresco en cada petición (el token de Netlify Blobs es por-request
 * y no debe guardarse en caché global entre invocaciones distintas).
 */
async function withBlobsStore(fn) {
  try {
    const strongStore = getStore({ name: STORE_NAME, consistency: "strong" });
    return await fn(strongStore, "strong");
  } catch (err) {
    if (err && err.name === "BlobsConsistencyError") {
      const eventualStore = getStore(STORE_NAME);
      return await fn(eventualStore, "eventual");
    }
    throw err;
  }
}

const blobsBackend = {
  async getWithEtag(key) {
    return withBlobsStore(async (store, consistency) => {
      const r = await store.getWithMetadata(key, { type: "json", consistency });
      if (!r || r.data === null || r.data === undefined) return null;
      return { data: r.data, etag: r.etag };
    });
  },
  async setIf(key, data, etag) {
    return withBlobsStore(async (store) => {
      const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
      const r = await store.setJSON(key, data, opts);
      return !r || r.modified !== false;
    });
  },
  async getText(key) {
    return withBlobsStore(async (store, consistency) => {
      return await store.get(key, { type: "text", consistency });
    });
  },
  async setText(key, text) {
    return withBlobsStore(async (store) => {
      await store.set(key, text);
    });
  },
  async del(key) {
    return withBlobsStore(async (store) => {
      await store.delete(key);
    });
  },
};

export function backend() {
  const localDir = process.env.FERIA_LOCAL_STORE_DIR;
  if (localDir) {
    if (!localFileBackendCache || localFileBackendDir !== localDir) {
      localFileBackendDir = localDir;
      localFileBackendCache = createFileBackend(localDir);
    }
    return Promise.resolve(localFileBackendCache);
  }
  return Promise.resolve(blobsBackend);
}

export function _resetBackendForTests() {
  localFileBackendCache = null;
  localFileBackendDir = null;
  imageCache.clear();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const NO_WRITE = Symbol("NO_WRITE");

export async function readDoc(key, initFn) {
  const be = await backend();
  const cur = await be.getWithEtag(key);
  return cur ? cur.data : initFn();
}

export async function docExists(key) {
  const be = await backend();
  return (await be.getWithEtag(key)) !== null;
}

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
