/**
 * Motor de datos de App Feria para Netlify (equivalente a backend/database.py).
 * Documentos:
 *   - "core": ferias, usuarios (admin/logísticos) y sesiones de acceso.
 *   - "feria-<id>": juegos, premios, participantes, libro mayor de puntos y redenciones de esa feria.
 * Cada operación de puntos/canje se ejecuta como transacción atómica (ver store.mjs).
 */
import { NO_WRITE, deleteDoc, readDoc, transact } from "./store.mjs";
import {
  CooldownError,
  bad,
  generateToken,
  hashPassword,
  normalizarCedula,
  toInt,
  utcNowIso,
  validarUrlBaseQr,
  verifyPassword,
} from "./utils.mjs";

const CORE = "core";
const feriaKey = (id) => `feria-${id}`;
const LEMA_DEFECTO = "¡Participa en los juegos, acumula puntos y reclama premios!";
const noWrite = (value) => ({ [NO_WRITE]: true, value });
const copia = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
const porNombre = (a, b) => a.nombre.toLowerCase().localeCompare(b.nombre.toLowerCase());

function nuevaFeria(id, nombre, lema, logo, url, now) {
  return {
    id,
    nombre,
    lema,
    logo_data: logo || "",
    url_base_qr: url || "",
    activa: 1,
    created_at: now,
    pantalla_mensaje: "",
    pantalla_juego_id: null,
    pantalla_modo_ranking: "SALDO",
  };
}

function initCore() {
  const now = utcNowIso();
  const adminPass = (process.env.ADMIN_INITIAL_PASSWORD || "admin123").trim() || "admin123";
  const logPass = (process.env.LOGISTICO_INITIAL_PASSWORD || "feria123").trim() || "feria123";
  return {
    version: 1,
    seq: { feria: 1, usuario: 2 },
    ferias: [nuevaFeria(1, "Mi Gran Feria", LEMA_DEFECTO, "", "", now)],
    usuarios: [
      {
        id: 1,
        username: "admin",
        nombre_mostrar: "Administrador Principal",
        password_hash: hashPassword(adminPass),
        rol: "ADMIN",
        activo: 1,
        feria_asignada_id: null,
        created_at: now,
      },
      {
        id: 2,
        username: "logistico",
        nombre_mostrar: "Logístico General",
        password_hash: hashPassword(logPass),
        rol: "LOGISTICO",
        activo: 1,
        feria_asignada_id: null,
        created_at: now,
      },
    ],
    sesiones: [],
  };
}

function initFeriaDoc() {
  return {
    seq: { juego: 0, premio: 0, participante: 0, mov: 0, red: 0 },
    juegos: [],
    premios: [],
    participantes: [],
    movimientos: [],
    redenciones: [],
  };
}

export async function getCore() {
  const core = await readDoc(CORE, () => null);
  if (core) return core;
  return transact(CORE, initCore, (doc) => doc);
}

const leerFeriaDoc = (feriaId) => readDoc(feriaKey(feriaId), initFeriaDoc);
const txFeria = (feriaId, fn) => transact(feriaKey(feriaId), initFeriaDoc, fn);
const txCore = (fn) => transact(CORE, initCore, fn);

function nombreOperador(core, id) {
  const u = core.usuarios.find((x) => x.id === id);
  return u ? u.nombre_mostrar : "Operador eliminado";
}

function pushMov(doc, feriaId, m) {
  doc.seq.mov += 1;
  const mov = {
    id: doc.seq.mov,
    feria_id: feriaId,
    participante_id: m.participante_id,
    tipo: m.tipo,
    delta_puntos: m.delta_puntos,
    saldo_anterior: m.saldo_anterior,
    saldo_nuevo: m.saldo_nuevo,
    juego_id: m.juego_id ?? null,
    redencion_id: m.redencion_id ?? null,
    operador_id: m.operador_id,
    nota: m.nota || "",
    idempotency_key: m.idempotency_key ?? null,
    created_at: m.created_at,
  };
  doc.movimientos.push(mov);
  return mov;
}

// ---------------------------------------------------------------------------
// SESIONES DE FERIA (NOMBRE, LOGO, MULTI-FERIA SIMULTÁNEA Y ELIMINACIÓN)
// ---------------------------------------------------------------------------
export function feriaActiva(core, feriaId) {
  let f = null;
  const id = toInt(feriaId, 0);
  if (id > 0) f = core.ferias.find((x) => x.id === id);
  if (!f) {
    const activas = core.ferias.filter((x) => x.activa).sort((a, b) => b.id - a.id);
    f = activas[0];
  }
  if (!f) f = [...core.ferias].sort((a, b) => b.id - a.id)[0];
  return f ? { ...f } : {};
}

export function listarFeriasActivasPublicas(core) {
  return core.ferias
    .filter((f) => f.activa)
    .sort((a, b) => b.id - a.id)
    .map((f) => ({
      id: f.id,
      nombre: f.nombre,
      lema: f.lema,
      logo_data: f.logo_data,
      url_base_qr: f.url_base_qr,
      activa: f.activa,
      pantalla_mensaje: f.pantalla_mensaje,
      pantalla_juego_id: f.pantalla_juego_id,
      pantalla_modo_ranking: f.pantalla_modo_ranking,
    }));
}

export async function listarFerias(core) {
  const ordenadas = [...core.ferias].sort((a, b) => b.activa - a.activa || b.id - a.id);
  return Promise.all(
    ordenadas.map(async (f) => {
      const doc = await leerFeriaDoc(f.id);
      return {
        ...f,
        total_participantes: doc.participantes.length,
        total_juegos: doc.juegos.length,
        total_premios: doc.premios.length,
      };
    })
  );
}

export async function crearSesionFeria(o) {
  const nombre = String(o.nombre || "").trim();
  if (!nombre) throw bad("El nombre de la feria es obligatorio.");
  const url = validarUrlBaseQr(o.url_base_qr);
  const now = utcNowIso();
  let anteriorId = null;

  const nueva = await txCore((core) => {
    let anterior = null;
    if (o.feria_origen_id) anterior = core.ferias.find((f) => f.id === toInt(o.feria_origen_id));
    else anterior = core.ferias.filter((f) => f.activa).sort((a, b) => b.id - a.id)[0];
    anteriorId = anterior ? anterior.id : null;
    if (!o.mantener_otras_activas) core.ferias.forEach((f) => (f.activa = 0));
    core.seq.feria += 1;
    const f = nuevaFeria(core.seq.feria, nombre, String(o.lema || "").trim(), o.logo_data || "", url, now);
    core.ferias.push(f);
    return { ...f };
  });

  if (o.copiar_juegos_y_premios && anteriorId) {
    const ant = await leerFeriaDoc(anteriorId);
    await txFeria(nueva.id, (doc) => {
      doc.juegos = [];
      doc.premios = [];
      doc.seq.juego = 0;
      doc.seq.premio = 0;
      for (const j of ant.juegos) {
        doc.seq.juego += 1;
        doc.juegos.push({
          ...j,
          id: doc.seq.juego,
          feria_id: nueva.id,
          qr_token: `${nueva.id}-${generateToken(16)}`,
          activo: 1,
          created_at: now,
        });
      }
      for (const pr of ant.premios) {
        doc.seq.premio += 1;
        doc.premios.push({
          ...pr,
          id: doc.seq.premio,
          feria_id: nueva.id,
          stock_actual: pr.stock_inicial,
          activo: 1,
          created_at: now,
        });
      }
      return true;
    });
  }
  return nueva;
}

