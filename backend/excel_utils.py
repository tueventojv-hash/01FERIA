import csv
from html import escape as html_escape
import io
import re
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from typing import Any, Dict, List, Optional, Tuple


ALIAS_CEDULA = {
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
}

ALIAS_NOMBRE = {
    "nombre",
    "nombres",
    "nombrecompleto",
    "nombresyapellidos",
    "participante",
    "persona",
    "asistente",
    "invitado",
    "empleado",
}

ALIAS_PUNTOS = {
    "puntos",
    "puntosiniciales",
    "saldo",
    "saldoinicial",
    "bono",
}


def _normalizar_header(texto: Any) -> str:
    if texto is None:
        return ""
    s = str(texto).strip().lower()
    s = "".join(
        c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn"
    )
    return re.sub(r"[^a-z0-9]", "", s)


def _col_letras_a_indice(ref_celda: str) -> int:
    """Convierte referencia tipo 'A1' -> 0, 'B1' -> 1, 'AA5' -> 26."""
    letras = ""
    for ch in ref_celda:
        if ch.isalpha():
            letras += ch.upper()
        else:
            break
    if not letras:
        return -1
    idx = 0
    for ch in letras:
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _indice_a_col_letras(idx: int) -> str:
    """Convierte 0 -> 'A', 1 -> 'B', 26 -> 'AA'."""
    letras = []
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letras.append(chr(ord("A") + rem))
    return "".join(reversed(letras))


MAX_XLSX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024  # 25 MB límite anti Zip-Bomb


def leer_filas_xlsx(contenido_bytes: bytes) -> List[List[str]]:
    """Lee la primera hoja de un archivo Excel .xlsx nativo sin dependencias externas."""
    with zipfile.ZipFile(io.BytesIO(contenido_bytes), "r") as zf:
        total_uncompressed = sum(info.file_size for info in zf.infolist())
        if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
            raise ValueError("El archivo Excel descomprimido excede el límite de seguridad (25 MB).")
        nombres = set(zf.namelist())
        shared_strings: List[str] = []

        if "xl/sharedStrings.xml" in nombres:
            root_ss = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root_ss.iter():
                if si.tag.endswith("}si") or si.tag == "si":
                    partes = []
                    for t in si.iter():
                        if t.tag.endswith("}t") or t.tag == "t":
                            partes.append(t.text or "")
                    shared_strings.append("".join(partes))

        # Ubicar primera hoja disponible
        hojas = sorted(
            n for n in nombres if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
        )
        if not hojas:
            raise ValueError("El archivo Excel (.xlsx) no contiene hojas de cálculo válidas.")

        root_sheet = ET.fromstring(zf.read(hojas[0]))
        filas_resultado: List[List[str]] = []

        for row_el in root_sheet.iter():
            if not (row_el.tag.endswith("}row") or row_el.tag == "row"):
                continue

            celdas_dict: Dict[int, str] = {}
            next_idx = 0
            for c_el in row_el:
                if not (c_el.tag.endswith("}c") or c_el.tag == "c"):
                    continue
                ref = c_el.attrib.get("r", "")
                col_idx = _col_letras_a_indice(ref)
                if col_idx < 0:
                    col_idx = next_idx
                next_idx = col_idx + 1

                tipo = c_el.attrib.get("t", "")
                valor = ""

                if tipo == "e":
                    valor = ""
                elif tipo == "inlineStr":
                    partes_t = []
                    for sub in c_el.iter():
                        if sub.tag.endswith("}t") or sub.tag == "t":
                            partes_t.append(sub.text or "")
                    valor = "".join(partes_t)
                else:
                    v_el = None
                    for sub in c_el:
                        if sub.tag.endswith("}v") or sub.tag == "v":
                            v_el = sub
                            break
                    raw_v = (v_el.text or "") if v_el is not None else ""
                    if tipo == "s":
                        if raw_v.isdigit() and int(raw_v) < len(shared_strings):
                            valor = shared_strings[int(raw_v)]
                        else:
                            valor = raw_v
                    else:
                        valor = raw_v

                celdas_dict[col_idx] = valor.strip()

            if celdas_dict:
                max_col = max(celdas_dict.keys())
                fila_lista = [celdas_dict.get(i, "") for i in range(max_col + 1)]
                filas_resultado.append(fila_lista)
            else:
                filas_resultado.append([])

        return filas_resultado


def leer_filas_csv(contenido_bytes: bytes) -> List[List[str]]:
    """Lee un archivo CSV/TXT detectando codificación (UTF-8 / Latin-1) y separador (;, ,, tab)."""
    texto = None
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            texto = contenido_bytes.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if texto is None:
        raise ValueError("No se pudo decodificar el archivo CSV.")

    muestra = texto[:4096]
    delimitador = ";" if muestra.count(";") >= muestra.count(",") else ","
    if muestra.count("\t") > max(muestra.count(";"), muestra.count(",")):
        delimitador = "\t"

    lector = csv.reader(io.StringIO(texto), delimiter=delimitador)
    return [[c.strip() for c in fila] for fila in lector]


