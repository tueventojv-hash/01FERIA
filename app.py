import base64
import io
import json
import mimetypes
import os
import re
import socket
import sys
import threading
import time
import webbrowser
from http import HTTPStatus, cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

from backend.database import DEFAULT_DB_PATH, FeriaDB
from backend.excel_utils import (
    extraer_participantes_archivo,
    generar_plantilla_participantes_xlsx,
    generar_xlsx_simple,
)
from backend.qr_svg import generar_svg_qr

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
COOKIE_NAME = "feria_session"
MAX_BODY_BYTES = 6 * 1024 * 1024  # 6 MB máximo por petición

# Validación estricta de imágenes (logos y fotos de regalos): solo PNG, JPEG o WEBP en Base64
DATA_IMAGE_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$")
MAX_IMAGE_DATA_LEN = 900_000  # ~650 KB máximo por imagen optimizada


def validar_imagen_data(data_url: Optional[str]) -> Optional[str]:
    if data_url is None:
        return None
    limpio = data_url.strip()
    if limpio == "":
        return ""
    if len(limpio) > MAX_IMAGE_DATA_LEN:
        raise ValueError("La imagen es demasiado pesada. Intenta con una imagen más liviana.")
    if not DATA_IMAGE_RE.match(limpio):
        raise ValueError("Formato de imagen no permitido. Usa PNG, JPG o WEBP.")
    return re.sub(r"\s+", "", limpio)