export async function actualizarFeriaActiva(o) {
  const nombre = String(o.nombre || "").trim();
  if (!nombre) throw bad("El nombre de la feria es obligatorio.");
  const nuevaUrl = o.url_base_qr === null || o.url_base_qr === undefined ? null : validarUrlBaseQr(o.url_base_qr);
  return txCore((core) => {
    const id = toInt(o.feria_id, 0);
    let actual = id > 0 ? core.ferias.find((f) => f.id === id) : null;
    if (!actual) actual = core.ferias.filter((f) => f.activa).sort((a, b) => b.id - a.id)[0];
    if (!actual) throw bad("No se encontró la sesión de feria seleccionada.");
    actual.nombre = nombre;
    actual.lema = String(o.lema || "").trim();
    if (o.logo_data !== null && o.logo_data !== undefined) actual.logo_data = o.logo_data;
    if (nuevaUrl !== null) actual.url_base_qr = nuevaUrl;
    return { ...actual };
  });
}

export async function activarFeria(feriaId, activa = true, mantenerOtras = true) {
  const id = toInt(feriaId, 0);
  return txCore((core) => {
    const f = core.ferias.find((x) => x.id === id);
    if (!f) throw bad("La sesión de feria seleccionada no existe.");
    if (!activa) {
      const otras = core.ferias.filter((x) => x.activa && x.id !== id).length;
      if (otras === 0) throw bad("Debe quedar al menos una feria activa en el sistema.");
      f.activa = 0;
    } else {
      if (!mantenerOtras) core.ferias.forEach((x) => (x.activa = 0));
      f.activa = 1;
    }
    return { ...f };
  });
}

export async function eliminarFeria(feriaId) {
  const id = toInt(feriaId, 0);
  const now = utcNowIso();
  const res = await txCore((core) => {
    const existe = core.ferias.find((f) => f.id === id);
    if (!existe) throw bad("La feria que intentas eliminar no existe.");
    core.ferias = core.ferias.filter((f) => f.id !== id);
    core.usuarios.forEach((u) => {
      if (u.feria_asignada_id === id) u.feria_asignada_id = null;
    });
    if (core.ferias.length === 0) {
      core.seq.feria += 1;
      core.ferias.push(nuevaFeria(core.seq.feria, "Nueva Feria", LEMA_DEFECTO, "", "", now));
    } else if (!core.ferias.some((f) => f.activa)) {
      [...core.ferias].sort((a, b) => b.id - a.id)[0].activa = 1;
    }
    const siguiente = core.ferias.filter((f) => f.activa).sort((a, b) => b.id - a.id)[0];
    return { eliminada_nombre: existe.nombre, feria_siguiente: siguiente ? { ...siguiente } : {} };
  });
  await deleteDoc(feriaKey(id));
  return res;
}

// ---------------------------------------------------------------------------
// AUTENTICACIÓN Y USUARIOS (ADMIN / LOGÍSTICOS)
// ---------------------------------------------------------------------------
function usuarioPublico(core, u) {
  const f = u.feria_asignada_id ? core.ferias.find((x) => x.id === u.feria_asignada_id) : null;
  return {
    id: u.id,
    username: u.username,
    nombre_mostrar: u.nombre_mostrar,
    rol: u.rol,
    activo: u.activo,
    feria_asignada_id: u.feria_asignada_id,
    created_at: u.created_at,
    feria_asignada_nombre: f ? f.nombre : null,
  };
}

