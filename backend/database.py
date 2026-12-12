import os
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from backend.auth import generate_token, hash_password, normalizar_cedula, verify_password

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.environ.get("FERIA_DATA_DIR") or os.path.join(BASE_DIR, "data")
DEFAULT_DB_PATH = os.environ.get("FERIA_DB_PATH") or os.path.join(DATA_DIR, "feria.db")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _validar_url_base_qr(url: Optional[str]) -> str:
    limpia = (url or "").strip().rstrip("/")
    if not limpia:
        return ""
    if len(limpia) > 140:
        raise ValueError("La dirección base para QR es demasiado larga (máximo 140 caracteres).")
    if not (limpia.startswith("http://") or limpia.startswith("https://")):
        raise ValueError("La dirección base para QR debe comenzar con http:// o https://")
    return limpia


class FeriaDB:
    def __init__(self, db_path: str = DEFAULT_DB_PATH):
        self.db_path = db_path
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=10000;")
        return conn

    @contextmanager
    def read_conn(self):
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def atomic(self):
        """Transacción atómica serializada (BEGIN IMMEDIATE) para evitar condiciones de carrera."""
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            yield conn
            if conn.in_transaction:
                conn.execute("COMMIT;")
        except Exception:
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK;")
            except Exception:
                pass
            raise
        finally:
            conn.close()

    def _asegurar_columna(self, conn: sqlite3.Connection, tabla: str, columna: str, definicion: str) -> None:
        cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({tabla})").fetchall()]
        if columna not in cols:
            conn.execute(f"ALTER TABLE {tabla} ADD COLUMN {columna} {definicion}")

    def _init_schema(self) -> None:
        with self.read_conn() as conn_ddl:
            conn_ddl.executescript(
                """
                CREATE TABLE IF NOT EXISTS sesiones_feria (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    nombre TEXT NOT NULL,
                    lema TEXT NOT NULL DEFAULT '',
                    logo_data TEXT NOT NULL DEFAULT '',
                    url_base_qr TEXT NOT NULL DEFAULT '',
                    activa INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS usuarios (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL UNIQUE,
                    nombre_mostrar TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    rol TEXT NOT NULL CHECK (rol IN ('ADMIN', 'LOGISTICO')),
                    activo INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS auth_sesiones (
                    token TEXT PRIMARY KEY,
                    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
                    csrf_token TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS participantes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feria_id INTEGER NOT NULL REFERENCES sesiones_feria(id) ON DELETE CASCADE,
                    cedula TEXT NOT NULL,
                    nombre TEXT NOT NULL,
                    saldo_puntos INTEGER NOT NULL DEFAULT 0 CHECK (saldo_puntos >= 0),
                    origen TEXT NOT NULL DEFAULT 'SITIO' CHECK (origen IN ('SITIO', 'EXCEL')),
                    activo INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    UNIQUE(feria_id, cedula)
                );

                CREATE INDEX IF NOT EXISTS idx_participantes_feria_cedula
                    ON participantes(feria_id, cedula);
                CREATE INDEX IF NOT EXISTS idx_participantes_feria_nombre
                    ON participantes(feria_id, nombre COLLATE NOCASE);

                CREATE TABLE IF NOT EXISTS juegos (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feria_id INTEGER NOT NULL REFERENCES sesiones_feria(id) ON DELETE CASCADE,
                    nombre TEXT NOT NULL,
                    descripcion TEXT NOT NULL DEFAULT '',
                    puntos_base INTEGER NOT NULL CHECK (puntos_base > 0),
                    opciones_puntos TEXT NOT NULL DEFAULT '',
                    qr_token TEXT NOT NULL UNIQUE,
                    cooldown_segundos INTEGER NOT NULL DEFAULT 45 CHECK (cooldown_segundos >= 0),
                    activo INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS premios (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feria_id INTEGER NOT NULL REFERENCES sesiones_feria(id) ON DELETE CASCADE,
                    nombre TEXT NOT NULL,
                    descripcion TEXT NOT NULL DEFAULT '',
                    imagen_data TEXT NOT NULL DEFAULT '',
                    costo_puntos INTEGER NOT NULL CHECK (costo_puntos > 0),
                    stock_inicial INTEGER NOT NULL CHECK (stock_inicial >= 0),
                    stock_actual INTEGER NOT NULL CHECK (stock_actual >= 0),
                    stock_minimo INTEGER NOT NULL DEFAULT 5 CHECK (stock_minimo >= 0),
                    activo INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS redenciones (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feria_id INTEGER NOT NULL REFERENCES sesiones_feria(id) ON DELETE CASCADE,
                    participante_id INTEGER NOT NULL REFERENCES participantes(id),
                    operador_id INTEGER NOT NULL REFERENCES usuarios(id),
                    total_puntos INTEGER NOT NULL CHECK (total_puntos > 0),
                    estado TEXT NOT NULL DEFAULT 'COMPLETADA' CHECK (estado IN ('COMPLETADA', 'ANULADA')),
                    anulada_por_id INTEGER REFERENCES usuarios(id),
                    anulada_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS redencion_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    redencion_id INTEGER NOT NULL REFERENCES redenciones(id) ON DELETE CASCADE,
                    premio_id INTEGER NOT NULL REFERENCES premios(id),
                    nombre_premio TEXT NOT NULL,
                    cantidad INTEGER NOT NULL CHECK (cantidad > 0),
                    costo_unitario INTEGER NOT NULL CHECK (costo_unitario > 0),
                    subtotal_puntos INTEGER NOT NULL CHECK (subtotal_puntos > 0)
                );

                CREATE TABLE IF NOT EXISTS redencion_aportes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    redencion_id INTEGER NOT NULL REFERENCES redenciones(id) ON DELETE CASCADE,
                    participante_id INTEGER NOT NULL REFERENCES participantes(id),
                    puntos_aportados INTEGER NOT NULL CHECK (puntos_aportados > 0)
                );

                CREATE TABLE IF NOT EXISTS movimientos_puntos (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feria_id INTEGER NOT NULL REFERENCES sesiones_feria(id) ON DELETE CASCADE,
                    participante_id INTEGER NOT NULL REFERENCES participantes(id),
                    tipo TEXT NOT NULL CHECK (
                        tipo IN ('BONO_REGISTRO', 'GANADO_JUEGO', 'REDENCION_PREMIO', 'AJUSTE_ADMIN', 'REVERSO_ADMIN')
                    ),
                    delta_puntos INTEGER NOT NULL,
                    saldo_anterior INTEGER NOT NULL,
                    saldo_nuevo INTEGER NOT NULL CHECK (saldo_nuevo >= 0),
                    juego_id INTEGER REFERENCES juegos(id),
                    redencion_id INTEGER REFERENCES redenciones(id),
                    operador_id INTEGER NOT NULL REFERENCES usuarios(id),
                    nota TEXT NOT NULL DEFAULT '',
                    idempotency_key TEXT,
                    created_at TEXT NOT NULL,
                    UNIQUE(feria_id, idempotency_key)
                );

                CREATE INDEX IF NOT EXISTS idx_movimientos_participante
                    ON movimientos_puntos(participante_id, id DESC);
                CREATE INDEX IF NOT EXISTS idx_movimientos_feria
                    ON movimientos_puntos(feria_id, id DESC);
                """
            )

        with self.atomic() as conn:
            # Migraciones suaves para bases de datos existentes
            self._asegurar_columna(conn, "sesiones_feria", "pantalla_mensaje", "TEXT NOT NULL DEFAULT ''")
            self._asegurar_columna(conn, "sesiones_feria", "pantalla_juego_id", "INTEGER")
            self._asegurar_columna(conn, "sesiones_feria", "pantalla_modo_ranking", "TEXT NOT NULL DEFAULT 'SALDO'")

            self._asegurar_columna(conn, "juegos", "modo_puntaje", "TEXT NOT NULL DEFAULT 'TURNOS_Y_LIBRE'")
            self._asegurar_columna(conn, "juegos", "num_turnos", "INTEGER NOT NULL DEFAULT 3")
            self._asegurar_columna(conn, "juegos", "permite_puntaje_libre", "INTEGER NOT NULL DEFAULT 1")
            self._asegurar_columna(conn, "juegos", "puntaje_maximo", "INTEGER NOT NULL DEFAULT 50000")
            self._asegurar_columna(conn, "juegos", "tamano_grupo_sugerido", "INTEGER NOT NULL DEFAULT 1")
            self._asegurar_columna(conn, "usuarios", "feria_asignada_id", "INTEGER")

            now = utc_now_iso()
            # Crear usuarios iniciales si no existen (permite clave personalizada en la nube vía variables de entorno)
            count_users = conn.execute("SELECT COUNT(*) FROM usuarios").fetchone()[0]
            if count_users == 0:
                admin_init_pass = (os.environ.get("ADMIN_INITIAL_PASSWORD") or "admin123").strip() or "admin123"
                log_init_pass = (os.environ.get("LOGISTICO_INITIAL_PASSWORD") or "feria123").strip() or "feria123"
                conn.execute(
                    """
                    INSERT INTO usuarios (username, nombre_mostrar, password_hash, rol, activo, created_at)
                    VALUES (?, ?, ?, 'ADMIN', 1, ?)
                    """,
                    ("admin", "Administrador Principal", hash_password(admin_init_pass), now),
                )
                conn.execute(
                    """
                    INSERT INTO usuarios (username, nombre_mostrar, password_hash, rol, activo, created_at)
                    VALUES (?, ?, ?, 'LOGISTICO', 1, ?)
                    """,
                    ("logistico", "Logístico General", hash_password(log_init_pass), now),
                )

            # Crear una sesión de feria inicial si no hay ninguna
            count_ferias = conn.execute("SELECT COUNT(*) FROM sesiones_feria").fetchone()[0]
            if count_ferias == 0:
                conn.execute(
                    """
                    INSERT INTO sesiones_feria (nombre, lema, logo_data, url_base_qr, activa, created_at)
                    VALUES (?, ?, '', '', 1, ?)
                    """,
                    ("Mi Gran Feria", "¡Participa en los juegos, acumula puntos y reclama premios!", now),
                )

    # -------------------------------------------------------------------------
    # SESIÓN DE LA FERIA (NOMBRE, LOGO, MULTI-FERIA SIMULTÁNEA Y ELIMINACIÓN)
    # -------------------------------------------------------------------------
    def obtener_feria_activa(self, feria_id: Optional[int] = None) -> Dict[str, Any]:
        with self.read_conn() as conn:
            row = None
            if feria_id and int(feria_id) > 0:
                row = conn.execute(
                    "SELECT * FROM sesiones_feria WHERE id = ?", (int(feria_id),)
                ).fetchone()
            if not row:
                row = conn.execute(
                    "SELECT * FROM sesiones_feria WHERE activa = 1 ORDER BY id DESC LIMIT 1"
                ).fetchone()
            if not row:
                row = conn.execute("SELECT * FROM sesiones_feria ORDER BY id DESC LIMIT 1").fetchone()
            return dict(row) if row else {}

    def listar_ferias_activas_publicas(self) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            rows = conn.execute(
                """
                SELECT id, nombre, lema, logo_data, url_base_qr, activa,
                       pantalla_mensaje, pantalla_juego_id, pantalla_modo_ranking
                FROM sesiones_feria
                WHERE activa = 1
                ORDER BY id DESC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def listar_ferias(self) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            rows = conn.execute(
                """
                SELECT f.id, f.nombre, f.lema, f.logo_data, f.url_base_qr, f.activa, f.created_at,
                       f.pantalla_mensaje, f.pantalla_juego_id, f.pantalla_modo_ranking,
                       (SELECT COUNT(*) FROM participantes p WHERE p.feria_id = f.id) AS total_participantes,
                       (SELECT COUNT(*) FROM juegos j WHERE j.feria_id = f.id) AS total_juegos,
                       (SELECT COUNT(*) FROM premios pr WHERE pr.feria_id = f.id) AS total_premios
                FROM sesiones_feria f
                ORDER BY f.activa DESC, f.id DESC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def crear_sesion_feria(
        self,
        nombre: str,
        lema: str = "",
        logo_data: str = "",
        url_base_qr: str = "",
        copiar_juegos_y_premios: bool = False,
        mantener_otras_activas: bool = True,
        feria_origen_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        nombre = (nombre or "").strip()
        if not nombre:
            raise ValueError("El nombre de la feria es obligatorio.")
        url_limpia = _validar_url_base_qr(url_base_qr)
        now = utc_now_iso()
        with self.atomic() as conn:
            if feria_origen_id:
                feria_anterior = conn.execute(
                    "SELECT id FROM sesiones_feria WHERE id = ?", (int(feria_origen_id),)
                ).fetchone()
            else:
                feria_anterior = conn.execute(
                    "SELECT id FROM sesiones_feria WHERE activa = 1 ORDER BY id DESC LIMIT 1"
                ).fetchone()

            if not mantener_otras_activas:
                conn.execute("UPDATE sesiones_feria SET activa = 0")

            cur = conn.execute(
                """
                INSERT INTO sesiones_feria (nombre, lema, logo_data, url_base_qr, activa, created_at)
                VALUES (?, ?, ?, ?, 1, ?)
                """,
                (nombre, (lema or "").strip(), logo_data or "", url_limpia, now),
            )
            nueva_id = cur.lastrowid

            if copiar_juegos_y_premios and feria_anterior:
                ant_id = feria_anterior["id"]
                juegos_ant = conn.execute(
                    """
                    SELECT nombre, descripcion, puntos_base, opciones_puntos, cooldown_segundos,
                           modo_puntaje, num_turnos, permite_puntaje_libre, puntaje_maximo
                    FROM juegos WHERE feria_id = ?
                    """,
                    (ant_id,),
                ).fetchall()
                for j in juegos_ant:
                    conn.execute(
                        """
                        INSERT INTO juegos
                        (feria_id, nombre, descripcion, puntos_base, opciones_puntos, qr_token, cooldown_segundos, activo,
                         modo_puntaje, num_turnos, permite_puntaje_libre, puntaje_maximo, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
                        """,
                        (
                            nueva_id,
                            j["nombre"],
                            j["descripcion"],
                            j["puntos_base"],
                            j["opciones_puntos"],
                            generate_token(16),
                            j["cooldown_segundos"],
                            j["modo_puntaje"] or "TURNOS_Y_LIBRE",
                            j["num_turnos"] or 3,
                            j["permite_puntaje_libre"] if j["permite_puntaje_libre"] is not None else 1,
                            j["puntaje_maximo"] or 5000,
                            now,
                        ),
                    )
                premios_ant = conn.execute(
                    "SELECT nombre, descripcion, imagen_data, costo_puntos, stock_inicial, stock_minimo FROM premios WHERE feria_id = ?",
                    (ant_id,),
                ).fetchall()
                for pr in premios_ant:
                    conn.execute(
                        """
                        INSERT INTO premios (feria_id, nombre, descripcion, imagen_data, costo_puntos, stock_inicial, stock_actual, stock_minimo, activo, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                        """,
                        (
                            nueva_id,
                            pr["nombre"],
                            pr["descripcion"],
                            pr["imagen_data"],
                            pr["costo_puntos"],
                            pr["stock_inicial"],
                            pr["stock_inicial"],
                            pr["stock_minimo"],
                            now,
                        ),
                    )

            row = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (nueva_id,)).fetchone()
            return dict(row)

    def actualizar_feria_activa(
        self,
        nombre: str,
        lema: str = "",
        logo_data: Optional[str] = None,
        url_base_qr: Optional[str] = None,
        feria_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        nombre = (nombre or "").strip()
        if not nombre:
            raise ValueError("El nombre de la feria es obligatorio.")
        with self.atomic() as conn:
            if feria_id and int(feria_id) > 0:
                actual = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (int(feria_id),)).fetchone()
            else:
                actual = conn.execute(
                    "SELECT * FROM sesiones_feria WHERE activa = 1 ORDER BY id DESC LIMIT 1"
                ).fetchone()
            if not actual:
                raise ValueError("No se encontró la sesión de feria seleccionada.")
            nuevo_logo = actual["logo_data"] if logo_data is None else logo_data
            nueva_url = actual["url_base_qr"] if url_base_qr is None else _validar_url_base_qr(url_base_qr)
            conn.execute(
                """
                UPDATE sesiones_feria
                SET nombre = ?, lema = ?, logo_data = ?, url_base_qr = ?
                WHERE id = ?
                """,
                (nombre, (lema or "").strip(), nuevo_logo, nueva_url, actual["id"]),
            )
            row = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (actual["id"],)).fetchone()
            return dict(row)

    def activar_feria(self, feria_id: int, activa: bool = True, mantener_otras_activas: bool = True) -> Dict[str, Any]:
        with self.atomic() as conn:
            existe = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            if not existe:
                raise ValueError("La sesión de feria seleccionada no existe.")
            if not activa:
                otras_activas = conn.execute(
                    "SELECT COUNT(*) FROM sesiones_feria WHERE activa = 1 AND id != ?",
                    (feria_id,),
                ).fetchone()[0]
                if otras_activas == 0:
                    raise ValueError("Debe quedar al menos una feria activa en el sistema.")
                conn.execute("UPDATE sesiones_feria SET activa = 0 WHERE id = ?", (feria_id,))
            else:
                if not mantener_otras_activas:
                    conn.execute("UPDATE sesiones_feria SET activa = 0")
                conn.execute("UPDATE sesiones_feria SET activa = 1 WHERE id = ?", (feria_id,))
            row = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            return dict(row)

    def eliminar_feria(self, feria_id: int) -> Dict[str, Any]:
        """Elimina por completo una feria creada y todos sus registros asociados de forma atómica."""
        now = utc_now_iso()
        with self.atomic() as conn:
            existe = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            if not existe:
                raise ValueError("La feria que intentas eliminar no existe.")

            conn.execute("DELETE FROM movimientos_puntos WHERE feria_id = ?", (feria_id,))
            conn.execute(
                "DELETE FROM redencion_aportes WHERE redencion_id IN (SELECT id FROM redenciones WHERE feria_id = ?)",
                (feria_id,),
            )
            conn.execute(
                "DELETE FROM redencion_items WHERE redencion_id IN (SELECT id FROM redenciones WHERE feria_id = ?)",
                (feria_id,),
            )
            conn.execute("DELETE FROM redenciones WHERE feria_id = ?", (feria_id,))
            conn.execute("DELETE FROM juegos WHERE feria_id = ?", (feria_id,))
            conn.execute("DELETE FROM premios WHERE feria_id = ?", (feria_id,))
            conn.execute("DELETE FROM participantes WHERE feria_id = ?", (feria_id,))
            conn.execute("UPDATE usuarios SET feria_asignada_id = NULL WHERE feria_asignada_id = ?", (feria_id,))
            conn.execute("DELETE FROM sesiones_feria WHERE id = ?", (feria_id,))

            # Si se eliminaron todas las ferias, crear una nueva limpia automáticamente
            restantes = conn.execute("SELECT COUNT(*) FROM sesiones_feria").fetchone()[0]
            if restantes == 0:
                conn.execute(
                    """
                    INSERT INTO sesiones_feria (nombre, lema, logo_data, url_base_qr, activa, created_at)
                    VALUES (?, ?, '', '', 1, ?)
                    """,
                    ("Nueva Feria", "¡Participa en los juegos, acumula puntos y reclama premios!", now),
                )
            else:
                activas = conn.execute("SELECT COUNT(*) FROM sesiones_feria WHERE activa = 1").fetchone()[0]
                if activas == 0:
                    ultima = conn.execute("SELECT id FROM sesiones_feria ORDER BY id DESC LIMIT 1").fetchone()
                    if ultima:
                        conn.execute("UPDATE sesiones_feria SET activa = 1 WHERE id = ?", (ultima["id"],))

            siguiente = conn.execute(
                "SELECT * FROM sesiones_feria WHERE activa = 1 ORDER BY id DESC LIMIT 1"
            ).fetchone()
            return {
                "eliminada_nombre": existe["nombre"],
                "feria_siguiente": dict(siguiente) if siguiente else {},
            }

    # -------------------------------------------------------------------------
    # AUTENTICACIÓN Y USUARIOS (ADMIN / LOGÍSTICOS)
    # -------------------------------------------------------------------------
    def autenticar(self, username: str, password: str) -> Optional[Dict[str, Any]]:
        uname = (username or "").strip().lower()
        now_dt = datetime.now(timezone.utc)
        expires_iso = (now_dt + timedelta(hours=18)).strftime("%Y-%m-%dT%H:%M:%SZ")
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        with self.atomic() as conn:
            conn.execute("DELETE FROM auth_sesiones WHERE expires_at < ?", (now_iso,))
            user = conn.execute(
                "SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1", (uname,)
            ).fetchone()
            if not user or not verify_password(password or "", user["password_hash"]):
                return None

            session_token = generate_token(32)
            csrf_token = generate_token(24)
            conn.execute(
                """
                INSERT INTO auth_sesiones (token, usuario_id, csrf_token, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (session_token, user["id"], csrf_token, expires_iso, now_iso),
            )
            return {
                "token": session_token,
                "csrf_token": csrf_token,
                "usuario": {
                    "id": user["id"],
                    "username": user["username"],
                    "nombre_mostrar": user["nombre_mostrar"],
                    "rol": user["rol"],
                    "feria_asignada_id": user["feria_asignada_id"] if "feria_asignada_id" in user.keys() else None,
                },
            }

    def obtener_sesion(self, token: str) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        now_iso = utc_now_iso()
        with self.read_conn() as conn:
            row = conn.execute(
                """
                SELECT s.token, s.csrf_token, s.expires_at,
                       u.id AS usuario_id, u.username, u.nombre_mostrar, u.rol, u.activo, u.feria_asignada_id
                FROM auth_sesiones s
                JOIN usuarios u ON u.id = s.usuario_id
                WHERE s.token = ? AND s.expires_at >= ? AND u.activo = 1
                """,
                (token, now_iso),
            ).fetchone()
            if not row:
                return None
            return {
                "token": row["token"],
                "csrf_token": row["csrf_token"],
                "usuario": {
                    "id": row["usuario_id"],
                    "username": row["username"],
                    "nombre_mostrar": row["nombre_mostrar"],
                    "rol": row["rol"],
                    "feria_asignada_id": row["feria_asignada_id"],
                },
            }

    def cerrar_sesion(self, token: str) -> None:
        if not token:
            return
        with self.atomic() as conn:
            conn.execute("DELETE FROM auth_sesiones WHERE token = ?", (token,))

    def listar_usuarios(self) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            rows = conn.execute(
                """
                SELECT u.id, u.username, u.nombre_mostrar, u.rol, u.activo, u.feria_asignada_id, u.created_at,
                       f.nombre AS feria_asignada_nombre
                FROM usuarios u
                LEFT JOIN sesiones_feria f ON f.id = u.feria_asignada_id
                ORDER BY u.rol ASC, u.id ASC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def crear_o_actualizar_usuario(
        self,
        username: str,
        nombre_mostrar: str,
        rol: str,
        password: Optional[str] = None,
        usuario_id: Optional[int] = None,
        activo: bool = True,
        feria_asignada_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        uname = re.sub(r"\s+", "", (username or "").strip().lower()) if "re" in globals() else (username or "").strip().lower().replace(" ", "")
        nombre = (nombre_mostrar or "").strip()
        if not uname or len(uname) < 3:
            raise ValueError("El usuario debe tener al menos 3 caracteres.")
        if not nombre:
            raise ValueError("El nombre del operador es obligatorio.")
        if rol not in ("ADMIN", "LOGISTICO"):
            raise ValueError("Rol inválido.")

        feria_asig = int(feria_asignada_id) if feria_asignada_id and int(feria_asignada_id) > 0 and rol == "LOGISTICO" else None

        with self.atomic() as conn:
            if feria_asig:
                f_ok = conn.execute("SELECT id FROM sesiones_feria WHERE id = ?", (feria_asig,)).fetchone()
                if not f_ok:
                    feria_asig = None

            if usuario_id:
                actual = conn.execute("SELECT * FROM usuarios WHERE id = ?", (usuario_id,)).fetchone()
                if not actual:
                    raise ValueError("Usuario no encontrado.")
                duplicado = conn.execute(
                    "SELECT id FROM usuarios WHERE LOWER(username) = ? AND id != ?",
                    (uname, usuario_id),
                ).fetchone()
                if duplicado:
                    raise ValueError(f"El usuario '{uname}' ya está en uso.")
                # Evitar dejar el sistema sin ningún ADMIN activo
                if actual["rol"] == "ADMIN" and (rol != "ADMIN" or not activo):
                    otros_admins = conn.execute(
                        "SELECT COUNT(*) FROM usuarios WHERE rol = 'ADMIN' AND activo = 1 AND id != ?",
                        (usuario_id,),
                    ).fetchone()[0]
                    if otros_admins == 0:
                        raise ValueError("Debe existir al menos un Administrador activo.")
                if password and password.strip():
                    if len(password.strip()) < 4:
                        raise ValueError("La contraseña debe tener al menos 4 caracteres.")
                    conn.execute(
                        """
                        UPDATE usuarios
                        SET username = ?, nombre_mostrar = ?, rol = ?, activo = ?, feria_asignada_id = ?, password_hash = ?
                        WHERE id = ?
                        """,
                        (uname, nombre, rol, 1 if activo else 0, feria_asig, hash_password(password.strip()), usuario_id),
                    )
                    conn.execute("DELETE FROM auth_sesiones WHERE usuario_id = ?", (usuario_id,))
                else:
                    conn.execute(
                        """
                        UPDATE usuarios
                        SET username = ?, nombre_mostrar = ?, rol = ?, activo = ?, feria_asignada_id = ?
                        WHERE id = ?
                        """,
                        (uname, nombre, rol, 1 if activo else 0, feria_asig, usuario_id),
                    )
                if not activo:
                    conn.execute("DELETE FROM auth_sesiones WHERE usuario_id = ?", (usuario_id,))
                uid = usuario_id
            else:
                if not password or len(password.strip()) < 4:
                    raise ValueError("La contraseña debe tener al menos 4 caracteres.")
                existe = conn.execute("SELECT id FROM usuarios WHERE LOWER(username) = ?", (uname,)).fetchone()
                if existe:
                    raise ValueError(f"El usuario '{uname}' ya existe.")
                cur = conn.execute(
                    """
                    INSERT INTO usuarios (username, nombre_mostrar, password_hash, rol, activo, feria_asignada_id, created_at)
                    VALUES (?, ?, ?, ?, 1, ?, ?)
                    """,
                    (uname, nombre, hash_password(password.strip()), rol, feria_asig, utc_now_iso()),
                )
                uid = cur.lastrowid

            row = conn.execute(
                """
                SELECT u.id, u.username, u.nombre_mostrar, u.rol, u.activo, u.feria_asignada_id, u.created_at,
                       f.nombre AS feria_asignada_nombre
                FROM usuarios u
                LEFT JOIN sesiones_feria f ON f.id = u.feria_asignada_id
                WHERE u.id = ?
                """,
                (uid,),
            ).fetchone()
            return dict(row)

    def eliminar_usuario(self, usuario_id: int, admin_actual_id: int) -> Dict[str, Any]:
        """Elimina una cuenta de Logístico o Administrador conservando intacto el historial contable."""
        if int(usuario_id) == int(admin_actual_id):
            raise ValueError("No puedes eliminar tu propia cuenta con la que tienes la sesión abierta.")

        with self.atomic() as conn:
            target = conn.execute("SELECT * FROM usuarios WHERE id = ?", (usuario_id,)).fetchone()
            if not target:
                raise ValueError("El usuario seleccionado no existe.")

            if target["rol"] == "ADMIN":
                otros_admins = conn.execute(
                    "SELECT COUNT(*) FROM usuarios WHERE rol = 'ADMIN' AND activo = 1 AND id != ?",
                    (usuario_id,),
                ).fetchone()[0]
                if otros_admins == 0:
                    raise ValueError("No se puede eliminar al único Administrador activo del sistema.")

            # Cerrar cualquier sesión abierta de ese operador
            conn.execute("DELETE FROM auth_sesiones WHERE usuario_id = ?", (usuario_id,))

            # Reasignar referencias históricas al administrador que ejecuta el borrado para no romper auditoría
            conn.execute(
                "UPDATE movimientos_puntos SET operador_id = ? WHERE operador_id = ?",
                (admin_actual_id, usuario_id),
            )
            conn.execute(
                "UPDATE redenciones SET operador_id = ? WHERE operador_id = ?",
                (admin_actual_id, usuario_id),
            )
            conn.execute(
                "UPDATE redenciones SET anulada_por_id = ? WHERE anulada_por_id = ?",
                (admin_actual_id, usuario_id),
            )

            conn.execute("DELETE FROM usuarios WHERE id = ?", (usuario_id,))
            return {"eliminado_username": target["username"], "eliminado_nombre": target["nombre_mostrar"]}

    # -------------------------------------------------------------------------
    # JUEGOS Y CÓDIGOS QR
    # -------------------------------------------------------------------------
    def listar_juegos(self, feria_id: int, solo_activos: bool = False) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            filtro = "AND j.activo = 1" if solo_activos else ""
            rows = conn.execute(
                f"""
                SELECT j.*,
                       COALESCE((SELECT COUNT(*) FROM movimientos_puntos m WHERE m.juego_id = j.id AND m.delta_puntos > 0), 0) AS veces_jugado,
                       COALESCE((SELECT SUM(m.delta_puntos) FROM movimientos_puntos m WHERE m.juego_id = j.id AND m.delta_puntos > 0), 0) AS puntos_entregados
                FROM juegos j
                WHERE j.feria_id = ? {filtro}
                ORDER BY j.activo DESC, j.id ASC
                """,
                (feria_id,),
            ).fetchall()
            return [dict(r) for r in rows]

    def obtener_juego_por_qr(self, qr_token: str) -> Optional[Dict[str, Any]]:
        with self.read_conn() as conn:
            row = conn.execute(
                """
                SELECT j.*, f.nombre AS feria_nombre, f.logo_data AS feria_logo, f.activa AS feria_activa
                FROM juegos j
                JOIN sesiones_feria f ON f.id = j.feria_id
                WHERE j.qr_token = ?
                """,
                ((qr_token or "").strip(),),
            ).fetchone()
            return dict(row) if row else None

    def guardar_juego(
        self,
        feria_id: int,
        nombre: str,
        puntos_base: int,
        descripcion: str = "",
        opciones_puntos: str = "",
        cooldown_segundos: int = 45,
        activo: bool = True,
        juego_id: Optional[int] = None,
        modo_puntaje: str = "TURNOS_Y_LIBRE",
        num_turnos: int = 3,
        permite_puntaje_libre: bool = True,
        puntaje_maximo: int = 50000,
        tamano_grupo_sugerido: int = 1,
    ) -> Dict[str, Any]:
        nombre = (nombre or "").strip()
        if not nombre:
            raise ValueError("El nombre del juego es obligatorio.")
        puntos_base = int(puntos_base)
        if puntos_base <= 0:
            raise ValueError("Los puntos base del juego deben ser mayores a 0.")
        cooldown_segundos = max(0, int(cooldown_segundos))
        num_turnos = min(20, max(1, int(num_turnos or 3)))
        tamano_grupo_sugerido = min(50, max(1, int(tamano_grupo_sugerido or 1)))
        puntaje_maximo = max(puntos_base, int(puntaje_maximo or 50000))
        if modo_puntaje not in ("RAPIDO", "TURNOS", "LIBRE", "TURNOS_Y_LIBRE"):
            modo_puntaje = "TURNOS_Y_LIBRE"

        # Limpiar opciones rápidas / valores de diana (ej: "0, 10, 25, 50, 100" - permite 0 para tiro fallido)
        opciones_limpias: List[str] = []
        if opciones_puntos is not None and str(opciones_puntos).strip() != "":
            for parte in str(opciones_puntos).replace(";", ",").split(","):
                parte = parte.strip()
                if parte.isdigit() and int(parte) >= 0:
                    opciones_limpias.append(str(int(parte)))
        opciones_str = ",".join(dict.fromkeys(opciones_limpias))

        with self.atomic() as conn:
            if juego_id:
                existe = conn.execute(
                    "SELECT id FROM juegos WHERE id = ? AND feria_id = ?", (juego_id, feria_id)
                ).fetchone()
                if not existe:
                    raise ValueError("Juego no encontrado en la feria activa.")
                conn.execute(
                    """
                    UPDATE juegos
                    SET nombre = ?, descripcion = ?, puntos_base = ?, opciones_puntos = ?,
                        cooldown_segundos = ?, activo = ?, modo_puntaje = ?, num_turnos = ?,
                        permite_puntaje_libre = ?, puntaje_maximo = ?, tamano_grupo_sugerido = ?
                    WHERE id = ? AND feria_id = ?
                    """,
                    (
                        nombre,
                        (descripcion or "").strip(),
                        puntos_base,
                        opciones_str,
                        cooldown_segundos,
                        1 if activo else 0,
                        modo_puntaje,
                        num_turnos,
                        1 if permite_puntaje_libre else 0,
                        puntaje_maximo,
                        tamano_grupo_sugerido,
                        juego_id,
                        feria_id,
                    ),
                )
                jid = juego_id
            else:
                cur = conn.execute(
                    """
                    INSERT INTO juegos
                    (feria_id, nombre, descripcion, puntos_base, opciones_puntos, qr_token, cooldown_segundos, activo,
                     modo_puntaje, num_turnos, permite_puntaje_libre, puntaje_maximo, tamano_grupo_sugerido, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        feria_id,
                        nombre,
                        (descripcion or "").strip(),
                        puntos_base,
                        opciones_str,
                        generate_token(16),
                        cooldown_segundos,
                        modo_puntaje,
                        num_turnos,
                        1 if permite_puntaje_libre else 0,
                        puntaje_maximo,
                        tamano_grupo_sugerido,
                        utc_now_iso(),
                    ),
                )
                jid = cur.lastrowid

            row = conn.execute("SELECT * FROM juegos WHERE id = ?", (jid,)).fetchone()
            return dict(row)

    def regenerar_qr_juego(self, feria_id: int, juego_id: int) -> Dict[str, Any]:
        with self.atomic() as conn:
            nuevo_qr = generate_token(16)
            cur = conn.execute(
                "UPDATE juegos SET qr_token = ? WHERE id = ? AND feria_id = ?",
                (nuevo_qr, juego_id, feria_id),
            )
            if cur.rowcount == 0:
                raise ValueError("Juego no encontrado.")
            row = conn.execute("SELECT * FROM juegos WHERE id = ?", (juego_id,)).fetchone()
            return dict(row)

    # -------------------------------------------------------------------------
    # PARTICIPANTES (REGISTRO EN SITIO Y CARGA MASIVA EXCEL)
    # -------------------------------------------------------------------------
    def buscar_participantes(self, feria_id: int, query: str = "", limit: int = 30) -> List[Dict[str, Any]]:
        q_raw = (query or "").strip()
        q_ced = normalizar_cedula(q_raw)
        with self.read_conn() as conn:
            if not q_raw:
                rows = conn.execute(
                    """
                    SELECT * FROM participantes
                    WHERE feria_id = ?
                    ORDER BY id DESC
                    LIMIT ?
                    """,
                    (feria_id, limit),
                ).fetchall()
                return [dict(r) for r in rows]

            rows = conn.execute(
                """
                SELECT * FROM participantes
                WHERE feria_id = ?
                  AND (
                    (? != '' AND cedula LIKE ?)
                    OR LOWER(nombre) LIKE LOWER(?)
                  )
                ORDER BY
                  CASE WHEN cedula = ? THEN 0
                       WHEN cedula LIKE ? THEN 1
                       ELSE 2 END,
                  nombre COLLATE NOCASE ASC
                LIMIT ?
                """,
                (
                    feria_id,
                    q_ced,
                    f"%{q_ced}%",
                    f"%{q_raw}%",
                    q_ced,
                    f"{q_ced}%",
                    limit,
                ),
            ).fetchall()
            return [dict(r) for r in rows]

    def obtener_participante_detalle(self, feria_id: int, participante_id: int) -> Optional[Dict[str, Any]]:
        with self.read_conn() as conn:
            p = conn.execute(
                "SELECT * FROM participantes WHERE id = ? AND feria_id = ?",
                (participante_id, feria_id),
            ).fetchone()
            if not p:
                return None
            movs = conn.execute(
                """
                SELECT m.*,
                       j.nombre AS juego_nombre,
                       u.nombre_mostrar AS operador_nombre
                FROM movimientos_puntos m
                LEFT JOIN juegos j ON j.id = m.juego_id
                LEFT JOIN usuarios u ON u.id = m.operador_id
                WHERE m.participante_id = ? AND m.feria_id = ?
                ORDER BY m.id DESC
                LIMIT 50
                """,
                (participante_id, feria_id),
            ).fetchall()
            data = dict(p)
            data["movimientos"] = [dict(m) for m in movs]
            return data

    def registrar_participante(
        self,
        feria_id: int,
        cedula: str,
        nombre: str,
        operador_id: int,
        puntos_iniciales: int = 0,
        origen: str = "SITIO",
    ) -> Dict[str, Any]:
        ced_norm = normalizar_cedula(cedula)
        nom_limpio = " ".join((nombre or "").strip().split())
        if len(ced_norm) < 3:
            raise ValueError("Ingresa un número de cédula válido (mínimo 3 caracteres).")
        if len(nom_limpio) < 2:
            raise ValueError("Ingresa el nombre completo de la persona.")
        puntos_iniciales = max(0, int(puntos_iniciales or 0))
        now = utc_now_iso()

        with self.atomic() as conn:
            existente = conn.execute(
                "SELECT * FROM participantes WHERE feria_id = ? AND cedula = ?",
                (feria_id, ced_norm),
            ).fetchone()
            if existente:
                raise ValueError(
                    f"La cédula {ced_norm} ya está registrada a nombre de {existente['nombre']} (Saldo: {existente['saldo_puntos']} pts)."
                )

            cur = conn.execute(
                """
                INSERT INTO participantes (feria_id, cedula, nombre, saldo_puntos, origen, activo, created_at)
                VALUES (?, ?, ?, ?, ?, 1, ?)
                """,
                (feria_id, ced_norm, nom_limpio, puntos_iniciales, origen, now),
            )
            pid = cur.lastrowid
            if puntos_iniciales > 0:
                conn.execute(
                    """
                    INSERT INTO movimientos_puntos
                    (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, operador_id, nota, created_at)
                    VALUES (?, ?, 'BONO_REGISTRO', ?, 0, ?, ?, 'Puntos iniciales al registrarse', ?)
                    """,
                    (feria_id, pid, puntos_iniciales, puntos_iniciales, operador_id, now),
                )
            row = conn.execute("SELECT * FROM participantes WHERE id = ?", (pid,)).fetchone()
            return dict(row)

    def actualizar_participante(self, feria_id: int, participante_id: int, cedula: str, nombre: str) -> Dict[str, Any]:
        ced_norm = normalizar_cedula(cedula)
        nom_limpio = " ".join((nombre or "").strip().split())
        if len(ced_norm) < 3 or len(nom_limpio) < 2:
            raise ValueError("Cédula y nombre válidos son obligatorios.")
        with self.atomic() as conn:
            conflicto = conn.execute(
                "SELECT nombre FROM participantes WHERE feria_id = ? AND cedula = ? AND id != ?",
                (feria_id, ced_norm, participante_id),
            ).fetchone()
            if conflicto:
                raise ValueError(f"La cédula {ced_norm} ya pertenece a {conflicto['nombre']}.")
            cur = conn.execute(
                "UPDATE participantes SET cedula = ?, nombre = ? WHERE id = ? AND feria_id = ?",
                (ced_norm, nom_limpio, participante_id, feria_id),
            )
            if cur.rowcount == 0:
                raise ValueError("Participante no encontrado.")
            row = conn.execute("SELECT * FROM participantes WHERE id = ?", (participante_id,)).fetchone()
            return dict(row)

    def eliminar_participante(self, feria_id: int, participante_id: int) -> Dict[str, Any]:
        """Elimina un participante registrado y sus movimientos en la feria, manteniendo cuadradas las redenciones e inventario."""
        pid = int(participante_id or 0)
        if pid <= 0:
            raise ValueError("Participante inválido.")

        with self.atomic() as conn:
            target = conn.execute(
                "SELECT * FROM participantes WHERE id = ? AND feria_id = ?",
                (pid, feria_id),
            ).fetchone()
            if not target:
                raise ValueError("El participante seleccionado no existe en esta feria.")

            # 1. Eliminar los movimientos del libro mayor de este participante
            conn.execute(
                "DELETE FROM movimientos_puntos WHERE participante_id = ? AND feria_id = ?",
                (pid, feria_id),
            )

            # 2. Identificar redenciones donde participó (individuales o grupales)
            reds_afectadas = conn.execute(
                """
                SELECT DISTINCT r.id
                FROM redenciones r
                LEFT JOIN redencion_aportes ra ON ra.redencion_id = r.id
                WHERE r.feria_id = ? AND (r.participante_id = ? OR ra.participante_id = ?)
                """,
                (feria_id, pid, pid),
            ).fetchall()

            conn.execute("DELETE FROM redencion_aportes WHERE participante_id = ?", (pid,))

            for r_row in reds_afectadas:
                rid = r_row["id"]
                restantes = conn.execute(
                    "SELECT participante_id, puntos_aportados FROM redencion_aportes WHERE redencion_id = ? ORDER BY id ASC",
                    (rid,),
                ).fetchall()
                if restantes:
                    nuevo_principal = int(restantes[0]["participante_id"])
                    nuevo_total = sum(int(x["puntos_aportados"]) for x in restantes)
                    conn.execute(
                        "UPDATE redenciones SET participante_id = ?, total_puntos = ? WHERE id = ?",
                        (nuevo_principal, max(1, nuevo_total), rid),
                    )
                else:
                    conn.execute("UPDATE movimientos_puntos SET redencion_id = NULL WHERE redencion_id = ?", (rid,))
                    conn.execute("DELETE FROM redencion_items WHERE redencion_id = ?", (rid,))
                    conn.execute("DELETE FROM redenciones WHERE id = ?", (rid,))

            # 3. Eliminar el registro del participante
            conn.execute("DELETE FROM participantes WHERE id = ? AND feria_id = ?", (pid, feria_id))

            return {
                "eliminado_id": pid,
                "eliminado_nombre": target["nombre"],
                "eliminado_cedula": target["cedula"],
            }

    def importar_lote_participantes(
        self,
        feria_id: int,
        registros: List[Dict[str, Any]],
        operador_id: int,
    ) -> Dict[str, Any]:
        creados = 0
        actualizados = 0
        duplicados_archivo = 0
        errores: List[str] = []
        vistos_en_archivo = set()
        now = utc_now_iso()

        with self.atomic() as conn:
            for item in registros:
                fila_num = item.get("fila", "?")
                ced_norm = normalizar_cedula(item.get("cedula", ""))
                nom_limpio = " ".join(str(item.get("nombre", "") or "").strip().split())
                pts_raw = item.get("puntos_iniciales", 0)
                try:
                    pts_ini = max(0, int(float(str(pts_raw).strip()))) if str(pts_raw).strip() else 0
                except Exception:
                    pts_ini = 0

                if not ced_norm and not nom_limpio:
                    continue
                if len(ced_norm) < 3:
                    errores.append(f"Fila {fila_num}: Cédula inválida ('{item.get('cedula', '')}').")
                    continue
                if len(nom_limpio) < 2:
                    errores.append(f"Fila {fila_num}: Nombre vacío o inválido para cédula {ced_norm}.")
                    continue
                if ced_norm in vistos_en_archivo:
                    duplicados_archivo += 1
                    continue
                vistos_en_archivo.add(ced_norm)

                existente = conn.execute(
                    "SELECT id, nombre FROM participantes WHERE feria_id = ? AND cedula = ?",
                    (feria_id, ced_norm),
                ).fetchone()
                if existente:
                    if existente["nombre"] != nom_limpio:
                        conn.execute(
                            "UPDATE participantes SET nombre = ? WHERE id = ?",
                            (nom_limpio, existente["id"]),
                        )
                    actualizados += 1
                else:
                    cur = conn.execute(
                        """
                        INSERT INTO participantes (feria_id, cedula, nombre, saldo_puntos, origen, activo, created_at)
                        VALUES (?, ?, ?, ?, 'EXCEL', 1, ?)
                        """,
                        (feria_id, ced_norm, nom_limpio, pts_ini, now),
                    )
                    pid = cur.lastrowid
                    if pts_ini > 0:
                        conn.execute(
                            """
                            INSERT INTO movimientos_puntos
                            (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, operador_id, nota, created_at)
                            VALUES (?, ?, 'BONO_REGISTRO', ?, 0, ?, ?, 'Carga inicial desde Excel', ?)
                            """,
                            (feria_id, pid, pts_ini, pts_ini, operador_id, now),
                        )
                    creados += 1

        return {
            "creados": creados,
            "actualizados": actualizados,
            "duplicados_archivo": duplicados_archivo,
            "errores": errores[:30],
            "total_errores": len(errores),
        }

    # -------------------------------------------------------------------------
    # ASIGNACIÓN DE PUNTOS POR JUEGO (INDIVIDUAL O GRUPAL TIPO BOLIRANA)
    # -------------------------------------------------------------------------
    def asignar_puntos_juego(
        self,
        qr_token: str,
        operador_id: int,
        participante_id: Optional[int] = None,
        participantes_ids: Optional[List[int]] = None,
        modo_reparto_grupo: str = "DIVIDIR",
        cedula_nueva: Optional[str] = None,
        nombre_nuevo: Optional[str] = None,
        puntos_otorgados: Optional[int] = None,
        detalle_turnos: Optional[List[int]] = None,
        forzar_cooldown: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        idem = (idempotency_key or "").strip() or None
        if modo_reparto_grupo not in ("DIVIDIR", "CADA_UNO"):
            modo_reparto_grupo = "DIVIDIR"

        with self.atomic() as conn:
            juego = conn.execute(
                """
                SELECT j.*, f.activa AS feria_activa
                FROM juegos j
                JOIN sesiones_feria f ON f.id = j.feria_id
                WHERE j.qr_token = ?
                """,
                ((qr_token or "").strip(),),
            ).fetchone()
            if not juego:
                raise ValueError("El código QR del juego no es válido o fue regenerado.")
            if not juego["feria_activa"]:
                raise ValueError("Este código QR pertenece a una sesión de feria archivada (inactiva).")
            if not juego["activo"]:
                raise ValueError(f"El juego '{juego['nombre']}' está pausado actualmente.")

            feria_id = juego["feria_id"]

            # Resolver lista de participantes (1 individual o varios en juego grupal como Bolirana)
            registrado_en_sitio = False
            jugadores: List[sqlite3.Row] = []

            ids_limpios: List[int] = []
            if participantes_ids and isinstance(participantes_ids, list):
                for raw_id in participantes_ids:
                    pid_int = int(raw_id)
                    if pid_int > 0 and pid_int not in ids_limpios:
                        ids_limpios.append(pid_int)
            elif participante_id:
                ids_limpios.append(int(participante_id))

            if ids_limpios:
                if len(ids_limpios) > 50:
                    raise ValueError("El grupo no puede superar 50 participantes en una sola partida.")
                for pid_int in ids_limpios:
                    p_row = conn.execute(
                        "SELECT * FROM participantes WHERE id = ? AND feria_id = ?",
                        (pid_int, feria_id),
                    ).fetchone()
                    if not p_row:
                        raise ValueError("Uno de los participantes seleccionados no pertenece a esta feria.")
                    jugadores.append(p_row)
            else:
                ced_norm = normalizar_cedula(cedula_nueva)
                nom_limpio = " ".join((nombre_nuevo or "").strip().split())
                if len(ced_norm) < 3:
                    raise ValueError("Ingresa un número de cédula válido.")
                p_row = conn.execute(
                    "SELECT * FROM participantes WHERE feria_id = ? AND cedula = ?",
                    (feria_id, ced_norm),
                ).fetchone()
                if not p_row:
                    if len(nom_limpio) < 2:
                        raise ValueError("Ingresa el nombre de la persona para registrarla.")
                    cur = conn.execute(
                        """
                        INSERT INTO participantes (feria_id, cedula, nombre, saldo_puntos, origen, activo, created_at)
                        VALUES (?, ?, ?, 0, 'SITIO', 1, ?)
                        """,
                        (feria_id, ced_norm, nom_limpio, now_iso),
                    )
                    p_row = conn.execute("SELECT * FROM participantes WHERE id = ?", (cur.lastrowid,)).fetchone()
                    registrado_en_sitio = True
                jugadores.append(p_row)

            num_jugadores = len(jugadores)
            es_grupal = num_jugadores > 1
            primer_pid = jugadores[0]["id"]
            idem_check_key = f"{idem}:p{primer_pid}" if (idem and es_grupal) else idem

            # Protección idempotente contra reenvío duplicado en red lenta
            if idem_check_key:
                prev = conn.execute(
                    "SELECT id, participante_id, delta_puntos, saldo_nuevo FROM movimientos_puntos WHERE feria_id = ? AND idempotency_key = ?",
                    (feria_id, idem_check_key),
                ).fetchone()
                if prev:
                    part_first = conn.execute("SELECT * FROM participantes WHERE id = ?", (prev["participante_id"],)).fetchone()
                    parts_act = [
                        dict(conn.execute("SELECT * FROM participantes WHERE id = ?", (jg["id"],)).fetchone())
                        for jg in jugadores
                    ]
                    return {
                        "duplicado_idempotente": True,
                        "es_grupal": es_grupal,
                        "cantidad_jugadores": num_jugadores,
                        "participante": dict(part_first),
                        "participantes": parts_act,
                        "puntos_asignados": prev["delta_puntos"],
                        "total_puntos_repartidos": prev["delta_puntos"] * num_jugadores,
                        "saldo_nuevo": prev["saldo_nuevo"],
                        "juego": dict(juego),
                    }

            # Validar y calcular bolsa/puntaje (Fijo, Libre o Suma Automática por Turnos)
            techo_cfg = int(juego["puntaje_maximo"] if "puntaje_maximo" in juego.keys() and juego["puntaje_maximo"] else 50000)
            puntaje_max = max(techo_cfg, int(juego["puntos_base"]) * max(1, num_jugadores), 50000)
            permite_libre = bool(juego["permite_puntaje_libre"] if "permite_puntaje_libre" in juego.keys() else 1)

            desglose_turnos_txt = ""
            if detalle_turnos is not None and isinstance(detalle_turnos, list) and len(detalle_turnos) > 0:
                if len(detalle_turnos) > 30:
                    raise ValueError("Demasiados turnos enviados en una sola jugada.")
                turnos_limpios = [int(t) for t in detalle_turnos]
                if any(t < 0 for t in turnos_limpios):
                    raise ValueError("Los puntos de cada turno no pueden ser negativos.")
                bolsa_puntos = sum(turnos_limpios)
                if bolsa_puntos <= 0:
                    raise ValueError("La suma de los turnos es 0 puntos. Selecciona al menos un acierto mayor a 0.")
                if bolsa_puntos > puntaje_max:
                    raise ValueError(f"La suma ({bolsa_puntos} pts) supera el máximo permitido ({puntaje_max} pts).")
                desglose_turnos_txt = " + ".join(str(t) for t in turnos_limpios)
            else:
                bolsa_puntos = int(puntos_otorgados) if puntos_otorgados is not None else int(juego["puntos_base"])
                if bolsa_puntos <= 0:
                    raise ValueError("La puntuación a asignar debe ser mayor a 0.")
                if permite_libre:
                    if bolsa_puntos > puntaje_max:
                        raise ValueError(f"El puntaje ({bolsa_puntos} pts) supera el límite máximo ({puntaje_max} pts).")
                else:
                    opciones_validas = {int(juego["puntos_base"])}
                    if juego["opciones_puntos"]:
                        for x in juego["opciones_puntos"].split(","):
                            if x.strip().isdigit() and int(x.strip()) > 0:
                                opciones_validas.add(int(x.strip()))
                    if bolsa_puntos not in opciones_validas:
                        raise ValueError(f"Puntaje no permitido para este juego ({bolsa_puntos}).")

            # Calcular cuántos puntos recibe cada jugador
            if es_grupal and modo_reparto_grupo == "DIVIDIR":
                puntos_por_persona = bolsa_puntos // num_jugadores
                if puntos_por_persona <= 0:
                    raise ValueError(
                        f"La bolsa de {bolsa_puntos} pts no alcanza para dividirse entre {num_jugadores} participantes (mínimo 1 pt por persona)."
                    )
                nota_movimiento = (
                    f"{juego['nombre']} (Juego Grupal {num_jugadores} pers.: bolsa {bolsa_puntos} -> +{puntos_por_persona} pts c/u)"
                )
            elif es_grupal:
                puntos_por_persona = bolsa_puntos
                nota_movimiento = f"{juego['nombre']} (Grupo {num_jugadores} pers.: +{puntos_por_persona} pts c/u)"
            else:
                puntos_por_persona = bolsa_puntos
                if desglose_turnos_txt:
                    nota_movimiento = f"{juego['nombre']} (Turnos: {desglose_turnos_txt} = +{puntos_por_persona} pts)"
                else:
                    nota_movimiento = f"Puntos ganados en {juego['nombre']}"

            # Protección anti-doble carga por Cooldown para todos los integrantes
            cooldown = int(juego["cooldown_segundos"] or 0)
            if cooldown > 0 and not forzar_cooldown:
                limite_iso = (now_dt - timedelta(seconds=cooldown)).strftime("%Y-%m-%dT%H:%M:%SZ")
                for jg in jugadores:
                    reciente = conn.execute(
                        """
                        SELECT created_at, delta_puntos FROM movimientos_puntos
                        WHERE feria_id = ? AND participante_id = ? AND juego_id = ?
                          AND tipo = 'GANADO_JUEGO' AND created_at >= ?
                        ORDER BY id DESC LIMIT 1
                        """,
                        (feria_id, jg["id"], juego["id"], limite_iso),
                    ).fetchone()
                    if reciente:
                        raise PermissionError(
                            f"COOLDOWN: Ya se asignaron +{reciente['delta_puntos']} pts de '{juego['nombre']}' a {jg['nombre']} hace menos de {cooldown} segundos."
                        )

            # Acreditar puntos en el Ledger a cada participante seleccionado
            participantes_actualizados = []
            primer_saldo_ant = int(jugadores[0]["saldo_puntos"])
            for jg in jugadores:
                s_ant = int(jg["saldo_puntos"])
                s_nuevo = s_ant + puntos_por_persona
                idem_row = (f"{idem}:p{jg['id']}" if es_grupal else idem) if idem else None
                conn.execute(
                    "UPDATE participantes SET saldo_puntos = ? WHERE id = ?",
                    (s_nuevo, jg["id"]),
                )
                conn.execute(
                    """
                    INSERT INTO movimientos_puntos
                    (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, juego_id, operador_id, nota, idempotency_key, created_at)
                    VALUES (?, ?, 'GANADO_JUEGO', ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        feria_id,
                        jg["id"],
                        puntos_por_persona,
                        s_ant,
                        s_nuevo,
                        juego["id"],
                        operador_id,
                        nota_movimiento,
                        idem_row,
                        now_iso,
                    ),
                )
                p_act = conn.execute("SELECT * FROM participantes WHERE id = ?", (jg["id"],)).fetchone()
                participantes_actualizados.append(dict(p_act))

            return {
                "registrado_en_sitio": registrado_en_sitio,
                "es_grupal": es_grupal,
                "modo_reparto_grupo": modo_reparto_grupo,
                "cantidad_jugadores": num_jugadores,
                "bolsa_puntos": bolsa_puntos,
                "participante": participantes_actualizados[0],
                "participantes": participantes_actualizados,
                "puntos_asignados": puntos_por_persona,
                "total_puntos_repartidos": puntos_por_persona * num_jugadores,
                "saldo_anterior": primer_saldo_ant,
                "saldo_nuevo": participantes_actualizados[0]["saldo_puntos"],
                "juego": dict(juego),
            }

    def ultimos_movimientos_juego(self, juego_id: int, limit: int = 8) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            rows = conn.execute(
                """
                SELECT m.id, m.delta_puntos, m.saldo_nuevo, m.created_at,
                       p.nombre AS participante_nombre, p.cedula AS participante_cedula,
                       u.nombre_mostrar AS operador_nombre
                FROM movimientos_puntos m
                JOIN participantes p ON p.id = m.participante_id
                JOIN usuarios u ON u.id = m.operador_id
                WHERE m.juego_id = ? AND m.tipo = 'GANADO_JUEGO'
                ORDER BY m.id DESC
                LIMIT ?
                """,
                (juego_id, limit),
            ).fetchall()
            return [dict(r) for r in rows]

    # -------------------------------------------------------------------------
    # INVENTARIO DE PREMIOS Y REDENCIÓN ATÓMICA EN TIENDA DE REGALOS
    # -------------------------------------------------------------------------
    def listar_premios(self, feria_id: int, solo_activos: bool = False) -> List[Dict[str, Any]]:
        with self.read_conn() as conn:
            filtro = "AND pr.activo = 1" if solo_activos else ""
            rows = conn.execute(
                f"""
                SELECT pr.*,
                       COALESCE((
                           SELECT SUM(ri.cantidad)
                           FROM redencion_items ri
                           JOIN redenciones r ON r.id = ri.redencion_id
                           WHERE ri.premio_id = pr.id AND r.estado = 'COMPLETADA'
                       ), 0) AS unidades_redimidas
                FROM premios pr
                WHERE pr.feria_id = ? {filtro}
                ORDER BY pr.activo DESC, pr.costo_puntos ASC, pr.id ASC
                """,
                (feria_id,),
            ).fetchall()
            return [dict(r) for r in rows]

    def guardar_premio(
        self,
        feria_id: int,
        nombre: str,
        costo_puntos: int,
        stock_actual: int,
        descripcion: str = "",
        imagen_data: Optional[str] = None,
        stock_minimo: int = 5,
        activo: bool = True,
        premio_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        nombre = (nombre or "").strip()
        if not nombre:
            raise ValueError("El nombre del premio/regalo es obligatorio.")
        costo_puntos = int(costo_puntos)
        if costo_puntos <= 0:
            raise ValueError("El valor en puntos debe ser mayor a 0.")
        stock_actual = int(stock_actual)
        if stock_actual < 0:
            raise ValueError("El inventario no puede ser negativo.")
        stock_minimo = max(0, int(stock_minimo))

        with self.atomic() as conn:
            if premio_id:
                actual = conn.execute(
                    "SELECT * FROM premios WHERE id = ? AND feria_id = ?",
                    (premio_id, feria_id),
                ).fetchone()
                if not actual:
                    raise ValueError("Premio no encontrado.")
                nueva_img = actual["imagen_data"] if imagen_data is None else imagen_data
                nuevo_stock_ini = max(int(actual["stock_inicial"]), stock_actual)
                conn.execute(
                    """
                    UPDATE premios
                    SET nombre = ?, descripcion = ?, imagen_data = ?, costo_puntos = ?,
                        stock_inicial = ?, stock_actual = ?, stock_minimo = ?, activo = ?
                    WHERE id = ? AND feria_id = ?
                    """,
                    (
                        nombre,
                        (descripcion or "").strip(),
                        nueva_img,
                        costo_puntos,
                        nuevo_stock_ini,
                        stock_actual,
                        stock_minimo,
                        1 if activo else 0,
                        premio_id,
                        feria_id,
                    ),
                )
                pid = premio_id
            else:
                cur = conn.execute(
                    """
                    INSERT INTO premios
                    (feria_id, nombre, descripcion, imagen_data, costo_puntos, stock_inicial, stock_actual, stock_minimo, activo, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        feria_id,
                        nombre,
                        (descripcion or "").strip(),
                        imagen_data or "",
                        costo_puntos,
                        stock_actual,
                        stock_actual,
                        stock_minimo,
                        utc_now_iso(),
                    ),
                )
                pid = cur.lastrowid

            row = conn.execute("SELECT * FROM premios WHERE id = ?", (pid,)).fetchone()
            return dict(row)

    def reabastecer_premio(self, feria_id: int, premio_id: int, cantidad_adicional: int) -> Dict[str, Any]:
        cantidad_adicional = int(cantidad_adicional)
        if cantidad_adicional <= 0:
            raise ValueError("La cantidad a agregar debe ser mayor a 0.")
        with self.atomic() as conn:
            cur = conn.execute(
                """
                UPDATE premios
                SET stock_actual = stock_actual + ?,
                    stock_inicial = stock_inicial + ?
                WHERE id = ? AND feria_id = ?
                """,
                (cantidad_adicional, cantidad_adicional, premio_id, feria_id),
            )
            if cur.rowcount == 0:
                raise ValueError("Premio no encontrado.")
            row = conn.execute("SELECT * FROM premios WHERE id = ?", (premio_id,)).fetchone()
            return dict(row)

    def redimir_premios(
        self,
        feria_id: int,
        participante_id: Optional[int] = None,
        items: Optional[List[Dict[str, int]]] = None,
        operador_id: int = 0,
        idempotency_key: Optional[str] = None,
        aportes: Optional[List[Dict[str, int]]] = None,
    ) -> Dict[str, Any]:
        """
        Ejecuta la redención Individual o Grupal ("Vaca de Puntos") en una transacción atómica BEGIN IMMEDIATE:
        1. Recalcula el costo real de los premios y verifica stock disponible.
        2. Verifica aportes de 1 o varios participantes y que SUM(aportes) == total_puntos.
        3. Verifica saldo suficiente de cada aportante.
        4. Descuenta stock de premios y puntos de cada aportante, registrando redencion_aportes y Ledger.
        """
        if not items:
            raise ValueError("Selecciona al menos un regalo para redimir.")

        cantidades_por_premio: Dict[int, int] = {}
        for it in items:
            pid = int(it["premio_id"])
            cant = int(it.get("cantidad", 1))
            if cant <= 0:
                raise ValueError("La cantidad de cada premio debe ser mayor a 0.")
            cantidades_por_premio[pid] = cantidades_por_premio.get(pid, 0) + cant

        # Consolidar lista de aportes (si se envía redención grupal)
        aportes_map: Dict[int, int] = {}
        if aportes and isinstance(aportes, list):
            for ap in aportes:
                ap_pid = int(ap.get("participante_id", 0) or 0)
                ap_pts = int(ap.get("puntos", 0) or 0)
                if ap_pts < 0:
                    raise ValueError("Ningún aporte de puntos puede ser negativo.")
                if ap_pid > 0 and ap_pts > 0:
                    aportes_map[ap_pid] = aportes_map.get(ap_pid, 0) + ap_pts

        now_iso = utc_now_iso()
        idem = (idempotency_key or "").strip() or None

        with self.atomic() as conn:
            # Calcular primero el costo real de los premios y verificar stock
            detalle_calculado = []
            total_puntos = 0

            for premio_id, cant in cantidades_por_premio.items():
                pr = conn.execute(
                    "SELECT * FROM premios WHERE id = ? AND feria_id = ? AND activo = 1",
                    (premio_id, feria_id),
                ).fetchone()
                if not pr:
                    raise ValueError("Uno de los regalos seleccionados ya no está disponible.")
                if int(pr["stock_actual"]) < cant:
                    raise ValueError(
                        f"Stock insuficiente para '{pr['nombre']}' (Disponibles: {pr['stock_actual']}, solicitados: {cant})."
                    )
                subtotal = int(pr["costo_puntos"]) * cant
                total_puntos += subtotal
                detalle_calculado.append(
                    {
                        "premio_id": pr["id"],
                        "nombre_premio": pr["nombre"],
                        "cantidad": cant,
                        "costo_unitario": int(pr["costo_puntos"]),
                        "subtotal_puntos": subtotal,
                    }
                )

            # Si no enviaron lista de aportes múltiples, usar el participante individual
            if not aportes_map:
                if not participante_id or int(participante_id) <= 0:
                    raise ValueError("Selecciona al menos un participante para redimir.")
                aportes_map[int(participante_id)] = total_puntos

            suma_aportes = sum(aportes_map.values())
            if suma_aportes != total_puntos:
                raise ValueError(
                    f"La suma de los puntos aportados ({suma_aportes} pts) debe coincidir exactamente con el valor del canje ({total_puntos} pts)."
                )

            es_grupal = len(aportes_map) > 1
            primer_pid = next(iter(aportes_map.keys()))
            idem_check = (f"{idem}:p{primer_pid}" if es_grupal else idem) if idem else None

            if idem_check:
                prev = conn.execute(
                    "SELECT redencion_id, saldo_anterior, saldo_nuevo, created_at FROM movimientos_puntos WHERE feria_id = ? AND idempotency_key = ?",
                    (feria_id, idem_check),
                ).fetchone()
                if prev and prev["redencion_id"]:
                    part_p = conn.execute("SELECT * FROM participantes WHERE id = ?", (primer_pid,)).fetchone()
                    red_row = conn.execute("SELECT total_puntos FROM redenciones WHERE id = ?", (prev["redencion_id"],)).fetchone()
                    its_rows = conn.execute("SELECT * FROM redencion_items WHERE redencion_id = ?", (prev["redencion_id"],)).fetchall()
                    ap_rows = conn.execute(
                        """
                        SELECT ra.participante_id, ra.puntos_aportados, p.nombre, p.cedula, p.saldo_puntos
                        FROM redencion_aportes ra
                        JOIN participantes p ON p.id = ra.participante_id
                        WHERE ra.redencion_id = ?
                        """,
                        (prev["redencion_id"],),
                    ).fetchall()
                    its_list = [dict(x) for x in its_rows]
                    resumen_prev = ", ".join(f"{d['cantidad']}x {d['nombre_premio']}" for d in its_list)
                    return {
                        "duplicado_idempotente": True,
                        "es_grupal": es_grupal,
                        "redencion_id": prev["redencion_id"],
                        "participante": dict(part_p),
                        "aportantes": [dict(a) for a in ap_rows],
                        "items": its_list,
                        "total_puntos": int(red_row["total_puntos"]) if red_row else 0,
                        "saldo_anterior": prev["saldo_anterior"],
                        "saldo_nuevo": prev["saldo_nuevo"],
                        "resumen": resumen_prev,
                        "created_at": prev["created_at"],
                    }

            # Verificar existencia y saldo suficiente de cada aportante
            info_aportantes = []
            for ap_pid, pts_ap in aportes_map.items():
                p_row = conn.execute(
                    "SELECT * FROM participantes WHERE id = ? AND feria_id = ? AND activo = 1",
                    (ap_pid, feria_id),
                ).fetchone()
                if not p_row:
                    raise ValueError("Uno de los participantes seleccionados no pertenece a esta feria.")
                saldo_disp = int(p_row["saldo_puntos"])
                if saldo_disp < pts_ap:
                    faltan = pts_ap - saldo_disp
                    raise ValueError(
                        f"Puntos insuficientes para {p_row['nombre']}: tiene {saldo_disp} pts y se intentó aportar {pts_ap} pts (le faltan {faltan} pts)."
                    )
                info_aportantes.append((p_row, pts_ap))

            # Descontar stock con verificación condicional
            for det in detalle_calculado:
                cur_stock = conn.execute(
                    """
                    UPDATE premios
                    SET stock_actual = stock_actual - ?
                    WHERE id = ? AND feria_id = ? AND stock_actual >= ?
                    """,
                    (det["cantidad"], det["premio_id"], feria_id, det["cantidad"]),
                )
                if cur_stock.rowcount == 0:
                    raise ValueError(f"El premio '{det['nombre_premio']}' acaba de agotarse.")

            # Registrar cabecera y detalle de la redención
            cur_red = conn.execute(
                """
                INSERT INTO redenciones (feria_id, participante_id, operador_id, total_puntos, estado, created_at)
                VALUES (?, ?, ?, ?, 'COMPLETADA', ?)
                """,
                (feria_id, primer_pid, operador_id, total_puntos, now_iso),
            )
            redencion_id = cur_red.lastrowid

            resumen_txt = ", ".join(f"{d['cantidad']}x {d['nombre_premio']}" for d in detalle_calculado)
            for det in detalle_calculado:
                conn.execute(
                    """
                    INSERT INTO redencion_items (redencion_id, premio_id, nombre_premio, cantidad, costo_unitario, subtotal_puntos)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        redencion_id,
                        det["premio_id"],
                        det["nombre_premio"],
                        det["cantidad"],
                        det["costo_unitario"],
                        det["subtotal_puntos"],
                    ),
                )

            # Descontar puntos a cada aportante y registrar en redencion_aportes y movimientos_puntos
            aportantes_resultado = []
            primer_saldo_ant = int(info_aportantes[0][0]["saldo_puntos"])
            for p_row, pts_ap in info_aportantes:
                s_ant = int(p_row["saldo_puntos"])
                s_nuevo = s_ant - pts_ap
                cur_part = conn.execute(
                    """
                    UPDATE participantes
                    SET saldo_puntos = saldo_puntos - ?
                    WHERE id = ? AND feria_id = ? AND saldo_puntos >= ?
                    """,
                    (pts_ap, p_row["id"], feria_id, pts_ap),
                )
                if cur_part.rowcount == 0:
                    raise ValueError(f"Saldo insuficiente al confirmar el aporte de {p_row['nombre']}.")

                conn.execute(
                    """
                    INSERT INTO redencion_aportes (redencion_id, participante_id, puntos_aportados)
                    VALUES (?, ?, ?)
                    """,
                    (redencion_id, p_row["id"], pts_ap),
                )

                idem_row = (f"{idem}:p{p_row['id']}" if es_grupal else idem) if idem else None
                nota_mov = (
                    f"Canje Grupal #{redencion_id} ({len(info_aportantes)} pers., aportó {pts_ap} de {total_puntos} pts): {resumen_txt}"
                    if es_grupal
                    else f"Canje #{redencion_id}: {resumen_txt}"
                )
                conn.execute(
                    """
                    INSERT INTO movimientos_puntos
                    (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, redencion_id, operador_id, nota, idempotency_key, created_at)
                    VALUES (?, ?, 'REDENCION_PREMIO', ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        feria_id,
                        p_row["id"],
                        -pts_ap,
                        s_ant,
                        s_nuevo,
                        redencion_id,
                        operador_id,
                        nota_mov,
                        idem_row,
                        now_iso,
                    ),
                )
                p_act = conn.execute("SELECT * FROM participantes WHERE id = ?", (p_row["id"],)).fetchone()
                aportantes_resultado.append(
                    {
                        "id": p_act["id"],
                        "nombre": p_act["nombre"],
                        "cedula": p_act["cedula"],
                        "puntos_aportados": pts_ap,
                        "saldo_anterior": s_ant,
                        "saldo_puntos": p_act["saldo_puntos"],
                    }
                )

            part_principal = conn.execute("SELECT * FROM participantes WHERE id = ?", (primer_pid,)).fetchone()
            return {
                "es_grupal": es_grupal,
                "redencion_id": redencion_id,
                "participante": dict(part_principal),
                "aportantes": aportantes_resultado,
                "items": detalle_calculado,
                "total_puntos": total_puntos,
                "saldo_anterior": primer_saldo_ant,
                "saldo_nuevo": part_principal["saldo_puntos"],
                "resumen": resumen_txt,
                "created_at": now_iso,
            }

    def anular_redencion(self, feria_id: int, redencion_id: int, admin_id: int) -> Dict[str, Any]:
        """Reversa una redención individual o grupal devolviendo a cada aportante sus puntos exactos y el stock al inventario."""
        now_iso = utc_now_iso()
        with self.atomic() as conn:
            red = conn.execute(
                "SELECT * FROM redenciones WHERE id = ? AND feria_id = ?",
                (redencion_id, feria_id),
            ).fetchone()
            if not red:
                raise ValueError("Redención no encontrada.")
            if red["estado"] == "ANULADA":
                raise ValueError("Esta redención ya había sido anulada.")

            items = conn.execute(
                "SELECT * FROM redencion_items WHERE redencion_id = ?", (redencion_id,)
            ).fetchall()
            for it in items:
                conn.execute(
                    "UPDATE premios SET stock_actual = stock_actual + ? WHERE id = ? AND feria_id = ?",
                    (it["cantidad"], it["premio_id"], feria_id),
                )

            aportes_rows = conn.execute(
                "SELECT participante_id, puntos_aportados FROM redencion_aportes WHERE redencion_id = ?",
                (redencion_id,),
            ).fetchall()
            if not aportes_rows:
                aportes_rows = [{"participante_id": red["participante_id"], "puntos_aportados": red["total_puntos"]}]

            ultimo_saldo_nuevo = 0
            for ap in aportes_rows:
                part = conn.execute(
                    "SELECT * FROM participantes WHERE id = ?", (ap["participante_id"],)
                ).fetchone()
                if not part:
                    continue
                saldo_ant = int(part["saldo_puntos"])
                devolver = int(ap["puntos_aportados"])
                saldo_nuevo = saldo_ant + devolver
                ultimo_saldo_nuevo = saldo_nuevo

                conn.execute(
                    "UPDATE participantes SET saldo_puntos = ? WHERE id = ?",
                    (saldo_nuevo, part["id"]),
                )
                conn.execute(
                    """
                    INSERT INTO movimientos_puntos
                    (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, redencion_id, operador_id, nota, created_at)
                    VALUES (?, ?, 'REVERSO_ADMIN', ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        feria_id,
                        part["id"],
                        devolver,
                        saldo_ant,
                        saldo_nuevo,
                        redencion_id,
                        admin_id,
                        f"Anulación de Canje #{redencion_id} (puntos y stock devueltos)",
                        now_iso,
                    ),
                )

            conn.execute(
                "UPDATE redenciones SET estado = 'ANULADA', anulada_por_id = ?, anulada_at = ? WHERE id = ?",
                (admin_id, now_iso, redencion_id),
            )
            return {
                "redencion_id": redencion_id,
                "puntos_devueltos": int(red["total_puntos"]),
                "aportantes_reembolsados": len(aportes_rows),
                "saldo_nuevo": ultimo_saldo_nuevo,
            }

    def ajustar_puntos_admin(
        self,
        feria_id: int,
        participante_id: int,
        delta_puntos: int,
        motivo: str,
        admin_id: int,
    ) -> Dict[str, Any]:
        delta_puntos = int(delta_puntos)
        if delta_puntos == 0:
            raise ValueError("El ajuste de puntos no puede ser 0.")
        motivo = (motivo or "").strip()
        if len(motivo) < 3:
            raise ValueError("Escribe un motivo breve para la auditoría.")

        with self.atomic() as conn:
            part = conn.execute(
                "SELECT * FROM participantes WHERE id = ? AND feria_id = ?",
                (participante_id, feria_id),
            ).fetchone()
            if not part:
                raise ValueError("Participante no encontrado.")
            saldo_ant = int(part["saldo_puntos"])
            saldo_nuevo = saldo_ant + delta_puntos
            if saldo_nuevo < 0:
                raise ValueError(f"El ajuste dejaría el saldo en negativo ({saldo_nuevo} pts).")

            conn.execute("UPDATE participantes SET saldo_puntos = ? WHERE id = ?", (saldo_nuevo, participante_id))
            conn.execute(
                """
                INSERT INTO movimientos_puntos
                (feria_id, participante_id, tipo, delta_puntos, saldo_anterior, saldo_nuevo, operador_id, nota, created_at)
                VALUES (?, ?, 'AJUSTE_ADMIN', ?, ?, ?, ?, ?, ?)
                """,
                (feria_id, participante_id, delta_puntos, saldo_ant, saldo_nuevo, admin_id, motivo, utc_now_iso()),
            )
            part_act = conn.execute("SELECT * FROM participantes WHERE id = ?", (participante_id,)).fetchone()
            return dict(part_act)

    # -------------------------------------------------------------------------
    # DASHBOARD, AUDITORÍA Y CONSULTA PÚBLICA
    # -------------------------------------------------------------------------
    def obtener_resumen_feria(self, feria_id: int) -> Dict[str, Any]:
        with self.read_conn() as conn:
            total_participantes = conn.execute(
                "SELECT COUNT(*) FROM participantes WHERE feria_id = ?", (feria_id,)
            ).fetchone()[0]
            puntos_emitidos = conn.execute(
                """
                SELECT COALESCE(SUM(delta_puntos), 0)
                FROM movimientos_puntos
                WHERE feria_id = ? AND tipo IN ('BONO_REGISTRO', 'GANADO_JUEGO', 'AJUSTE_ADMIN')
                """,
                (feria_id,),
            ).fetchone()[0]
            puntos_circulacion = conn.execute(
                "SELECT COALESCE(SUM(saldo_puntos), 0) FROM participantes WHERE feria_id = ?",
                (feria_id,),
            ).fetchone()[0]
            total_redenciones = conn.execute(
                "SELECT COUNT(*) FROM redenciones WHERE feria_id = ? AND estado = 'COMPLETADA'",
                (feria_id,),
            ).fetchone()[0]
            puntos_redimidos = conn.execute(
                "SELECT COALESCE(SUM(total_puntos), 0) FROM redenciones WHERE feria_id = ? AND estado = 'COMPLETADA'",
                (feria_id,),
            ).fetchone()[0]

            alertas_stock = conn.execute(
                """
                SELECT id, nombre, stock_actual, stock_minimo, costo_puntos
                FROM premios
                WHERE feria_id = ? AND activo = 1 AND stock_actual <= stock_minimo
                ORDER BY stock_actual ASC
                """,
                (feria_id,),
            ).fetchall()

            ultimas_redenciones = conn.execute(
                """
                SELECT r.id, r.total_puntos, r.estado, r.created_at,
                       p.nombre AS participante_nombre, p.cedula AS participante_cedula,
                       u.nombre_mostrar AS operador_nombre
                FROM redenciones r
                JOIN participantes p ON p.id = r.participante_id
                JOIN usuarios u ON u.id = r.operador_id
                WHERE r.feria_id = ?
                ORDER BY r.id DESC
                LIMIT 15
                """,
                (feria_id,),
            ).fetchall()
            reds = []
            for r in ultimas_redenciones:
                rd = dict(r)
                its = conn.execute(
                    "SELECT nombre_premio, cantidad, subtotal_puntos FROM redencion_items WHERE redencion_id = ?",
                    (r["id"],),
                ).fetchall()
                aps = conn.execute(
                    """
                    SELECT p.nombre, p.cedula, ra.puntos_aportados
                    FROM redencion_aportes ra
                    JOIN participantes p ON p.id = ra.participante_id
                    WHERE ra.redencion_id = ?
                    """,
                    (r["id"],),
                ).fetchall()
                rd["items"] = [dict(i) for i in its]
                rd["aportantes"] = [dict(a) for a in aps]
                reds.append(rd)

            ultimos_movimientos = conn.execute(
                """
                SELECT m.id, m.tipo, m.delta_puntos, m.saldo_nuevo, m.nota, m.created_at,
                       p.nombre AS participante_nombre, p.cedula AS participante_cedula,
                       u.nombre_mostrar AS operador_nombre
                FROM movimientos_puntos m
                JOIN participantes p ON p.id = m.participante_id
                JOIN usuarios u ON u.id = m.operador_id
                WHERE m.feria_id = ?
                ORDER BY m.id DESC
                LIMIT 25
                """,
                (feria_id,),
            ).fetchall()

            return {
                "total_participantes": total_participantes,
                "puntos_emitidos": puntos_emitidos,
                "puntos_redimidos": puntos_redimidos,
                "puntos_circulacion": puntos_circulacion,
                "total_redenciones": total_redenciones,
                "alertas_stock": [dict(a) for a in alertas_stock],
                "ultimas_redenciones": reds,
                "ultimos_movimientos": [dict(m) for m in ultimos_movimientos],
            }

    def consultar_puntos_publico(self, feria_id: int, cedula: str) -> Optional[Dict[str, Any]]:
        ced_norm = normalizar_cedula(cedula)
        if len(ced_norm) < 3:
            return None
        with self.read_conn() as conn:
            p = conn.execute(
                "SELECT id, cedula, nombre, saldo_puntos FROM participantes WHERE feria_id = ? AND cedula = ? AND activo = 1",
                (feria_id, ced_norm),
            ).fetchone()
            if not p:
                return None
            movs = conn.execute(
                """
                SELECT tipo, delta_puntos, saldo_nuevo, nota, created_at
                FROM movimientos_puntos
                WHERE feria_id = ? AND participante_id = ?
                ORDER BY id DESC
                LIMIT 15
                """,
                (feria_id, p["id"]),
            ).fetchall()
            return {
                "cedula": p["cedula"],
                "nombre": p["nombre"],
                "saldo_puntos": p["saldo_puntos"],
                "movimientos": [dict(m) for m in movs],
            }

    def configurar_pantalla_gigante(
        self,
        feria_id: int,
        pantalla_mensaje: Optional[str] = None,
        pantalla_juego_id: Optional[int] = None,
        pantalla_modo_ranking: Optional[str] = None,
    ) -> Dict[str, Any]:
        with self.atomic() as conn:
            actual = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            if not actual:
                raise ValueError("Sesión de feria no encontrada.")
            msg = actual["pantalla_mensaje"] if pantalla_mensaje is None else (pantalla_mensaje or "").strip()[:180]
            modo = actual["pantalla_modo_ranking"] if pantalla_modo_ranking is None else pantalla_modo_ranking
            if modo not in ("SALDO", "GANADOS"):
                modo = "SALDO"

            if pantalla_juego_id is None:
                jid = actual["pantalla_juego_id"]
            elif int(pantalla_juego_id) <= 0:
                jid = None
            else:
                existe_j = conn.execute(
                    "SELECT id FROM juegos WHERE id = ? AND feria_id = ? AND activo = 1",
                    (int(pantalla_juego_id), feria_id),
                ).fetchone()
                jid = existe_j["id"] if existe_j else None

            conn.execute(
                """
                UPDATE sesiones_feria
                SET pantalla_mensaje = ?, pantalla_juego_id = ?, pantalla_modo_ranking = ?
                WHERE id = ?
                """,
                (msg, jid, modo, feria_id),
            )
            row = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            return dict(row)

    def obtener_datos_pantalla_gigante(self, feria_id: int) -> Dict[str, Any]:
        """
        Retorna los datos públicos para la Pantalla Gigante / Lienzo de Feria:
        - Logo, Nombre y Lema de la Feria + anuncio opcional / juego destacado.
        - Ranking Top 10: EXCLUSIVAMENTE Nombre y Puntos (sin exponer jamás la cédula).
        - Contador total y detalle de premios restantes en la Tienda de Regalos.
        """
        with self.read_conn() as conn:
            feria = conn.execute("SELECT * FROM sesiones_feria WHERE id = ?", (feria_id,)).fetchone()
            if not feria:
                return {}

            modo_ranking = feria["pantalla_modo_ranking"] if "pantalla_modo_ranking" in feria.keys() else "SALDO"

            if modo_ranking == "GANADOS":
                rows_rank = conn.execute(
                    """
                    SELECT p.nombre,
                           COALESCE((
                               SELECT SUM(m.delta_puntos)
                               FROM movimientos_puntos m
                               WHERE m.participante_id = p.id
                                 AND m.tipo IN ('BONO_REGISTRO', 'GANADO_JUEGO', 'AJUSTE_ADMIN')
                           ), 0) AS puntos
                    FROM participantes p
                    WHERE p.feria_id = ? AND p.activo = 1
                    ORDER BY puntos DESC, p.saldo_puntos DESC, p.id ASC
                    LIMIT 10
                    """,
                    (feria_id,),
                ).fetchall()
            else:
                rows_rank = conn.execute(
                    """
                    SELECT p.nombre, p.saldo_puntos AS puntos
                    FROM participantes p
                    WHERE p.feria_id = ? AND p.activo = 1
                    ORDER BY p.saldo_puntos DESC, p.id ASC
                    LIMIT 10
                    """,
                    (feria_id,),
                ).fetchall()

            ranking = [
                {"posicion": idx + 1, "nombre": r["nombre"], "puntos": int(r["puntos"])}
                for idx, r in enumerate(rows_rank)
                if int(r["puntos"]) > 0
            ]

            premios_rows = conn.execute(
                """
                SELECT nombre, imagen_data, costo_puntos, stock_actual, stock_minimo
                FROM premios
                WHERE feria_id = ? AND activo = 1
                ORDER BY CASE WHEN stock_actual > 0 THEN 0 ELSE 1 END, costo_puntos DESC, id ASC
                """,
                (feria_id,),
            ).fetchall()

            total_premios_restantes = sum(int(pr["stock_actual"]) for pr in premios_rows)
            tipos_con_stock = sum(1 for pr in premios_rows if int(pr["stock_actual"]) > 0)

            juego_destacado = None
            jid = feria["pantalla_juego_id"] if "pantalla_juego_id" in feria.keys() else None
            if jid:
                jrow = conn.execute(
                    "SELECT nombre, descripcion, puntos_base, opciones_puntos, num_turnos, modo_puntaje FROM juegos WHERE id = ? AND feria_id = ? AND activo = 1",
                    (jid, feria_id),
                ).fetchone()
                if jrow:
                    juego_destacado = dict(jrow)

            total_participantes = conn.execute(
                "SELECT COUNT(*) FROM participantes WHERE feria_id = ? AND activo = 1",
                (feria_id,),
            ).fetchone()[0]

            return {
                "feria": {
                    "id": feria["id"],
                    "nombre": feria["nombre"],
                    "lema": feria["lema"],
                    "logo_data": feria["logo_data"],
                    "pantalla_mensaje": feria["pantalla_mensaje"] if "pantalla_mensaje" in feria.keys() else "",
                    "pantalla_modo_ranking": modo_ranking,
                    "pantalla_juego_id": jid,
                },
                "juego_destacado": juego_destacado,
                "ranking": ranking,
                "tienda": {
                    "total_unidades_restantes": total_premios_restantes,
                    "referencias_disponibles": tipos_con_stock,
                    "premios": [dict(pr) for pr in premios_rows],
                },
                "total_participantes": total_participantes,
                "updated_at": utc_now_iso(),
            }