def extraer_participantes_archivo(filename: str, contenido_bytes: bytes) -> List[Dict[str, Any]]:
    """
    Extrae una lista de diccionarios {'fila', 'cedula', 'nombre', 'puntos_iniciales'}
    desde un archivo .xlsx o .csv.
    """
    if not contenido_bytes:
        raise ValueError("El archivo subido está vacío.")

    ext = (filename or "").lower().strip()
    if ext.endswith(".xlsx") or contenido_bytes[:2] == b"PK":
        filas = leer_filas_xlsx(contenido_bytes)
    elif ext.endswith(".xls"):
        raise ValueError(
            "El archivo está en formato Excel antiguo (.xls). Guárdalo como Libro de Excel (.xlsx) o CSV (.csv) o descarga nuestra plantilla .xlsx."
        )
    else:
        filas = leer_filas_csv(contenido_bytes)

    if not filas:
        raise ValueError("El archivo no contiene datos.")

    # Buscar fila de encabezados en las primeras 10 filas
    idx_header: Optional[int] = None
    col_cedula: Optional[int] = None
    col_nombre: Optional[int] = None
    col_puntos: Optional[int] = None

    for idx_f, fila in enumerate(filas[:10]):
        if not any(fila):
            continue
        c_ced = None
        c_nom = None
        c_pts = None
        for idx_c, celda in enumerate(fila):
            h = _normalizar_header(celda)
            if h in ALIAS_CEDULA and c_ced is None:
                c_ced = idx_c
            elif h in ALIAS_NOMBRE and c_nom is None:
                c_nom = idx_c
            elif h in ALIAS_PUNTOS and c_pts is None:
                c_pts = idx_c
        if c_ced is not None and c_nom is not None:
            idx_header = idx_f
            col_cedula = c_ced
            col_nombre = c_nom
            col_puntos = c_pts
            break

    # Si no puso encabezados pero hay al menos 2 columnas, deducir cuál es cédula y cuál nombre
    fila_inicio_datos = 0
    if idx_header is not None:
        fila_inicio_datos = idx_header + 1
    else:
        primera_con_datos = next((i for i, f in enumerate(filas) if len([x for x in f if x]) >= 2), None)
        if primera_con_datos is None:
            raise ValueError(
                "No se encontraron las columnas 'Cédula' y 'Nombre'. Usa la plantilla Excel descargable."
            )
        muestra_f = filas[primera_con_datos]
        digitos_0 = sum(ch.isdigit() for ch in muestra_f[0])
        digitos_1 = sum(ch.isdigit() for ch in muestra_f[1])
        if digitos_0 >= digitos_1:
            col_cedula, col_nombre = 0, 1
        else:
            col_nombre, col_cedula = 0, 1
        col_puntos = 2 if len(muestra_f) >= 3 else None
        fila_inicio_datos = primera_con_datos

    registros: List[Dict[str, Any]] = []
    for num_fila_cero in range(fila_inicio_datos, len(filas)):
        fila = filas[num_fila_cero]
        if not fila or not any(str(x).strip() for x in fila):
            continue
        ced = fila[col_cedula] if col_cedula is not None and col_cedula < len(fila) else ""
        nom = fila[col_nombre] if col_nombre is not None and col_nombre < len(fila) else ""
        pts = fila[col_puntos] if col_puntos is not None and col_puntos < len(fila) else "0"
        registros.append(
            {
                "fila": num_fila_cero + 1,
                "cedula": ced,
                "nombre": nom,
                "puntos_iniciales": pts,
            }
        )

    return registros


def generar_xlsx_simple(nombre_hoja: str, filas: List[List[Any]]) -> bytes:
    """Genera un archivo Excel .xlsx 100% compatible con Microsoft Excel / Google Sheets."""
    hoja_limpia = re.sub(r"[\[\]\*\?\/\\:]", "", nombre_hoja or "Datos")[:31] or "Datos"

    rows_xml = []
    for r_idx, fila in enumerate(filas, start=1):
        cells_xml = []
        for c_idx, val in enumerate(fila):
            col_letra = _indice_a_col_letras(c_idx)
            ref = f"{col_letra}{r_idx}"
            if val is None:
                val_str = ""
            else:
                val_str = str(val)
            # Guardar números enteros (excepto cédulas, que conviene texto para no perder ceros a la izquierda)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                cells_xml.append(f'<c r="{ref}"><v>{val}</v></c>')
            else:
                esc = html_escape(val_str, quote=True)
                cells_xml.append(
                    f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{esc}</t></is></c>'
                )
        rows_xml.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(rows_xml)}</sheetData>'
        "</worksheet>"
    )

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        "</Types>"
    )

    rels_root = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        "</Relationships>"
    )

    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<sheets><sheet name="{html_escape(hoja_limpia, quote=True)}" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )

    workbook_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels_root)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
    return buf.getvalue()


def generar_plantilla_participantes_xlsx() -> bytes:
    filas = [
        ["Cedula", "Nombre", "PuntosIniciales"],
        ["1020304050", "Ana Maria Perez", 0],
        ["79888999", "Carlos Alberto Gomez", 0],
    ]
    return generar_xlsx_simple("Participantes", filas)