export async function autenticar(username, password) {
  const uname = String(username || "").trim().toLowerCase();
  const nowMs = Date.now();
  const nowIso = utcNowIso();
  const expires = new Date(nowMs + 18 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  await getCore();
  return txCore((core) => {
    const user = core.usuarios.find((u) => u.username.toLowerCase() === uname && u.activo);
    if (!user || !verifyPassword(password || "", user.password_hash)) return noWrite(null);
    core.sesiones = core.sesiones.filter((s) => s.expires_at >= nowIso);
    const token = generateToken(32);
    const csrf = generateToken(24);
    core.sesiones.push({ token, usuario_id: user.id, csrf_token: csrf, expires_at: expires, created_at: nowIso });
    return {
      token,
      csrf_token: csrf,
      usuario: {
        id: user.id,
        username: user.username,
        nombre_mostrar: user.nombre_mostrar,
        rol: user.rol,
        feria_asignada_id: user.feria_asignada_id,
      },
    };
  });
}

export function obtenerSesion(core, token) {
  if (!token) return null;
  const nowIso = utcNowIso();
  const s = core.sesiones.find((x) => x.token === token && x.expires_at >= nowIso);
  if (!s) return null;
  const u = core.usuarios.find((x) => x.id === s.usuario_id && x.activo);
  if (!u) return null;
  return {
    token: s.token,
    csrf_token: s.csrf_token,
    usuario: {
      id: u.id,
      username: u.username,
      nombre_mostrar: u.nombre_mostrar,
      rol: u.rol,
      feria_asignada_id: u.feria_asignada_id,
    },
  };
}

export async function cerrarSesion(token) {
  if (!token) return;
  await txCore((core) => {
    const antes = core.sesiones.length;
    core.sesiones = core.sesiones.filter((s) => s.token !== token);
    return core.sesiones.length === antes ? noWrite(null) : true;
  });
}

export function listarUsuarios(core) {
  return [...core.usuarios]
    .sort((a, b) => a.rol.localeCompare(b.rol) || a.id - b.id)
    .map((u) => usuarioPublico(core, u));
}

export async function crearOActualizarUsuario(o) {
  const uname = String(o.username || "").trim().toLowerCase().replace(/\s+/g, "");
  const nombre = String(o.nombre_mostrar || "").trim();
  const rol = o.rol || "LOGISTICO";
  if (!uname || uname.length < 3) throw bad("El usuario debe tener al menos 3 caracteres.");
  if (!nombre) throw bad("El nombre del operador es obligatorio.");
  if (!["ADMIN", "LOGISTICO"].includes(rol)) throw bad("Rol inválido.");
  const activo = o.activo === undefined ? true : Boolean(o.activo);
  const password = o.password ? String(o.password).trim() : "";
  const usuarioId = toInt(o.id, 0);
  let feriaAsig = toInt(o.feria_asignada_id, 0);
  feriaAsig = feriaAsig > 0 && rol === "LOGISTICO" ? feriaAsig : null;
  const hashNuevo = password ? hashPassword(password) : null;

  return txCore((core) => {
    if (feriaAsig && !core.ferias.some((f) => f.id === feriaAsig)) feriaAsig = null;
    let u;
    if (usuarioId) {
      u = core.usuarios.find((x) => x.id === usuarioId);
      if (!u) throw bad("Usuario no encontrado.");
      if (core.usuarios.some((x) => x.username.toLowerCase() === uname && x.id !== usuarioId)) {
        throw bad(`El usuario '${uname}' ya está en uso.`);
      }
      if (u.rol === "ADMIN" && (rol !== "ADMIN" || !activo)) {
        const otros = core.usuarios.filter((x) => x.rol === "ADMIN" && x.activo && x.id !== usuarioId).length;
        if (otros === 0) throw bad("Debe existir al menos un Administrador activo.");
      }
      if (password) {
        if (password.length < 4) throw bad("La contraseña debe tener al menos 4 caracteres.");
        u.password_hash = hashNuevo;
        core.sesiones = core.sesiones.filter((s) => s.usuario_id !== usuarioId);
      }
      u.username = uname;
      u.nombre_mostrar = nombre;
      u.rol = rol;
      u.activo = activo ? 1 : 0;
      u.feria_asignada_id = feriaAsig;
      if (!activo) core.sesiones = core.sesiones.filter((s) => s.usuario_id !== usuarioId);
    } else {
      if (!password || password.length < 4) throw bad("La contraseña debe tener al menos 4 caracteres.");
      if (core.usuarios.some((x) => x.username.toLowerCase() === uname)) throw bad(`El usuario '${uname}' ya existe.`);
      core.seq.usuario += 1;
      u = {
        id: core.seq.usuario,
        username: uname,
        nombre_mostrar: nombre,
        password_hash: hashNuevo,
        rol,
        activo: 1,
        feria_asignada_id: feriaAsig,
        created_at: utcNowIso(),
      };
      core.usuarios.push(u);
    }
    return usuarioPublico(core, u);
  });
}

export async function eliminarUsuario(usuarioId, adminActualId) {
  const uid = toInt(usuarioId, 0);
  if (uid === toInt(adminActualId, -1)) {
    throw bad("No puedes eliminar tu propia cuenta con la que tienes la sesión abierta.");
  }
  return txCore((core) => {
    const target = core.usuarios.find((u) => u.id === uid);
    if (!target) throw bad("El usuario seleccionado no existe.");
    if (target.rol === "ADMIN") {
      const otros = core.usuarios.filter((u) => u.rol === "ADMIN" && u.activo && u.id !== uid).length;
      if (otros === 0) throw bad("No se puede eliminar al único Administrador activo del sistema.");
    }
    core.sesiones = core.sesiones.filter((s) => s.usuario_id !== uid);
    core.usuarios = core.usuarios.filter((u) => u.id !== uid);
    // El historial contable se conserva intacto (aparecerá como "Operador eliminado").
    return { eliminado_username: target.username, eliminado_nombre: target.nombre_mostrar };
  });
}

// ---------------------------------------------------------------------------
// JUEGOS Y CÓDIGOS QR
// ---------------------------------------------------------------------------
export function feriaIdDeQr(token) {
  const m = /^(\d+)-/.exec(String(token || "").trim());
  return m ? parseInt(m[1], 10) : 0;
}

export async function listarJuegos(feriaId, soloActivos = false) {
  const doc = await leerFeriaDoc(feriaId);
  return doc.juegos
    .filter((j) => !soloActivos || j.activo)
    .sort((a, b) => b.activo - a.activo || a.id - b.id)
    .map((j) => {
      const movs = doc.movimientos.filter((m) => m.juego_id === j.id && m.delta_puntos > 0);
      return {
        ...j,
        veces_jugado: movs.length,
        puntos_entregados: movs.reduce((s, m) => s + m.delta_puntos, 0),
      };
    });
}

export async function obtenerJuegoPorQr(core, qrToken) {
  const tok = String(qrToken || "").trim();
  const fid = feriaIdDeQr(tok);
  const feria = fid ? core.ferias.find((f) => f.id === fid) : null;
  if (!feria) return null;
  const doc = await leerFeriaDoc(fid);
  const j = doc.juegos.find((x) => x.qr_token === tok);
  if (!j) return null;
  return { ...j, feria_nombre: feria.nombre, feria_logo: feria.logo_data, feria_activa: feria.activa };
}

export async function guardarJuego(feriaId, o) {
  const nombre = String(o.nombre || "").trim();
  if (!nombre) throw bad("El nombre del juego es obligatorio.");
  const puntosBase = toInt(o.puntos_base, 0);
  if (puntosBase <= 0) throw bad("Los puntos base del juego deben ser mayores a 0.");
  const cooldown = Math.max(0, toInt(o.cooldown_segundos, 45));
  const numTurnos = Math.min(20, Math.max(1, toInt(o.num_turnos, 3) || 3));
  const tamGrupo = Math.min(50, Math.max(1, toInt(o.tamano_grupo_sugerido, 1) || 1));
  const puntajeMax = Math.max(puntosBase, toInt(o.puntaje_maximo, 50000) || 50000);
  let modo = o.modo_puntaje || "TURNOS_Y_LIBRE";
  if (!["RAPIDO", "TURNOS", "LIBRE", "TURNOS_Y_LIBRE"].includes(modo)) modo = "TURNOS_Y_LIBRE";

  const opciones = [];
  if (o.opciones_puntos !== null && o.opciones_puntos !== undefined && String(o.opciones_puntos).trim() !== "") {
    for (let parte of String(o.opciones_puntos).replace(/;/g, ",").split(",")) {
      parte = parte.trim();
      if (/^\d+$/.test(parte)) {
        const v = String(parseInt(parte, 10));
        if (!opciones.includes(v)) opciones.push(v);
      }
    }
  }
  const campos = {
    nombre,
    descripcion: String(o.descripcion || "").trim(),
    puntos_base: puntosBase,
    opciones_puntos: opciones.join(","),
    cooldown_segundos: cooldown,
    modo_puntaje: modo,
    num_turnos: numTurnos,
    permite_puntaje_libre: o.permite_puntaje_libre === undefined || o.permite_puntaje_libre ? 1 : 0,
    puntaje_maximo: puntajeMax,
    tamano_grupo_sugerido: tamGrupo,
  };
  const juegoId = toInt(o.juego_id, 0);

  return txFeria(feriaId, (doc) => {
    let j;
    if (juegoId) {
      j = doc.juegos.find((x) => x.id === juegoId);
      if (!j) throw bad("Juego no encontrado en la feria activa.");
      Object.assign(j, campos, { activo: o.activo === undefined || o.activo ? 1 : 0 });
    } else {
      doc.seq.juego += 1;
      j = {
        id: doc.seq.juego,
        feria_id: feriaId,
        ...campos,
        qr_token: `${feriaId}-${generateToken(16)}`,
        activo: 1,
        created_at: utcNowIso(),
      };
      doc.juegos.push(j);
    }
    return { ...j };
  });
}

export async function regenerarQrJuego(feriaId, juegoId) {
  const jid = toInt(juegoId, 0);
  return txFeria(feriaId, (doc) => {
    const j = doc.juegos.find((x) => x.id === jid);
    if (!j) throw bad("Juego no encontrado.");
    j.qr_token = `${feriaId}-${generateToken(16)}`;
    return { ...j };
  });
}

// ---------------------------------------------------------------------------
// PARTICIPANTES (REGISTRO EN SITIO Y CARGA MASIVA EXCEL)
// ---------------------------------------------------------------------------
export async function buscarParticipantes(feriaId, query = "", limit = 30) {
  const doc = await leerFeriaDoc(feriaId);
  const qRaw = String(query || "").trim();
  if (!qRaw) {
    return [...doc.participantes].sort((a, b) => b.id - a.id).slice(0, limit).map((p) => ({ ...p }));
  }
  const qCed = normalizarCedula(qRaw);
  const qLow = qRaw.toLowerCase();
  const rank = (p) => (p.cedula === qCed ? 0 : qCed && p.cedula.startsWith(qCed) ? 1 : 2);
  return doc.participantes
    .filter((p) => (qCed !== "" && p.cedula.includes(qCed)) || p.nombre.toLowerCase().includes(qLow))
    .sort((a, b) => rank(a) - rank(b) || porNombre(a, b))
    .slice(0, limit)
    .map((p) => ({ ...p }));
}

export async function obtenerParticipanteDetalle(core, feriaId, participanteId) {
  const doc = await leerFeriaDoc(feriaId);
  const pid = toInt(participanteId, 0);
  const p = doc.participantes.find((x) => x.id === pid);
  if (!p) return null;
  const movs = doc.movimientos
    .filter((m) => m.participante_id === pid)
    .sort((a, b) => b.id - a.id)
    .slice(0, 50)
    .map((m) => ({
      ...m,
      juego_nombre: m.juego_id ? doc.juegos.find((j) => j.id === m.juego_id)?.nombre ?? null : null,
      operador_nombre: nombreOperador(core, m.operador_id),
    }));
  return { ...p, movimientos: movs };
}

export async function registrarParticipante(feriaId, o) {
  const ced = normalizarCedula(o.cedula);
  const nom = String(o.nombre || "").trim().split(/\s+/).filter(Boolean).join(" ");
  if (ced.length < 3) throw bad("Ingresa un número de cédula válido (mínimo 3 caracteres).");
  if (nom.length < 2) throw bad("Ingresa el nombre completo de la persona.");
  const ptsIni = Math.max(0, toInt(o.puntos_iniciales, 0));
  const now = utcNowIso();
  return txFeria(feriaId, (doc) => {
    const ex = doc.participantes.find((p) => p.cedula === ced);
    if (ex) {
      throw bad(`La cédula ${ced} ya está registrada a nombre de ${ex.nombre} (Saldo: ${ex.saldo_puntos} pts).`);
    }
    doc.seq.participante += 1;
    const p = {
      id: doc.seq.participante,
      feria_id: feriaId,
      cedula: ced,
      nombre: nom,
      saldo_puntos: ptsIni,
      origen: o.origen || "SITIO",
      activo: 1,
      created_at: now,
    };
    doc.participantes.push(p);
    if (ptsIni > 0) {
      pushMov(doc, feriaId, {
        participante_id: p.id,
        tipo: "BONO_REGISTRO",
        delta_puntos: ptsIni,
        saldo_anterior: 0,
        saldo_nuevo: ptsIni,
        operador_id: o.operador_id,
        nota: "Puntos iniciales al registrarse",
        created_at: now,
      });
    }
    return { ...p };
  });
}

export async function actualizarParticipante(feriaId, participanteId, cedula, nombre) {
  const ced = normalizarCedula(cedula);
  const nom = String(nombre || "").trim().split(/\s+/).filter(Boolean).join(" ");
  if (ced.length < 3 || nom.length < 2) throw bad("Cédula y nombre válidos son obligatorios.");
  const pid = toInt(participanteId, 0);
  return txFeria(feriaId, (doc) => {
    const conflicto = doc.participantes.find((p) => p.cedula === ced && p.id !== pid);
    if (conflicto) throw bad(`La cédula ${ced} ya pertenece a ${conflicto.nombre}.`);
    const p = doc.participantes.find((x) => x.id === pid);
    if (!p) throw bad("Participante no encontrado.");
    p.cedula = ced;
    p.nombre = nom;
    return { ...p };
  });
}

export async function eliminarParticipante(feriaId, participanteId) {
  const pid = toInt(participanteId, 0);
  if (pid <= 0) throw bad("Participante inválido.");
  return txFeria(feriaId, (doc) => {
    const target = doc.participantes.find((x) => x.id === pid);
    if (!target) throw bad("El participante seleccionado no existe en esta feria.");

    // 1. Eliminar movimientos de puntos de este participante
    doc.movimientos = doc.movimientos.filter((m) => m.participante_id !== pid);

    // 2. Ajustar o limpiar redenciones donde haya participado
    const redencionesLimpias = [];
    for (const r of doc.redenciones) {
      const tocada =
        r.participante_id === pid || (Array.isArray(r.aportes) && r.aportes.some((a) => a.participante_id === pid));
      if (!tocada) {
        redencionesLimpias.push(r);
        continue;
      }
      const restantes = Array.isArray(r.aportes) ? r.aportes.filter((a) => a.participante_id !== pid) : [];
      if (restantes.length > 0) {
        r.aportes = restantes;
        r.participante_id = restantes[0].participante_id;
        r.total_puntos = Math.max(
          1,
          restantes.reduce((s, a) => s + a.puntos_aportados, 0)
        );
        redencionesLimpias.push(r);
      } else {
        for (const m of doc.movimientos) {
          if (m.redencion_id === r.id) m.redencion_id = null;
        }
      }
    }
    doc.redenciones = redencionesLimpias;

    // 3. Eliminar el participante
    doc.participantes = doc.participantes.filter((x) => x.id !== pid);

    return {
      eliminado_id: pid,
      eliminado_nombre: target.nombre,
      eliminado_cedula: target.cedula,
    };
  });
}

export async function importarLoteParticipantes(feriaId, registros, operadorId) {
  const now = utcNowIso();
  return txFeria(feriaId, (doc) => {
    let creados = 0;
    let actualizados = 0;
    let duplicados = 0;
    const errores = [];
    const vistos = new Set();
    const porCedula = new Map(doc.participantes.map((p) => [p.cedula, p]));

    for (const item of registros) {
      const fila = item.fila ?? "?";
      const ced = normalizarCedula(item.cedula ?? "");
      const nom = String(item.nombre ?? "").trim().split(/\s+/).filter(Boolean).join(" ");
      let ptsIni = 0;
      const rawPts = String(item.puntos_iniciales ?? "").trim();
      if (rawPts) {
        const n = Number(rawPts.replace(",", "."));
        ptsIni = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
      }
      if (!ced && !nom) continue;
      if (ced.length < 3) {
        errores.push(`Fila ${fila}: Cédula inválida ('${item.cedula ?? ""}').`);
        continue;
      }
      if (nom.length < 2) {
        errores.push(`Fila ${fila}: Nombre vacío o inválido para cédula ${ced}.`);
        continue;
      }
      if (vistos.has(ced)) {
        duplicados += 1;
        continue;
      }
      vistos.add(ced);

      const ex = porCedula.get(ced);
      if (ex) {
        if (ex.nombre !== nom) ex.nombre = nom;
        actualizados += 1;
      } else {
        doc.seq.participante += 1;
        const p = {
          id: doc.seq.participante,
          feria_id: feriaId,
          cedula: ced,
          nombre: nom,
          saldo_puntos: ptsIni,
          origen: "EXCEL",
          activo: 1,
          created_at: now,
        };
        doc.participantes.push(p);
        porCedula.set(ced, p);
        if (ptsIni > 0) {
          pushMov(doc, feriaId, {
            participante_id: p.id,
            tipo: "BONO_REGISTRO",
            delta_puntos: ptsIni,
            saldo_anterior: 0,
            saldo_nuevo: ptsIni,
            operador_id: operadorId,
            nota: "Carga inicial desde Excel",
            created_at: now,
          });
        }
        creados += 1;
      }
    }
    return {
      creados,
      actualizados,
      duplicados_archivo: duplicados,
      errores: errores.slice(0, 30),
      total_errores: errores.length,
    };
  });
}

// ---------------------------------------------------------------------------
// ASIGNACIÓN DE PUNTOS POR JUEGO (INDIVIDUAL O GRUPAL TIPO BOLIRANA)
// ---------------------------------------------------------------------------
export async function asignarPuntosJuego(core, o) {
  const tok = String(o.qr_token || "").trim();
  const fid = feriaIdDeQr(tok);
  const feria = fid ? core.ferias.find((f) => f.id === fid) : null;
  if (!feria) throw bad("El código QR del juego no es válido o fue regenerado.");
  const nowMs = Date.now();
  const nowIso = utcNowIso();
  const idem = String(o.idempotency_key || "").trim() || null;
  const modoReparto = ["DIVIDIR", "CADA_UNO"].includes(o.modo_reparto_grupo) ? o.modo_reparto_grupo : "DIVIDIR";

  return txFeria(fid, (doc) => {
    const juego = doc.juegos.find((j) => j.qr_token === tok);
    if (!juego) throw bad("El código QR del juego no es válido o fue regenerado.");
    if (!feria.activa) throw bad("Este código QR pertenece a una sesión de feria archivada (inactiva).");
    if (!juego.activo) throw bad(`El juego '${juego.nombre}' está pausado actualmente.`);
    const juegoOut = { ...juego, feria_activa: feria.activa };

    let registradoEnSitio = false;
    const jugadores = [];
    const ids = [];
    if (Array.isArray(o.participantes_ids)) {
      for (const raw of o.participantes_ids) {
        const pid = toInt(raw, 0);
        if (pid > 0 && !ids.includes(pid)) ids.push(pid);
      }
    } else if (o.participante_id) {
      ids.push(toInt(o.participante_id, 0));
    }

    if (ids.length) {
      if (ids.length > 50) throw bad("El grupo no puede superar 50 participantes en una sola partida.");
      for (const pid of ids) {
        const p = doc.participantes.find((x) => x.id === pid);
        if (!p) throw bad("Uno de los participantes seleccionados no pertenece a esta feria.");
        jugadores.push(p);
      }
    } else {
      const ced = normalizarCedula(o.cedula);
      const nom = String(o.nombre || "").trim().split(/\s+/).filter(Boolean).join(" ");
      if (ced.length < 3) throw bad("Ingresa un número de cédula válido.");
      let p = doc.participantes.find((x) => x.cedula === ced);
      if (!p) {
        if (nom.length < 2) throw bad("Ingresa el nombre de la persona para registrarla.");
        doc.seq.participante += 1;
        p = {
          id: doc.seq.participante,
          feria_id: fid,
          cedula: ced,
          nombre: nom,
          saldo_puntos: 0,
          origen: "SITIO",
          activo: 1,
          created_at: nowIso,
        };
        doc.participantes.push(p);
        registradoEnSitio = true;
      }
      jugadores.push(p);
    }

    const num = jugadores.length;
    const esGrupal = num > 1;
    const idemCheck = idem && esGrupal ? `${idem}:p${jugadores[0].id}` : idem;

    if (idemCheck) {
      const prev = doc.movimientos.find((m) => m.idempotency_key === idemCheck);
      if (prev) {
        const primero = doc.participantes.find((p) => p.id === prev.participante_id);
        return noWrite({
          duplicado_idempotente: true,
          es_grupal: esGrupal,
          cantidad_jugadores: num,
          participante: { ...primero },
          participantes: jugadores.map((j) => ({ ...j })),
          puntos_asignados: prev.delta_puntos,
          total_puntos_repartidos: prev.delta_puntos * num,
          saldo_nuevo: prev.saldo_nuevo,
          juego: juegoOut,
        });
      }
    }

    const techo = toInt(juego.puntaje_maximo, 50000) || 50000;
    const puntajeMax = Math.max(techo, juego.puntos_base * Math.max(1, num), 50000);
    const permiteLibre = juego.permite_puntaje_libre === undefined ? true : Boolean(juego.permite_puntaje_libre);

    let bolsa;
    let desglose = "";
    if (Array.isArray(o.detalle_turnos) && o.detalle_turnos.length > 0) {
      if (o.detalle_turnos.length > 30) throw bad("Demasiados turnos enviados en una sola jugada.");
      const turnos = o.detalle_turnos.map((t) => toInt(t, 0));
      if (turnos.some((t) => t < 0)) throw bad("Los puntos de cada turno no pueden ser negativos.");
      bolsa = turnos.reduce((s, t) => s + t, 0);
      if (bolsa <= 0) throw bad("La suma de los turnos es 0 puntos. Selecciona al menos un acierto mayor a 0.");
      if (bolsa > puntajeMax) throw bad(`La suma (${bolsa} pts) supera el máximo permitido (${puntajeMax} pts).`);
      desglose = turnos.join(" + ");
    } else {
      bolsa = o.puntos !== null && o.puntos !== undefined && String(o.puntos) !== "" ? toInt(o.puntos, 0) : juego.puntos_base;
      if (bolsa <= 0) throw bad("La puntuación a asignar debe ser mayor a 0.");
      if (permiteLibre) {
        if (bolsa > puntajeMax) throw bad(`El puntaje (${bolsa} pts) supera el límite máximo (${puntajeMax} pts).`);
      } else {
        const validas = new Set([juego.puntos_base]);
        for (const x of String(juego.opciones_puntos || "").split(",")) {
          const v = parseInt(x.trim(), 10);
          if (v > 0) validas.add(v);
        }
        if (!validas.has(bolsa)) throw bad(`Puntaje no permitido para este juego (${bolsa}).`);
      }
    }

    let ptsPersona;
    let nota;
    if (esGrupal && modoReparto === "DIVIDIR") {
      ptsPersona = Math.floor(bolsa / num);
      if (ptsPersona <= 0) {
        throw bad(`La bolsa de ${bolsa} pts no alcanza para dividirse entre ${num} participantes (mínimo 1 pt por persona).`);
      }
      nota = `${juego.nombre} (Juego Grupal ${num} pers.: bolsa ${bolsa} -> +${ptsPersona} pts c/u)`;
    } else if (esGrupal) {
      ptsPersona = bolsa;
      nota = `${juego.nombre} (Grupo ${num} pers.: +${ptsPersona} pts c/u)`;
    } else {
      ptsPersona = bolsa;
      nota = desglose
        ? `${juego.nombre} (Turnos: ${desglose} = +${ptsPersona} pts)`
        : `Puntos ganados en ${juego.nombre}`;
    }

    const cooldown = toInt(juego.cooldown_segundos, 0);
    if (cooldown > 0 && !o.forzar_cooldown) {
      const limite = new Date(nowMs - cooldown * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      for (const jg of jugadores) {
        let reciente = null;
        for (const m of doc.movimientos) {
          if (
            m.participante_id === jg.id &&
            m.juego_id === juego.id &&
            m.tipo === "GANADO_JUEGO" &&
            m.created_at >= limite &&
            (!reciente || m.id > reciente.id)
          ) {
            reciente = m;
          }
        }
        if (reciente) {
          throw new CooldownError(
            `Ya se asignaron +${reciente.delta_puntos} pts de '${juego.nombre}' a ${jg.nombre} hace menos de ${cooldown} segundos.`
          );
        }
      }
    }

    const actualizados = [];
    const primerSaldoAnt = jugadores[0].saldo_puntos;
    for (const jg of jugadores) {
      const sAnt = jg.saldo_puntos;
      const sNuevo = sAnt + ptsPersona;
      jg.saldo_puntos = sNuevo;
      pushMov(doc, fid, {
        participante_id: jg.id,
        tipo: "GANADO_JUEGO",
        delta_puntos: ptsPersona,
        saldo_anterior: sAnt,
        saldo_nuevo: sNuevo,
        juego_id: juego.id,
        operador_id: o.operador_id,
        nota,
        idempotency_key: idem ? (esGrupal ? `${idem}:p${jg.id}` : idem) : null,
        created_at: nowIso,
      });
      actualizados.push({ ...jg });
    }

    return {
      registrado_en_sitio: registradoEnSitio,
      es_grupal: esGrupal,
      modo_reparto_grupo: modoReparto,
      cantidad_jugadores: num,
      bolsa_puntos: bolsa,
      participante: actualizados[0],
      participantes: actualizados,
      puntos_asignados: ptsPersona,
      total_puntos_repartidos: ptsPersona * num,
      saldo_anterior: primerSaldoAnt,
      saldo_nuevo: actualizados[0].saldo_puntos,
      juego: juegoOut,
    };
  });
}

export async function ultimosMovimientosJuego(core, feriaId, juegoId, limit = 8) {
  const doc = await leerFeriaDoc(feriaId);
  return doc.movimientos
    .filter((m) => m.juego_id === juegoId && m.tipo === "GANADO_JUEGO")
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((m) => {
      const p = doc.participantes.find((x) => x.id === m.participante_id);
      return {
        id: m.id,
        delta_puntos: m.delta_puntos,
        saldo_nuevo: m.saldo_nuevo,
        created_at: m.created_at,
        participante_nombre: p ? p.nombre : "",
        participante_cedula: p ? p.cedula : "",
        operador_nombre: nombreOperador(core, m.operador_id),
      };
    });
}

// ---------------------------------------------------------------------------
// INVENTARIO DE PREMIOS Y REDENCIÓN ATÓMICA EN TIENDA DE REGALOS
// ---------------------------------------------------------------------------
function unidadesRedimidas(doc, premioId) {
  let total = 0;
  for (const r of doc.redenciones) {
    if (r.estado !== "COMPLETADA") continue;
    for (const it of r.items) if (it.premio_id === premioId) total += it.cantidad;
  }
  return total;
}

export async function listarPremios(feriaId, soloActivos = false) {
  const doc = await leerFeriaDoc(feriaId);
  return doc.premios
    .filter((p) => !soloActivos || p.activo)
    .sort((a, b) => b.activo - a.activo || a.costo_puntos - b.costo_puntos || a.id - b.id)
    .map((p) => ({ ...p, unidades_redimidas: unidadesRedimidas(doc, p.id) }));
}

export async function guardarPremio(feriaId, o) {
  const nombre = String(o.nombre || "").trim();
  if (!nombre) throw bad("El nombre del premio/regalo es obligatorio.");
  const costo = toInt(o.costo_puntos, 0);
  if (costo <= 0) throw bad("El valor en puntos debe ser mayor a 0.");
  const stock = toInt(o.stock_actual, 0);
  if (stock < 0) throw bad("El inventario no puede ser negativo.");
  const stockMin = Math.max(0, toInt(o.stock_minimo, 5));
  const premioId = toInt(o.premio_id, 0);

  return txFeria(feriaId, (doc) => {
    let p;
    if (premioId) {
      p = doc.premios.find((x) => x.id === premioId);
      if (!p) throw bad("Premio no encontrado.");
      p.nombre = nombre;
      p.descripcion = String(o.descripcion || "").trim();
      if (o.imagen_data !== null && o.imagen_data !== undefined) p.imagen_data = o.imagen_data;
      p.costo_puntos = costo;
      p.stock_inicial = Math.max(p.stock_inicial, stock);
      p.stock_actual = stock;
      p.stock_minimo = stockMin;
      p.activo = o.activo === undefined || o.activo ? 1 : 0;
    } else {
      doc.seq.premio += 1;
      p = {
        id: doc.seq.premio,
        feria_id: feriaId,
        nombre,
        descripcion: String(o.descripcion || "").trim(),
        imagen_data: o.imagen_data || "",
        costo_puntos: costo,
        stock_inicial: stock,
        stock_actual: stock,
        stock_minimo: stockMin,
        activo: 1,
        created_at: utcNowIso(),
      };
      doc.premios.push(p);
    }
    return { ...p };
  });
}

export async function reabastecerPremio(feriaId, premioId, cantidad) {
  const cant = toInt(cantidad, 0);
  if (cant <= 0) throw bad("La cantidad a agregar debe ser mayor a 0.");
  const pid = toInt(premioId, 0);
  return txFeria(feriaId, (doc) => {
    const p = doc.premios.find((x) => x.id === pid);
    if (!p) throw bad("Premio no encontrado.");
    p.stock_actual += cant;
    p.stock_inicial += cant;
    return { ...p };
  });
}

export async function redimirPremios(feriaId, o) {
  const items = Array.isArray(o.items) ? o.items : [];
  if (!items.length) throw bad("Selecciona al menos un regalo para redimir.");
  const cantidades = new Map();
  for (const it of items) {
    if (!it || typeof it !== "object") throw bad("Formato de premios inválido.");
    const pid = toInt(it.premio_id, 0);
    const cant = toInt(it.cantidad, 1);
    if (cant <= 0) throw bad("La cantidad de cada premio debe ser mayor a 0.");
    cantidades.set(pid, (cantidades.get(pid) || 0) + cant);
  }
  const aportesMapBase = new Map();
  if (Array.isArray(o.aportes)) {
    for (const ap of o.aportes) {
      const apPid = toInt(ap?.participante_id, 0);
      const apPts = toInt(ap?.puntos, 0);
      if (apPts < 0) throw bad("Ningún aporte de puntos puede ser negativo.");
      if (apPid > 0 && apPts > 0) aportesMapBase.set(apPid, (aportesMapBase.get(apPid) || 0) + apPts);
    }
  }
  const nowIso = utcNowIso();
  const idem = String(o.idempotency_key || "").trim() || null;

  return txFeria(feriaId, (doc) => {
    const aportesMap = new Map(aportesMapBase);
    const detalle = [];
    let total = 0;
    for (const [premioId, cant] of cantidades) {
      const pr = doc.premios.find((x) => x.id === premioId && x.activo);
      if (!pr) throw bad("Uno de los regalos seleccionados ya no está disponible.");
      if (pr.stock_actual < cant) {
        throw bad(`Stock insuficiente para '${pr.nombre}' (Disponibles: ${pr.stock_actual}, solicitados: ${cant}).`);
      }
      const subtotal = pr.costo_puntos * cant;
      total += subtotal;
      detalle.push({
        premio_id: pr.id,
        nombre_premio: pr.nombre,
        cantidad: cant,
        costo_unitario: pr.costo_puntos,
        subtotal_puntos: subtotal,
      });
    }

    if (aportesMap.size === 0) {
      const pid = toInt(o.participante_id, 0);
      if (pid <= 0) throw bad("Selecciona al menos un participante para redimir.");
      aportesMap.set(pid, total);
    }
    const suma = [...aportesMap.values()].reduce((s, v) => s + v, 0);
    if (suma !== total) {
      throw bad(`La suma de los puntos aportados (${suma} pts) debe coincidir exactamente con el valor del canje (${total} pts).`);
    }

    const esGrupal = aportesMap.size > 1;
    const primerPid = [...aportesMap.keys()][0];
    const idemCheck = idem ? (esGrupal ? `${idem}:p${primerPid}` : idem) : null;

    if (idemCheck) {
      const prev = doc.movimientos.find((m) => m.idempotency_key === idemCheck);
      if (prev && prev.redencion_id) {
        const red = doc.redenciones.find((r) => r.id === prev.redencion_id);
        const its = red ? red.items.map((x) => ({ ...x })) : [];
        return noWrite({
          duplicado_idempotente: true,
          es_grupal: esGrupal,
          redencion_id: prev.redencion_id,
          participante: { ...doc.participantes.find((p) => p.id === primerPid) },
          aportantes: (red ? red.aportes : []).map((a) => {
            const p = doc.participantes.find((x) => x.id === a.participante_id) || {};
            return {
              participante_id: a.participante_id,
              puntos_aportados: a.puntos_aportados,
              nombre: p.nombre,
              cedula: p.cedula,
              saldo_puntos: p.saldo_puntos,
            };
          }),
          items: its,
          total_puntos: red ? red.total_puntos : 0,
          saldo_anterior: prev.saldo_anterior,
          saldo_nuevo: prev.saldo_nuevo,
          resumen: its.map((d) => `${d.cantidad}x ${d.nombre_premio}`).join(", "),
          created_at: prev.created_at,
        });
      }
    }

    const info = [];
    for (const [apPid, pts] of aportesMap) {
      const p = doc.participantes.find((x) => x.id === apPid && x.activo);
      if (!p) throw bad("Uno de los participantes seleccionados no pertenece a esta feria.");
      if (p.saldo_puntos < pts) {
        throw bad(
          `Puntos insuficientes para ${p.nombre}: tiene ${p.saldo_puntos} pts y se intentó aportar ${pts} pts (le faltan ${pts - p.saldo_puntos} pts).`
        );
      }
      info.push([p, pts]);
    }

    for (const det of detalle) {
      const pr = doc.premios.find((x) => x.id === det.premio_id);
      if (pr.stock_actual < det.cantidad) throw bad(`El premio '${det.nombre_premio}' acaba de agotarse.`);
      pr.stock_actual -= det.cantidad;
    }

    doc.seq.red += 1;
    const redId = doc.seq.red;
    const resumen = detalle.map((d) => `${d.cantidad}x ${d.nombre_premio}`).join(", ");
    const red = {
      id: redId,
      feria_id: feriaId,
      participante_id: primerPid,
      operador_id: o.operador_id,
      total_puntos: total,
      estado: "COMPLETADA",
      anulada_por_id: null,
      anulada_at: null,
      created_at: nowIso,
      items: detalle.map((d) => ({ ...d })),
      aportes: [],
    };
    doc.redenciones.push(red);

    const aportantes = [];
    const primerSaldoAnt = info[0][0].saldo_puntos;
    for (const [p, pts] of info) {
      const sAnt = p.saldo_puntos;
      if (sAnt < pts) throw bad(`Saldo insuficiente al confirmar el aporte de ${p.nombre}.`);
      const sNuevo = sAnt - pts;
      p.saldo_puntos = sNuevo;
      red.aportes.push({ participante_id: p.id, puntos_aportados: pts });
      pushMov(doc, feriaId, {
        participante_id: p.id,
        tipo: "REDENCION_PREMIO",
        delta_puntos: -pts,
        saldo_anterior: sAnt,
        saldo_nuevo: sNuevo,
        redencion_id: redId,
        operador_id: o.operador_id,
        nota: esGrupal
          ? `Canje Grupal #${redId} (${info.length} pers., aportó ${pts} de ${total} pts): ${resumen}`
          : `Canje #${redId}: ${resumen}`,
        idempotency_key: idem ? (esGrupal ? `${idem}:p${p.id}` : idem) : null,
        created_at: nowIso,
      });
      aportantes.push({
        id: p.id,
        nombre: p.nombre,
        cedula: p.cedula,
        puntos_aportados: pts,
        saldo_anterior: sAnt,
        saldo_puntos: sNuevo,
      });
    }

    const principal = doc.participantes.find((x) => x.id === primerPid);
    return {
      es_grupal: esGrupal,
      redencion_id: redId,
      participante: { ...principal },
      aportantes,
      items: detalle,
      total_puntos: total,
      saldo_anterior: primerSaldoAnt,
      saldo_nuevo: principal.saldo_puntos,
      resumen,
      created_at: nowIso,
    };
  });
}

export async function anularRedencion(feriaId, redencionId, adminId) {
  const rid = toInt(redencionId, 0);
  const nowIso = utcNowIso();
  return txFeria(feriaId, (doc) => {
    const red = doc.redenciones.find((r) => r.id === rid);
    if (!red) throw bad("Redención no encontrada.");
    if (red.estado === "ANULADA") throw bad("Esta redención ya había sido anulada.");
    for (const it of red.items) {
      const pr = doc.premios.find((x) => x.id === it.premio_id);
      if (pr) pr.stock_actual += it.cantidad;
    }
    const aportes = red.aportes && red.aportes.length
      ? red.aportes
      : [{ participante_id: red.participante_id, puntos_aportados: red.total_puntos }];
    let ultimo = 0;
    for (const ap of aportes) {
      const p = doc.participantes.find((x) => x.id === ap.participante_id);
      if (!p) continue;
      const sAnt = p.saldo_puntos;
      const sNuevo = sAnt + ap.puntos_aportados;
      ultimo = sNuevo;
      p.saldo_puntos = sNuevo;
      pushMov(doc, feriaId, {
        participante_id: p.id,
        tipo: "REVERSO_ADMIN",
        delta_puntos: ap.puntos_aportados,
        saldo_anterior: sAnt,
        saldo_nuevo: sNuevo,
        redencion_id: rid,
        operador_id: adminId,
        nota: `Anulación de Canje #${rid} (puntos y stock devueltos)`,
        created_at: nowIso,
      });
    }
    red.estado = "ANULADA";
    red.anulada_por_id = adminId;
    red.anulada_at = nowIso;
    return {
      redencion_id: rid,
      puntos_devueltos: red.total_puntos,
      aportantes_reembolsados: aportes.length,
      saldo_nuevo: ultimo,
    };
  });
}

export async function ajustarPuntosAdmin(feriaId, participanteId, deltaPuntos, motivo, adminId) {
  const delta = toInt(deltaPuntos, 0);
  if (delta === 0) throw bad("El ajuste de puntos no puede ser 0.");
  const mot = String(motivo || "").trim();
  if (mot.length < 3) throw bad("Escribe un motivo breve para la auditoría.");
  const pid = toInt(participanteId, 0);
  return txFeria(feriaId, (doc) => {
    const p = doc.participantes.find((x) => x.id === pid);
    if (!p) throw bad("Participante no encontrado.");
    const sAnt = p.saldo_puntos;
    const sNuevo = sAnt + delta;
    if (sNuevo < 0) throw bad(`El ajuste dejaría el saldo en negativo (${sNuevo} pts).`);
    p.saldo_puntos = sNuevo;
    pushMov(doc, feriaId, {
      participante_id: pid,
      tipo: "AJUSTE_ADMIN",
      delta_puntos: delta,
      saldo_anterior: sAnt,
      saldo_nuevo: sNuevo,
      operador_id: adminId,
      nota: mot,
      created_at: utcNowIso(),
    });
    return { ...p };
  });
}

// ---------------------------------------------------------------------------
// DASHBOARD, AUDITORÍA Y CONSULTA PÚBLICA
// ---------------------------------------------------------------------------
const TIPOS_EMITIDOS = new Set(["BONO_REGISTRO", "GANADO_JUEGO", "AJUSTE_ADMIN"]);

export async function obtenerResumenFeria(core, feriaId) {
  const doc = await leerFeriaDoc(feriaId);
  const partById = new Map(doc.participantes.map((p) => [p.id, p]));
  const completadas = doc.redenciones.filter((r) => r.estado === "COMPLETADA");
  return {
    total_participantes: doc.participantes.length,
    puntos_emitidos: doc.movimientos.filter((m) => TIPOS_EMITIDOS.has(m.tipo)).reduce((s, m) => s + m.delta_puntos, 0),
    puntos_redimidos: completadas.reduce((s, r) => s + r.total_puntos, 0),
    puntos_circulacion: doc.participantes.reduce((s, p) => s + p.saldo_puntos, 0),
    total_redenciones: completadas.length,
    alertas_stock: doc.premios
      .filter((p) => p.activo && p.stock_actual <= p.stock_minimo)
      .sort((a, b) => a.stock_actual - b.stock_actual)
      .map((p) => ({
        id: p.id,
        nombre: p.nombre,
        stock_actual: p.stock_actual,
        stock_minimo: p.stock_minimo,
        costo_puntos: p.costo_puntos,
      })),
    ultimas_redenciones: [...doc.redenciones]
      .sort((a, b) => b.id - a.id)
      .slice(0, 15)
      .map((r) => {
        const p = partById.get(r.participante_id) || {};
        return {
          id: r.id,
          total_puntos: r.total_puntos,
          estado: r.estado,
          created_at: r.created_at,
          participante_nombre: p.nombre,
          participante_cedula: p.cedula,
          operador_nombre: nombreOperador(core, r.operador_id),
          items: r.items.map((i) => ({
            nombre_premio: i.nombre_premio,
            cantidad: i.cantidad,
            subtotal_puntos: i.subtotal_puntos,
          })),
          aportantes: (r.aportes || []).map((a) => {
            const ap = partById.get(a.participante_id) || {};
            return { nombre: ap.nombre, cedula: ap.cedula, puntos_aportados: a.puntos_aportados };
          }),
        };
      }),
    ultimos_movimientos: [...doc.movimientos]
      .sort((a, b) => b.id - a.id)
      .slice(0, 25)
      .map((m) => {
        const p = partById.get(m.participante_id) || {};
        return {
          id: m.id,
          tipo: m.tipo,
          delta_puntos: m.delta_puntos,
          saldo_nuevo: m.saldo_nuevo,
          nota: m.nota,
          created_at: m.created_at,
          participante_nombre: p.nombre,
          participante_cedula: p.cedula,
          operador_nombre: nombreOperador(core, m.operador_id),
        };
      }),
  };
}

export async function consultarPuntosPublico(feriaId, cedula) {
  const ced = normalizarCedula(cedula);
  if (ced.length < 3) return null;
  const doc = await leerFeriaDoc(feriaId);
  const p = doc.participantes.find((x) => x.cedula === ced && x.activo);
  if (!p) return null;
  return {
    cedula: p.cedula,
    nombre: p.nombre,
    saldo_puntos: p.saldo_puntos,
    movimientos: doc.movimientos
      .filter((m) => m.participante_id === p.id)
      .sort((a, b) => b.id - a.id)
      .slice(0, 15)
      .map((m) => ({
        tipo: m.tipo,
        delta_puntos: m.delta_puntos,
        saldo_nuevo: m.saldo_nuevo,
        nota: m.nota,
        created_at: m.created_at,
      })),
  };
}

export async function configurarPantallaGigante(feriaId, o) {
  const doc = await leerFeriaDoc(feriaId);
  return txCore((core) => {
    const f = core.ferias.find((x) => x.id === feriaId);
    if (!f) throw bad("Sesión de feria no encontrada.");
    if (o.pantalla_mensaje !== null && o.pantalla_mensaje !== undefined) {
      f.pantalla_mensaje = String(o.pantalla_mensaje || "").trim().slice(0, 180);
    }
    if (o.pantalla_modo_ranking !== null && o.pantalla_modo_ranking !== undefined) {
      f.pantalla_modo_ranking = ["SALDO", "GANADOS"].includes(o.pantalla_modo_ranking) ? o.pantalla_modo_ranking : "SALDO";
    }
    if (o.pantalla_juego_id !== null && o.pantalla_juego_id !== undefined) {
      const jid = toInt(o.pantalla_juego_id, 0);
      if (jid <= 0) f.pantalla_juego_id = null;
      else f.pantalla_juego_id = doc.juegos.some((j) => j.id === jid && j.activo) ? jid : null;
    }
    return { ...f };
  });
}

export async function obtenerDatosPantallaGigante(core, feriaId) {
  const feria = core.ferias.find((f) => f.id === feriaId);
  if (!feria) return {};
  const doc = await leerFeriaDoc(feriaId);
  const modo = feria.pantalla_modo_ranking || "SALDO";
  const activos = doc.participantes.filter((p) => p.activo);

  let filas;
  if (modo === "GANADOS") {
    const ganados = new Map();
    for (const m of doc.movimientos) {
      if (TIPOS_EMITIDOS.has(m.tipo)) ganados.set(m.participante_id, (ganados.get(m.participante_id) || 0) + m.delta_puntos);
    }
    filas = activos
      .map((p) => ({ p, puntos: ganados.get(p.id) || 0 }))
      .sort((a, b) => b.puntos - a.puntos || b.p.saldo_puntos - a.p.saldo_puntos || a.p.id - b.p.id);
  } else {
    filas = activos.map((p) => ({ p, puntos: p.saldo_puntos })).sort((a, b) => b.puntos - a.puntos || a.p.id - b.p.id);
  }
  const ranking = filas
    .slice(0, 10)
    .map((r, idx) => ({ posicion: idx + 1, nombre: r.p.nombre, puntos: r.puntos }))
    .filter((r) => r.puntos > 0);

  const premios = doc.premios
    .filter((p) => p.activo)
    .sort((a, b) => (a.stock_actual > 0 ? 0 : 1) - (b.stock_actual > 0 ? 0 : 1) || b.costo_puntos - a.costo_puntos || a.id - b.id)
    .map((p) => ({
      nombre: p.nombre,
      imagen_data: p.imagen_data,
      costo_puntos: p.costo_puntos,
      stock_actual: p.stock_actual,
      stock_minimo: p.stock_minimo,
    }));

  let juegoDestacado = null;
  if (feria.pantalla_juego_id) {
    const j = doc.juegos.find((x) => x.id === feria.pantalla_juego_id && x.activo);
    if (j) {
      juegoDestacado = {
        nombre: j.nombre,
        descripcion: j.descripcion,
        puntos_base: j.puntos_base,
        opciones_puntos: j.opciones_puntos,
        num_turnos: j.num_turnos,
        modo_puntaje: j.modo_puntaje,
      };
    }
  }

  return {
    feria: {
      id: feria.id,
      nombre: feria.nombre,
      lema: feria.lema,
      logo_data: feria.logo_data,
      pantalla_mensaje: feria.pantalla_mensaje || "",
      pantalla_modo_ranking: modo,
      pantalla_juego_id: feria.pantalla_juego_id,
    },
    juego_destacado: juegoDestacado,
    ranking,
    tienda: {
      total_unidades_restantes: premios.reduce((s, p) => s + p.stock_actual, 0),
      referencias_disponibles: premios.filter((p) => p.stock_actual > 0).length,
      premios: copia(premios),
    },
    total_participantes: activos.length,
    updated_at: utcNowIso(),
  };
}
