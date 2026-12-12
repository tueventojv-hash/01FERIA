/**
 * Enrutador HTTP de la API de App Feria para Netlify Functions
 * (equivalente a las rutas /api/* de app.py).
 */
import QRCode from "qrcode";
import * as db from "./db.mjs";
import {
  extraerParticipantesArchivo,
  generarPlantillaParticipantesXlsx,
  generarXlsxSimple,
} from "./excel.mjs";
import { guardarImagen, resolverImagenes } from "./store.mjs";
import { BizError, CooldownError, bad, toInt, validarImagenData } from "./utils.mjs";

const COOKIE_NAME = "feria_session";
const MAX_BODY_BYTES = 6 * 1024 * 1024;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'",
};

// Limitador de intentos de login (por instancia de la función)
const intentosLogin = new Map();
function permitirLogin(ip) {
  const ahora = Date.now();
  const hist = (intentosLogin.get(ip) || []).filter((t) => ahora - t < 60_000);
  if (hist.length >= 8) {
    intentosLogin.set(ip, hist);
    return false;
  }
  hist.push(ahora);
  intentosLogin.set(ip, hist);
  if (intentosLogin.size > 5000) intentosLogin.clear();
  return true;
}

async function json(payload, status = 200, extra = []) {
  await resolverImagenes(payload);
  const headers = new Headers({
    ...SEC_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  for (const [k, v] of extra) headers.append(k, v);
  return new Response(JSON.stringify(payload), { status, headers });
}

function bytes(contenido, contentType, extra = []) {
  const headers = new Headers({ ...SEC_HEADERS, "Content-Type": contentType });
  for (const [k, v] of extra) headers.append(k, v);
  return new Response(contenido, { status: 200, headers });
}

const err = (msg, status = 400, extra = {}) => json({ ok: false, error: msg, ...extra }, status);

function leerCookie(req) {
  const raw = req.headers.get("cookie") || "";
  for (const parte of raw.split(";")) {
    const idx = parte.indexOf("=");
    if (idx > -1 && parte.slice(0, idx).trim() === COOKIE_NAME) return decodeURIComponent(parte.slice(idx + 1).trim());
  }
  return "";
}

function esHttps(req, url) {
  const proto = (req.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  return proto === "https" || url.protocol === "https:";
}

function ipCliente(req, context) {
  return (
    context?.ip ||
    req.headers.get("x-nf-client-connection-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "local"
  );
}

function urlPublica(req, url) {
  const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || url.host || "").split(",")[0].trim();
  return `${esHttps(req, url) ? "https" : "http"}://${host}`;
}

export async function handle(req, context = {}) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const metodo = req.method.toUpperCase();
  const qs = url.searchParams;

  try {
    if (path === "/api/health") {
      return json({ ok: true, app: "AppFeria", plataforma: "netlify" }, 200, [["Access-Control-Allow-Origin", "*"]]);
    }

    let core = await db.getCore();
    const token = leerCookie(req);
    const sesionActual = () => (token ? db.obtenerSesion(core, token) : null);

    const resolverFeria = (sesion, body) => {
      if (sesion && sesion.usuario.rol === "LOGISTICO" && sesion.usuario.feria_asignada_id) {
        return db.feriaActiva(core, sesion.usuario.feria_asignada_id);
      }
      let candidato = 0;
      const rawQ = (qs.get("feria") || qs.get("feria_id") || "").trim();
      if (/^\d+$/.test(rawQ)) candidato = parseInt(rawQ, 10);
      if (!candidato) {
        const h = (req.headers.get("x-feria-id") || "").trim();
        if (/^\d+$/.test(h)) candidato = parseInt(h, 10);
      }
      if (!candidato && body && /^\d+$/.test(String(body.feria_id ?? ""))) candidato = parseInt(body.feria_id, 10);
      return db.feriaActiva(core, candidato);
    };

    // Devuelve la sesión o una Response de error
    const requerirAuth = (roles = ["ADMIN", "LOGISTICO"], verificarCsrf = false) => {
      const s = sesionActual();
      if (!s) return { error: err("Debes iniciar sesión para continuar.", 401) };
      if (!roles.includes(s.usuario.rol)) return { error: err("No tienes permisos para realizar esta acción.", 403) };
      if (verificarCsrf) {
        const csrf = (req.headers.get("x-csrf-token") || "").trim();
        if (!csrf || csrf !== s.csrf_token) {
          return { error: err("Token de seguridad (CSRF) inválido. Recarga la página.", 403) };
        }
      }
      return { sesion: s };
    };

    // ------------------------------------------------------------------ GET
    if (metodo === "GET") {
      if (path === "/api/bootstrap") {
        const s = sesionActual();
        const f = resolverFeria(s);
        return json({
          ok: true,
          feria: {
            id: f.id,
            nombre: f.nombre ?? "Feria",
            lema: f.lema ?? "",
            logo_data: f.logo_data ?? "",
            url_base_qr: f.url_base_qr ?? "",
            activa: f.activa ?? 1,
            pantalla_mensaje: f.pantalla_mensaje ?? "",
            pantalla_juego_id: f.pantalla_juego_id ?? null,
            pantalla_modo_ranking: f.pantalla_modo_ranking ?? "SALDO",
          },
          ferias_activas: db.listarFeriasActivasPublicas(core),
          url_red_local: urlPublica(req, url),
          autenticado: Boolean(s),
          usuario: s ? s.usuario : null,
          csrf_token: s ? s.csrf_token : null,
        });
      }

      if (path === "/api/qr.svg") {
        const texto = (qs.get("text") || "").trim();
        if (!texto) return err("Falta parámetro text.");
        const svg = await QRCode.toString(texto, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
        return bytes(svg, "image/svg+xml; charset=utf-8", [["Cache-Control", "private, max-age=300"]]);
      }

      if (path === "/api/publico/consulta") {
        const f = resolverFeria(null);
        const ced = (qs.get("cedula") || "").trim();
        const premios = (await db.listarPremios(f.id, true)).map((p) => ({
          id: p.id,
          nombre: p.nombre,
          descripcion: p.descripcion,
          imagen_data: p.imagen_data,
          costo_puntos: p.costo_puntos,
          disponible: p.stock_actual > 0,
          stock_actual: p.stock_actual,
        }));
        return json({
          ok: true,
          feria: { id: f.id, nombre: f.nombre },
          ferias_activas: db.listarFeriasActivasPublicas(core),
          buscado: Boolean(ced),
          participante: ced ? await db.consultarPuntosPublico(f.id, ced) : null,
          premios,
        });
      }

      if (path === "/api/publico/pantalla") {
        const f = resolverFeria(null);
        return json({ ok: true, pantalla: await db.obtenerDatosPantallaGigante(core, f.id) });
      }

      if (path === "/api/ferias") {
        const a = requerirAuth(["ADMIN"]);
        if (a.error) return a.error;
        return json({ ok: true, ferias: await db.listarFerias(core) });
      }

      if (path === "/api/usuarios") {
        const a = requerirAuth(["ADMIN"]);
        if (a.error) return a.error;
        return json({ ok: true, usuarios: db.listarUsuarios(core) });
      }

      if (path === "/api/resumen") {
        const a = requerirAuth(["ADMIN"]);
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        return json({ ok: true, resumen: await db.obtenerResumenFeria(core, f.id) });
      }

      if (path === "/api/juegos") {
        const a = requerirAuth();
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        return json({ ok: true, juegos: await db.listarJuegos(f.id, a.sesion.usuario.rol !== "ADMIN") });
      }

      if (path === "/api/stand/juego") {
        const a = requerirAuth();
        if (a.error) return a.error;
        const juego = await db.obtenerJuegoPorQr(core, (qs.get("qr_token") || "").trim());
        if (!juego) return err("Código QR de juego no encontrado.", 404);
        const asig = a.sesion.usuario.feria_asignada_id;
        if (a.sesion.usuario.rol === "LOGISTICO" && asig && juego.feria_id !== asig) {
          return err("Tu cuenta de logístico está asignada exclusivamente a otra feria.", 403);
        }
        if (!juego.feria_activa) return err("Este código QR pertenece a una sesión de feria pausada o cerrada.");
        if (!juego.activo) return err(`El juego '${juego.nombre}' se encuentra pausado.`);
        const recientes = await db.ultimosMovimientosJuego(core, juego.feria_id, juego.id, 8);
        return json({ ok: true, juego, recientes });
      }

      if (path === "/api/participantes") {
        const a = requerirAuth();
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        const limit = Math.min(100, Math.max(5, toInt(qs.get("limit"), 40) || 40));
        return json({ ok: true, participantes: await db.buscarParticipantes(f.id, qs.get("q") || "", limit) });
      }

      if (path === "/api/participantes/detalle") {
        const a = requerirAuth();
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        const det = await db.obtenerParticipanteDetalle(core, f.id, toInt(qs.get("id"), 0));
        if (!det) return err("Participante no encontrado.", 404);
        return json({ ok: true, participante: det });
      }

      if (path === "/api/participantes/plantilla.xlsx") {
        const a = requerirAuth(["ADMIN"]);
        if (a.error) return a.error;
        return bytes(generarPlantillaParticipantesXlsx(), XLSX_TYPE, [
          ["Content-Disposition", 'attachment; filename="plantilla_participantes_feria.xlsx"'],
        ]);
      }

      if (path === "/api/participantes/exportar.xlsx") {
        const a = requerirAuth(["ADMIN"]);
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        const lista = await db.buscarParticipantes(f.id, "", 100000);
        const filas = [["Cedula", "Nombre", "SaldoPuntos", "Origen", "FechaRegistro"]];
        for (const p of lista) filas.push([p.cedula, p.nombre, p.saldo_puntos, p.origen, p.created_at]);
        return bytes(generarXlsxSimple("ParticipantesFeria", filas), XLSX_TYPE, [
          ["Content-Disposition", 'attachment; filename="reporte_participantes_puntos.xlsx"'],
        ]);
      }

      if (path === "/api/premios") {
        const a = requerirAuth();
        if (a.error) return a.error;
        const f = resolverFeria(a.sesion);
        return json({ ok: true, premios: await db.listarPremios(f.id, a.sesion.usuario.rol !== "ADMIN") });
      }

      return err("Ruta API no encontrada.", 404);
    }

    if (metodo !== "POST" && metodo !== "PUT") return err(`Método ${metodo} no soportado.`, 405);

    // ------------------------------------------------------------- POST/PUT
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf-8") > MAX_BODY_BYTES) {
      throw bad("El tamaño de los datos supera el límite permitido (6 MB).");
    }
    let body = {};
    if (rawText) {
      try {
        body = JSON.parse(rawText);
      } catch {
        throw bad("Formato JSON inválido.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("Se esperaba un objeto JSON.");
    }
    const secFlag = esHttps(req, url) ? "; Secure" : "";

    // 1. Login y Logout
    if (path === "/api/auth/login" && metodo === "POST") {
      const ip = ipCliente(req, context);
      if (!permitirLogin(ip)) return err("Demasiados intentos fallidos. Espera 1 minuto e inténtalo de nuevo.", 429);
      const res = await db.autenticar(body.username || "", body.password || "");
      if (!res) return err("Usuario o contraseña incorrectos.", 401);
      intentosLogin.delete(ip);
      const cookie = `${COOKIE_NAME}=${res.token}; HttpOnly; Path=/; Max-Age=64800; SameSite=Lax${secFlag}`;
      return json({ ok: true, usuario: res.usuario, csrf_token: res.csrf_token }, 200, [["Set-Cookie", cookie]]);
    }

    if (path === "/api/auth/logout" && metodo === "POST") {
      const s = sesionActual();
      if (s) {
        const csrf = (req.headers.get("x-csrf-token") || "").trim();
        if (csrf !== s.csrf_token) return err("Token CSRF inválido.", 403);
        await db.cerrarSesion(s.token);
      }
      const clear = `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secFlag}`;
      return json({ ok: true }, 200, [["Set-Cookie", clear]]);
    }

    // 2. Sesiones de Feria
    if (path === "/api/ferias" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const actual = resolverFeria(a.sesion, body);
      const logo = validarImagenData(body.logo_data ?? "") || "";
      const nueva = await db.crearSesionFeria({
        nombre: body.nombre,
        lema: body.lema,
        logo_data: await guardarImagen(logo),
        url_base_qr: body.url_base_qr,
        copiar_juegos_y_premios: Boolean(body.copiar_juegos_y_premios),
        mantener_otras_activas: body.mantener_otras_activas === undefined ? true : Boolean(body.mantener_otras_activas),
        feria_origen_id: actual.id,
      });
      core = await db.getCore();
      return json({ ok: true, feria: nueva, ferias_activas: db.listarFeriasActivasPublicas(core) });
    }

    if (path === "/api/ferias/activa" && metodo === "PUT") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const actual = resolverFeria(a.sesion, body);
      const logo = "logo_data" in body ? await guardarImagen(validarImagenData(body.logo_data)) : null;
      const act = await db.actualizarFeriaActiva({
        nombre: body.nombre,
        lema: body.lema,
        logo_data: logo,
        url_base_qr: body.url_base_qr,
        feria_id: actual.id,
      });
      core = await db.getCore();
      return json({ ok: true, feria: act, ferias_activas: db.listarFeriasActivasPublicas(core) });
    }

    if (path === "/api/ferias/activar" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const act = await db.activarFeria(
        body.feria_id,
        body.activa === undefined ? true : Boolean(body.activa),
        body.mantener_otras_activas === undefined ? true : Boolean(body.mantener_otras_activas)
      );
      core = await db.getCore();
      return json({ ok: true, feria: act, ferias_activas: db.listarFeriasActivasPublicas(core) });
    }

    if (path === "/api/ferias/eliminar" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const res = await db.eliminarFeria(body.feria_id);
      core = await db.getCore();
      return json({ ok: true, resultado: res, ferias_activas: db.listarFeriasActivasPublicas(core) });
    }

    // 3. Usuarios / Logísticos
    if (path === "/api/usuarios" && (metodo === "POST" || metodo === "PUT")) {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const u = await db.crearOActualizarUsuario(body);
      return json({ ok: true, usuario: u });
    }

    if (path === "/api/usuarios/eliminar" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const res = await db.eliminarUsuario(body.usuario_id, a.sesion.usuario.id);
      return json({ ok: true, resultado: res });
    }

    // 4. Juegos, QR y Pantalla Gigante
    if (path === "/api/pantalla/config" && (metodo === "POST" || metodo === "PUT")) {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const act = await db.configurarPantallaGigante(f.id, {
        pantalla_mensaje: "pantalla_mensaje" in body ? body.pantalla_mensaje : null,
        pantalla_juego_id: body.pantalla_juego_id ?? null,
        pantalla_modo_ranking: "pantalla_modo_ranking" in body ? body.pantalla_modo_ranking : null,
      });
      return json({ ok: true, feria: act });
    }

    if (path === "/api/juegos" && (metodo === "POST" || metodo === "PUT")) {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const j = await db.guardarJuego(f.id, { ...body, juego_id: body.id });
      return json({ ok: true, juego: j });
    }

    if (path === "/api/juegos/regenerar-qr" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      return json({ ok: true, juego: await db.regenerarQrJuego(f.id, body.juego_id) });
    }

    if (path === "/api/stand/asignar" && metodo === "POST") {
      const a = requerirAuth(["ADMIN", "LOGISTICO"], true);
      if (a.error) return a.error;
      const asig = a.sesion.usuario.feria_asignada_id;
      if (a.sesion.usuario.rol === "LOGISTICO" && asig && db.feriaIdDeQr(body.qr_token) !== asig) {
        return err("Tu cuenta de logístico está asignada exclusivamente a otra feria.", 403);
      }
      try {
        const res = await db.asignarPuntosJuego(core, {
          qr_token: body.qr_token,
          operador_id: a.sesion.usuario.id,
          participante_id: body.participante_id,
          participantes_ids: Array.isArray(body.participantes_ids) ? body.participantes_ids : null,
          modo_reparto_grupo: body.modo_reparto_grupo || "DIVIDIR",
          cedula: body.cedula,
          nombre: body.nombre,
          puntos: body.puntos,
          detalle_turnos: Array.isArray(body.detalle_turnos) ? body.detalle_turnos : null,
          forzar_cooldown: Boolean(body.forzar_cooldown),
          idempotency_key: body.idempotency_key,
        });
        return json({ ok: true, resultado: res });
      } catch (e) {
        if (e instanceof CooldownError) return err(e.message, 409, { cooldown: true });
        throw e;
      }
    }

    // 5. Participantes y Excel
    if (path === "/api/participantes" && metodo === "POST") {
      const a = requerirAuth(["ADMIN", "LOGISTICO"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const p = await db.registrarParticipante(f.id, {
        cedula: body.cedula,
        nombre: body.nombre,
        operador_id: a.sesion.usuario.id,
        puntos_iniciales: a.sesion.usuario.rol === "ADMIN" ? toInt(body.puntos_iniciales, 0) : 0,
        origen: "SITIO",
      });
      return json({ ok: true, participante: p });
    }

    if (path === "/api/participantes" && metodo === "PUT") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      return json({ ok: true, participante: await db.actualizarParticipante(f.id, body.id, body.cedula, body.nombre) });
    }

    if (path === "/api/participantes/eliminar" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      return json({ ok: true, resultado: await db.eliminarParticipante(f.id, body.participante_id) });
    }

    if (path === "/api/participantes/importar-excel" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const b64 = body.content_base64 || "";
      if (!b64) throw bad("No se recibió el contenido del archivo Excel/CSV.");
      const archivo = new Uint8Array(Buffer.from(b64, "base64"));
      const registros = extraerParticipantesArchivo(body.filename || "archivo.xlsx", archivo);
      const reporte = await db.importarLoteParticipantes(f.id, registros, a.sesion.usuario.id);
      return json({ ok: true, reporte });
    }

    if (path === "/api/participantes/ajustar-puntos" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const p = await db.ajustarPuntosAdmin(f.id, body.participante_id, body.delta_puntos, body.motivo, a.sesion.usuario.id);
      return json({ ok: true, participante: p });
    }

    // 6. Premios e Inventario
    if (path === "/api/premios" && (metodo === "POST" || metodo === "PUT")) {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const img = "imagen_data" in body ? await guardarImagen(validarImagenData(body.imagen_data)) : null;
      const pr = await db.guardarPremio(f.id, { ...body, imagen_data: img, premio_id: body.id });
      return json({ ok: true, premio: pr });
    }

    if (path === "/api/premios/reabastecer" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      return json({ ok: true, premio: await db.reabastecerPremio(f.id, body.premio_id, body.cantidad) });
    }

    // 7. Redención Individual o Grupal ("Vaca de Puntos")
    if (path === "/api/redenciones" && metodo === "POST") {
      const a = requerirAuth(["ADMIN", "LOGISTICO"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      const res = await db.redimirPremios(f.id, {
        participante_id: body.participante_id,
        items: body.items,
        operador_id: a.sesion.usuario.id,
        idempotency_key: body.idempotency_key,
        aportes: Array.isArray(body.aportes) ? body.aportes : null,
      });
      return json({ ok: true, redencion: res });
    }

    if (path === "/api/redenciones/anular" && metodo === "POST") {
      const a = requerirAuth(["ADMIN"], true);
      if (a.error) return a.error;
      const f = resolverFeria(a.sesion, body);
      return json({ ok: true, resultado: await db.anularRedencion(f.id, body.redencion_id, a.sesion.usuario.id) });
    }

    return err("Ruta no encontrada.", 404);
  } catch (e) {
    if (e instanceof BizError) return err(e.message, 400);
    if (e instanceof CooldownError) return err(e.message, 409, { cooldown: true });
    if (e instanceof TypeError || e instanceof SyntaxError) return err("Datos inválidos en la petición.", 400);
    console.error("[ERROR INTERNO]", e);
    return err("Ocurrió un error interno en el servidor.", 500, {
      codigo_error: e && e.name ? String(e.name) : "ErrorInterno",
    });
  }
}