def obtener_ip_red_local() -> str:
    """Detecta la IP Wi-Fi / LAN del equipo para que celulares en la misma red escaneen los QR."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    return "localhost"


class LoginRateLimiter:
    """Protección contra ataques de fuerza bruta en el inicio de sesión."""

    def __init__(self, max_intentos: int = 10, ventana_seg: int = 60):
        self.max_intentos = max_intentos
        self.ventana_seg = ventana_seg
        self._lock = threading.Lock()
        self._intentos: Dict[str, List[float]] = {}

    def permitir(self, ip: str) -> bool:
        ahora = time.time()
        with self._lock:
            historial = [t for t in self._intentos.get(ip, []) if ahora - t < self.ventana_seg]
            if len(historial) >= self.max_intentos:
                self._intentos[ip] = historial
                return False
            historial.append(ahora)
            self._intentos[ip] = historial
            return True

    def limpiar(self, ip: str) -> None:
        with self._lock:
            self._intentos.pop(ip, None)


def crear_handler_class(db: FeriaDB):
    limiter = LoginRateLimiter()

    class FeriaRequestHandler(BaseHTTPRequestHandler):
        server_version = "AppFeria/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Registro limpio en consola (seguro incluso en modo sin ventana pythonw.exe)
            try:
                if sys.stdout:
                    sys.stdout.write(f"[{self.log_date_time_string()}] {fmt % args}\n")
                    sys.stdout.flush()
            except Exception:
                pass

        def _aplicar_headers_seguridad(self) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'",
            )

        def _enviar_json(
            self,
            payload: Any,
            status: int = 200,
            extra_headers: Optional[List[Tuple[str, str]]] = None,
        ) -> None:
            cuerpo = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._aplicar_headers_seguridad()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(cuerpo)))
            if extra_headers:
                for k, v in extra_headers:
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(cuerpo)

        def _enviar_bytes(
            self,
            contenido: bytes,
            content_type: str,
            status: int = 200,
            extra_headers: Optional[List[Tuple[str, str]]] = None,
        ) -> None:
            self.send_response(status)
            self._aplicar_headers_seguridad()
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(contenido)))
            if extra_headers:
                for k, v in extra_headers:
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(contenido)

        def _leer_json_body(self) -> Dict[str, Any]:
            length_str = self.headers.get("Content-Length", "0")
            try:
                length = int(length_str)
            except ValueError:
                raise ValueError("Longitud de petición inválida.")
            if length < 0 or length > MAX_BODY_BYTES:
                raise ValueError("El tamaño de los datos supera el límite permitido (6 MB).")
            if length == 0:
                return {}
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception:
                raise ValueError("Formato JSON inválido.")
            if not isinstance(data, dict):
                raise ValueError("Se esperaba un objeto JSON.")
            return data

        def _obtener_cookie_sesion(self) -> str:
            raw_cookie = self.headers.get("Cookie", "")
            if not raw_cookie:
                return ""
            c = cookies.SimpleCookie()
            try:
                c.load(raw_cookie)
                if COOKIE_NAME in c:
                    return c[COOKIE_NAME].value
            except Exception:
                return ""
            return ""

        def _obtener_sesion_actual(self) -> Optional[Dict[str, Any]]:
            token = self._obtener_cookie_sesion()
            return db.obtener_sesion(token) if token else None

        def _es_https(self) -> bool:
            proto = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
            return proto == "https"

        def _obtener_ip_cliente(self) -> str:
            xff = (self.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
            if xff and self.headers.get("X-Forwarded-Proto"):
                return xff
            return self.client_address[0] if self.client_address else "local"

        def _detectar_url_publica(self) -> str:
            host_hdr = (self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "").split(",")[0].strip()
            hostname_only = host_hdr.split(":")[0].lower()
            if host_hdr and hostname_only not in ("localhost", "127.0.0.1", "0.0.0.0", ""):
                scheme = "https" if self._es_https() else "http"
                return f"{scheme}://{host_hdr}"
            port = self.server.server_address[1]
            ip_lan = obtener_ip_red_local()
            return f"http://{ip_lan}:{port}"

        def _resolver_feria_contexto(
            self,
            qs: Optional[Dict[str, List[str]]] = None,
            body: Optional[Dict[str, Any]] = None,
            sesion: Optional[Dict[str, Any]] = None,
        ) -> Dict[str, Any]:
            """
            Permite trabajar 2 o más ferias al mismo tiempo sin mezclarse:
            1. Si el Logístico tiene una feria específica asignada, lo mantiene en esa feria.
            2. Si viene ?feria= / ?feria_id= en la URL, X-Feria-Id en cabeceras o feria_id en body, usa esa feria.
            3. De lo contrario, usa la feria activa más reciente.
            """
            if sesion and sesion.get("usuario", {}).get("rol") == "LOGISTICO":
                asig = sesion["usuario"].get("feria_asignada_id")
                if asig:
                    return db.obtener_feria_activa(int(asig))

            candidato = None
            if qs:
                raw_q = (qs.get("feria", [""])[0] or qs.get("feria_id", [""])[0] or "").strip()
                if raw_q.isdigit():
                    candidato = int(raw_q)
            if not candidato:
                hdr_f = (self.headers.get("X-Feria-Id") or "").strip()
                if hdr_f.isdigit():
                    candidato = int(hdr_f)
            if not candidato and body and str(body.get("feria_id", "")).isdigit():
                candidato = int(body["feria_id"])

            return db.obtener_feria_activa(candidato)

        def _requerir_auth(
            self,
            roles: Tuple[str, ...] = ("ADMIN", "LOGISTICO"),
            verificar_csrf: bool = False,
        ) -> Optional[Dict[str, Any]]:
            sesion = self._obtener_sesion_actual()
            if not sesion:
                self._enviar_json({"ok": False, "error": "Debes iniciar sesión para continuar."}, status=401)
                return None
            if sesion["usuario"]["rol"] not in roles:
                self._enviar_json({"ok": False, "error": "No tienes permisos para realizar esta acción."}, status=403)
                return None
            if verificar_csrf:
                csrf_header = (self.headers.get("X-CSRF-Token") or "").strip()
                if not csrf_header or csrf_header != sesion["csrf_token"]:
                    self._enviar_json(
                        {"ok": False, "error": "Token de seguridad (CSRF) inválido. Recarga la página."},
                        status=403,
                    )
                    return None
            return sesion

        def _servir_archivo_estatico(self, rel_path: str) -> None:
            if not rel_path or rel_path == "/":
                rel_path = "index.html"
            rel_path = rel_path.lstrip("/")
            full_path = os.path.abspath(os.path.join(STATIC_DIR, rel_path))
            if not full_path.startswith(os.path.abspath(STATIC_DIR) + os.sep) and full_path != os.path.abspath(
                os.path.join(STATIC_DIR, "index.html")
            ):
                self._enviar_json({"ok": False, "error": "Ruta no permitida."}, status=403)
                return

            if not os.path.isfile(full_path):
                # SPA fallback a index.html
                full_path = os.path.join(STATIC_DIR, "index.html")
                if not os.path.isfile(full_path):
                    self._enviar_json({"ok": False, "error": "Interfaz no encontrada."}, status=404)
                    return

            ctype, _ = mimetypes.guess_type(full_path)
            if not ctype:
                ctype = "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"

            with open(full_path, "rb") as f:
                data = f.read()
            self._enviar_bytes(data, ctype, extra_headers=[("Cache-Control", "no-cache")])

        # ---------------------------------------------------------------------
        # RUTAS GET
        # ---------------------------------------------------------------------
        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            try:
                if not path.startswith("/api/"):
                    self._servir_archivo_estatico(path)
                    return

                if path == "/api/health":
                    self._enviar_json(
                        {"ok": True, "app": "AppFeria"},
                        extra_headers=[("Access-Control-Allow-Origin", "*")],
                    )
                    return

                if path == "/api/bootstrap":
                    sesion = self._obtener_sesion_actual()
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    ferias_activas = db.listar_ferias_activas_publicas()
                    url_sugerida = self._detectar_url_publica()
                    self._enviar_json(
                        {
                            "ok": True,
                            "feria": {
                                "id": feria.get("id"),
                                "nombre": feria.get("nombre", "Feria"),
                                "lema": feria.get("lema", ""),
                                "logo_data": feria.get("logo_data", ""),
                                "url_base_qr": feria.get("url_base_qr", ""),
                                "activa": feria.get("activa", 1),
                                "pantalla_mensaje": feria.get("pantalla_mensaje", ""),
                                "pantalla_juego_id": feria.get("pantalla_juego_id"),
                                "pantalla_modo_ranking": feria.get("pantalla_modo_ranking", "SALDO"),
                            },
                            "ferias_activas": ferias_activas,
                            "url_red_local": url_sugerida,
                            "autenticado": bool(sesion),
                            "usuario": sesion["usuario"] if sesion else None,
                            "csrf_token": sesion["csrf_token"] if sesion else None,
                        }
                    )
                    return

                if path == "/api/qr.svg":
                    texto = (qs.get("text", [""])[0] or "").strip()
                    if not texto:
                        self._enviar_json({"ok": False, "error": "Falta parámetro text."}, status=400)
                        return
                    svg = generar_svg_qr(texto)
                    self._enviar_bytes(
                        svg.encode("utf-8"),
                        "image/svg+xml; charset=utf-8",
                        extra_headers=[("Cache-Control", "private, max-age=300")],
                    )
                    return

                if path == "/api/publico/consulta":
                    feria = self._resolver_feria_contexto(qs=qs)
                    ced = (qs.get("cedula", [""])[0] or "").strip()
                    premios_publicos = [
                        {
                            "id": p["id"],
                            "nombre": p["nombre"],
                            "descripcion": p["descripcion"],
                            "imagen_data": p["imagen_data"],
                            "costo_puntos": p["costo_puntos"],
                            "disponible": p["stock_actual"] > 0,
                            "stock_actual": p["stock_actual"],
                        }
                        for p in db.listar_premios(feria["id"], solo_activos=True)
                    ]
                    participante = db.consultar_puntos_publico(feria["id"], ced) if ced else None
                    self._enviar_json(
                        {
                            "ok": True,
                            "feria": {"id": feria["id"], "nombre": feria["nombre"]},
                            "ferias_activas": db.listar_ferias_activas_publicas(),
                            "buscado": bool(ced),
                            "participante": participante,
                            "premios": premios_publicos,
                        }
                    )
                    return

                if path == "/api/publico/pantalla":
                    feria = self._resolver_feria_contexto(qs=qs)
                    datos_pantalla = db.obtener_datos_pantalla_gigante(feria["id"])
                    self._enviar_json({"ok": True, "pantalla": datos_pantalla})
                    return

                # A partir de aquí requieren sesión activa
                if path == "/api/ferias":
                    sesion = self._requerir_auth(roles=("ADMIN",))
                    if not sesion:
                        return
                    self._enviar_json({"ok": True, "ferias": db.listar_ferias()})
                    return

                if path == "/api/usuarios":
                    sesion = self._requerir_auth(roles=("ADMIN",))
                    if not sesion:
                        return
                    self._enviar_json({"ok": True, "usuarios": db.listar_usuarios()})
                    return

                if path == "/api/resumen":
                    sesion = self._requerir_auth(roles=("ADMIN",))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    self._enviar_json({"ok": True, "resumen": db.obtener_resumen_feria(feria["id"])})
                    return

                if path == "/api/juegos":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    solo_activos = sesion["usuario"]["rol"] != "ADMIN"
                    self._enviar_json({"ok": True, "juegos": db.listar_juegos(feria["id"], solo_activos=solo_activos)})
                    return

                if path == "/api/stand/juego":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"))
                    if not sesion:
                        return
                    qr_token = (qs.get("qr_token", [""])[0] or "").strip()
                    juego = db.obtener_juego_por_qr(qr_token)
                    if not juego:
                        self._enviar_json({"ok": False, "error": "Código QR de juego no encontrado."}, status=404)
                        return
                    asig_feria = sesion["usuario"].get("feria_asignada_id")
                    if sesion["usuario"]["rol"] == "LOGISTICO" and asig_feria and int(juego["feria_id"]) != int(asig_feria):
                        self._enviar_json(
                            {"ok": False, "error": "Tu cuenta de logístico está asignada exclusivamente a otra feria."},
                            status=403,
                        )
                        return
                    if not juego.get("feria_activa"):
                        self._enviar_json(
                            {"ok": False, "error": "Este código QR pertenece a una sesión de feria pausada o cerrada."},
                            status=400,
                        )
                        return
                    if not juego.get("activo"):
                        self._enviar_json(
                            {"ok": False, "error": f"El juego '{juego['nombre']}' se encuentra pausado."},
                            status=400,
                        )
                        return
                    recientes = db.ultimos_movimientos_juego(juego["id"], limit=8)
                    self._enviar_json({"ok": True, "juego": juego, "recientes": recientes})
                    return

                if path == "/api/participantes":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    q = (qs.get("q", [""])[0] or "").strip()
                    limit = min(100, max(5, int(qs.get("limit", ["40"])[0] or "40")))
                    self._enviar_json({"ok": True, "participantes": db.buscar_participantes(feria["id"], q, limit)})
                    return

                if path == "/api/participantes/detalle":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    pid = int(qs.get("id", ["0"])[0] or "0")
                    det = db.obtener_participante_detalle(feria["id"], pid)
                    if not det:
                        self._enviar_json({"ok": False, "error": "Participante no encontrado."}, status=404)
                        return
                    self._enviar_json({"ok": True, "participante": det})
                    return

                if path == "/api/participantes/plantilla.xlsx":
                    sesion = self._requerir_auth(roles=("ADMIN",))
                    if not sesion:
                        return
                    xlsx_bytes = generar_plantilla_participantes_xlsx()
                    self._enviar_bytes(
                        xlsx_bytes,
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        extra_headers=[
                            ("Content-Disposition", 'attachment; filename="plantilla_participantes_feria.xlsx"')
                        ],
                    )
                    return

                if path == "/api/participantes/exportar.xlsx":
                    sesion = self._requerir_auth(roles=("ADMIN",))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    lista = db.buscar_participantes(feria["id"], "", limit=10000)
                    filas = [["Cedula", "Nombre", "SaldoPuntos", "Origen", "FechaRegistro"]]
                    for p in lista:
                        filas.append([p["cedula"], p["nombre"], int(p["saldo_puntos"]), p["origen"], p["created_at"]])
                    xlsx_bytes = generar_xlsx_simple("ParticipantesFeria", filas)
                    self._enviar_bytes(
                        xlsx_bytes,
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        extra_headers=[
                            ("Content-Disposition", 'attachment; filename="reporte_participantes_puntos.xlsx"')
                        ],
                    )
                    return

                if path == "/api/premios":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"))
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(qs=qs, sesion=sesion)
                    solo_activos = sesion["usuario"]["rol"] != "ADMIN"
                    self._enviar_json({"ok": True, "premios": db.listar_premios(feria["id"], solo_activos=solo_activos)})
                    return

                self._enviar_json({"ok": False, "error": "Ruta API no encontrada."}, status=404)
            except Exception as exc:
                self._enviar_json({"ok": False, "error": str(exc)}, status=400)

        # ---------------------------------------------------------------------
        # RUTAS POST / PUT
        # ---------------------------------------------------------------------
        def do_POST(self) -> None:
            self._procesar_mutacion("POST")

        def do_PUT(self) -> None:
            self._procesar_mutacion("PUT")

        def _procesar_mutacion(self, metodo: str) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            try:
                body = self._leer_json_body()

                # 1. Login y Logout
                if path == "/api/auth/login" and metodo == "POST":
                    client_ip = self._obtener_ip_cliente()
                    if not limiter.permitir(client_ip):
                        self._enviar_json(
                            {"ok": False, "error": "Demasiados intentos fallidos. Espera 1 minuto e inténtalo de nuevo."},
                            status=429,
                        )
                        return
                    res = db.autenticar(body.get("username", ""), body.get("password", ""))
                    if not res:
                        self._enviar_json({"ok": False, "error": "Usuario o contraseña incorrectos."}, status=401)
                        return
                    limiter.limpiar(client_ip)
                    sec_flag = "; Secure" if self._es_https() else ""
                    cookie_val = f"{COOKIE_NAME}={res['token']}; HttpOnly; Path=/; Max-Age=64800; SameSite=Lax{sec_flag}"
                    self._enviar_json(
                        {"ok": True, "usuario": res["usuario"], "csrf_token": res["csrf_token"]},
                        extra_headers=[("Set-Cookie", cookie_val)],
                    )
                    return

                if path == "/api/auth/logout" and metodo == "POST":
                    sesion_actual = self._obtener_sesion_actual()
                    if sesion_actual:
                        csrf_header = (self.headers.get("X-CSRF-Token") or "").strip()
                        if csrf_header != sesion_actual["csrf_token"]:
                            self._enviar_json({"ok": False, "error": "Token CSRF inválido."}, status=403)
                            return
                        db.cerrar_sesion(sesion_actual["token"])
                    sec_flag = "; Secure" if self._es_https() else ""
                    clear_cookie = f"{COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax{sec_flag}"
                    self._enviar_json({"ok": True}, extra_headers=[("Set-Cookie", clear_cookie)])
                    return

                # 2. Sesiones de Feria (Nombre, Logo, Multi-Feria Simultánea y Eliminación)
                if path == "/api/ferias" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria_actual = self._resolver_feria_contexto(body=body, sesion=sesion)
                    logo = validar_imagen_data(body.get("logo_data", "")) or ""
                    nueva = db.crear_sesion_feria(
                        nombre=body.get("nombre", ""),
                        lema=body.get("lema", ""),
                        logo_data=logo,
                        url_base_qr=body.get("url_base_qr", ""),
                        copiar_juegos_y_premios=bool(body.get("copiar_juegos_y_premios", False)),
                        mantener_otras_activas=bool(body.get("mantener_otras_activas", True)),
                        feria_origen_id=feria_actual.get("id"),
                    )
                    self._enviar_json(
                        {"ok": True, "feria": nueva, "ferias_activas": db.listar_ferias_activas_publicas()}
                    )
                    return

                if path == "/api/ferias/activa" and metodo == "PUT":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria_actual = self._resolver_feria_contexto(body=body, sesion=sesion)
                    logo = validar_imagen_data(body.get("logo_data")) if "logo_data" in body else None
                    act = db.actualizar_feria_activa(
                        nombre=body.get("nombre", ""),
                        lema=body.get("lema", ""),
                        logo_data=logo,
                        url_base_qr=body.get("url_base_qr"),
                        feria_id=feria_actual.get("id"),
                    )
                    self._enviar_json(
                        {"ok": True, "feria": act, "ferias_activas": db.listar_ferias_activas_publicas()}
                    )
                    return

                if path == "/api/ferias/activar" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    act = db.activar_feria(
                        feria_id=int(body.get("feria_id", 0)),
                        activa=bool(body.get("activa", True)),
                        mantener_otras_activas=bool(body.get("mantener_otras_activas", True)),
                    )
                    self._enviar_json(
                        {"ok": True, "feria": act, "ferias_activas": db.listar_ferias_activas_publicas()}
                    )
                    return

                if path == "/api/ferias/eliminar" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    res = db.eliminar_feria(int(body.get("feria_id", 0)))
                    self._enviar_json(
                        {
                            "ok": True,
                            "resultado": res,
                            "ferias_activas": db.listar_ferias_activas_publicas(),
                        }
                    )
                    return

                # 3. Usuarios / Logísticos (Creación, Edición y Eliminación)
                if path == "/api/usuarios" and metodo in ("POST", "PUT"):
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    u = db.crear_o_actualizar_usuario(
                        username=body.get("username", ""),
                        nombre_mostrar=body.get("nombre_mostrar", ""),
                        rol=body.get("rol", "LOGISTICO"),
                        password=body.get("password"),
                        usuario_id=int(body["id"]) if body.get("id") else None,
                        activo=bool(body.get("activo", True)),
                        feria_asignada_id=int(body["feria_asignada_id"]) if body.get("feria_asignada_id") else None,
                    )
                    self._enviar_json({"ok": True, "usuario": u})
                    return

                if path == "/api/usuarios/eliminar" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    res = db.eliminar_usuario(
                        usuario_id=int(body.get("usuario_id", 0)),
                        admin_actual_id=sesion["usuario"]["id"],
                    )
                    self._enviar_json({"ok": True, "resultado": res})
                    return

                # 4. Juegos, QR y Control de Pantalla Gigante
                if path == "/api/pantalla/config" and metodo in ("POST", "PUT"):
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    act = db.configurar_pantalla_gigante(
                        feria_id=feria["id"],
                        pantalla_mensaje=body.get("pantalla_mensaje") if "pantalla_mensaje" in body else None,
                        pantalla_juego_id=int(body["pantalla_juego_id"]) if body.get("pantalla_juego_id") is not None else None,
                        pantalla_modo_ranking=body.get("pantalla_modo_ranking") if "pantalla_modo_ranking" in body else None,
                    )
                    self._enviar_json({"ok": True, "feria": act})
                    return

                if path == "/api/juegos" and metodo in ("POST", "PUT"):
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    j = db.guardar_juego(
                        feria_id=feria["id"],
                        nombre=body.get("nombre", ""),
                        puntos_base=int(body.get("puntos_base", 0)),
                        descripcion=body.get("descripcion", ""),
                        opciones_puntos=body.get("opciones_puntos", ""),
                        cooldown_segundos=int(body.get("cooldown_segundos", 45)),
                        activo=bool(body.get("activo", True)),
                        juego_id=int(body["id"]) if body.get("id") else None,
                        modo_puntaje=body.get("modo_puntaje", "TURNOS_Y_LIBRE"),
                        num_turnos=int(body.get("num_turnos", 3) or 3),
                        permite_puntaje_libre=bool(body.get("permite_puntaje_libre", True)),
                        puntaje_maximo=int(body.get("puntaje_maximo", 50000) or 50000),
                        tamano_grupo_sugerido=int(body.get("tamano_grupo_sugerido", 1) or 1),
                    )
                    self._enviar_json({"ok": True, "juego": j})
                    return

                if path == "/api/juegos/regenerar-qr" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    j = db.regenerar_qr_juego(feria["id"], int(body.get("juego_id", 0)))
                    self._enviar_json({"ok": True, "juego": j})
                    return

                if path == "/api/stand/asignar" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"), verificar_csrf=True)
                    if not sesion:
                        return
                    asig_feria = sesion["usuario"].get("feria_asignada_id")
                    if sesion["usuario"]["rol"] == "LOGISTICO" and asig_feria:
                        j_check = db.obtener_juego_por_qr(body.get("qr_token", ""))
                        if j_check and int(j_check["feria_id"]) != int(asig_feria):
                            self._enviar_json(
                                {"ok": False, "error": "Tu cuenta de logístico está asignada exclusivamente a otra feria."},
                                status=403,
                            )
                            return
                    try:
                        res = db.asignar_puntos_juego(
                            qr_token=body.get("qr_token", ""),
                            operador_id=sesion["usuario"]["id"],
                            participante_id=int(body["participante_id"]) if body.get("participante_id") else None,
                            participantes_ids=body.get("participantes_ids") if isinstance(body.get("participantes_ids"), list) else None,
                            modo_reparto_grupo=body.get("modo_reparto_grupo", "DIVIDIR"),
                            cedula_nueva=body.get("cedula"),
                            nombre_nuevo=body.get("nombre"),
                            puntos_otorgados=int(body["puntos"]) if body.get("puntos") is not None and str(body.get("puntos")) != "" else None,
                            detalle_turnos=body.get("detalle_turnos") if isinstance(body.get("detalle_turnos"), list) else None,
                            forzar_cooldown=bool(body.get("forzar_cooldown", False)),
                            idempotency_key=body.get("idempotency_key"),
                        )
                        self._enviar_json({"ok": True, "resultado": res})
                    except PermissionError as p_err:
                        self._enviar_json(
                            {"ok": False, "cooldown": True, "error": str(p_err).replace("COOLDOWN: ", "")},
                            status=409,
                        )
                    return

                # 5. Participantes y Excel
                if path == "/api/participantes" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    pts_ini = int(body.get("puntos_iniciales", 0) or 0) if sesion["usuario"]["rol"] == "ADMIN" else 0
                    p = db.registrar_participante(
                        feria_id=feria["id"],
                        cedula=body.get("cedula", ""),
                        nombre=body.get("nombre", ""),
                        operador_id=sesion["usuario"]["id"],
                        puntos_iniciales=pts_ini,
                        origen="SITIO",
                    )
                    self._enviar_json({"ok": True, "participante": p})
                    return

                if path == "/api/participantes" and metodo == "PUT":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    p = db.actualizar_participante(
                        feria_id=feria["id"],
                        participante_id=int(body.get("id", 0)),
                        cedula=body.get("cedula", ""),
                        nombre=body.get("nombre", ""),
                    )
                    self._enviar_json({"ok": True, "participante": p})
                    return

                if path == "/api/participantes/eliminar" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    res = db.eliminar_participante(
                        feria_id=feria["id"],
                        participante_id=int(body.get("participante_id", 0)),
                    )
                    self._enviar_json({"ok": True, "resultado": res})
                    return

                if path == "/api/participantes/importar-excel" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    filename = body.get("filename", "archivo.xlsx")
                    b64_content = body.get("content_base64", "")
                    if not b64_content:
                        raise ValueError("No se recibió el contenido del archivo Excel/CSV.")
                    archivo_bytes = base64.b64decode(b64_content)
                    registros = extraer_participantes_archivo(filename, archivo_bytes)
                    reporte = db.importar_lote_participantes(
                        feria_id=feria["id"],
                        registros=registros,
                        operador_id=sesion["usuario"]["id"],
                    )
                    self._enviar_json({"ok": True, "reporte": reporte})
                    return

                if path == "/api/participantes/ajustar-puntos" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    p = db.ajustar_puntos_admin(
                        feria_id=feria["id"],
                        participante_id=int(body.get("participante_id", 0)),
                        delta_puntos=int(body.get("delta_puntos", 0)),
                        motivo=body.get("motivo", ""),
                        admin_id=sesion["usuario"]["id"],
                    )
                    self._enviar_json({"ok": True, "participante": p})
                    return

                # 6. Premios e Inventario
                if path == "/api/premios" and metodo in ("POST", "PUT"):
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    img = validar_imagen_data(body.get("imagen_data")) if "imagen_data" in body else None
                    pr = db.guardar_premio(
                        feria_id=feria["id"],
                        nombre=body.get("nombre", ""),
                        costo_puntos=int(body.get("costo_puntos", 0)),
                        stock_actual=int(body.get("stock_actual", 0)),
                        descripcion=body.get("descripcion", ""),
                        imagen_data=img,
                        stock_minimo=int(body.get("stock_minimo", 5)),
                        activo=bool(body.get("activo", True)),
                        premio_id=int(body["id"]) if body.get("id") else None,
                    )
                    self._enviar_json({"ok": True, "premio": pr})
                    return

                if path == "/api/premios/reabastecer" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    pr = db.reabastecer_premio(
                        feria_id=feria["id"],
                        premio_id=int(body.get("premio_id", 0)),
                        cantidad_adicional=int(body.get("cantidad", 0)),
                    )
                    self._enviar_json({"ok": True, "premio": pr})
                    return

                # 7. Redención Individual o Grupal ("Vaca de Puntos") en Tienda de Regalos
                if path == "/api/redenciones" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN", "LOGISTICO"), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    res = db.redimir_premios(
                        feria_id=feria["id"],
                        participante_id=int(body["participante_id"]) if body.get("participante_id") else None,
                        items=body.get("items", []),
                        operador_id=sesion["usuario"]["id"],
                        idempotency_key=body.get("idempotency_key"),
                        aportes=body.get("aportes") if isinstance(body.get("aportes"), list) else None,
                    )
                    self._enviar_json({"ok": True, "redencion": res})
                    return

                if path == "/api/redenciones/anular" and metodo == "POST":
                    sesion = self._requerir_auth(roles=("ADMIN",), verificar_csrf=True)
                    if not sesion:
                        return
                    feria = self._resolver_feria_contexto(body=body, sesion=sesion)
                    res = db.anular_redencion(
                        feria_id=feria["id"],
                        redencion_id=int(body.get("redencion_id", 0)),
                        admin_id=sesion["usuario"]["id"],
                    )
                    self._enviar_json({"ok": True, "resultado": res})
                    return

                self._enviar_json({"ok": False, "error": "Ruta no encontrada."}, status=404)
            except (ValueError, TypeError, KeyError) as verr:
                self._enviar_json({"ok": False, "error": str(verr)}, status=400)
            except Exception as exc:
                try:
                    if sys.stderr:
                        sys.stderr.write(f"[ERROR INTERNO] {exc}\n")
                except Exception:
                    pass
                self._enviar_json({"ok": False, "error": "Ocurrió un error interno en el servidor."}, status=500)

    return FeriaRequestHandler


class _WsgiHeaders:
    """Adaptador insensible a mayúsculas/minúsculas para cabeceras HTTP en servidores WSGI (PythonAnywhere, Gunicorn)."""

    def __init__(self, environ: Dict[str, Any]) -> None:
        self._map: Dict[str, str] = {}
        for k, v in environ.items():
            if v is None:
                continue
            if k.startswith("HTTP_"):
                hdr_name = k[5:].replace("_", "-").lower()
                self._map[hdr_name] = str(v)
            elif k in ("CONTENT_TYPE", "CONTENT_LENGTH") and str(v) != "":
                hdr_name = k.replace("_", "-").lower()
                self._map[hdr_name] = str(v)

        scheme = str(environ.get("wsgi.url_scheme") or "").lower()
        if scheme == "https" and "x-forwarded-proto" not in self._map:
            self._map["x-forwarded-proto"] = "https"
        if "host" not in self._map and environ.get("SERVER_NAME"):
            srv = str(environ["SERVER_NAME"])
            prt = str(environ.get("SERVER_PORT") or "")
            if prt and prt not in ("80", "443"):
                self._map["host"] = f"{srv}:{prt}"
            else:
                self._map["host"] = srv

    def get(self, key: str, default: Any = None) -> Any:
        return self._map.get(key.lower(), default)


def crear_wsgi_app(db: Optional[FeriaDB] = None, db_path: str = DEFAULT_DB_PATH):
    """Crea una aplicación estándar WSGI (compatible con el plan gratuito de PythonAnywhere)."""
    instancia_db = db or FeriaDB(db_path=db_path)
    handler_cls = crear_handler_class(instancia_db)

    def application(environ: Dict[str, Any], start_response):
        raw_path = environ.get("PATH_INFO", "/") or "/"
        try:
            path_info = raw_path.encode("latin-1").decode("utf-8")
        except Exception:
            path_info = raw_path
        qs = environ.get("QUERY_STRING", "")
        full_path = f"{path_info}?{qs}" if qs else path_info
        method = (environ.get("REQUEST_METHOD") or "GET").upper()

        h = handler_cls.__new__(handler_cls)
        h.headers = _WsgiHeaders(environ)
        h.rfile = environ.get("wsgi.input") or io.BytesIO(b"")
        h.wfile = io.BytesIO()
        h.path = full_path
        h.command = method
        h.request_version = environ.get("SERVER_PROTOCOL") or "HTTP/1.1"
        h.client_address = (str(environ.get("REMOTE_ADDR") or "127.0.0.1"), 0)
        try:
            srv_port = int(environ.get("SERVER_PORT") or 80)
        except ValueError:
            srv_port = 80
        h.server = SimpleNamespace(server_address=("0.0.0.0", srv_port))

        resp_state: Dict[str, Any] = {"status": 200, "headers": []}

        def _send_response(code: int, message: Optional[str] = None) -> None:
            resp_state["status"] = int(code)

        def _send_header(k: str, v: str) -> None:
            resp_state["headers"].append((str(k), str(v)))

        def _end_headers() -> None:
            pass

        h.send_response = _send_response
        h.send_header = _send_header
        h.end_headers = _end_headers

        dispatch = getattr(h, f"do_{method}", None)
        if dispatch is not None:
            dispatch()
        else:
            h._enviar_json({"ok": False, "error": f"Método {method} no soportado."}, status=405)

        code = resp_state["status"]
        try:
            phrase = HTTPStatus(code).phrase
        except ValueError:
            phrase = "OK"
        start_response(f"{code} {phrase}", resp_state["headers"])
        return [h.wfile.getvalue()]

    return application


def iniciar_servidor(host: str = "0.0.0.0", port: int = 8000, abrir_navegador: bool = False, db_path: str = DEFAULT_DB_PATH) -> None:
    db = FeriaDB(db_path=db_path)
    handler_cls = crear_handler_class(db)
    try:
        server = ThreadingHTTPServer((host, port), handler_cls)
    except OSError:
        print(f"El servidor de App Feria ya estaba encendido en http://localhost:{port}")
        if abrir_navegador:
            webbrowser.open(f"http://localhost:{port}")
        return
    ip_lan = obtener_ip_red_local()

    print("=" * 66)
    print("  APP FERIA - SISTEMA DE JUEGOS QR, PUNTOS Y TIENDA DE REGALOS")
    print("=" * 66)
    print(f"  En este computador : http://localhost:{port}")
    print(f"  Desde celulares    : http://{ip_lan}:{port}  (conectados al mismo Wi-Fi)")
    print("-" * 66)
    print("  Accesos iniciales:")
    print("    - Administrador : usuario 'admin'      | clave 'admin123'")
    print("    - Logístico     : usuario 'logistico'  | clave 'feria123'")
    print("  (Puedes cambiar las claves y crear más logísticos dentro de la app)")
    print("=" * 66)
    print("  Deja esta ventana abierta mientras usas la feria. Presiona Ctrl+C para cerrar.\n")

    if abrir_navegador:
        threading.Timer(0.8, lambda: webbrowser.open(f"http://localhost:{port}")).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nCerrando servidor de App Feria...")
    finally:
        server.server_close()


if __name__ == "__main__":
    puerto = int(os.environ.get("PORT", "8000"))
    abrir = "--open" in sys.argv
    iniciar_servidor(port=puerto, abrir_navegador=abrir)
