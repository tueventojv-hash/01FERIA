import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { bad, escapeXml } from "./utils.mjs";

const ALIAS_CEDULA = new Set([
  "cedula",
  "cc",
  "documento",
  "numerodocumento",
  "nrodocumento",
  "identificacion",
  "dni",
  "id",
  "nit",
  "numerodecedula",
]);

const ALIAS_NOMBRE = new Set([
  "nombre",
  "nombres",
  "nombrecompleto",
  "nombresyapellidos",
  "participante",
  "persona",
  "asistente",
  "invitado",
  "empleado",
]);

const ALIAS_PUNTOS = new Set([
  "puntos",
  "puntosiniciales",
  "saldo",
  "saldoinicial",
  "bono",
]);

const MAX_XLSX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;

function normalizarHeader(texto) {
  if (texto === null || texto === undefined) return "";
  return String(texto)
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function decodeXmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function colLetrasAIndice(refCelda) {
  const m = String(refCelda || "").match(/^[A-Za-z]+/);
  if (!m) return -1;
  const letras = m[0].toUpperCase();
  let idx = 0;
  for (let i = 0; i < letras.length; i++) {
    idx = idx * 26 + (letras.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indiceAColLetras(idx) {
  let n = idx + 1;
  const chars = [];
  while (n > 0) {
    const rem = (n - 1) % 26;
    chars.push(String.fromCharCode(65 + rem));
    n = Math.floor((n - 1) / 26);
  }
  return chars.reverse().join("");
}

function extractTextTags(xmlChunk) {
  const parts = [];
  const tRegex = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let m;
  while ((m = tRegex.exec(xmlChunk)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join("");
}

export function leerFilasXlsx(uint8Bytes) {
  let unzipped;
  try {
    unzipped = unzipSync(uint8Bytes, {
      filter(file) {
        if (file.originalSize > MAX_XLSX_UNCOMPRESSED_BYTES) {
          throw bad("El archivo Excel descomprimido excede el límite de seguridad (25 MB).");
        }
        return (
          file.name === "xl/sharedStrings.xml" ||
          (file.name.startsWith("xl/worksheets/sheet") && file.name.endsWith(".xml"))
        );
      },
    });
  } catch (err) {
    throw bad(err?.message || "No se pudo abrir el archivo Excel (.xlsx).");
  }

  let totalBytes = 0;
  for (const arr of Object.values(unzipped)) {
    totalBytes += arr.byteLength;
    if (totalBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw bad("El archivo Excel descomprimido excede el límite de seguridad (25 MB).");
    }
  }

  const sharedStrings = [];
  if (unzipped["xl/sharedStrings.xml"]) {
    const ssXml = strFromU8(unzipped["xl/sharedStrings.xml"]);
    const siRegex = /<(?:\w+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?si>/g;
    let m;
    while ((m = siRegex.exec(ssXml)) !== null) {
      sharedStrings.push(extractTextTags(m[1]));
    }
  }

  const hojas = Object.keys(unzipped)
    .filter((n) => n.startsWith("xl/worksheets/sheet") && n.endsWith(".xml"))
    .sort();
  if (!hojas.length) {
    throw bad("El archivo Excel (.xlsx) no contiene hojas de cálculo válidas.");
  }

  const sheetXml = strFromU8(unzipped[hojas[0]]);
  const filasResultado = [];
  const rowRegex = /<(?:\w+:)?row(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?row>/g;
  let rowMatch;

  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowContent = rowMatch[1];
    const celdasMap = new Map();
    let nextIdx = 0;
    let maxCol = -1;

    const cellRegex = /<(?:\w+:)?c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
      const attrs = cellMatch[1] || "";
      const inner = cellMatch[2] || "";

      const rMatch = attrs.match(/\br="([^"]*)"/);
      const tMatch = attrs.match(/\bt="([^"]*)"/);
      const ref = rMatch ? rMatch[1] : "";
      const tipo = tMatch ? tMatch[1] : "";

      let colIdx = colLetrasAIndice(ref);
      if (colIdx < 0) colIdx = nextIdx;
      nextIdx = colIdx + 1;

      let valor = "";
      if (tipo === "e") {
        valor = "";
      } else if (tipo === "inlineStr") {
        valor = extractTextTags(inner);
      } else {
        const vMatch = inner.match(/<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        if (tipo === "s") {
          const idxSs = parseInt(rawV, 10);
          valor = !Number.isNaN(idxSs) && idxSs >= 0 && idxSs < sharedStrings.length ? sharedStrings[idxSs] : rawV;
        } else {
          valor = rawV;
        }
      }

      celdasMap.set(colIdx, String(valor).trim());
      if (colIdx > maxCol) maxCol = colIdx;
    }

    if (maxCol >= 0) {
      const filaLista = [];
      for (let i = 0; i <= maxCol; i++) {
        filaLista.push(celdasMap.get(i) ?? "");
      }
      filasResultado.push(filaLista);
    } else {
      filasResultado.push([]);
    }
  }

  return filasResultado;
}

function parseCsvLine(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows;
}

export function leerFilasCsv(uint8Bytes) {
  let texto = "";
  try {
    texto = new TextDecoder("utf-8", { fatal: true }).decode(uint8Bytes);
  } catch {
    texto = new TextDecoder("latin1").decode(uint8Bytes);
  }
  if (texto.charCodeAt(0) === 0xfeff) {
    texto = texto.slice(1);
  }

  const muestra = texto.slice(0, 4096);
  const countSemi = (muestra.match(/;/g) || []).length;
  const countComma = (muestra.match(/,/g) || []).length;
  const countTab = (muestra.match(/\t/g) || []).length;

  let delim = countSemi >= countComma ? ";" : ",";
  if (countTab > Math.max(countSemi, countComma)) {
    delim = "\t";
  }

  return parseCsvLine(texto, delim);
}

export function extraerParticipantesArchivo(filename, uint8Bytes) {
  if (!uint8Bytes || uint8Bytes.byteLength === 0) {
    throw bad("El archivo subido está vacío.");
  }
  const ext = String(filename || "").toLowerCase().trim();
  const isPkZip = uint8Bytes.byteLength >= 2 && uint8Bytes[0] === 0x50 && uint8Bytes[1] === 0x4b;

  let filas;
  if (ext.endsWith(".xlsx") || isPkZip) {
    filas = leerFilasXlsx(uint8Bytes);
  } else if (ext.endsWith(".xls")) {
    throw bad(
      "El archivo está en formato Excel antiguo (.xls). Guárdalo como Libro de Excel (.xlsx) o CSV (.csv) o descarga nuestra plantilla .xlsx."
    );
  } else {
    filas = leerFilasCsv(uint8Bytes);
  }

  if (!filas || !filas.length) {
    throw bad("El archivo no contiene datos.");
  }

  let idxHeader = null;
  let colCedula = null;
  let colNombre = null;
  let colPuntos = null;

  const topRows = filas.slice(0, 10);
  for (let idxF = 0; idxF < topRows.length; idxF++) {
    const fila = topRows[idxF];
    if (!fila || !fila.some((x) => String(x || "").trim() !== "")) continue;
    let cCed = null;
    let cNom = null;
    let cPts = null;
    for (let idxC = 0; idxC < fila.length; idxC++) {
      const h = normalizarHeader(fila[idxC]);
      if (ALIAS_CEDULA.has(h) && cCed === null) cCed = idxC;
      else if (ALIAS_NOMBRE.has(h) && cNom === null) cNom = idxC;
      else if (ALIAS_PUNTOS.has(h) && cPts === null) cPts = idxC;
    }
    if (cCed !== null && cNom !== null) {
      idxHeader = idxF;
      colCedula = cCed;
      colNombre = cNom;
      colPuntos = cPts;
      break;
    }
  }

  let filaInicioDatos = 0;
  if (idxHeader !== null) {
    filaInicioDatos = idxHeader + 1;
  } else {
    const primeraConDatos = filas.findIndex((f) => f && f.filter((x) => String(x || "").trim() !== "").length >= 2);
    if (primeraConDatos === -1) {
      throw bad("No se encontraron las columnas 'Cédula' y 'Nombre'. Usa la plantilla Excel descargable.");
    }
    const muestraF = filas[primeraConDatos];
    const dig0 = (String(muestraF[0] || "").match(/\d/g) || []).length;
    const dig1 = (String(muestraF[1] || "").match(/\d/g) || []).length;
    if (dig0 >= dig1) {
      colCedula = 0;
      colNombre = 1;
    } else {
      colNombre = 0;
      colCedula = 1;
    }
    colPuntos = muestraF.length >= 3 ? 2 : null;
    filaInicioDatos = primeraConDatos;
  }

  const registros = [];
  for (let i = filaInicioDatos; i < filas.length; i++) {
    const fila = filas[i];
    if (!fila || !fila.some((x) => String(x ?? "").trim() !== "")) continue;
    const ced = colCedula !== null && colCedula < fila.length ? fila[colCedula] : "";
    const nom = colNombre !== null && colNombre < fila.length ? fila[colNombre] : "";
    const pts = colPuntos !== null && colPuntos < fila.length ? fila[colPuntos] : "0";
    registros.push({
      fila: i + 1,
      cedula: ced,
      nombre: nom,
      puntos_iniciales: pts,
    });
  }

  return registros;
}

export function generarXlsxSimple(nombreHoja, filas) {
  const hojaLimpia = String(nombreHoja || "Datos").replace(/[\[\]*?/\\:]/g, "").slice(0, 31) || "Datos";

  const rowsXml = filas.map((fila, rZero) => {
    const rIdx = rZero + 1;
    const cellsXml = fila.map((val, cIdx) => {
      const ref = `${indiceAColLetras(cIdx)}${rIdx}`;
      if (typeof val === "number" && Number.isFinite(val)) {
        return `<c r="${ref}"><v>${val}</v></c>`;
      }
      const esc = escapeXml(val ?? "");
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc}</t></is></c>`;
    });
    return `<row r="${rIdx}">${cellsXml.join("")}</row>`;
  });

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowsXml.join("")}</sheetData>` +
    "</worksheet>";

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    "</Types>";

  const relsRoot =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    "</Relationships>";

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escapeXml(hojaLimpia)}" sheetId="1" r:id="rId1"/></sheets>` +
    "</workbook>";

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    "</Relationships>";

  return zipSync({
    "[Content_Types].xml": strToU8(contentTypes),
    "_rels/.rels": strToU8(relsRoot),
    "xl/workbook.xml": strToU8(workbookXml),
    "xl/_rels/workbook.xml.rels": strToU8(workbookRels),
    "xl/worksheets/sheet1.xml": strToU8(sheetXml),
  });
}

export function generarPlantillaParticipantesXlsx() {
  return generarXlsxSimple("Participantes", [
    ["Cedula", "Nombre", "PuntosIniciales"],
    ["1020304050", "Ana Maria Perez", 0],
    ["79888999", "Carlos Alberto Gomez", 0],
  ]);
}
