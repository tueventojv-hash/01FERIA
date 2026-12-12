/* App Feria - Frontend SPA Seguro (100% compatible con CSP script-src 'self') */
(function () {
  "use strict";

  const state = {
    feria: { id: null, nombre: "Feria", lema: "", logo_data: "", url_base_qr: "" },
    feriasActivas: [],
    urlRedLocal: window.location.origin,
    autenticado: false,
    usuario: null,
    csrfToken: null,
    activeTab: "login",
    pendingQrToken: null,

    // Datos cargados en vistas
    feriasList: [],
    juegos: [],
    premios: [],
    participantes: [],
    usuarios: [],
    resumen: null,

    // Estado del Stand de Juego (QR - Individual y Grupal tipo Bolirana)
    standQrToken: "",
    standJuego: null,
    standRecientes: [],
    standQuery: "",
    standResultados: [],
    standGrupo: [], // Arreglo de participantes seleccionados (1 = Individual, 2+ = Grupal / Bolirana)
    standModoReparto: "DIVIDIR", // 'DIVIDIR' (reparte bolsa entre el grupo) o 'CADA_UNO'
    standTurnos: [], // Arreglo de puntos por turno, ej: [20, 50, null]
    standTurnoActivoIdx: 0,
    standPuntajeLibre: "",

    // Modo Pantalla Gigante en vivo
    modoPantallaGigante: false,
    modoConsultaQr: false,
    pantallaTimer: null,

    // Estado de la Tienda de Regalos (POS Canje Individual y Grupal "Vaca de Puntos")
    tiendaQuery: "",
    tiendaResultados: [],
    tiendaGrupo: [], // Arreglo de participantes que unen puntos (1 = Individual, 2+ = Grupal)
    tiendaAportes: {}, // { participante_id: puntos_aportados }
    carrito: {}, // { premio_id: cantidad }

    // Borradores temporales de imágenes en formularios
    tempFeriaLogo: null,
    tempNuevaFeriaLogo: "",
    tempPremioImg: null,
    ultimosRegistradosLogistico: [],
  };

  // Escapar HTML para evitar cualquier inyección XSS
  function esc(val) {
    if (val === null || val === undefined) return "";
    return String(val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeImgSrc(dataUrl) {
    if (!dataUrl) return "";
    const s = String(dataUrl).trim();
    if (/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(s)) return s;
    return "";
  }

  function generarIdempotencyKey() {
    return "idem_" + Date.now() + "_" + Math.random().toString(36).slice(2, 11);
  }

  function formatearFecha(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return d.toLocaleString("es-CO", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (_e) {
      return iso;
    }
  }

  function obtenerBaseUrlQr() {
    const custom = (state.feria.url_base_qr || "").trim().replace(/\/+$/, "");
    if (custom) return custom;
    return (state.urlRedLocal || window.location.origin).replace(/\/+$/, "");
  }

  function construirUrlQrJuego(qrToken) {
    return obtenerBaseUrlQr() + "/?juego=" + encodeURIComponent(qrToken);
  }

  function construirUrlPantallaGigante(feriaIdOverride) {
    const fid = feriaIdOverride || (state.feria && state.feria.id);
    return obtenerBaseUrlQr() + "/pantalla" + (fid ? "?feria=" + encodeURIComponent(fid) : "");
  }

  function construirUrlConsultaPublica(feriaIdOverride) {
    const fid = feriaIdOverride || (state.feria && state.feria.id);
    return obtenerBaseUrlQr() + "/?consulta=1" + (fid ? "&feria=" + encodeURIComponent(fid) : "");
  }

  async function copiarTextoPortapapeles(texto, mensajeExito) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(texto);
      } else {
        const ta = document.createElement("textarea");
        ta.value = texto;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      toast(mensajeExito || "Enlace copiado: " + texto, "success");
    } catch (_e) {
      window.prompt("Copia este enlace:", texto);
    }
  }

  function toast(msg, tipo) {
    const cont = document.getElementById("toast-container");
    if (!cont) return;
    const el = document.createElement("div");
    el.className = "toast toast-" + (tipo || "info");
    el.textContent = msg;
    cont.appendChild(el);
    setTimeout(function () {
      el.remove();
    }, 4200);
  }

  // Peticiones HTTP al servidor con manejo automático de CSRF y errores
  async function api(url, opts) {
    const options = opts || {};
    const method = options.method || "GET";
    const headers = Object.assign({ Accept: "application/json" }, options.headers || {});
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (method !== "GET" && state.csrfToken) {
      headers["X-CSRF-Token"] = state.csrfToken;
    }
    if (state.feria && state.feria.id && !headers["X-Feria-Id"]) {
      headers["X-Feria-Id"] = String(state.feria.id);
    }

    let resp;
    try {
      resp = await fetch(url, {
        method: method,
        headers: headers,
        credentials: "same-origin",
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (_netErr) {
      const esLocal =
        window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1" ||
        window.location.protocol === "file:";
      const err = new Error(
        esLocal
          ? "No hay conexión con el servidor local de App Feria (http://localhost:8000). Verifica que el servidor esté encendido."
          : "No se pudo conectar con el servidor de la feria. Revisa tu conexión a Internet e inténtalo de nuevo."
      );
      err.isNetworkError = true;
      throw err;
    }

    let data = {};
    try {
      data = await resp.json();
    } catch (_e) {
      data = { ok: false, error: "Respuesta inesperada del servidor." };
    }

    if (!resp.ok || data.ok === false) {
      const err = new Error(data.error || "Ocurrió un error al procesar la solicitud.");
      err.status = resp.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  // Redimensiona y convierte cualquier imagen (Logo de Feria o Foto de Premio) a PNG/WEBP seguro
  function procesarArchivoImagen(file, maxDim) {
    const limite = maxDim || 360;
    return new Promise(function (resolve, reject) {
      if (!file) return resolve("");
      if (!file.type.startsWith("image/")) {
        return reject(new Error("Selecciona un archivo de imagen válido (PNG, JPG o WEBP)."));
      }
      const reader = new FileReader();
      reader.onerror = function () {
        reject(new Error("No se pudo leer el archivo de imagen."));
      };
      reader.onload = function () {
        const img = new Image();
        img.onerror = function () {
          reject(new Error("Formato de imagen no compatible."));
        };
        img.onload = function () {
          let w = img.width || limite;
          let h = img.height || limite;
          if (w > limite || h > limite) {
            if (w >= h) {
              h = Math.max(1, Math.round((h * limite) / w));
              w = limite;
            } else {
              w = Math.max(1, Math.round((w * limite) / h));
              h = limite;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          let out = canvas.toDataURL("image/png");
          if (out.length > 750000) {
            out = canvas.toDataURL("image/webp", 0.86);
          }
          if (out.length > 750000) {
            out = canvas.toDataURL("image/jpeg", 0.82);
          }
          resolve(out);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function leerArchivoBase64(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onerror = function () {
        reject(new Error("No se pudo leer el archivo seleccionado."));
      };
      reader.onload = function () {
        const res = String(reader.result || "");
        const idx = res.indexOf("base64,");
        resolve(idx >= 0 ? res.slice(idx + 7) : res);
      };
      reader.readAsDataURL(file);
    });
  }

  // Modal helpers
  function abrirModal(titulo, htmlContenido) {
    document.getElementById("modal-title").textContent = titulo;
    document.getElementById("modal-body").innerHTML = htmlContenido;
    document.getElementById("modal-backdrop").classList.remove("hidden");
  }

  function cerrarModal() {
    document.getElementById("modal-backdrop").classList.add("hidden");
    document.getElementById("modal-body").innerHTML = "";
  }

  // Renderizado de cabecera (Nombre + Logo de la Feria + Usuario)
  function renderHeader() {
    document.title = (state.feria.nombre || "App Feria") + " — Puntos y Tienda de Regalos";
    document.getElementById("header-feria-nombre").textContent = state.feria.nombre || "App Feria";
    document.getElementById("header-feria-lema").textContent =
      state.feria.lema || "Sistema de Juegos QR, Puntos y Tienda de Regalos";

    const logoWrap = document.getElementById("header-logo-wrap");
    const src = safeImgSrc(state.feria.logo_data);
    if (src) {
      logoWrap.innerHTML = '<img src="' + esc(src) + '" alt="Logo de la feria" />';
    } else {
      logoWrap.innerHTML = '<span class="brand-fallback-icon">🎪</span>';
    }

    const userBar = document.getElementById("header-user-bar");
    let selectorFeriaHtml = "";
    const bloqueadoFeriaLogistico =
      state.autenticado && state.usuario && state.usuario.rol === "LOGISTICO" && state.usuario.feria_asignada_id;
    const listaSelector = state.feriasActivas && state.feriasActivas.length > 0 ? state.feriasActivas : [];

    if (!bloqueadoFeriaLogistico && listaSelector.length > 1) {
      const opts = listaSelector
        .map(function (fa) {
          const sel = Number(fa.id) === Number(state.feria.id) ? "selected" : "";
          return '<option value="' + esc(fa.id) + '" ' + sel + ">🎪 " + esc(fa.nombre) + "</option>";
        })
        .join("");
      selectorFeriaHtml =
        '<select id="header-feria-switcher" title="Cambiar entre ferias activas en simultáneo" ' +
        'style="width:auto;max-width:220px;min-height:36px;padding:4px 10px;font-size:0.84rem;font-weight:800;border-radius:999px;border:1px solid rgba(255,255,255,0.35);background:rgba(255,255,255,0.95);color:#1e1b4b;">' +
        opts +
        "</select>";
    }

    if (state.autenticado && state.usuario) {
      userBar.innerHTML =
        selectorFeriaHtml +
        '<span class="role-pill">' +
        esc(state.usuario.rol === "ADMIN" ? "👑 ADMIN" : "📱 LOGÍSTICO") +
        " · " +
        esc(state.usuario.nombre_mostrar) +
        "</span>" +
        '<button type="button" class="btn btn-ghost-light" data-action="logout">Salir</button>';
    } else {
      userBar.innerHTML = selectorFeriaHtml;
    }

    renderNavTabs();
  }

  function obtenerPestanasDisponibles() {
    if (!state.autenticado) {
      if (state.modoConsultaQr) {
        return [
          { id: "consulta", label: "🎟️ Consultar mis Puntos" },
          { id: "login", label: "🔐 Acceso Operadores" },
        ];
      }
      return [
        { id: "login", label: "🔐 Acceso Operadores" },
        { id: "consulta", label: "🎟️ Consultar mis Puntos" },
      ];
    }
    if (state.usuario.rol === "ADMIN") {
      return [
        { id: "feria", label: "🎪 Sesión de Feria (Logo)" },
        { id: "juegos", label: "🎯 Juegos y QR" },
        { id: "participantes", label: "👥 Participantes / Excel" },
        { id: "inventario", label: "🎁 Inventario Regalos" },
        { id: "tienda", label: "🛒 Redimir en Tienda" },
        { id: "stand", label: "📲 Asignar Puntos" },
        { id: "resumen", label: "📊 Resumen y Usuarios" },
      ].concat(state.modoConsultaQr ? [{ id: "consulta", label: "🎟️ Vista Consulta QR" }] : []);
    }
    return [
      { id: "stand", label: "📲 Asignar Puntos" },
      { id: "tienda", label: "🛒 Redimir Premios" },
      { id: "registro", label: "➕ Registrar Participante" },
    ].concat(state.modoConsultaQr ? [{ id: "consulta", label: "🎟️ Vista Consulta QR" }] : []);
  }

  function renderNavTabs() {
    const nav = document.getElementById("main-nav");
    const tabs = obtenerPestanasDisponibles();
    const esLogistico = state.autenticado && state.usuario && state.usuario.rol === "LOGISTICO";
    nav.classList.toggle("nav-tabs-logistico", Boolean(esLogistico));
    if (!tabs.some((t) => t.id === state.activeTab)) {
      state.activeTab = tabs[0].id;
    }
    nav.innerHTML = tabs
      .map(function (t) {
        const cls = t.id === state.activeTab ? "nav-tab active" : "nav-tab";
        return (
          '<button type="button" class="' +
          cls +
          '" data-action="switch-tab" data-tab="' +
          esc(t.id) +
          '">' +
          esc(t.label) +
          "</button>"
        );
      })
      .join("");
  }

  async function cambiarPestana(tabId) {
    state.activeTab = tabId;
    renderNavTabs();
    const root = document.getElementById("app-root");

    try {
      if (tabId === "login") {
        renderVistaLogin();
      } else if (tabId === "consulta") {
        await cargarYRenderConsultaPublica("");
      } else if (tabId === "feria") {
        const d = await api("/api/ferias");
        state.feriasList = d.ferias || [];
        state.tempFeriaLogo = state.feria.logo_data || "";
        renderVistaSesionFeria();
      } else if (tabId === "juegos") {
        const d = await api("/api/juegos");
        state.juegos = d.juegos || [];
        renderVistaJuegosAdmin();
      } else if (tabId === "participantes") {
        const d = await api("/api/participantes?limit=60");
        state.participantes = d.participantes || [];
        renderVistaParticipantesAdmin("");
      } else if (tabId === "inventario") {
        const d = await api("/api/premios");
        state.premios = d.premios || [];
        state.tempPremioImg = "";
        renderVistaInventarioAdmin();
      } else if (tabId === "tienda") {
        const d = await api("/api/premios");
        state.premios = (d.premios || []).filter((p) => p.activo);
        renderVistaTiendaPOS();
      } else if (tabId === "stand") {
        const d = await api("/api/juegos");
        state.juegos = (d.juegos || []).filter((j) => j.activo);
        if (!state.standQrToken && state.juegos.length > 0) {
          state.standQrToken = state.juegos[0].qr_token;
        }
        if (state.standQrToken) {
          await cargarDatosStand(state.standQrToken);
        } else {
          state.standJuego = null;
          state.standRecientes = [];
        }
        renderVistaStandQR();
      } else if (tabId === "registro") {
        renderVistaRegistroRapido();
      } else if (tabId === "resumen") {
        const [rData, uData, fData] = await Promise.all([api("/api/resumen"), api("/api/usuarios"), api("/api/ferias")]);
        state.resumen = rData.resumen;
        state.usuarios = uData.usuarios || [];
        state.feriasList = fData.ferias || [];
        renderVistaResumenAdmin();
      }
    } catch (err) {
      root.innerHTML =
        '<div class="card"><p style="color:var(--danger);font-weight:700;">' + esc(err.message) + "</p></div>";
    }
  }

  // =========================================================================
  // 1. VISTA LOGIN Y CONSULTA PÚBLICA
  // =========================================================================
  function renderVistaLogin() {
    const logoSrc = safeImgSrc(state.feria.logo_data);
    const avisoQr = state.pendingQrToken
      ? '<div class="card" style="background:var(--primary-soft);border-color:#c7d2fe;max-width:460px;margin:0 auto 14px;">' +
        "<strong>📲 Código QR de Juego detectado.</strong><br/>Inicia sesión con tu cuenta de Logístico o Administrador para abrir directamente este juego." +
        "</div>"
      : "";

    document.getElementById("app-root").innerHTML =
      avisoQr +
      '<div class="card" style="max-width:460px;margin:12px auto;">' +
      '  <div style="text-align:center;margin-bottom:18px;">' +
      (logoSrc
        ? '<img src="' +
          esc(logoSrc) +
          '" alt="Logo Feria" style="width:92px;height:92px;object-fit:contain;border-radius:16px;border:1px solid var(--border);padding:6px;background:#fff;" />'
        : '<div style="font-size:3rem;">🎪</div>') +
      '    <h2 style="margin:10px 0 4px;">' +
      esc(state.feria.nombre) +
      "</h2>" +
      '    <p class="card-subtitle">Ingreso seguro para Administradores y Logísticos</p>' +
      "  </div>" +
      '  <form id="form-login">' +
      '    <div class="form-group">' +
      '      <label for="login-user">Usuario</label>' +
      '      <input type="text" id="login-user" autocomplete="username" placeholder="Ej: admin o logistico" required />' +
      "    </div>" +
      '    <div class="form-group">' +
      '      <label for="login-pass">Contraseña</label>' +
      '      <input type="password" id="login-pass" autocomplete="current-password" placeholder="Tu contraseña" required />' +
      "    </div>" +
      '    <button type="submit" class="btn btn-primary btn-lg" id="btn-login-submit">Ingresar al Sistema</button>' +
      "  </form>" +
      "</div>";
  }

  async function cargarYRenderConsultaPublica(cedulaBuscada) {
    const d = await api("/api/publico/consulta?cedula=" + encodeURIComponent(cedulaBuscada || ""));
    const part = d.participante;
    const premios = d.premios || [];

    let resultadoHtml = "";
    if (d.buscado) {
      if (part) {
        const movsHtml = (part.movimientos || [])
          .map(function (m) {
            const signo = m.delta_puntos > 0 ? "+" + m.delta_puntos : String(m.delta_puntos);
            const cls = m.delta_puntos > 0 ? "tag-green" : "tag-amber";
            return (
              "<tr>" +
              "<td>" +
              esc(m.nota || m.tipo) +
              "</td>" +
              '<td><span class="tag ' +
              cls +
              '">' +
              esc(signo) +
              " pts</span></td>" +
              "<td>" +
              esc(formatearFecha(m.created_at)) +
              "</td>" +
              "</tr>"
            );
          })
          .join("");

        resultadoHtml =
          '<div class="selected-person-banner" style="margin-top:16px;">' +
          "  <div>" +
          '    <div style="font-size:0.85rem;color:var(--text-muted);font-weight:700;">PARTICIPANTE</div>' +
          '    <div style="font-size:1.3rem;font-weight:900;">' +
          esc(part.nombre) +
          "</div>" +
          '    <div style="font-size:0.9rem;color:var(--text-muted);">Cédula: ' +
          esc(part.cedula) +
          "</div>" +
          "  </div>" +
          '  <div class="pts-badge xl">' +
          esc(part.saldo_puntos) +
          " PTS</div>" +
          "</div>" +
          (movsHtml
            ? '<div class="table-wrap"><table><thead><tr><th>Detalle</th><th>Puntos</th><th>Hora</th></tr></thead><tbody>' +
              movsHtml +
              "</tbody></table></div>"
            : "");
      } else {
        resultadoHtml =
          '<div class="card" style="background:var(--warning-soft);border-color:#fde68a;margin-top:14px;">' +
          "No encontramos la cédula <strong>" +
          esc(cedulaBuscada) +
          "</strong> todavía. Acércate a un punto de registro o a cualquier juego para registrarte." +
          "</div>";
      }
    }

      const catalogoHtml = premios
      .map(function (pr) {
        const img = safeImgSrc(pr.imagen_data);
        const alcanza = part && pr.disponible && part.saldo_puntos >= pr.costo_puntos;
        const faltan = part && pr.disponible && !alcanza ? pr.costo_puntos - part.saldo_puntos : 0;
        return (
          '<div class="prize-card ' +
          (!pr.disponible ? "agotado" : alcanza ? "canjeable" : "") +
          '">' +
          "  <div>" +
          '    <div class="prize-thumb">' +
          (img ? '<img src="' + esc(img) + '" alt="' + esc(pr.nombre) + '" />' : "🎁") +
          "</div>" +
          '    <h4 style="margin:10px 0 4px;">' +
          esc(pr.nombre) +
          "</h4>" +
          '    <div class="pts-badge">' +
          esc(pr.costo_puntos) +
          " PTS</div>" +
          "  </div>" +
          '  <div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;">' +
          (pr.disponible
            ? alcanza
              ? '<span class="tag tag-green">✅ ¡Te alcanza! (' + esc(pr.stock_actual) + " disp.)</span>"
              : '<span class="tag tag-green">Disponible (' +
                esc(pr.stock_actual) +
                ")</span>" +
                (faltan > 0 ? '<span class="tag tag-amber">Te faltan ' + esc(faltan) + " pts</span>" : "")
            : '<span class="tag tag-red">Agotado</span>') +
          "  </div>" +
          "</div>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="card" style="max-width:680px;margin:0 auto 18px;border:2px solid #c7d2fe;">' +
      '  <span class="tag tag-green" style="margin-bottom:6px;display:inline-block;">CONSULTA EN TIEMPO REAL</span>' +
      '  <h2 class="card-title">🎟️ Consulta tus Puntos de la Feria</h2>' +
      '  <p class="card-subtitle">Ingresa tu número de cédula para ver cuántos puntos llevas acumulados y qué regalos puedes reclamar.</p>' +
      '  <form id="form-consulta-publica" style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;">' +
      '    <input type="tel" inputmode="numeric" id="consulta-cedula-input" value="' +
      esc(cedulaBuscada || "") +
      '" placeholder="Escribe tu número de cédula..." style="flex:1;min-width:200px;" required autofocus />' +
      '    <button type="submit" class="btn btn-primary btn-lg">🔎 Ver mis Puntos</button>' +
      "  </form>" +
      resultadoHtml +
      "</div>" +
      '<div class="card">' +
      '  <h3 class="card-title" style="margin-bottom:12px;">🎁 Catálogo de la Tienda de Regalos</h3>' +
      (catalogoHtml
        ? '<div class="catalog-grid">' + catalogoHtml + "</div>"
        : '<p class="card-subtitle">Aún no se han publicado regalos en esta feria.</p>') +
      "</div>";
  }

  // =========================================================================
  // 2. VISTA SESIÓN DE LA FERIA (NOMBRE Y LOGO)
  // =========================================================================
  function renderVistaSesionFeria() {
    const logoActual = safeImgSrc(state.tempFeriaLogo);
    const urlBase = obtenerBaseUrlQr();

    const totalActivas = (state.feriasList || []).filter((x) => x.activa).length;
    const filasFerias = (state.feriasList || [])
      .map(function (f) {
        const fLogo = safeImgSrc(f.logo_data);
        const esActual = Number(f.id) === Number(state.feria.id);
        let estadoControles = "";
        if (f.activa) {
          estadoControles += esActual
            ? '<span class="tag tag-green">🟢 VIENDO AHORA</span> '
            : '<span class="tag tag-green">🟢 Activa en paralelo</span> ' +
              '<button type="button" class="btn btn-primary btn-sm" data-action="seleccionar-feria-trabajo" data-id="' +
              esc(f.id) +
              '">Abrir esta Feria</button> ';
          if (totalActivas > 1) {
            estadoControles +=
              '<button type="button" class="btn btn-secondary btn-sm" data-action="pausar-feria" data-id="' +
              esc(f.id) +
              '">⏸️ Pausar</button> ';
          }
        } else {
          estadoControles +=
            '<span class="tag tag-gray">Pausada</span> ' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="activar-feria" data-id="' +
            esc(f.id) +
            '">▶️ Activar en paralelo</button> ';
        }
        estadoControles +=
          '<button type="button" class="btn btn-danger btn-sm" data-action="eliminar-feria" data-id="' +
          esc(f.id) +
          '" data-nombre="' +
          esc(f.nombre) +
          '" title="Eliminar esta feria">🗑️ Eliminar</button>';

        return (
          "<tr>" +
          "<td>" +
          '<div style="display:flex;align-items:center;gap:10px;">' +
          (fLogo
            ? '<img src="' +
              esc(fLogo) +
              '" alt="" style="width:36px;height:36px;object-fit:contain;border-radius:8px;border:1px solid var(--border);" />'
            : "<span>🎪</span>") +
          "<div><strong>" +
          esc(f.nombre) +
          "</strong><div style='font-size:0.78rem;color:var(--text-muted);'>" +
          esc(formatearFecha(f.created_at)) +
          "</div></div></div>" +
          "</td>" +
          "<td>" +
          esc(f.total_juegos) +
          " juegos · " +
          esc(f.total_participantes) +
          " personas · " +
          esc(f.total_premios) +
          " premios</td>" +
          '<td><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' +
          estadoControles +
          "</div></td>" +
          "</tr>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="grid-2">' +
      '  <div class="card">' +
      '    <div class="card-header">' +
      "      <div>" +
      '        <h2 class="card-title">🎪 Personalizar Feria Actual (Nombre y Logo)</h2>' +
      '        <p class="card-subtitle">Este nombre y logo se muestran en toda la página y en los carteles QR.</p>' +
      "      </div>" +
      '      <button type="button" class="btn btn-primary btn-sm" data-action="modal-nueva-feria">+ Crear Nueva Sesión de Feria</button>' +
      "    </div>" +
      '    <form id="form-feria-activa">' +
      '      <div class="form-group">' +
      "        <label>Logo de la Feria</label>" +
      '        <div class="logo-uploader">' +
      '          <div class="logo-preview-lg" id="feria-logo-preview">' +
      (logoActual ? '<img src="' + esc(logoActual) + '" alt="Logo" />' : "🎪") +
      "          </div>" +
      '          <div style="flex:1;min-width:180px;">' +
      '            <input type="file" id="feria-logo-input" accept="image/*" style="margin-bottom:8px;" />' +
      (logoActual
        ? '<button type="button" class="btn btn-danger btn-sm" data-action="quitar-logo-feria">Quitar logo</button>'
        : '<div style="font-size:0.8rem;color:var(--text-muted);">Sube el logo en PNG, JPG o WEBP.</div>') +
      "          </div>" +
      "        </div>" +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="feria-nombre">Nombre de la Feria *</label>' +
      '        <input type="text" id="feria-nombre" value="' +
      esc(state.feria.nombre) +
      '" placeholder="Ej: Feria Empresarial Fin de Año" required />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="feria-lema">Frase o Lema (Opcional)</label>' +
      '        <input type="text" id="feria-lema" value="' +
      esc(state.feria.lema) +
      '" placeholder="Ej: ¡Juega, gana puntos y redime premios!" />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="feria-url-qr">Dirección base para los Códigos QR (Opcional)</label>' +
      '        <input type="text" id="feria-url-qr" value="' +
      esc(state.feria.url_base_qr) +
      '" placeholder="Automática: ' +
      esc(state.urlRedLocal) +
      '" />' +
      '        <small style="color:var(--text-muted);display:block;margin-top:4px;">Déjalo vacío para usar automáticamente la red Wi-Fi actual (<strong>' +
      esc(state.urlRedLocal) +
      "</strong>).</small>" +
      "      </div>" +
      '      <button type="submit" class="btn btn-success btn-lg">💾 Guardar Nombre y Logo de la Feria</button>' +
      "    </form>" +
      "  </div>" +
      '  <div>' +
      '    <div class="card">' +
      '      <h3 class="card-title">📱 Enlaces Listos para Publicar en tu Red Wi-Fi</h3>' +
      '      <p class="card-subtitle">Conecta los celulares o el Smart TV al mismo Wi-Fi de este computador y copia o escanea estos enlaces:</p>' +
      '      <div style="text-align:center;margin:14px 0;">' +
      '        <div class="qr-preview-box" style="width:155px;height:155px;">' +
      '          <img src="/api/qr.svg?text=' +
      encodeURIComponent(urlBase) +
      '" alt="QR Acceso General" />' +
      "        </div>" +
      "      </div>" +
      '      <div style="display:flex;flex-direction:column;gap:8px;font-size:0.88rem;">' +
      '        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;background:var(--surface-alt);border-radius:8px;">' +
      "          <div><strong>📱 Logísticos / Admin:</strong><br/><code>" +
      esc(urlBase) +
      "</code></div>" +
      '          <button type="button" class="btn btn-secondary btn-sm" data-action="copiar-link-operadores">Copiar</button>' +
      "        </div>" +
      '        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;background:var(--surface-alt);border-radius:8px;">' +
      "          <div><strong>📺 Pantalla Gigante (TV):</strong><br/><code>" +
      esc(construirUrlPantallaGigante()) +
      "</code></div>" +
      '          <button type="button" class="btn btn-secondary btn-sm" data-action="copiar-link-pantalla">Copiar</button>' +
      "        </div>" +
      '        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;background:var(--surface-alt);border-radius:8px;flex-wrap:wrap;">' +
      "          <div><strong>🎟️ QR Consulta de Puntos (Participantes):</strong><br/><code>" +
      esc(construirUrlConsultaPublica()) +
      "</code></div>" +
      '          <div style="display:flex;gap:6px;">' +
      '            <button type="button" class="btn btn-primary btn-sm" data-action="imprimir-qr-consulta">🖨️ Imprimir QR</button>' +
      '            <button type="button" class="btn btn-secondary btn-sm" data-action="copiar-link-consulta">Copiar</button>' +
      "          </div>" +
      "        </div>" +
      "      </div>" +
      "    </div>" +
      '    <div class="card">' +
      '      <h3 class="card-title" style="margin-bottom:10px;">🗂️ Mis Ferias (Puedes trabajar 2 o más al mismo tiempo)</h3>' +
      '      <p class="card-subtitle" style="margin-bottom:12px;">Todas las ferias marcadas como <strong>Activas</strong> funcionan al mismo tiempo con sus propios QR, participantes, tiendas y pantallas gigantes independientes.</p>' +
      '      <div class="table-wrap"><table><thead><tr><th>Feria</th><th>Contenido</th><th>Estado y Acciones</th></tr></thead><tbody>' +
      filasFerias +
      "</tbody></table></div>" +
      "    </div>" +
      "  </div>" +
      "</div>";
  }

  function abrirModalNuevaSesionFeria() {
    state.tempNuevaFeriaLogo = "";
    abrirModal(
      "🎪 Crear Nueva Sesión de Feria",
      '<form id="form-nueva-sesion-feria">' +
        '  <p style="margin-top:0;color:var(--text-muted);font-size:0.9rem;">Crea una nueva feria con su propio Nombre, Logo, participantes y premios independientes.</p>' +
        '  <div class="form-group">' +
        "    <label>Logo de la Nueva Feria (Opcional)</label>" +
        '    <div class="logo-uploader">' +
        '      <div class="logo-preview-lg" id="nueva-feria-logo-preview">🎪</div>' +
        '      <div style="flex:1;"><input type="file" id="nueva-feria-logo-input" accept="image/*" /></div>' +
        "    </div>" +
        "  </div>" +
        '  <div class="form-group">' +
        '    <label for="nueva-feria-nombre">Nombre de la Feria *</label>' +
        '    <input type="text" id="nueva-feria-nombre" placeholder="Ej: Feria Familia y Bienestar 2026" required />' +
        "  </div>" +
        '  <div class="form-group">' +
        '    <label for="nueva-feria-lema">Lema o Subtítulo (Opcional)</label>' +
        '    <input type="text" id="nueva-feria-lema" placeholder="Ej: ¡Suma puntos y lleva tus regalos!" />' +
        "  </div>" +
        '  <div class="form-group" style="display:flex;align-items:center;gap:10px;background:var(--success-soft);padding:12px;border-radius:10px;border:1px solid #a7f3d0;">' +
        '    <input type="checkbox" id="nueva-feria-simultanea" style="width:22px;height:22px;min-height:22px;" checked />' +
        '    <label for="nueva-feria-simultanea" style="margin:0;cursor:pointer;"><strong>Trabajar al mismo tiempo:</strong> mantener también activas las demás ferias en curso</label>' +
        "  </div>" +
        '  <div class="form-group" style="display:flex;align-items:center;gap:10px;background:var(--surface-alt);padding:12px;border-radius:10px;">' +
        '    <input type="checkbox" id="nueva-feria-copiar" style="width:22px;height:22px;min-height:22px;" />' +
        '    <label for="nueva-feria-copiar" style="margin:0;cursor:pointer;">Copiar la lista de juegos y premios de la feria actual (iniciando puntos en 0)</label>' +
        "  </div>" +
        '  <button type="submit" class="btn btn-primary btn-lg">Crear Feria</button>' +
        "</form>"
    );
  }

  // =========================================================================
  // 2B. LIENZO DE FERIA PARA PANTALLA GIGANTE (/pantalla)
  // =========================================================================
  function generarSvgBanderines() {
    const colores = ["#f43f5e", "#fbbf24", "#10b981", "#38bdf8", "#a855f7", "#fb923c"];
    let polys = "";
    for (let i = 0; i < 24; i++) {
      const x1 = i * 50;
      const x2 = x1 + 50;
      const xm = x1 + 25;
      const col = colores[i % colores.length];
      polys += '<polygon points="' + x1 + ',0 ' + x2 + ',0 ' + xm + ',40" fill="' + col + '" />';
    }
    return (
      '<svg class="fair-bunting" viewBox="0 0 1200 44" preserveAspectRatio="none" aria-hidden="true">' +
      polys +
      "</svg>"
    );
  }

  async function iniciarModoPantallaGigante() {
    state.modoPantallaGigante = true;
    document.body.classList.add("modo-pantalla-gigante");
    await refrescarPantallaGigante();
    if (state.pantallaTimer) clearInterval(state.pantallaTimer);
    state.pantallaTimer = setInterval(refrescarPantallaGigante, 4000);
  }

  async function refrescarPantallaGigante() {
    try {
      const p = new URLSearchParams(window.location.search);
      const fid = p.get("feria") || p.get("feria_id") || "";
      const url = "/api/publico/pantalla" + (fid ? "?feria=" + encodeURIComponent(fid) : "");
      const d = await api(url);
      renderLienzoPantallaGigante(d.pantalla || {});
    } catch (_err) {}
  }

  function renderLienzoPantallaGigante(datos) {
    const feria = datos.feria || state.feria || {};
    const ranking = datos.ranking || [];
    const tienda = datos.tienda || { total_unidades_restantes: 0, premios: [] };
    const juegoDest = datos.juego_destacado;
    const logoSrc = safeImgSrc(feria.logo_data);

    document.title = "📺 Pantalla En Vivo — " + (feria.nombre || "Feria");

    const medallas = ["🥇", "🥈", "🥉"];
    const rankingHtml = ranking.length
      ? ranking
          .map(function (r) {
            const posCls = r.posicion <= 3 ? "pos-" + r.posicion : "";
            const medalla = r.posicion <= 3 ? medallas[r.posicion - 1] : "#" + r.posicion;
            return (
              '<div class="giant-rank-row ' +
              posCls +
              '">' +
              '  <div class="giant-rank-left">' +
              '    <span class="giant-rank-medal">' +
              esc(medalla) +
              "</span>" +
              '    <span class="giant-rank-name">' +
              esc(r.nombre) +
              "</span>" +
              "  </div>" +
              '  <span class="giant-rank-pts">' +
              esc(r.puntos) +
              " PTS</span>" +
              "</div>"
            );
          })
          .join("")
      : '<div style="margin:auto;text-align:center;color:#cbd5e1;padding:30px 10px;">' +
        '  <div style="font-size:3rem;margin-bottom:8px;">🎯</div>' +
        '  <div style="font-size:1.15rem;font-weight:700;">¡Participa en los juegos para aparecer en el Ranking de la Feria!</div>' +
        "</div>";

    const premiosHtml = (tienda.premios || []).length
      ? tienda.premios
          .map(function (pr) {
            const pImg = safeImgSrc(pr.imagen_data);
            const agotado = pr.stock_actual <= 0;
            const poco = !agotado && pr.stock_actual <= (pr.stock_minimo || 5);
            return (
              '<div class="giant-prize-tile ' +
              (agotado ? "agotado" : "") +
              '">' +
              "  <div>" +
              '    <div class="giant-prize-img">' +
              (pImg ? '<img src="' + esc(pImg) + '" alt="" />' : "🎁") +
              "</div>" +
              '    <div style="font-weight:800;font-size:0.95rem;margin-top:6px;">' +
              esc(pr.nombre) +
              "</div>" +
              '    <div style="color:#fde68a;font-weight:900;font-size:0.9rem;">' +
              esc(pr.costo_puntos) +
              " PTS</div>" +
              "  </div>" +
              "  <div>" +
              (agotado
                ? '<span class="tag tag-red">AGOTADO</span>'
                : poco
                ? '<span class="tag tag-amber">¡Quedan ' + esc(pr.stock_actual) + "!</span>"
                : '<span class="tag tag-green">Quedan ' + esc(pr.stock_actual) + "</span>") +
              "  </div>" +
              "</div>"
            );
          })
          .join("")
      : '<p style="color:#cbd5e1;text-align:center;">Catálogo de premios preparándose...</p>';

    document.getElementById("app-root").innerHTML =
      '<div class="giant-canvas">' +
      generarSvgBanderines() +
      '  <div class="giant-toolbar no-print">' +
      '    <span class="role-pill" style="background:rgba(15,23,42,0.75);display:inline-flex;align-items:center;gap:6px;"><span class="live-dot"></span> EN VIVO</span>' +
      '    <button type="button" class="btn btn-ghost-light" style="background:rgba(15,23,42,0.75);" data-action="toggle-fullscreen">⛶ Pantalla Completa</button>' +
      "  </div>" +
      '  <div class="giant-grid">' +
      // Columna 1: Lienzo del Logo y Marca de la Feria
      '    <section class="giant-panel giant-brand-stage">' +
      '      <div class="giant-logo-frame">' +
      (logoSrc
        ? '<img src="' + esc(logoSrc) + '" alt="Logo Feria" />'
        : '<span style="font-size:6.2rem;">🎪</span>') +
      "      </div>" +
      '      <h1 class="giant-feria-title">' +
      esc(feria.nombre || "Gran Feria") +
      "</h1>" +
      (feria.lema ? '<p class="giant-feria-lema">' + esc(feria.lema) + "</p>" : "") +
      (feria.pantalla_mensaje
        ? '<div class="giant-spotlight-box">' +
          '  <div style="font-size:0.78rem;font-weight:900;color:#fde68a;letter-spacing:0.08em;text-transform:uppercase;">📣 ANUNCIO EN VIVO</div>' +
          '  <div style="font-size:1.22rem;font-weight:800;margin-top:4px;">' +
          esc(feria.pantalla_mensaje) +
          "</div>" +
          "</div>"
        : "") +
      (juegoDest
        ? '<div class="giant-spotlight-box" style="border-color:#38bdf8;background:rgba(14,165,233,0.22);">' +
          '  <div style="font-size:0.78rem;font-weight:900;color:#bae6fd;letter-spacing:0.08em;text-transform:uppercase;">🎯 JUEGO DESTACADO AHORA</div>' +
          '  <div style="font-size:1.45rem;font-weight:900;margin-top:4px;">' +
          esc(juegoDest.nombre) +
          "</div>" +
          (juegoDest.descripcion
            ? '<div style="font-size:0.95rem;color:#e0f2fe;margin-top:2px;">' + esc(juegoDest.descripcion) + "</div>"
            : "") +
          '  <div style="margin-top:8px;display:inline-block;background:#fbbf24;color:#1e1b4b;font-weight:900;padding:4px 14px;border-radius:999px;">¡Gana puntos jugando!</div>' +
          "</div>"
        : "") +
      '      <div style="margin-top:18px;display:flex;align-items:center;gap:12px;background:rgba(15,23,42,0.55);border:1.5px solid rgba(255,255,255,0.25);padding:10px 14px;border-radius:14px;text-align:left;max-width:360px;">' +
      '        <img src="/api/qr.svg?text=' +
      encodeURIComponent(construirUrlConsultaPublica(feria.id)) +
      '" alt="QR Consulta Puntos" style="width:74px;height:74px;background:#ffffff;padding:4px;border-radius:8px;flex-shrink:0;" />' +
      "        <div>" +
      '          <div style="font-size:0.76rem;font-weight:900;color:#fde68a;text-transform:uppercase;letter-spacing:0.05em;">🎟️ ¿CUÁNTOS PUNTOS LLEVAS?</div>' +
      '          <div style="font-size:0.88rem;color:#f8fafc;font-weight:700;line-height:1.25;margin-top:2px;">Escanea este QR con tu celular y consulta tu saldo con tu cédula</div>' +
      "        </div>" +
      "      </div>" +
      '      <div style="margin-top:14px;font-size:0.92rem;color:#cbd5e1;font-weight:700;">👥 ' +
      esc(datos.total_participantes || 0) +
      " participantes registrados en la feria</div>" +
      "    </section>" +
      // Columna 2: Ranking Top Puntos (SOLO Nombre y Puntos)
      '    <section class="giant-panel">' +
      '      <h2 class="giant-section-title">' +
      "        <span>🏆 Ranking de Puntos</span>" +
      '        <span style="font-size:0.8rem;color:#fde68a;font-weight:800;">' +
      esc(feria.pantalla_modo_ranking === "GANADOS" ? "TOTAL GANADOS" : "TOP PUNTOS") +
      "</span>" +
      "      </h2>" +
      '      <div class="giant-ranking-list">' +
      rankingHtml +
      "      </div>" +
      "    </section>" +
      // Columna 3: Contador de Premios en la Tienda de Regalos
      '    <section class="giant-panel">' +
      '      <h2 class="giant-section-title"><span>🎁 Tienda de Regalos</span></h2>' +
      '      <div class="giant-prizes-counter-hero">' +
      '        <div style="font-size:0.85rem;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#d1fae5;">QUEDAN DISPONIBLES</div>' +
      '        <div class="giant-prizes-counter-num">' +
      esc(tienda.total_unidades_restantes || 0) +
      "</div>" +
      '        <div style="font-size:1rem;font-weight:800;margin-top:2px;">PREMIOS EN LA TIENDA</div>' +
      "      </div>" +
      '      <div class="giant-prizes-list">' +
      premiosHtml +
      "      </div>" +
      "    </section>" +
      "  </div>" +
      "</div>";
  }

  // =========================================================================
  // 3. VISTA JUEGOS, QR Y BOTÓN DE PANTALLA GIGANTE (ADMINISTRADOR)
  // =========================================================================
  function renderVistaJuegosAdmin() {
    const urlPantalla = construirUrlPantallaGigante();
    const juegoDestacadoId = Number(state.feria.pantalla_juego_id || 0);

    const opcionesSelectorPantalla =
      '<option value="0">-- Mostrar solo Logo, Ranking y Premios --</option>' +
      (state.juegos || [])
        .filter((j) => j.activo)
        .map(function (j) {
          const sel = Number(j.id) === juegoDestacadoId ? "selected" : "";
          return '<option value="' + esc(j.id) + '" ' + sel + ">🎯 Destacar: " + esc(j.nombre) + "</option>";
        })
        .join("");

    const tarjetas = (state.juegos || [])
      .map(function (j) {
        const urlQr = construirUrlQrJuego(j.qr_token);
        const qrImgUrl = "/api/qr.svg?text=" + encodeURIComponent(urlQr);
        const esDestacado = Number(j.id) === juegoDestacadoId;
        return (
          '<div class="card" style="margin-bottom:0;display:flex;flex-direction:column;justify-content:space-between;gap:12px;' +
          (esDestacado ? "border:2px solid #f59e0b;" : "") +
          '">' +
          "  <div>" +
          '    <div style="display:flex;justify-content:space-between;align-items:start;gap:8px;">' +
          '      <h3 style="margin:0;font-size:1.1rem;">🎯 ' +
          esc(j.nombre) +
          "</h3>" +
          (j.activo
            ? '<span class="tag tag-green">Activo</span>'
            : '<span class="tag tag-gray">Pausado</span>') +
          "    </div>" +
          (j.descripcion
            ? '<p style="margin:4px 0 8px;font-size:0.86rem;color:var(--text-muted);">' + esc(j.descripcion) + "</p>"
            : "") +
          '    <div style="margin:8px 0;display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' +
          '      <span class="pts-badge">Bolsa/Base +' +
          esc(j.puntos_base) +
          " PTS</span>" +
          (Number(j.tamano_grupo_sugerido || 1) > 1
            ? '<span class="tag tag-amber">👥 Grupal (' + esc(j.tamano_grupo_sugerido) + " jug.)</span>"
            : '<span class="tag tag-gray">Individual / Grupal</span>') +
          '      <span class="tag tag-gray">' +
          esc(j.num_turnos || 3) +
          " turnos</span>" +
          (j.opciones_puntos ? '<span class="tag tag-gray">Dianas: ' + esc(j.opciones_puntos) + "</span>" : "") +
          "    </div>" +
          '    <div class="qr-preview-box"><img src="' +
          esc(qrImgUrl) +
          '" alt="QR Juego" /></div>' +
          '    <div style="text-align:center;font-size:0.8rem;color:var(--text-muted);margin-top:8px;">' +
          "      Jugado <strong>" +
          esc(j.veces_jugado || 0) +
          "</strong> veces · <strong>" +
          esc(j.puntos_entregados || 0) +
          "</strong> pts entregados" +
          "    </div>" +
          "  </div>" +
          '  <div style="display:flex;flex-direction:column;gap:6px;">' +
          '    <div style="display:flex;flex-wrap:wrap;gap:6px;">' +
          '      <button type="button" class="btn btn-primary btn-sm" style="flex:1;" data-action="imprimir-qr" data-id="' +
          esc(j.id) +
          '">🖨️ Imprimir QR</button>' +
          '      <button type="button" class="btn btn-success btn-sm" style="flex:1;" data-action="ir-stand-juego" data-qr="' +
          esc(j.qr_token) +
          '">📲 Abrir Stand</button>' +
          '      <button type="button" class="btn btn-secondary btn-sm" data-action="editar-juego" data-id="' +
          esc(j.id) +
          '">✏️</button>' +
          "    </div>" +
          '    <button type="button" class="btn ' +
          (esDestacado ? "btn-warning" : "btn-secondary") +
          ' btn-sm" data-action="destacar-juego-pantalla" data-id="' +
          esc(esDestacado ? 0 : j.id) +
          '">' +
          (esDestacado ? "⭐ Mostrándose en Pantalla Gigante (Quitar)" : "📺 Destacar Juego en Pantalla Gigante") +
          "</button>" +
          "  </div>" +
          "</div>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      // Tarjeta Principal para Enviar a Pantalla Gigante
      '<div class="card" style="background:linear-gradient(135deg,#1e1b4b 0%,#312e81 100%);color:#ffffff;border:none;">' +
      '  <div class="card-header" style="margin-bottom:10px;">' +
      "    <div>" +
      '      <h2 class="card-title" style="color:#ffffff;font-size:1.25rem;">📺 Enviar a Pantalla Gigante (Lienzo de Feria + Ranking + Premios)</h2>' +
      '      <p class="card-subtitle" style="color:#e0e7ff;">Muestra en vivo tu Logo sobre un lienzo festivo, el Top de puntos (solo Nombre y Puntos) y el contador de regalos restantes.</p>' +
      "    </div>" +
      '    <div style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '      <button type="button" class="btn btn-success" data-action="abrir-pantalla-gigante">📺 Abrir Pantalla Gigante</button>' +
      '      <button type="button" class="btn btn-ghost-light" data-action="copiar-link-pantalla">📋 Copiar Enlace TV</button>' +
      "    </div>" +
      "  </div>" +
      '  <form id="form-config-pantalla" style="background:rgba(255,255,255,0.1);padding:14px;border-radius:12px;">' +
      '    <div class="form-row">' +
      '      <div class="form-group" style="margin-bottom:0;">' +
      '        <label for="pant-mensaje" style="color:#fde68a;">Anuncio en vivo para la pantalla (Opcional)</label>' +
      '        <input type="text" id="pant-mensaje" value="' +
      esc(state.feria.pantalla_mensaje || "") +
      '" placeholder="Ej: ¡Bienvenidos! Suma puntos y canjea premios en la Tienda" />' +
      "      </div>" +
      '      <div class="form-group" style="margin-bottom:0;">' +
      '        <label for="pant-juego" style="color:#fde68a;">Juego destacado en pantalla</label>' +
      '        <select id="pant-juego">' +
      opcionesSelectorPantalla +
      "</select>" +
      "      </div>" +
      '      <div class="form-group" style="margin-bottom:0;">' +
      '        <label for="pant-modo-rank" style="color:#fde68a;">Ranking a mostrar</label>' +
      '        <select id="pant-modo-rank">' +
      '          <option value="SALDO" ' +
      (state.feria.pantalla_modo_ranking !== "GANADOS" ? "selected" : "") +
      ">Puntos Actuales Disponibles</option>" +
      '          <option value="GANADOS" ' +
      (state.feria.pantalla_modo_ranking === "GANADOS" ? "selected" : "") +
      ">Total Puntos Ganados en Juegos</option>" +
      "        </select>" +
      "      </div>" +
      "    </div>" +
      '    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-top:12px;">' +
      '      <span style="font-size:0.84rem;color:#e0e7ff;">Enlace para Smart TV / Proyector en red Wi-Fi: <strong>' +
      esc(urlPantalla) +
      "</strong></span>" +
      '      <button type="submit" class="btn btn-warning btn-sm" style="background:#fbbf24;color:#1e1b4b;border:none;">📡 Actualizar Pantalla en Vivo</button>' +
      "    </div>" +
      "  </form>" +
      "</div>" +
      // Tarjeta QR Público de Consulta de Puntos para Participantes
      '<div class="card" style="border:2px solid #a7f3d0;background:linear-gradient(135deg,#ffffff 0%,#ecfdf5 100%);">' +
      '  <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">' +
      '    <div style="display:flex;align-items:center;gap:16px;flex:1;min-width:260px;">' +
      '      <div class="qr-preview-box" style="width:118px;height:118px;margin:0;flex-shrink:0;background:#ffffff;">' +
      '        <img src="/api/qr.svg?text=' +
      encodeURIComponent(construirUrlConsultaPublica()) +
      '" alt="QR Consulta de Puntos" />' +
      "      </div>" +
      "      <div>" +
      '        <span class="tag tag-green" style="margin-bottom:4px;display:inline-block;">QR PÚBLICO PARA ASISTENTES</span>' +
      '        <h2 class="card-title" style="margin:2px 0 4px;">🎟️ Código QR para que las Personas Consulten sus Puntos</h2>' +
      '        <p class="card-subtitle">Imprime este cartel y pégalo en la Tienda de Regalos o en los stands. Cualquier participante lo escanea con su celular, escribe su cédula y ve cuántos puntos tiene (sin poder modificar nada).</p>' +
      '        <div style="font-size:0.8rem;color:var(--text-muted);margin-top:6px;">Enlace directo: <code>' +
      esc(construirUrlConsultaPublica()) +
      "</code></div>" +
      "      </div>" +
      "    </div>" +
      '    <div style="display:flex;flex-direction:column;gap:8px;min-width:220px;">' +
      '      <button type="button" class="btn btn-success" data-action="imprimir-qr-consulta">🖨️ Imprimir Cartel QR Consulta</button>' +
      '      <div style="display:flex;gap:6px;">' +
      '        <button type="button" class="btn btn-secondary btn-sm" style="flex:1;" data-action="copiar-link-consulta">📋 Copiar Enlace</button>' +
      '        <button type="button" class="btn btn-secondary btn-sm" style="flex:1;" data-action="abrir-consulta-publica">👁️ Probar</button>' +
      "      </div>" +
      "    </div>" +
      "  </div>" +
      "</div>" +
      // Crear Nuevo Juego
      '<div class="card">' +
      '  <h2 class="card-title">➕ Crear Nuevo Juego con Código QR (Individual o Grupal como Bolirana)</h2>' +
      '  <p class="card-subtitle">Todos los juegos permiten jugar individualmente o armar grupos (ej. Bolirana de 3.000 pts entre 6 personas = 500 pts c/u), además de puntaje libre y suma por turnos.</p>' +
      '  <form id="form-nuevo-juego" style="margin-top:14px;">' +
      '    <div class="form-row">' +
      '      <div class="form-group">' +
      '        <label for="juego-nombre">Nombre del Juego *</label>' +
      '        <input type="text" id="juego-nombre" placeholder="Ej: Bolirana o Tiro al Blanco" required />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="juego-puntos">Puntos Base o Bolsa del Juego *</label>' +
      '        <input type="number" id="juego-puntos" min="1" value="50" placeholder="Ej: 50 o 3000" required />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="juego-grupo-sug">Jugadores sugeridos (1 = Individual, 6 = Bolirana)</label>' +
      '        <input type="number" id="juego-grupo-sug" min="1" max="50" value="1" />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="juego-turnos">Cantidad de Turnos / Tiros</label>' +
      '        <input type="number" id="juego-turnos" min="1" max="20" value="3" />' +
      "      </div>" +
      "    </div>" +
      '    <div class="form-row">' +
      '      <div class="form-group">' +
      '        <label for="juego-opciones">Valores de Diana / Puntuaciones para sumar turnos</label>' +
      '        <input type="text" id="juego-opciones" value="0, 10, 20, 50, 100" placeholder="Ej: 0, 10, 25, 50, 100" />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="juego-desc">Descripción corta (Opcional)</label>' +
      '        <input type="text" id="juego-desc" placeholder="Ej: 3 lanzamientos por participante" />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="juego-cooldown">Anti-doble carga (segundos)</label>' +
      '        <input type="number" id="juego-cooldown" min="0" value="45" />' +
      "      </div>" +
      "    </div>" +
      '    <button type="submit" class="btn btn-primary">🎯 Crear Juego y Generar su QR</button>' +
      "  </form>" +
      "</div>" +
      (tarjetas
        ? '<div class="catalog-grid" style="grid-template-columns:repeat(auto-fill,minmax(285px,1fr));">' +
          tarjetas +
          "</div>"
        : '<div class="card"><p class="card-subtitle">Aún no has creado juegos. Crea el primero arriba.</p></div>');
  }

  function imprimirCartelQrJuego(juegoId) {
    const j = (state.juegos || []).find((x) => Number(x.id) === Number(juegoId));
    if (!j) return;
    const urlQr = construirUrlQrJuego(j.qr_token);
    const qrImgUrl = "/api/qr.svg?text=" + encodeURIComponent(urlQr);
    const logoSrc = safeImgSrc(state.feria.logo_data);

    const posterArea = document.getElementById("print-poster-area");
    posterArea.innerHTML =
      '<div class="poster-sheet">' +
      '  <div class="poster-feria-header">' +
      (logoSrc ? '<img src="' + esc(logoSrc) + '" class="poster-feria-logo" alt="Logo Feria" />' : "") +
      "    <div>" +
      '      <div style="font-size:1.7rem;font-weight:900;color:#1e1b4b;">' +
      esc(state.feria.nombre) +
      "</div>" +
      (state.feria.lema ? '<div style="font-size:1rem;color:#475569;">' + esc(state.feria.lema) + "</div>" : "") +
      "    </div>" +
      "  </div>" +
      '  <hr style="border:none;border-top:2px solid #e2e8f0;margin:16px 0;" />' +
      '  <div style="font-size:1rem;font-weight:800;letter-spacing:0.08em;color:#4f46e5;text-transform:uppercase;">CÓDIGO QR DE LOGÍSTICA DEL JUEGO</div>' +
      '  <h1 style="font-size:2.6rem;margin:8px 0;">' +
      esc(j.nombre) +
      "</h1>" +
      (j.descripcion ? '<p style="font-size:1.15rem;color:#475569;margin:0 0 10px;">' + esc(j.descripcion) + "</p>" : "") +
      '  <div style="display:inline-block;background:#eef2ff;color:#312e81;font-weight:900;font-size:1.6rem;padding:8px 24px;border-radius:999px;">Otorga +' +
      esc(j.puntos_base) +
      " PUNTOS</div>" +
      '  <img src="' +
      esc(qrImgUrl) +
      '" class="poster-qr-img" alt="QR" />' +
      '  <p style="font-size:0.95rem;color:#334155;margin:0;">Uso exclusivo del Logístico autorizado para asignar puntos a los participantes.</p>' +
      "</div>";

    const img = posterArea.querySelector(".poster-qr-img");
    if (img && !img.complete) {
      img.onload = function () {
        window.print();
      };
    } else {
      setTimeout(function () {
        window.print();
      }, 150);
    }
  }

  function imprimirCartelQrConsultaPublica() {
    const urlConsulta = construirUrlConsultaPublica();
    const qrImgUrl = "/api/qr.svg?text=" + encodeURIComponent(urlConsulta);
    const logoSrc = safeImgSrc(state.feria.logo_data);

    const posterArea = document.getElementById("print-poster-area");
    posterArea.innerHTML =
      '<div class="poster-sheet">' +
      '  <div class="poster-feria-header">' +
      (logoSrc ? '<img src="' + esc(logoSrc) + '" class="poster-feria-logo" alt="Logo Feria" />' : "") +
      "    <div>" +
      '      <div style="font-size:1.7rem;font-weight:900;color:#1e1b4b;">' +
      esc(state.feria.nombre) +
      "</div>" +
      (state.feria.lema ? '<div style="font-size:1rem;color:#475569;">' + esc(state.feria.lema) + "</div>" : "") +
      "    </div>" +
      "  </div>" +
      '  <hr style="border:none;border-top:2px solid #e2e8f0;margin:16px 0;" />' +
      '  <div style="font-size:1.05rem;font-weight:900;letter-spacing:0.08em;color:#059669;text-transform:uppercase;">🎟️ CONSULTA PÚBLICA DE PARTICIPANTES</div>' +
      '  <h1 style="font-size:2.45rem;margin:10px 0 8px;">¿Cuántos Puntos Llevas?</h1>' +
      '  <p style="font-size:1.15rem;color:#334155;margin:0 auto 12px;max-width:520px;">Escanea este código QR con la cámara de tu celular, escribe tu <strong>número de cédula</strong> y descubre al instante tu saldo y qué premios puedes reclamar.</p>' +
      '  <div style="display:inline-block;background:#ecfdf5;color:#065f46;border:2px solid #34d399;font-weight:900;font-size:1.35rem;padding:8px 24px;border-radius:999px;">📱 Escanea con tu Celular</div>' +
      '  <img src="' +
      esc(qrImgUrl) +
      '" class="poster-qr-img" alt="QR Consulta de Puntos" />' +
      '  <p style="font-size:0.95rem;color:#475569;margin:0;">También puedes ver en tiempo real el catálogo de premios disponibles en la Tienda de Regalos.</p>' +
      "</div>";

    const img = posterArea.querySelector(".poster-qr-img");
    if (img && !img.complete) {
      img.onload = function () {
        window.print();
      };
    } else {
      setTimeout(function () {
        window.print();
      }, 150);
    }
  }

  function abrirModalEditarJuego(juegoId) {
    const j = (state.juegos || []).find((x) => Number(x.id) === Number(juegoId));
    if (!j) return;
    abrirModal(
      "✏️ Editar Juego: " + j.nombre,
      '<form id="form-editar-juego">' +
        '  <input type="hidden" id="edit-juego-id" value="' +
        esc(j.id) +
        '" />' +
        '  <div class="form-group"><label>Nombre *</label><input type="text" id="edit-juego-nombre" value="' +
        esc(j.nombre) +
        '" required /></div>' +
        '  <div class="form-row">' +
        '    <div class="form-group"><label>Puntos Base o Bolsa *</label><input type="number" id="edit-juego-puntos" min="1" value="' +
        esc(j.puntos_base) +
        '" required /></div>' +
        '    <div class="form-group"><label>Jugadores sugeridos</label><input type="number" id="edit-juego-grupo-sug" min="1" max="50" value="' +
        esc(j.tamano_grupo_sugerido || 1) +
        '" required /></div>' +
        '    <div class="form-group"><label>Cantidad de Turnos / Tiros</label><input type="number" id="edit-juego-turnos" min="1" max="20" value="' +
        esc(j.num_turnos || 3) +
        '" required /></div>' +
        "  </div>" +
        '  <div class="form-group"><label>Valores de Diana / Puntuaciones (separados por coma)</label><input type="text" id="edit-juego-opciones" value="' +
        esc(j.opciones_puntos || "0, 10, 20, 50, 100") +
        '" placeholder="0, 10, 20, 50, 100" /></div>' +
        '  <div class="form-group"><label>Descripción</label><input type="text" id="edit-juego-desc" value="' +
        esc(j.descripcion || "") +
        '" /></div>' +
        '  <div class="form-row">' +
        '    <div class="form-group"><label>Cooldown anti-doble clic (seg)</label><input type="number" id="edit-juego-cooldown" min="0" value="' +
        esc(j.cooldown_segundos) +
        '" /></div>' +
        '    <div class="form-group"><label>Puntaje máximo por jugada</label><input type="number" id="edit-juego-max" min="1" value="' +
        esc(j.puntaje_maximo || 5000) +
        '" /></div>' +
        '    <div class="form-group"><label>Estado</label><select id="edit-juego-activo">' +
        '      <option value="1" ' +
        (j.activo ? "selected" : "") +
        ">Activo</option>" +
        '      <option value="0" ' +
        (!j.activo ? "selected" : "") +
        ">Pausado</option>" +
        "    </select></div>" +
        "  </div>" +
        '  <div style="display:flex;gap:10px;flex-wrap:wrap;">' +
        '    <button type="submit" class="btn btn-primary" style="flex:1;">Guardar Cambios</button>' +
        '    <button type="button" class="btn btn-warning" data-action="regenerar-qr-juego" data-id="' +
        esc(j.id) +
        '">🔄 Regenerar QR</button>' +
        "  </div>" +
        "</form>"
    );
  }

  // =========================================================================
  // 4. VISTA PARTICIPANTES Y SUBIDA MASIVA DE EXCEL (.XLSX / .CSV)
  // =========================================================================
  function renderVistaParticipantesAdmin(queryActual) {
    const filas = (state.participantes || [])
      .map(function (p) {
        return (
          "<tr>" +
          "<td><strong>" +
          esc(p.cedula) +
          "</strong></td>" +
          "<td>" +
          esc(p.nombre) +
          "</td>" +
          '<td><span class="pts-badge">' +
          esc(p.saldo_puntos) +
          " PTS</span></td>" +
          '<td><span class="tag tag-gray">' +
          esc(p.origen) +
          "</span></td>" +
          "<td>" +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="ver-historial-participante" data-id="' +
          esc(p.id) +
          '">📜 Historial / Ajustar</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-action="eliminar-participante" data-id="' +
          esc(p.id) +
          '" data-nombre="' +
          esc(p.nombre) +
          '" data-cedula="' +
          esc(p.cedula) +
          '" data-puntos="' +
          esc(p.saldo_puntos) +
          '">🗑️ Eliminar</button>' +
          "</div>" +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="grid-2">' +
      '  <div class="card">' +
      '    <h2 class="card-title">📊 Subir Lista en Excel (.xlsx o .csv)</h2>' +
      '    <p class="card-subtitle">Sube un archivo Excel con <strong>Nombre</strong> y <strong>Cédula</strong>. Limpia puntos y espacios automáticamente y no borra puntos ya ganados.</p>' +
      '    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;">' +
      '      <a href="/api/participantes/plantilla.xlsx" class="btn btn-secondary btn-sm">📥 Descargar Plantilla Excel</a>' +
      '      <a href="/api/participantes/exportar.xlsx?feria=' +
      encodeURIComponent(state.feria.id || "") +
      '" class="btn btn-secondary btn-sm">📤 Exportar Saldos a Excel</a>' +
      "    </div>" +
      '    <form id="form-importar-excel">' +
      '      <div class="form-group">' +
      '        <label for="excel-file-input">Selecciona tu archivo Excel (.xlsx) o CSV</label>' +
      '        <input type="file" id="excel-file-input" accept=".xlsx,.csv,.txt" required />' +
      "      </div>" +
      '      <button type="submit" class="btn btn-primary" id="btn-subir-excel">⬆️ Cargar Participantes desde Excel</button>' +
      "    </form>" +
      '    <div id="excel-reporte-box" style="margin-top:12px;"></div>' +
      "  </div>" +
      '  <div class="card">' +
      '    <h2 class="card-title">➕ Registrar Persona en el Momento</h2>' +
      '    <p class="card-subtitle">Para quienes llegan a la feria sin estar en la lista previa.</p>' +
      '    <form id="form-registro-admin" style="margin-top:14px;">' +
      '      <div class="form-row">' +
      '        <div class="form-group">' +
      '          <label for="reg-cedula">Número de Cédula *</label>' +
      '          <input type="tel" inputmode="numeric" id="reg-cedula" placeholder="Ej: 1020304050" required />' +
      "        </div>" +
      '        <div class="form-group">' +
      '          <label for="reg-puntos">Puntos Iniciales (Opcional)</label>' +
      '          <input type="number" id="reg-puntos" min="0" value="0" />' +
      "        </div>" +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="reg-nombre">Nombre Completo *</label>' +
      '        <input type="text" id="reg-nombre" placeholder="Ej: María Fernanda López" required />' +
      "      </div>" +
      '      <button type="submit" class="btn btn-success">✅ Registrar Persona</button>' +
      "    </form>" +
      "  </div>" +
      "</div>" +
      '<div class="card">' +
      '  <div class="card-header">' +
      '    <h3 class="card-title">👥 Personas Registradas en esta Feria</h3>' +
      '    <form id="form-buscar-part-admin" style="display:flex;gap:8px;min-width:260px;">' +
      '      <input type="search" id="input-buscar-part-admin" value="' +
      esc(queryActual || "") +
      '" placeholder="Buscar por cédula o nombre..." style="min-height:40px;" />' +
      '      <button type="submit" class="btn btn-secondary btn-sm">Buscar</button>' +
      "    </form>" +
      "  </div>" +
      (filas
        ? '<div class="table-wrap"><table><thead><tr><th>Cédula</th><th>Nombre</th><th>Puntos</th><th>Origen</th><th>Acciones</th></tr></thead><tbody>' +
          filas +
          "</tbody></table></div>"
        : '<p class="card-subtitle">No hay participantes que coincidan.</p>') +
      "</div>";
  }

  function renderVistaRegistroRapido() {
    const recientes = state.ultimosRegistradosLogistico || [];
    const ultimo = recientes.length > 0 ? recientes[0] : null;
    const filasRecientes = recientes
      .slice(0, 8)
      .map(function (p) {
        return (
          "<tr>" +
          "<td><strong>" +
          esc(p.nombre) +
          "</strong></td>" +
          "<td>" +
          esc(p.cedula) +
          "</td>" +
          '<td><button type="button" class="btn btn-secondary btn-sm" data-action="ir-asignar-recien-registrado" data-id="' +
          esc(p.id) +
          '">📲 Dar Puntos</button></td>' +
          "</tr>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="card" style="max-width:540px;margin:0 auto 16px;border:2px solid #a7f3d0;">' +
      '  <span class="tag tag-green" style="margin-bottom:6px;display:inline-block;">REGISTRO EN PUERTA / STAND</span>' +
      '  <h2 class="card-title">➕ Registrar Participante</h2>' +
      '  <p class="card-subtitle">Ingresa únicamente el <strong>Nombre</strong> y el <strong>Número de Cédula</strong> de la persona.</p>' +
      (ultimo
        ? '<div style="background:var(--success-soft);border:1.5px solid #34d399;border-radius:10px;padding:10px 12px;margin-top:12px;font-size:0.92rem;">' +
          "  ✅ <strong>Último registrado:</strong> " +
          esc(ultimo.nombre) +
          " · Cédula <strong>" +
          esc(ultimo.cedula) +
          "</strong>" +
          "</div>"
        : "") +
      '  <form id="form-registro-logistico" style="margin-top:16px;">' +
      '    <div class="form-group">' +
      '      <label for="reg-log-nombre">Nombre Completo *</label>' +
      '      <input type="text" id="reg-log-nombre" placeholder="Ej: Juan Carlos Pérez" required autofocus />' +
      "    </div>" +
      '    <div class="form-group">' +
      '      <label for="reg-log-cedula">Número de Cédula *</label>' +
      '      <input type="tel" inputmode="numeric" id="reg-log-cedula" placeholder="Ej: 1020304050" required />' +
      "    </div>" +
      '    <button type="submit" class="btn btn-success btn-lg" style="width:100%;">✅ Registrar Participante</button>' +
      "  </form>" +
      "</div>" +
      (filasRecientes
        ? '<div class="card" style="max-width:540px;margin:0 auto;">' +
          '  <h3 class="card-title" style="margin-bottom:10px;">👥 Registrados en este turno</h3>' +
          '  <div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Cédula</th><th>Acción</th></tr></thead><tbody>' +
          filasRecientes +
          "</tbody></table></div>" +
          "</div>"
        : "");
  }

  function abrirModalRegistroRapidoLogistico(origen) {
    abrirModal(
      "➕ Registrar Nuevo Participante",
      '<p class="card-subtitle" style="margin-top:0;">Ingresa solo el <strong>Nombre</strong> y el <strong>Número de Cédula</strong>.</p>' +
        '<form id="form-modal-registro-logistico" data-origen="' +
        esc(origen || "") +
        '" style="margin-top:12px;">' +
        '  <div class="form-group">' +
        '    <label for="modal-reg-nombre">Nombre Completo *</label>' +
        '    <input type="text" id="modal-reg-nombre" placeholder="Nombre y Apellido" required autofocus />' +
        "  </div>" +
        '  <div class="form-group">' +
        '    <label for="modal-reg-cedula">Número de Cédula *</label>' +
        '    <input type="tel" inputmode="numeric" id="modal-reg-cedula" placeholder="Ej: 1020304050" required />' +
        "  </div>" +
        '  <button type="submit" class="btn btn-success btn-lg" style="width:100%;">✅ Registrar Participante</button>' +
        "</form>"
    );
  }

  async function abrirModalHistorialParticipante(participanteId) {
    const d = await api("/api/participantes/detalle?id=" + encodeURIComponent(participanteId));
    const p = d.participante;
    const esAdmin = state.usuario && state.usuario.rol === "ADMIN";

    const movs = (p.movimientos || [])
      .map(function (m) {
        const sig = m.delta_puntos > 0 ? "+" + m.delta_puntos : String(m.delta_puntos);
        const cls = m.delta_puntos > 0 ? "tag-green" : "tag-amber";
        return (
          "<tr>" +
          "<td>" +
          esc(m.nota || m.tipo) +
          "<div style='font-size:0.75rem;color:var(--text-muted);'>Por: " +
          esc(m.operador_nombre || "-") +
          "</div></td>" +
          '<td><span class="tag ' +
          cls +
          '">' +
          esc(sig) +
          "</span></td>" +
          "<td><strong>" +
          esc(m.saldo_nuevo) +
          "</strong></td>" +
          "<td>" +
          esc(formatearFecha(m.created_at)) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    abrirModal(
      "👤 " + p.nombre + " (" + p.saldo_puntos + " PTS)",
      '<div style="margin-bottom:14px;">Cédula: <strong>' +
        esc(p.cedula) +
        '</strong> · Saldo actual: <span class="pts-badge">' +
        esc(p.saldo_puntos) +
        " PTS</span></div>" +
        (esAdmin
          ? '<form id="form-editar-participante" style="background:var(--surface-alt);padding:12px;border-radius:10px;margin-bottom:12px;">' +
            '  <input type="hidden" id="edit-part-id" value="' +
            esc(p.id) +
            '" />' +
            '  <label style="margin-bottom:8px;">✏️ Corregir Nombre o Cédula</label>' +
            '  <div class="form-row">' +
            '    <input type="text" id="edit-part-cedula" value="' +
            esc(p.cedula) +
            '" required />' +
            '    <input type="text" id="edit-part-nombre" value="' +
            esc(p.nombre) +
            '" required />' +
            "  </div>" +
            '  <button type="submit" class="btn btn-secondary btn-sm" style="margin-top:8px;">Guardar Datos</button>' +
            "</form>" +
            '<form id="form-ajuste-puntos" style="background:var(--surface-alt);padding:12px;border-radius:10px;margin-bottom:14px;">' +
            '  <input type="hidden" id="ajuste-part-id" value="' +
            esc(p.id) +
            '" />' +
            '  <label style="margin-bottom:8px;">⚙️ Ajuste Manual de Puntos (Usa + para sumar o - para restar)</label>' +
            '  <div class="form-row">' +
            '    <input type="number" id="ajuste-delta" placeholder="Ej: 50 o -30" required />' +
            '    <input type="text" id="ajuste-motivo" placeholder="Motivo del ajuste" required />' +
            "  </div>" +
            '  <button type="submit" class="btn btn-primary btn-sm" style="margin-top:8px;">Aplicar Ajuste</button>' +
            "</form>" +
            '<div style="display:flex;justify-content:flex-end;margin-bottom:12px;">' +
            '  <button type="button" class="btn btn-danger btn-sm" data-action="eliminar-participante" data-id="' +
            esc(p.id) +
            '" data-nombre="' +
            esc(p.nombre) +
            '" data-cedula="' +
            esc(p.cedula) +
            '" data-puntos="' +
            esc(p.saldo_puntos) +
            '">🗑️ Eliminar Participante</button>' +
            "</div>"
          : "") +
        "<h4 style='margin:8px 0;'>Historial de Movimientos</h4>" +
        (movs
          ? '<div class="table-wrap"><table><thead><tr><th>Detalle</th><th>Cambio</th><th>Saldo</th><th>Hora</th></tr></thead><tbody>' +
            movs +
            "</tbody></table></div>"
          : '<p class="card-subtitle">Sin movimientos de puntos todavía.</p>')
    );
  }

  // =========================================================================
  // 5. CONSOLA MÓVIL DEL STAND DE JUEGO (QR DEL LOGÍSTICO)
  // =========================================================================
  function inicializarTurnosStand(juego) {
    const n = Math.min(20, Math.max(1, Number((juego && juego.num_turnos) || 3)));
    state.standTurnos = new Array(n).fill(null);
    state.standTurnoActivoIdx = 0;
    state.standPuntajeLibre = "";
  }

  async function cargarDatosStand(qrToken) {
    const d = await api("/api/stand/juego?qr_token=" + encodeURIComponent(qrToken));
    state.standQrToken = qrToken;
    state.standJuego = d.juego;
    state.standRecientes = d.recientes || [];
    inicializarTurnosStand(d.juego);

    // Si hay varias ferias activas en simultáneo, sincronizar la feria del juego escaneado
    if (d.juego && Number(d.juego.feria_id) !== Number(state.feria.id)) {
      const boot = await api("/api/bootstrap?feria=" + encodeURIComponent(d.juego.feria_id), {
        headers: { "X-Feria-Id": String(d.juego.feria_id) },
      });
      state.feria = boot.feria || state.feria;
      state.feriasActivas = boot.ferias_activas || state.feriasActivas;
      try {
        sessionStorage.setItem("feria_seleccionada_id", String(state.feria.id));
      } catch (_e) {}
      const dj = await api("/api/juegos");
      state.juegos = (dj.juegos || []).filter((x) => x.activo);
      renderHeader();
    }
  }

  function obtenerValoresDianaJuego(juego) {
    if (!juego) return [0, 10, 20, 50];
    const lista = [0];
    if (juego.opciones_puntos && String(juego.opciones_puntos).trim() !== "") {
      juego.opciones_puntos.split(",").forEach(function (x) {
        const s = x.trim();
        if (s !== "" && !isNaN(Number(s))) {
          const n = Number(s);
          if (n >= 0 && !lista.includes(n)) lista.push(n);
        }
      });
    } else {
      [10, 20, 30, 50, Number(juego.puntos_base || 50)].forEach(function (n) {
        if (n >= 0 && !lista.includes(n)) lista.push(n);
      });
    }
    const base = Number(juego.puntos_base || 0);
    if (base > 0 && !lista.includes(base)) lista.push(base);
    return lista.sort((a, b) => a - b);
  }

  function calcularSumaTurnosActual() {
    return (state.standTurnos || []).reduce(function (acc, val) {
      return acc + (val !== null && val !== undefined ? Number(val) : 0);
    }, 0);
  }

  function obtenerTurnosJugados() {
    return (state.standTurnos || []).filter(function (v) {
      return v !== null && v !== undefined;
    });
  }

  function renderVistaStandQR() {
    const selectorJuegos = (state.juegos || [])
      .map(function (j) {
        const sel = j.qr_token === state.standQrToken ? "selected" : "";
        return '<option value="' + esc(j.qr_token) + '" ' + sel + ">🎯 " + esc(j.nombre) + " (+" + esc(j.puntos_base) + " pts)</option>";
      })
      .join("");

    if (!state.standJuego) {
      document.getElementById("app-root").innerHTML =
        '<div class="card" style="max-width:560px;margin:0 auto;">' +
        "  <h3>No hay juegos activos en este momento</h3>" +
        "  <p class='card-subtitle'>Mientras el administrador activa los juegos, puedes ir registrando participantes con su Nombre y Cédula.</p>" +
        '  <button type="button" class="btn btn-success" style="margin-top:12px;" data-action="switch-tab" data-tab="registro">➕ Ir a Registrar Participantes</button>' +
        "</div>";
      return;
    }

    const j = state.standJuego;
    const recientesHtml = (state.standRecientes || [])
      .map(function (r) {
        return (
          "<tr>" +
          "<td><strong>" +
          esc(r.participante_nombre) +
          "</strong><div style='font-size:0.76rem;color:var(--text-muted);'>CC " +
          esc(r.participante_cedula) +
          "</div></td>" +
          '<td><span class="tag tag-green">+' +
          esc(r.delta_puntos) +
          " pts</span></td>" +
          "<td>" +
          esc(r.saldo_nuevo) +
          " pts</td>" +
          "<td>" +
          esc(formatearFecha(r.created_at)) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="card" style="max-width:680px;margin:0 auto 18px;border:2px solid #c7d2fe;">' +
      '  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;">' +
      "    <div>" +
      '      <span class="tag tag-green">CONSOLA DE JUEGO ACTIVO</span>' +
      '      <h2 style="margin:4px 0 0;font-size:1.4rem;">🎯 ' +
      esc(j.nombre) +
      "</h2>" +
      "    </div>" +
      '    <select id="stand-selector-juego" style="width:auto;min-width:210px;min-height:42px;font-weight:700;">' +
      selectorJuegos +
      "    </select>" +
      "  </div>" +
      '  <div class="form-group">' +
      '    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">' +
      '      <label for="stand-search-input" style="margin:0;">1. Busca por Cédula o Nombre (1 persona o grupo)</label>' +
      '      <button type="button" class="btn btn-success btn-sm" data-action="abrir-modal-registro-logistico" data-origen="stand">➕ Registrar Participante</button>' +
      "    </div>" +
      '    <div class="search-box-wrap">' +
      '      <input type="search" id="stand-search-input" value="' +
      esc(state.standQuery) +
      '" placeholder="Escribe cédula o nombre para seleccionar o agregar al grupo..." autocomplete="off" autofocus />' +
      '      <button type="button" class="clear-input-btn" data-action="limpiar-busqueda-stand" title="Limpiar">✕</button>' +
      "    </div>" +
      "  </div>" +
      '  <div id="stand-dynamic-zone"></div>' +
      "</div>" +
      '<div class="card" style="max-width:680px;margin:0 auto;">' +
      '  <h3 class="card-title" style="margin-bottom:10px;">🕒 Últimos Puntos Entregados en este Stand</h3>' +
      (recientesHtml
        ? '<div class="table-wrap"><table><thead><tr><th>Participante</th><th>Ganó</th><th>Nuevo Saldo</th><th>Hora</th></tr></thead><tbody>' +
          recientesHtml +
          "</tbody></table></div>"
        : '<p class="card-subtitle">Aún no se han entregado puntos en este juego.</p>') +
      "</div>";

    renderZonaDinamicaStand();
  }

  function calcularPuntosPorPersonaStand(bolsa) {
    const n = Math.max(1, (state.standGrupo || []).length);
    const val = Number(bolsa || 0);
    if (n <= 1 || state.standModoReparto === "CADA_UNO") return val;
    return Math.floor(val / n);
  }

  function construirPanelModosPuntajeHtml() {
    const j = state.standJuego;
    const grupo = state.standGrupo || [];
    const nJug = grupo.length;
    const esGrupo = nJug > 1;
    const dianas = obtenerValoresDianaJuego(j);
    const sumaTurnos = calcularSumaTurnosActual();
    const jugados = obtenerTurnosJugados();
    const ptsTurnosPorPersona = calcularPuntosPorPersonaStand(sumaTurnos);
    const ptsBasePorPersona = calcularPuntosPorPersonaStand(j.puntos_base);

    const desgloseTexto = jugados.length
      ? jugados.join(" + ") +
        " = +" +
        sumaTurnos +
        " PTS" +
        (esGrupo && state.standModoReparto === "DIVIDIR" ? " (+" + ptsTurnosPorPersona + " c/u)" : "")
      : "Toca a qué puntuaciones le pegó";

    const slotsHtml = (state.standTurnos || [])
      .map(function (val, idx) {
        let cls = "turn-slot";
        if (idx === state.standTurnoActivoIdx) cls += " active-turn";
        else if (val !== null) cls += " filled-turn";
        return (
          '<div class="' +
          cls +
          '" data-action="seleccionar-slot-turno" data-idx="' +
          esc(idx) +
          '">' +
          '  <div class="turn-slot-label">Turno ' +
          esc(idx + 1) +
          "</div>" +
          '  <div class="turn-slot-val">' +
          (val === null ? "—" : "+" + esc(val)) +
          "</div>" +
          "</div>"
        );
      })
      .join("");

    const chipsHtml = dianas
      .map(function (pts) {
        const esCero = pts === 0;
        return (
          '<button type="button" class="target-chip-btn ' +
          (esCero ? "zero-chip" : "") +
          '" data-action="marcar-punto-turno" data-pts="' +
          esc(pts) +
          '">' +
          (esCero ? "0 (Falló)" : "+" + esc(pts)) +
          "</button>"
        );
      })
      .join("");

    const selectorModoGrupoHtml = esGrupo
      ? '<div style="background:#eef2ff;border:1.5px solid #c7d2fe;border-radius:12px;padding:12px;">' +
        '  <div style="font-size:0.84rem;font-weight:800;color:#312e81;">👥 Modo de Reparto para los ' +
        esc(nJug) +
        " jugadores seleccionados:</div>" +
        '  <div class="split-mode-toggle">' +
        '    <button type="button" class="split-mode-btn ' +
        (state.standModoReparto === "DIVIDIR" ? "active" : "") +
        '" data-action="cambiar-modo-reparto-stand" data-modo="DIVIDIR">➗ Repartir Bolsa entre los ' +
        esc(nJug) +
        " (ej. Bolirana)</button>" +
        '    <button type="button" class="split-mode-btn ' +
        (state.standModoReparto === "CADA_UNO" ? "active" : "") +
        '" data-action="cambiar-modo-reparto-stand" data-modo="CADA_UNO">🎯 Dar puntaje completo a cada uno</button>' +
        "  </div>" +
        "</div>"
      : "";

    const txtBtnBase = esGrupo
      ? state.standModoReparto === "DIVIDIR"
        ? "⚡ Repartir Bolsa de " + j.puntos_base + " PTS entre " + nJug + " (+" + ptsBasePorPersona + " PTS a cada uno)"
        : "⚡ Asignar +" + j.puntos_base + " PTS a cada uno de los " + nJug + " jugadores"
      : "⚡ Puntaje Rápido Estándar: +" + j.puntos_base + " PTS";

    const txtBtnTurnos = esGrupo
      ? state.standModoReparto === "DIVIDIR"
        ? "🎯 Repartir Suma (" + sumaTurnos + " PTS) entre " + nJug + " (+" + ptsTurnosPorPersona + " PTS c/u)"
        : "🎯 Asignar +" + sumaTurnos + " PTS a cada uno (" + nJug + " jug.)"
      : "🎯 Asignar Suma de Turnos (+" + sumaTurnos + " PTS)";

    const libreNum = Number(state.standPuntajeLibre || 0);
    const librePreview =
      esGrupo && libreNum > 0
        ? state.standModoReparto === "DIVIDIR"
          ? " → Reciben +" + Math.floor(libreNum / nJug) + " PTS cada uno"
          : " → Reciben +" + Math.round(libreNum) + " PTS cada uno"
        : "";

    return (
      '<div class="scoring-modes-box">' +
      selectorModoGrupoHtml +
      // Botón rápido de la Bolsa / Puntaje Base arriba para juegos como Bolirana de 3000 pts
      '  <button type="button" class="btn btn-success btn-lg" data-action="asignar-puntos-stand" data-pts="' +
      esc(j.puntos_base) +
      '" ' +
      (ptsBasePorPersona <= 0 ? "disabled" : "") +
      ">" +
      esc(txtBtnBase) +
      "</button>" +
      // MODO 2: Escribir libremente el número de la puntuación / bolsa
      '  <div class="free-score-panel">' +
      '    <label for="input-puntaje-libre-stand" style="margin-bottom:6px;">✍️ ' +
      (esGrupo ? "O escribe libremente la bolsa/puntaje del grupo" : "O escribe libremente el número de la puntuación") +
      '<span id="stand-libre-preview" style="color:var(--success);">' +
      esc(librePreview) +
      "</span>:</label>" +
      '    <form id="form-puntaje-libre-stand" style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '      <input type="number" inputmode="numeric" id="input-puntaje-libre-stand" min="1" max="' +
      esc(Math.max(Number(j.puntaje_maximo || 50000), 50000)) +
      '" value="' +
      esc(state.standPuntajeLibre) +
      '" placeholder="' +
      (esGrupo ? "Ej: 3000 para repartir" : "Ej: 75") +
      '" style="flex:1;min-width:170px;font-size:1.12rem;font-weight:800;" required />' +
      '      <button type="submit" class="btn btn-primary" style="min-width:185px;">✅ Asignar Puntos</button>' +
      "    </form>" +
      "  </div>" +
      // MODO 3: Calculadora por Turnos (ej. Tiro al Blanco de 3 turnos)
      '  <div class="turns-panel">' +
      '    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '      <div><strong>🎯 Sumar por Turnos / Lanzamientos</strong><div style="font-size:0.8rem;color:var(--text-muted);">Toca a cuáles puntuaciones le pegó en cada turno:</div></div>' +
      '      <div style="display:flex;gap:6px;">' +
      '        <button type="button" class="btn btn-secondary btn-sm" data-action="agregar-slot-turno">+ Turno</button>' +
      '        <button type="button" class="btn btn-secondary btn-sm" data-action="limpiar-turnos">🔄 Limpiar</button>' +
      "      </div>" +
      "    </div>" +
      '    <div class="turns-slots">' +
      slotsHtml +
      "    </div>" +
      '    <div class="target-chips">' +
      chipsHtml +
      "    </div>" +
      '    <div style="display:flex;gap:8px;margin-top:8px;align-items:center;">' +
      '      <input type="number" id="input-valor-turno-libre" min="0" placeholder="¿Otro valor en este turno? Ej: 35" style="min-height:42px;flex:1;" />' +
      '      <button type="button" class="btn btn-secondary btn-sm" style="min-height:42px;" data-action="aplicar-valor-turno-libre">Poner en Turno ' +
      esc(state.standTurnoActivoIdx + 1) +
      "</button>" +
      "    </div>" +
      '    <div class="turns-sum-bar">' +
      "      <div>" +
      '        <div style="font-size:0.75rem;color:#cbd5e1;font-weight:700;text-transform:uppercase;">SUMA AUTOMÁTICA</div>' +
      '        <div style="font-size:1.15rem;font-weight:900;color:#fde68a;">' +
      esc(desgloseTexto) +
      "</div>" +
      "      </div>" +
      '      <span class="pts-badge" style="background:#059669;color:#fff;font-size:1.15rem;">+' +
      esc(sumaTurnos) +
      " PTS</span>" +
      "    </div>" +
      '    <button type="button" class="btn btn-primary btn-lg" data-action="asignar-turnos-stand" ' +
      (sumaTurnos <= 0 || ptsTurnosPorPersona <= 0 ? "disabled" : "") +
      ">" +
      esc(txtBtnTurnos) +
      "</button>" +
      "  </div>" +
      "</div>"
    );
  }

  function renderZonaDinamicaStand() {
    const zone = document.getElementById("stand-dynamic-zone");
    if (!zone || !state.standJuego) return;
    const j = state.standJuego;
    const grupo = state.standGrupo || [];
    const idsEnGrupo = grupo.map((x) => Number(x.id));
    const q = (state.standQuery || "").trim();

    // Resultados de búsqueda para seleccionar o agregar más integrantes al grupo
    let buscadorResultadosHtml = "";
    if (q) {
      const disponibles = (state.standResultados || []).filter((p) => !idsEnGrupo.includes(Number(p.id)));
      const listaHtml = disponibles
        .map(function (p) {
          return (
            '<div class="participant-row" data-action="seleccionar-participante-stand" data-id="' +
            esc(p.id) +
            '">' +
            "  <div><strong>" +
            esc(p.nombre) +
            "</strong><div style='font-size:0.82rem;color:var(--text-muted);'>CC: " +
            esc(p.cedula) +
            " · Tiene " +
            esc(p.saldo_puntos) +
            " pts</div></div>" +
            '  <span class="pts-badge">' +
            (grupo.length > 0 ? "👥 + Agregar al grupo" : "Seleccionar →") +
            "</span>" +
            "</div>"
          );
        })
        .join("");

      const soloDigitos = q.replace(/[^0-9A-Za-z]/g, "");
      const formExpres =
        '<div style="margin-top:10px;padding:14px;border-radius:12px;background:var(--accent-soft);border:1.5px solid #fed7aa;">' +
        '  <div style="font-weight:800;margin-bottom:8px;">⚡ ' +
        (grupo.length > 0
          ? "¿Falta alguien del grupo que no está registrado? Regístralo y agrégalo al grupo:"
          : "¿No aparece en la lista? Regístralo aquí mismo:") +
        "</div>" +
        '  <form id="form-registro-expres-stand">' +
        '    <div class="form-row">' +
        '      <div class="form-group" style="margin-bottom:8px;">' +
        "        <label>Cédula *</label>" +
        '        <input type="tel" inputmode="numeric" id="expres-cedula" value="' +
        esc(/\d/.test(q) ? soloDigitos : "") +
        '" placeholder="Número de cédula" required />' +
        "      </div>" +
        '      <div class="form-group" style="margin-bottom:8px;">' +
        "        <label>Nombre Completo *</label>" +
        '        <input type="text" id="expres-nombre" value="' +
        esc(!/\d/.test(q) ? q : "") +
        '" placeholder="Nombre y Apellido" required />' +
        "      </div>" +
        (grupo.length === 0
          ? '      <div class="form-group" style="margin-bottom:8px;">' +
            "        <label>Puntos Ganados *</label>" +
            '        <input type="number" inputmode="numeric" id="expres-puntos" min="1" max="' +
            esc(Math.max(Number(j.puntaje_maximo || 50000), 50000)) +
            '" value="' +
            esc(j.puntos_base) +
            '" required />' +
            "      </div>"
          : "") +
        "    </div>" +
        '    <button type="submit" class="btn btn-primary btn-lg">' +
        (grupo.length > 0 ? "👥 Registrar e Incluir en este Grupo" : "➕ Registrar Persona y Asignar Puntos") +
        "</button>" +
        "  </form>" +
        "</div>";

      buscadorResultadosHtml =
        (listaHtml ? '<div class="participant-list" style="margin-bottom:12px;">' + listaHtml + "</div>" : "") +
        formExpres;
    }

    // Si hay 1 o varios participantes seleccionados (Individual o Grupo tipo Bolirana)
    let seleccionadosHtml = "";
    if (grupo.length === 1) {
      const p = grupo[0];
      const sugTxt =
        Number(j.tamano_grupo_sugerido || 1) > 1
          ? " (Sugerido para este juego: grupo de " + j.tamano_grupo_sugerido + " personas — busca arriba para agregar más)"
          : " (¿Juego grupal? Busca arriba otra cédula o nombre para sumarlo al grupo)";
      seleccionadosHtml =
        '<div class="selected-person-banner" style="flex-direction:column;align-items:stretch;">' +
        '  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">' +
        "    <div>" +
        '      <span class="tag tag-green">👤 JUGADOR INDIVIDUAL</span>' +
        '      <div style="font-size:1.18rem;font-weight:900;margin-top:2px;">' +
        esc(p.nombre) +
        "</div>" +
        '      <div style="font-size:0.86rem;color:var(--text-muted);">Cédula: ' +
        esc(p.cedula) +
        "</div>" +
        "    </div>" +
        '    <div style="display:flex;align-items:center;gap:8px;">' +
        '      <span class="pts-badge xl">' +
        esc(p.saldo_puntos) +
        " PTS</span>" +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="deseleccionar-stand">Limpiar</button>' +
        "    </div>" +
        "  </div>" +
        '  <div style="font-size:0.82rem;color:#065f46;font-weight:700;">💡 ' +
        esc(sugTxt) +
        "</div>" +
        "</div>" +
        construirPanelModosPuntajeHtml();
    } else if (grupo.length > 1) {
      const sugMeta =
        Number(j.tamano_grupo_sugerido || 1) > 1
          ? " (" + grupo.length + " de " + j.tamano_grupo_sugerido + " sugeridos)"
          : " (" + grupo.length + " participantes)";
      const chipsGrupo = grupo
        .map(function (p, idx) {
          return (
            '<span class="group-member-chip">' +
            "  <span>" +
            esc(idx + 1) +
            ". " +
            esc(p.nombre) +
            " <small style='color:var(--text-muted);'>(" +
            esc(p.saldo_puntos) +
            " pts)</small></span>" +
            '  <button type="button" class="group-chip-remove" data-action="quitar-miembro-stand" data-id="' +
            esc(p.id) +
            '" title="Quitar del grupo">✕</button>' +
            "</span>"
          );
        })
        .join("");

      seleccionadosHtml =
        '<div class="selected-person-banner" style="flex-direction:column;align-items:stretch;">' +
        '  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">' +
        "    <div>" +
        '      <span class="tag tag-amber">👥 JUEGO GRUPAL' +
        esc(sugMeta) +
        "</span>" +
        '      <div style="font-size:0.85rem;color:#065f46;margin-top:4px;font-weight:700;">Puedes seguir buscando arriba para agregar más personas al grupo.</div>' +
        "    </div>" +
        '    <button type="button" class="btn btn-secondary btn-sm" data-action="deseleccionar-stand">Vaciar Grupo</button>' +
        "  </div>" +
        '  <div class="group-chips-wrap">' +
        chipsGrupo +
        "  </div>" +
        "</div>" +
        construirPanelModosPuntajeHtml();
    }

    if (!q && grupo.length === 0) {
      const hintGrupo =
        Number(j.tamano_grupo_sugerido || 1) > 1
          ? "👥 Este juego sugiere grupos de " +
            j.tamano_grupo_sugerido +
            " personas (también permite individual). Busca y toca a cada participante para armar el grupo."
          : "Escribe cédula o nombre para jugar individualmente, o selecciona varias personas para un juego grupal.";
      zone.innerHTML = '<p style="color:var(--text-muted);font-size:0.9rem;margin:6px 0 0;">' + esc(hintGrupo) + "</p>";
      return;
    }

    zone.innerHTML = buscadorResultadosHtml + seleccionadosHtml;
  }

  // =========================================================================
  // 6. INVENTARIO DE PREMIOS (ADMIN) Y TIENDA DE REGALOS POS (REDENCIÓN)
  // =========================================================================
  function renderVistaInventarioAdmin() {
    const prevImg = safeImgSrc(state.tempPremioImg);
    const tarjetas = (state.premios || [])
      .map(function (pr) {
        const img = safeImgSrc(pr.imagen_data);
        const bajoStock = pr.stock_actual > 0 && pr.stock_actual <= pr.stock_minimo;
        return (
          '<div class="prize-card ' +
          (pr.stock_actual === 0 ? "agotado" : "") +
          '">' +
          "  <div>" +
          '    <div class="prize-thumb">' +
          (img ? '<img src="' + esc(img) + '" alt="" />' : "🎁") +
          "</div>" +
          '    <div style="display:flex;justify-content:space-between;align-items:start;margin-top:10px;gap:6px;">' +
          '      <h4 style="margin:0;">' +
          esc(pr.nombre) +
          "</h4>" +
          (!pr.activo ? '<span class="tag tag-gray">Oculto</span>' : "") +
          "    </div>" +
          '    <div style="margin:8px 0;"><span class="pts-badge">' +
          esc(pr.costo_puntos) +
          " PTS</span></div>" +
          "    <div>" +
          (pr.stock_actual === 0
            ? '<span class="tag tag-red">AGOTADO (0)</span>'
            : bajoStock
            ? '<span class="tag tag-amber">¡Quedan ' + esc(pr.stock_actual) + "!</span>"
            : '<span class="tag tag-green">Stock: ' + esc(pr.stock_actual) + " disp.</span>") +
          ' <span style="font-size:0.78rem;color:var(--text-muted);">· Entregados: ' +
          esc(pr.unidades_redimidas || 0) +
          "</span></div>" +
          "  </div>" +
          '  <div style="display:flex;gap:6px;margin-top:8px;">' +
          '    <button type="button" class="btn btn-success btn-sm" style="flex:1;" data-action="reabastecer-premio" data-id="' +
          esc(pr.id) +
          '">+ Stock</button>' +
          '    <button type="button" class="btn btn-secondary btn-sm" style="flex:1;" data-action="editar-premio" data-id="' +
          esc(pr.id) +
          '">✏️ Editar</button>' +
          "  </div>" +
          "</div>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="card">' +
      '  <h2 class="card-title">🎁 Agregar Regalo al Inventario de la Tienda</h2>' +
      '  <p class="card-subtitle">Define cada regalo, su foto opcional, su valor en puntos y cuántas unidades tienes disponibles.</p>' +
      '  <form id="form-nuevo-premio" style="margin-top:14px;">' +
      '    <div class="form-row">' +
      '      <div class="form-group">' +
      '        <label for="premio-nombre">Nombre del Regalo *</label>' +
      '        <input type="text" id="premio-nombre" placeholder="Ej: Termo Metálico" required />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="premio-costo">Valor en Puntos *</label>' +
      '        <input type="number" id="premio-costo" min="1" placeholder="Ej: 150" required />' +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="premio-stock">Cantidad en Inventario (Stock) *</label>' +
      '        <input type="number" id="premio-stock" min="0" value="20" required />' +
      "      </div>" +
      "    </div>" +
      '    <div class="form-row">' +
      '      <div class="form-group">' +
      "        <label>Foto del Regalo (Opcional)</label>" +
      '        <div style="display:flex;align-items:center;gap:10px;">' +
      '          <div class="logo-preview-lg" id="premio-img-preview" style="width:54px;height:54px;font-size:1.5rem;">' +
      (prevImg ? '<img src="' + esc(prevImg) + '" alt="" />' : "🎁") +
      "</div>" +
      '          <input type="file" id="premio-img-input" accept="image/*" />' +
      "        </div>" +
      "      </div>" +
      '      <div class="form-group">' +
      '        <label for="premio-minimo">Avisar stock bajo cuando queden</label>' +
      '        <input type="number" id="premio-minimo" min="0" value="5" />' +
      "      </div>" +
      "    </div>" +
      '    <button type="submit" class="btn btn-primary">➕ Guardar Regalo en Inventario</button>' +
      "  </form>" +
      "</div>" +
      (tarjetas
        ? '<div class="catalog-grid">' + tarjetas + "</div>"
        : '<div class="card"><p class="card-subtitle">Aún no hay regalos cargados en el inventario.</p></div>');
  }

  function abrirModalEditarPremio(premioId) {
    const pr = (state.premios || []).find((x) => Number(x.id) === Number(premioId));
    if (!pr) return;
    state.tempPremioImg = pr.imagen_data || "";
    const img = safeImgSrc(state.tempPremioImg);
    abrirModal(
      "✏️ Editar Regalo: " + pr.nombre,
      '<form id="form-editar-premio">' +
        '  <input type="hidden" id="edit-premio-id" value="' +
        esc(pr.id) +
        '" />' +
        '  <div class="form-group"><label>Nombre *</label><input type="text" id="edit-premio-nombre" value="' +
        esc(pr.nombre) +
        '" required /></div>' +
        '  <div class="form-row">' +
        '    <div class="form-group"><label>Valor en Puntos *</label><input type="number" id="edit-premio-costo" min="1" value="' +
        esc(pr.costo_puntos) +
        '" required /></div>' +
        '    <div class="form-group"><label>Stock Actual *</label><input type="number" id="edit-premio-stock" min="0" value="' +
        esc(pr.stock_actual) +
        '" required /></div>' +
        "  </div>" +
        '  <div class="form-row">' +
        '    <div class="form-group"><label>Alerta stock bajo</label><input type="number" id="edit-premio-minimo" min="0" value="' +
        esc(pr.stock_minimo) +
        '" /></div>' +
        '    <div class="form-group"><label>Estado</label><select id="edit-premio-activo">' +
        '      <option value="1" ' +
        (pr.activo ? "selected" : "") +
        ">Visible en Tienda</option>" +
        '      <option value="0" ' +
        (!pr.activo ? "selected" : "") +
        ">Oculto</option>" +
        "    </select></div>" +
        "  </div>" +
        '  <div class="form-group"><label>Cambiar Foto</label>' +
        '    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">' +
        '      <div class="logo-preview-lg" id="edit-premio-img-preview" style="width:58px;height:58px;">' +
        (img ? '<img src="' + esc(img) + '" alt="" />' : "🎁") +
        "</div>" +
        '      <input type="file" id="edit-premio-img-input" accept="image/*" style="flex:1;min-width:160px;" />' +
        (img ? '<button type="button" class="btn btn-danger btn-sm" data-action="quitar-foto-premio">Quitar foto</button>' : "") +
        "    </div>" +
        "  </div>" +
        '  <button type="submit" class="btn btn-primary btn-lg">Guardar Cambios</button>' +
        "</form>"
    );
  }

  function calcularTotalCarrito() {
    let total = 0;
    Object.keys(state.carrito).forEach(function (pid) {
      const cant = state.carrito[pid] || 0;
      const pr = (state.premios || []).find((x) => Number(x.id) === Number(pid));
      if (pr && cant > 0) {
        total += pr.costo_puntos * cant;
      }
    });
    return total;
  }

  function calcularSaldoTotalTienda() {
    return (state.tiendaGrupo || []).reduce(function (acc, p) {
      return acc + Number(p.saldo_puntos || 0);
    }, 0);
  }

  function calcularSumaAportesTienda() {
    return (state.tiendaGrupo || []).reduce(function (acc, p) {
      return acc + Math.max(0, Number(state.tiendaAportes[p.id] || 0));
    }, 0);
  }

  function repartirAportesTiendaPartesIguales() {
    const grupo = state.tiendaGrupo || [];
    const total = calcularTotalCarrito();
    state.tiendaAportes = {};
    if (!grupo.length || total <= 0) {
      grupo.forEach(function (p) {
        state.tiendaAportes[p.id] = 0;
      });
      return;
    }
    if (grupo.length === 1) {
      state.tiendaAportes[grupo[0].id] = Math.min(total, Number(grupo[0].saldo_puntos || 0));
      return;
    }
    // Reparto equitativo inteligente respetando el tope de saldo de cada integrante
    let restante = total;
    let pendientes = grupo.map(function (p) {
      return { id: p.id, cap: Number(p.saldo_puntos || 0), asig: 0 };
    });

    while (restante > 0 && pendientes.some((x) => x.cap - x.asig > 0)) {
      const activos = pendientes.filter((x) => x.cap - x.asig > 0);
      const cuota = Math.floor(restante / activos.length);
      if (cuota === 0) {
        for (let i = 0; i < activos.length && restante > 0; i++) {
          activos[i].asig += 1;
          restante -= 1;
        }
        break;
      }
      let avanzo = false;
      activos.forEach(function (a) {
        const disp = a.cap - a.asig;
        const dar = Math.min(disp, cuota);
        if (dar > 0) {
          a.asig += dar;
          restante -= dar;
          avanzo = true;
        }
      });
      if (!avanzo) break;
    }

    pendientes.forEach(function (x) {
      state.tiendaAportes[x.id] = x.asig;
    });
  }

  function repartirAportesTiendaProporcional() {
    const grupo = state.tiendaGrupo || [];
    const total = calcularTotalCarrito();
    const saldoTotal = calcularSaldoTotalTienda();
    if (!grupo.length || total <= 0 || saldoTotal <= 0) {
      repartirAportesTiendaPartesIguales();
      return;
    }
    state.tiendaAportes = {};
    let asignado = 0;
    grupo.forEach(function (p, idx) {
      const cap = Number(p.saldo_puntos || 0);
      if (idx === grupo.length - 1) {
        state.tiendaAportes[p.id] = Math.min(cap, Math.max(0, total - asignado));
      } else {
        const prop = Math.min(cap, Math.floor((total * cap) / saldoTotal));
        state.tiendaAportes[p.id] = prop;
        asignado += prop;
      }
    });
    // Si por redondeos faltó algún punto, completarlo en quienes aún tengan saldo
    let faltante = total - calcularSumaAportesTienda();
    for (let i = 0; i < grupo.length && faltante > 0; i++) {
      const p = grupo[i];
      const libre = Number(p.saldo_puntos || 0) - Number(state.tiendaAportes[p.id] || 0);
      if (libre > 0) {
        const extra = Math.min(libre, faltante);
        state.tiendaAportes[p.id] += extra;
        faltante -= extra;
      }
    }
  }

  function renderVistaTiendaPOS() {
    document.getElementById("app-root").innerHTML =
      '<div class="pos-layout">' +
      "  <div>" +
      '    <div class="card">' +
      '      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">' +
      "        <div>" +
      '          <h2 class="card-title">🛒 Tienda de Regalos — Canje Individual o Grupal ("Vaca de Puntos")</h2>' +
      '          <p class="card-subtitle">Selecciona 1 persona para canje individual, o busca y agrega varias personas para unir sus puntos.</p>' +
      "        </div>" +
      '        <button type="button" class="btn btn-success btn-sm" data-action="abrir-modal-registro-logistico" data-origen="tienda">➕ Registrar Participante</button>' +
      "      </div>" +
      '      <div class="search-box-wrap" style="margin-top:12px;">' +
      '        <input type="search" id="tienda-search-input" value="' +
      esc(state.tiendaQuery) +
      '" placeholder="Buscar por cédula o nombre para seleccionar o unir más personas..." autocomplete="off" />' +
      '        <button type="button" class="clear-input-btn" data-action="limpiar-busqueda-tienda">✕</button>' +
      "      </div>" +
      '      <div id="tienda-person-zone" style="margin-top:12px;"></div>' +
      "    </div>" +
      '    <div class="card">' +
      '      <h3 class="card-title" style="margin-bottom:12px;">🎁 Inventario Disponible para Redimir</h3>' +
      '      <div id="tienda-catalogo-zone"></div>' +
      "    </div>" +
      "  </div>" +
      '  <div class="card" style="position:sticky;top:118px;" id="tienda-carrito-zone"></div>' +
      "</div>";

    actualizarZonasTiendaPOS();
  }

  function actualizarZonasTiendaPOS() {
    const personZone = document.getElementById("tienda-person-zone");
    const catZone = document.getElementById("tienda-catalogo-zone");
    const cartZone = document.getElementById("tienda-carrito-zone");
    if (!personZone || !catZone || !cartZone) return;

    const grupo = state.tiendaGrupo || [];
    const hayPersonas = grupo.length > 0;
    const esGrupo = grupo.length > 1;
    const idsGrupo = grupo.map((x) => Number(x.id));
    const saldoCombinado = calcularSaldoTotalTienda();
    const totalCarrito = calcularTotalCarrito();
    const saldoRestante = hayPersonas ? saldoCombinado - totalCarrito : 0;

    // Si es 1 sola persona, sincronizar su aporte automáticamente al 100% del carrito
    if (grupo.length === 1) {
      state.tiendaAportes[grupo[0].id] = totalCarrito;
    }

    // 1. Resultados de búsqueda + Personas seleccionadas (1 o Grupo)
    let resultadosBusqHtml = "";
    if (state.tiendaQuery.trim()) {
      const disponibles = (state.tiendaResultados || []).filter((x) => !idsGrupo.includes(Number(x.id)));
      const filas = disponibles
        .map(function (item) {
          return (
            '<div class="participant-row" data-action="seleccionar-persona-tienda" data-id="' +
            esc(item.id) +
            '">' +
            "  <div><strong>" +
            esc(item.nombre) +
            "</strong><div style='font-size:0.82rem;color:var(--text-muted);'>CC: " +
            esc(item.cedula) +
            "</div></div>" +
            '  <span class="pts-badge">' +
            (hayPersonas ? "🤝 + Unir sus " + esc(item.saldo_puntos) + " PTS" : esc(item.saldo_puntos) + " PTS →") +
            "</span>" +
            "</div>"
          );
        })
        .join("");
      resultadosBusqHtml = filas
        ? '<div class="participant-list" style="margin-bottom:12px;">' + filas + "</div>"
        : '<p class="card-subtitle" style="margin-bottom:10px;">No hay más coincidencias para "' +
          esc(state.tiendaQuery) +
          '".</p>';
    }

    let bannerSeleccionadosHtml = "";
    if (grupo.length === 1) {
      const p = grupo[0];
      bannerSeleccionadosHtml =
        '<div class="selected-person-banner" style="margin-bottom:0;flex-direction:column;align-items:stretch;">' +
        '  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">' +
        "    <div>" +
        '      <span class="tag tag-green">👤 CANJE INDIVIDUAL</span>' +
        '      <div style="font-size:1.2rem;font-weight:900;margin-top:2px;">' +
        esc(p.nombre) +
        "</div>" +
        '      <div style="font-size:0.88rem;color:var(--text-muted);">Cédula: ' +
        esc(p.cedula) +
        "</div>" +
        "    </div>" +
        '    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
        '      <span class="pts-badge xl">' +
        esc(p.saldo_puntos) +
        " PTS</span>" +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="ver-historial-participante" data-id="' +
        esc(p.id) +
        '">Historial</button>' +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="cambiar-persona-tienda">Limpiar</button>' +
        "    </div>" +
        "  </div>" +
        '  <div style="font-size:0.82rem;color:#065f46;font-weight:700;">🤝 ¿Premio grupal? Busca arriba otra cédula o nombre para unir sus puntos con ' +
        esc(p.nombre) +
        ".</div>" +
        "</div>";
    } else if (esGrupo) {
      const chips = grupo
        .map(function (m) {
          return (
            '<span class="group-member-chip">' +
            "  <span>" +
            esc(m.nombre) +
            " <strong>(" +
            esc(m.saldo_puntos) +
            " pts)</strong></span>" +
            '  <button type="button" class="group-chip-remove" data-action="quitar-miembro-tienda" data-id="' +
            esc(m.id) +
            '" title="Quitar">✕</button>' +
            "</span>"
          );
        })
        .join("");

      bannerSeleccionadosHtml =
        '<div class="selected-person-banner" style="margin-bottom:0;flex-direction:column;align-items:stretch;">' +
        '  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">' +
        "    <div>" +
        '      <span class="tag tag-amber">🤝 CANJE GRUPAL (' +
        esc(grupo.length) +
        " PERSONAS UNIENDO PUNTOS)</span>" +
        '      <div style="font-size:0.84rem;color:#065f46;font-weight:700;margin-top:4px;">Puedes seguir buscando arriba para unir a más personas.</div>' +
        "    </div>" +
        '    <div style="display:flex;align-items:center;gap:8px;">' +
        '      <span class="pts-badge xl">Total unido: ' +
        esc(saldoCombinado) +
        " PTS</span>" +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="cambiar-persona-tienda">Vaciar</button>' +
        "    </div>" +
        "  </div>" +
        '  <div class="group-chips-wrap">' +
        chips +
        "  </div>" +
        "</div>";
    }

    if (!resultadosBusqHtml && !bannerSeleccionadosHtml) {
      personZone.innerHTML =
        '<p class="card-subtitle" style="margin:4px 0 0;">👆 Busca una persona (individual) o varias personas (grupal) para activar el semáforo de regalos.</p>';
    } else {
      personZone.innerHTML = resultadosBusqHtml + bannerSeleccionadosHtml;
    }

    // 2. Catálogo con Semáforo Inteligente según saldo individual o combinado del grupo
    if (!state.premios || state.premios.length === 0) {
      catZone.innerHTML = '<p class="card-subtitle">No hay premios registrados en el inventario.</p>';
    } else {
      catZone.innerHTML =
        '<div class="catalog-grid">' +
        state.premios
          .map(function (pr) {
            const img = safeImgSrc(pr.imagen_data);
            const enCarrito = state.carrito[pr.id] || 0;
            const stockDisp = pr.stock_actual - enCarrito;
            const agotado = pr.stock_actual <= 0;
            const alcanza = hayPersonas && stockDisp > 0 && saldoRestante >= pr.costo_puntos;
            const faltan = hayPersonas ? Math.max(0, pr.costo_puntos - saldoRestante) : 0;

            let cls = "prize-card";
            if (agotado) cls += " agotado";
            else if (alcanza) cls += " canjeable";
            else if (hayPersonas) cls += " insuficiente";

            let botonAccion = "";
            if (agotado) {
              botonAccion = '<span class="tag tag-red">AGOTADO</span>';
            } else if (!hayPersonas) {
              botonAccion = '<span class="tag tag-gray">Stock: ' + esc(pr.stock_actual) + "</span>";
            } else if (stockDisp <= 0) {
              botonAccion = '<span class="tag tag-amber">Máx. stock en canje</span>';
            } else if (alcanza) {
              botonAccion =
                '<button type="button" class="btn btn-success btn-sm" style="width:100%;" data-action="agregar-carrito" data-id="' +
                esc(pr.id) +
                '">+ Agregar al Canje</button>';
            } else {
              botonAccion = '<span class="tag tag-amber">Faltan ' + esc(faltan) + " pts</span>";
            }

            return (
              '<div class="' +
              cls +
              '">' +
              "  <div>" +
              '    <div class="prize-thumb">' +
              (img ? '<img src="' + esc(img) + '" alt="" />' : "🎁") +
              "</div>" +
              '    <h4 style="margin:10px 0 4px;">' +
              esc(pr.nombre) +
              "</h4>" +
              '    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">' +
              '      <span class="pts-badge">' +
              esc(pr.costo_puntos) +
              " PTS</span>" +
              '      <span style="font-size:0.78rem;color:var(--text-muted);font-weight:700;">Disp: ' +
              esc(pr.stock_actual) +
              "</span>" +
              "    </div>" +
              "  </div>" +
              "  <div>" +
              botonAccion +
              "</div>" +
              "</div>"
            );
          })
          .join("") +
        "</div>";
    }

    // 3. Resumen del Canje (Individual o Grupal con reparto en partes iguales / libre)
    if (!hayPersonas) {
      cartZone.innerHTML =
        '<h3 class="card-title">🧾 Resumen de Redención</h3>' +
        '<p class="card-subtitle" style="margin-top:8px;">Busca y selecciona 1 persona (canje individual) o varias personas (canje grupal).</p>';
      return;
    }

    const itemsIds = Object.keys(state.carrito).filter((id) => state.carrito[id] > 0);
    const itemsHtml = itemsIds
      .map(function (id) {
        const pr = state.premios.find((x) => Number(x.id) === Number(id));
        if (!pr) return "";
        const cant = state.carrito[id];
        return (
          '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);gap:8px;">' +
          "  <div><strong>" +
          esc(pr.nombre) +
          "</strong><div style='font-size:0.8rem;color:var(--text-muted);'>" +
          esc(cant) +
          " x " +
          esc(pr.costo_puntos) +
          " = " +
          esc(cant * pr.costo_puntos) +
          " pts</div></div>" +
          '  <div style="display:flex;align-items:center;gap:6px;">' +
          '    <button type="button" class="btn btn-secondary btn-sm" data-action="restar-carrito" data-id="' +
          esc(pr.id) +
          '">−</button>' +
          "    <strong>" +
          esc(cant) +
          "</strong>" +
          '    <button type="button" class="btn btn-secondary btn-sm" data-action="agregar-carrito" data-id="' +
          esc(pr.id) +
          '">+</button>' +
          "  </div>" +
          "</div>"
        );
      })
      .join("");

    let bloqueAportesGrupalesHtml = "";
    let aportesValidos = true;

    if (esGrupo && totalCarrito > 0) {
      const sumaAportes = calcularSumaAportesTienda();
      const dif = totalCarrito - sumaAportes;
      const algunExceso = grupo.some((m) => Number(state.tiendaAportes[m.id] || 0) > Number(m.saldo_puntos || 0));
      aportesValidos = dif === 0 && !algunExceso;

      const filasAportes = grupo
        .map(function (m) {
          const valAp = Math.max(0, Number(state.tiendaAportes[m.id] || 0));
          const excede = valAp > Number(m.saldo_puntos || 0);
          return (
            '<div class="aporte-row" style="' +
            (excede ? "border-color:var(--danger);background:var(--danger-soft);" : "") +
            '">' +
            "  <div style='min-width:0;'>" +
            "    <div style='font-weight:800;font-size:0.88rem;'>" +
            esc(m.nombre) +
            "</div>" +
            "    <div style='font-size:0.75rem;color:var(--text-muted);'>Tiene " +
            esc(m.saldo_puntos) +
            " pts</div>" +
            "  </div>" +
            '  <div style="display:flex;align-items:center;gap:6px;">' +
            '    <input type="number" class="aporte-input" min="0" max="' +
            esc(m.saldo_puntos) +
            '" data-aporte-pid="' +
            esc(m.id) +
            '" value="' +
            esc(valAp) +
            '" />' +
            "    <span style='font-size:0.78rem;font-weight:700;'>pts</span>" +
            "  </div>" +
            "</div>"
          );
        })
        .join("");

      let estadoSumaMsg = "";
      if (algunExceso) {
        estadoSumaMsg =
          '<div style="color:var(--danger);font-size:0.84rem;font-weight:800;margin-top:6px;">⚠️ Alguien supera sus puntos disponibles.</div>';
      } else if (dif > 0) {
        estadoSumaMsg =
          '<div id="tienda-aportes-status" style="color:var(--warning);font-size:0.84rem;font-weight:800;margin-top:6px;">⚠️ Faltan repartir ' +
          esc(dif) +
          " pts entre el grupo.</div>";
      } else if (dif < 0) {
        estadoSumaMsg =
          '<div id="tienda-aportes-status" style="color:var(--danger);font-size:0.84rem;font-weight:800;margin-top:6px;">⚠️ Se pasaron por ' +
          esc(Math.abs(dif)) +
          " pts del valor del premio.</div>";
      } else {
        estadoSumaMsg =
          '<div id="tienda-aportes-status" style="color:var(--success);font-size:0.84rem;font-weight:800;margin-top:6px;">✅ Suma exacta (' +
          esc(sumaAportes) +
          " pts) lista para redimir.</div>";
      }

      bloqueAportesGrupalesHtml =
        '<div style="margin-top:12px;padding:12px;border-radius:12px;background:#eef2ff;border:1.5px solid #c7d2fe;">' +
        '  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px;">' +
        '    <strong style="font-size:0.88rem;color:#312e81;">🤝 ¿Cuánto aporta cada uno?</strong>' +
        '    <div style="display:flex;gap:6px;">' +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="repartir-aportes-iguales">⚖️ Partes Iguales</button>' +
        '      <button type="button" class="btn btn-secondary btn-sm" data-action="repartir-aportes-proporcional">📊 Proporcional</button>' +
        "    </div>" +
        "  </div>" +
        filasAportes +
        estadoSumaMsg +
        "</div>";
    }

    cartZone.innerHTML =
      '<h3 class="card-title">🧾 Resumen de Redención ' +
      (esGrupo ? "(Grupal)" : "") +
      "</h3>" +
      '<div style="margin:12px 0;padding:12px;border-radius:10px;background:var(--surface-alt);">' +
      '  <div style="display:flex;justify-content:space-between;"><span>' +
      (esGrupo ? "Puntos unidos (" + grupo.length + " pers.):" : "Saldo de " + esc(grupo[0].nombre) + ":") +
      "</span><strong>" +
      esc(saldoCombinado) +
      " pts</strong></div>" +
      '  <div style="display:flex;justify-content:space-between;color:var(--danger);margin-top:4px;"><span>Total a redimir:</span><strong>-' +
      esc(totalCarrito) +
      " pts</strong></div>" +
      '  <hr style="border:none;border-top:1px solid var(--border);margin:8px 0;" />' +
      '  <div style="display:flex;justify-content:space-between;font-size:1.08rem;"><span>Saldo restante:</span><strong style="color:var(--success);">' +
      esc(saldoRestante) +
      " pts</strong></div>" +
      "</div>" +
      (itemsHtml || '<p class="card-subtitle">Agrega uno o más regalos disponibles del catálogo.</p>') +
      bloqueAportesGrupalesHtml +
      '<button type="button" class="btn btn-success btn-lg" style="margin-top:14px;" id="btn-confirmar-canje" data-action="confirmar-canje" ' +
      (itemsIds.length === 0 || saldoRestante < 0 || !aportesValidos ? "disabled" : "") +
      ">🎁 " +
      (esGrupo ? "Confirmar Redención Grupal" : "Confirmar Redención y Descontar Puntos") +
      "</button>";
  }

  // =========================================================================
  // 7. RESUMEN EN VIVO, AUDITORÍA Y GESTIÓN DE USUARIOS (ADMIN)
  // =========================================================================
  function renderVistaResumenAdmin() {
    const r = state.resumen || {
      total_participantes: 0,
      puntos_emitidos: 0,
      puntos_redimidos: 0,
      puntos_circulacion: 0,
      total_redenciones: 0,
      alertas_stock: [],
      ultimas_redenciones: [],
    };

    const alertasHtml = (r.alertas_stock || [])
      .map(function (a) {
        return (
          '<span class="tag ' +
          (a.stock_actual === 0 ? "tag-red" : "tag-amber") +
          '" style="margin-right:6px;margin-bottom:6px;">' +
          esc(a.nombre) +
          ": quedan " +
          esc(a.stock_actual) +
          "</span>"
        );
      })
      .join("");

    const redencionesHtml = (r.ultimas_redenciones || [])
      .map(function (red) {
        const det = (red.items || []).map((i) => i.cantidad + "x " + i.nombre_premio).join(", ");
        const aps = red.aportantes || [];
        const quienHtml =
          aps.length > 1
            ? "<strong>🤝 Grupo (" +
              esc(aps.length) +
              " pers.)</strong><div style='font-size:0.75rem;color:var(--text-muted);'>" +
              aps.map((a) => esc(a.nombre) + " (-" + esc(a.puntos_aportados) + ")").join(", ") +
              "</div>"
            : "<strong>" +
              esc(red.participante_nombre) +
              "</strong><div style='font-size:0.75rem;color:var(--text-muted);'>CC " +
              esc(red.participante_cedula) +
              "</div>";
        return (
          "<tr>" +
          "<td>#" +
          esc(red.id) +
          "</td>" +
          "<td>" +
          quienHtml +
          "</td>" +
          "<td>" +
          esc(det) +
          "</td>" +
          "<td><strong>-" +
          esc(red.total_puntos) +
          " pts</strong></td>" +
          "<td>" +
          (red.estado === "ANULADA"
            ? '<span class="tag tag-red">Anulada</span>'
            : '<button type="button" class="btn btn-danger btn-sm" data-action="anular-redencion" data-id="' +
              esc(red.id) +
              '">Anular y Devolver</button>') +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    const usuariosHtml = (state.usuarios || [])
      .map(function (u) {
        const esPropio = state.usuario && Number(u.id) === Number(state.usuario.id);
        const feriaAsigTxt =
          u.rol === "ADMIN"
            ? "Todas"
            : u.feria_asignada_nombre
            ? "🎪 " + u.feria_asignada_nombre
            : "Todas las activas";
        return (
          "<tr>" +
          "<td><strong>" +
          esc(u.username) +
          "</strong>" +
          (!u.activo ? ' <span class="tag tag-red">Inactivo</span>' : "") +
          "</td>" +
          "<td>" +
          esc(u.nombre_mostrar) +
          "<div style='font-size:0.75rem;color:var(--text-muted);'>Feria: " +
          esc(feriaAsigTxt) +
          "</div></td>" +
          '<td><span class="tag ' +
          (u.rol === "ADMIN" ? "tag-amber" : "tag-green") +
          '">' +
          esc(u.rol) +
          "</span></td>" +
          "<td>" +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '  <button type="button" class="btn btn-secondary btn-sm" data-action="cambiar-clave-usuario" data-id="' +
          esc(u.id) +
          '">🔑 Editar</button>' +
          (!esPropio
            ? '  <button type="button" class="btn btn-danger btn-sm" data-action="eliminar-usuario" data-id="' +
              esc(u.id) +
              '" data-username="' +
              esc(u.username) +
              '">🗑️ Eliminar</button>'
            : "") +
          "</div>" +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    document.getElementById("app-root").innerHTML =
      '<div class="stats-grid">' +
      '  <div class="stat-card"><div class="stat-label">Participantes</div><div class="stat-value">' +
      esc(r.total_participantes) +
      "</div></div>" +
      '  <div class="stat-card"><div class="stat-label">Puntos Ganados</div><div class="stat-value" style="color:var(--success);">+' +
      esc(r.puntos_emitidos) +
      "</div></div>" +
      '  <div class="stat-card"><div class="stat-label">Puntos Redimidos</div><div class="stat-value" style="color:var(--accent);">-' +
      esc(r.puntos_redimidos) +
      "</div></div>" +
      '  <div class="stat-card"><div class="stat-label">Puntos por Redimir</div><div class="stat-value" style="color:var(--primary);">' +
      esc(r.puntos_circulacion) +
      "</div></div>" +
      "</div>" +
      (alertasHtml
        ? '<div class="card" style="background:var(--warning-soft);border-color:#fde68a;"><strong>⚠️ Alertas de Inventario Bajo:</strong><div style="margin-top:8px;">' +
          alertasHtml +
          "</div></div>"
        : "") +
      '<div class="grid-2">' +
      '  <div class="card">' +
      '    <h3 class="card-title" style="margin-bottom:10px;">🎁 Últimas Redenciones en la Tienda</h3>' +
      (redencionesHtml
        ? '<div class="table-wrap"><table><thead><tr><th>#</th><th>Persona</th><th>Regalos</th><th>Puntos</th><th>Acción</th></tr></thead><tbody>' +
          redencionesHtml +
          "</tbody></table></div>"
        : '<p class="card-subtitle">Aún no se han realizado canjes en la tienda.</p>') +
      "  </div>" +
      '  <div class="card">' +
      '    <div class="card-header">' +
      '      <h3 class="card-title">🔐 Cuentas de Logísticos y Administradores</h3>' +
      '      <button type="button" class="btn btn-primary btn-sm" data-action="modal-nuevo-usuario">+ Nuevo Operador</button>' +
      "    </div>" +
      '    <div class="table-wrap"><table><thead><tr><th>Usuario</th><th>Nombre</th><th>Rol</th><th>Acción</th></tr></thead><tbody>' +
      usuariosHtml +
      "</tbody></table></div>" +
      "  </div>" +
      "</div>";
  }

  function abrirModalUsuario(usuarioId) {
    const u = usuarioId ? (state.usuarios || []).find((x) => Number(x.id) === Number(usuarioId)) : null;
    const feriasDisponibles = state.feriasList && state.feriasList.length ? state.feriasList : state.feriasActivas || [];
    const opcionesFeria =
      '<option value="0">Todas las ferias activas (puede atender cualquiera)</option>' +
      feriasDisponibles
        .map(function (f) {
          const sel = u && Number(u.feria_asignada_id) === Number(f.id) ? "selected" : "";
          return '<option value="' + esc(f.id) + '" ' + sel + ">Solo en: " + esc(f.nombre) + "</option>";
        })
        .join("");

    abrirModal(
      u ? "🔑 Editar Operador: " + u.username : "➕ Crear Cuenta de Logístico / Admin",
      '<form id="form-guardar-usuario">' +
        '  <input type="hidden" id="usr-id" value="' +
        esc(u ? u.id : "") +
        '" />' +
        '  <div class="form-group"><label>Usuario para iniciar sesión *</label><input type="text" id="usr-username" value="' +
        esc(u ? u.username : "") +
        '" placeholder="Ej: stand1 o tienda" required /></div>' +
        '  <div class="form-group"><label>Nombre del Encargado *</label><input type="text" id="usr-nombre" value="' +
        esc(u ? u.nombre_mostrar : "") +
        '" placeholder="Ej: Pedro Logística" required /></div>' +
        '  <div class="form-group"><label>Rol *</label><select id="usr-rol">' +
        '    <option value="LOGISTICO" ' +
        (u && u.rol === "LOGISTICO" ? "selected" : "") +
        ">Logístico (Juegos QR y Tienda de Regalos)</option>" +
        '    <option value="ADMIN" ' +
        (u && u.rol === "ADMIN" ? "selected" : "") +
        ">Administrador Total</option>" +
        "  </select></div>" +
        '  <div class="form-group"><label>Feria asignada (para trabajar varias ferias a la vez)</label><select id="usr-feria">' +
        opcionesFeria +
        "  </select></div>" +
        '  <div class="form-group"><label>' +
        (u ? "Nueva Contraseña (déjala vacía para no cambiarla)" : "Contraseña *") +
        '</label><input type="password" id="usr-pass" placeholder="Mínimo 4 caracteres" ' +
        (u ? "" : "required") +
        " /></div>" +
        (u
          ? '  <div class="form-group"><label>Estado de la Cuenta</label><select id="usr-activo">' +
            '    <option value="1" ' +
            (u.activo ? "selected" : "") +
            ">Activa</option>" +
            '    <option value="0" ' +
            (!u.activo ? "selected" : "") +
            ">Desactivada (No puede iniciar sesión)</option>" +
            "  </select></div>"
          : "") +
        '  <button type="submit" class="btn btn-primary btn-lg">Guardar Operador</button>' +
        "</form>"
    );
  }

  // =========================================================================
  // MANEJO DE EVENTOS GLOBALES (DELEGACIÓN SEGURA)
  // =========================================================================
  let standSearchTimer = null;
  let tiendaSearchTimer = null;

  async function ejecutarAsignacionStand(payload, botonEl) {
    const todosBotonesStand = Array.from(
      document.querySelectorAll("[data-action='asignar-puntos-stand'], [data-action='asignar-turnos-stand']")
    );
    if (botonEl) botonEl.disabled = true;
    todosBotonesStand.forEach(function (b) {
      b.disabled = true;
    });
    try {
      const res = await api("/api/stand/asignar", { method: "POST", body: payload });
      const r = res.resultado;
      if (r.es_grupal) {
        toast(
          "👥 ¡Juego Grupal! +" +
            r.puntos_asignados +
            " pts asignados a cada uno de los " +
            r.cantidad_jugadores +
            " participantes (Total repartido: " +
            r.total_puntos_repartidos +
            " pts).",
          "success"
        );
      } else {
        toast(
          "¡+" + r.puntos_asignados + " pts asignados a " + r.participante.nombre + "! Nuevo saldo: " + r.saldo_nuevo + " pts",
          "success"
        );
      }
      state.standQuery = "";
      state.standResultados = [];
      state.standGrupo = [];
      await cargarDatosStand(state.standQrToken);
      renderVistaStandQR();
      const inp = document.getElementById("stand-search-input");
      if (inp) inp.focus();
    } catch (err) {
      if (err.status === 409 && err.payload && err.payload.cooldown) {
        abrirModal(
          "⚠️ Posible Doble Carga Detectada",
          "<p>" +
            esc(err.message) +
            "</p>" +
            "<p>¿Confirmas que la persona jugó una nueva ronda válida y deseas cargarle los puntos de todas formas?</p>" +
            '<div style="display:flex;gap:10px;margin-top:16px;">' +
            '  <button type="button" class="btn btn-secondary" style="flex:1;" data-action="cerrar-modal">Cancelar</button>' +
            '  <button type="button" class="btn btn-warning" style="flex:1;" id="btn-forzar-cooldown">Sí, Cargar Puntos</button>' +
            "</div>"
        );
        const btnForzar = document.getElementById("btn-forzar-cooldown");
        if (btnForzar) {
          btnForzar.addEventListener("click", async function () {
            cerrarModal();
            await ejecutarAsignacionStand(
              Object.assign({}, payload, { forzar_cooldown: true, idempotency_key: generarIdempotencyKey() }),
              null
            );
          });
        }
      } else {
        toast(err.message, "error");
      }
    } finally {
      if (botonEl) botonEl.disabled = false;
      todosBotonesStand.forEach(function (b) {
        b.disabled = false;
      });
    }
  }

  function registrarListeners() {
    document.getElementById("modal-close-btn").addEventListener("click", cerrarModal);
    document.getElementById("modal-backdrop").addEventListener("click", function (e) {
      if (e.target.id === "modal-backdrop") cerrarModal();
    });

    // Clicks por data-action
    document.body.addEventListener("click", async function (e) {
      const target = e.target.closest("[data-action]");
      if (!target) return;
      const action = target.getAttribute("data-action");

      if (action === "cerrar-modal") {
        cerrarModal();
      } else if (action === "switch-tab") {
        await cambiarPestana(target.getAttribute("data-tab"));
      } else if (action === "logout") {
        await api("/api/auth/logout", { method: "POST" });
        state.autenticado = false;
        state.usuario = null;
        state.csrfToken = null;
        state.activeTab = "login";
        renderHeader();
        renderVistaLogin();
      } else if (action === "quitar-logo-feria") {
        state.tempFeriaLogo = "";
        renderVistaSesionFeria();
      } else if (action === "modal-nueva-feria") {
        abrirModalNuevaSesionFeria();
      } else if (action === "seleccionar-feria-trabajo") {
        const fid = Number(target.getAttribute("data-id"));
        await cambiarFeriaSeleccionada(fid);
      } else if (action === "activar-feria") {
        const fid = Number(target.getAttribute("data-id"));
        const d = await api("/api/ferias/activar", {
          method: "POST",
          body: { feria_id: fid, activa: true, mantener_otras_activas: true },
        });
        state.feria = d.feria;
        state.feriasActivas = d.ferias_activas || state.feriasActivas;
        try { sessionStorage.setItem("feria_seleccionada_id", String(d.feria.id)); } catch (_e) {}
        state.standQrToken = "";
        state.standGrupo = [];
        state.tiendaGrupo = [];
        state.tiendaAportes = {};
        state.carrito = {};
        toast("Feria activada en paralelo: " + d.feria.nombre, "success");
        renderHeader();
        await cambiarPestana("feria");
      } else if (action === "pausar-feria") {
        const fid = Number(target.getAttribute("data-id"));
        const d = await api("/api/ferias/activar", {
          method: "POST",
          body: { feria_id: fid, activa: false, mantener_otras_activas: true },
        });
        state.feriasActivas = d.ferias_activas || [];
        if (Number(state.feria.id) === fid && state.feriasActivas.length > 0) {
          state.feria = state.feriasActivas[0];
          try { sessionStorage.setItem("feria_seleccionada_id", String(state.feria.id)); } catch (_e) {}
        }
        toast("Feria pausada.", "info");
        renderHeader();
        await cambiarPestana("feria");
      } else if (action === "eliminar-feria") {
        const fid = Number(target.getAttribute("data-id"));
        const nom = target.getAttribute("data-nombre") || "esta feria";
        if (
          !window.confirm(
            "⚠️ ¿Seguro que deseas ELIMINAR permanentemente la feria '" +
              nom +
              "' junto con sus juegos, participantes y puntos?\n\nEsta acción no se puede deshacer."
          )
        ) {
          return;
        }
        const d = await api("/api/ferias/eliminar", { method: "POST", body: { feria_id: fid } });
        state.feriasActivas = d.ferias_activas || [];
        if (Number(state.feria.id) === fid || !state.feriasActivas.some((x) => Number(x.id) === Number(state.feria.id))) {
          state.feria = d.resultado.feria_siguiente || state.feria;
          try { sessionStorage.setItem("feria_seleccionada_id", String(state.feria.id || "")); } catch (_e) {}
        }
        state.standQrToken = "";
        state.standGrupo = [];
        state.tiendaGrupo = [];
        state.tiendaAportes = {};
        state.carrito = {};
        toast("Feria '" + d.resultado.eliminada_nombre + "' eliminada.", "success");
        renderHeader();
        await cambiarPestana("feria");
      } else if (action === "imprimir-qr") {
        imprimirCartelQrJuego(target.getAttribute("data-id"));
      } else if (action === "imprimir-qr-consulta") {
        imprimirCartelQrConsultaPublica();
      } else if (action === "abrir-consulta-publica") {
        window.open(construirUrlConsultaPublica(), "_blank");
      } else if (action === "abrir-pantalla-gigante") {
        window.open(construirUrlPantallaGigante(), "_blank");
      } else if (action === "copiar-link-pantalla") {
        await copiarTextoPortapapeles(
          construirUrlPantallaGigante(),
          "Enlace de Pantalla Gigante copiado: " + construirUrlPantallaGigante()
        );
      } else if (action === "copiar-link-operadores") {
        await copiarTextoPortapapeles(obtenerBaseUrlQr(), "Enlace para Logísticos copiado: " + obtenerBaseUrlQr());
      } else if (action === "copiar-link-consulta") {
        await copiarTextoPortapapeles(
          construirUrlConsultaPublica(),
          "Enlace de Consulta Pública copiado: " + construirUrlConsultaPublica()
        );
      } else if (action === "toggle-fullscreen") {
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(function () {});
        } else {
          document.exitFullscreen().catch(function () {});
        }
      } else if (action === "destacar-juego-pantalla") {
        const jid = Number(target.getAttribute("data-id") || 0);
        const d = await api("/api/pantalla/config", {
          method: "POST",
          body: { pantalla_juego_id: jid },
        });
        state.feria = d.feria;
        toast(
          jid > 0 ? "¡Juego enviado como destacado a la Pantalla Gigante!" : "Se quitó el juego destacado de la Pantalla Gigante.",
          "success"
        );
        renderVistaJuegosAdmin();
      } else if (action === "ir-stand-juego") {
        state.standQrToken = target.getAttribute("data-qr");
        state.standGrupo = [];
        state.standQuery = "";
        await cambiarPestana("stand");
      } else if (action === "editar-juego") {
        abrirModalEditarJuego(target.getAttribute("data-id"));
      } else if (action === "regenerar-qr-juego") {
        const jid = Number(target.getAttribute("data-id"));
        await api("/api/juegos/regenerar-qr", { method: "POST", body: { juego_id: jid } });
        cerrarModal();
        toast("Código QR regenerado correctamente. Imprime el nuevo cartel.", "success");
        await cambiarPestana("juegos");
      } else if (action === "ver-historial-participante") {
        await abrirModalHistorialParticipante(target.getAttribute("data-id"));
      } else if (action === "quitar-foto-premio") {
        state.tempPremioImg = "";
        const prev = document.getElementById("edit-premio-img-preview");
        if (prev) prev.innerHTML = "🎁";
      } else if (action === "limpiar-busqueda-stand") {
        clearTimeout(standSearchTimer);
        state.standQuery = "";
        state.standResultados = [];
        const inp = document.getElementById("stand-search-input");
        if (inp) {
          inp.value = "";
          inp.focus();
        }
        renderZonaDinamicaStand();
      } else if (action === "seleccionar-participante-stand") {
        const pid = Number(target.getAttribute("data-id"));
        const encontrado = state.standResultados.find((x) => Number(x.id) === pid);
        if (encontrado && !(state.standGrupo || []).some((x) => Number(x.id) === pid)) {
          state.standGrupo.push(encontrado);
        }
        state.standQuery = "";
        state.standResultados = [];
        const inp = document.getElementById("stand-search-input");
        if (inp) inp.value = "";
        if (state.standGrupo.length === 1) {
          inicializarTurnosStand(state.standJuego);
        }
        renderZonaDinamicaStand();
      } else if (action === "quitar-miembro-stand") {
        const pid = Number(target.getAttribute("data-id"));
        state.standGrupo = (state.standGrupo || []).filter((x) => Number(x.id) !== pid);
        renderZonaDinamicaStand();
      } else if (action === "cambiar-modo-reparto-stand") {
        state.standModoReparto = target.getAttribute("data-modo") || "DIVIDIR";
        renderZonaDinamicaStand();
      } else if (action === "deseleccionar-stand") {
        state.standGrupo = [];
        inicializarTurnosStand(state.standJuego);
        renderZonaDinamicaStand();
      } else if (action === "seleccionar-slot-turno") {
        state.standTurnoActivoIdx = Number(target.getAttribute("data-idx") || 0);
        renderZonaDinamicaStand();
      } else if (action === "marcar-punto-turno") {
        const pts = Number(target.getAttribute("data-pts") || 0);
        if (!state.standTurnos || !state.standTurnos.length) {
          inicializarTurnosStand(state.standJuego);
        }
        state.standTurnos[state.standTurnoActivoIdx] = pts;
        const nextEmpty = state.standTurnos.findIndex(function (v, i) {
          return i > state.standTurnoActivoIdx && v === null;
        });
        if (nextEmpty !== -1) {
          state.standTurnoActivoIdx = nextEmpty;
        } else if (state.standTurnoActivoIdx < state.standTurnos.length - 1) {
          state.standTurnoActivoIdx += 1;
        }
        renderZonaDinamicaStand();
      } else if (action === "aplicar-valor-turno-libre") {
        const inp = document.getElementById("input-valor-turno-libre");
        if (!inp || inp.value === "") return toast("Escribe el puntaje de ese turno.", "error");
        const val = Number(inp.value);
        if (isNaN(val) || val < 0) return toast("Ingresa un número mayor o igual a 0.", "error");
        state.standTurnos[state.standTurnoActivoIdx] = Math.round(val);
        if (state.standTurnoActivoIdx < state.standTurnos.length - 1) {
          state.standTurnoActivoIdx += 1;
        }
        renderZonaDinamicaStand();
      } else if (action === "agregar-slot-turno") {
        if ((state.standTurnos || []).length >= 20) return;
        state.standTurnos.push(null);
        state.standTurnoActivoIdx = state.standTurnos.length - 1;
        renderZonaDinamicaStand();
      } else if (action === "limpiar-turnos") {
        inicializarTurnosStand(state.standJuego);
        renderZonaDinamicaStand();
      } else if (action === "asignar-turnos-stand") {
        const idsGrupo = (state.standGrupo || []).map((x) => Number(x.id));
        const jugados = obtenerTurnosJugados();
        const suma = calcularSumaTurnosActual();
        if (!idsGrupo.length || !jugados.length || suma <= 0) {
          return toast("Selecciona al menos un turno con puntaje mayor a 0.", "error");
        }
        await ejecutarAsignacionStand(
          {
            qr_token: state.standQrToken,
            participantes_ids: idsGrupo,
            modo_reparto_grupo: state.standModoReparto,
            puntos: suma,
            detalle_turnos: jugados,
            idempotency_key: generarIdempotencyKey(),
          },
          target
        );
      } else if (action === "asignar-puntos-stand") {
        const idsGrupo = (state.standGrupo || []).map((x) => Number(x.id));
        const pts = Number(target.getAttribute("data-pts"));
        if (!idsGrupo.length) return;
        await ejecutarAsignacionStand(
          {
            qr_token: state.standQrToken,
            participantes_ids: idsGrupo,
            modo_reparto_grupo: state.standModoReparto,
            puntos: pts,
            idempotency_key: generarIdempotencyKey(),
          },
          target
        );
      } else if (action === "reabastecer-premio") {
        const pid = Number(target.getAttribute("data-id"));
        const cantStr = window.prompt("¿Cuántas unidades nuevas deseas sumar al inventario de este regalo?", "10");
        if (!cantStr) return;
        const cant = Number(cantStr);
        if (!cant || cant <= 0) return toast("Ingresa una cantidad mayor a 0.", "error");
        await api("/api/premios/reabastecer", { method: "POST", body: { premio_id: pid, cantidad: cant } });
        toast("Stock actualizado (+" + cant + " unidades).", "success");
        await cambiarPestana("inventario");
      } else if (action === "editar-premio") {
        abrirModalEditarPremio(target.getAttribute("data-id"));
      } else if (action === "limpiar-busqueda-tienda") {
        clearTimeout(tiendaSearchTimer);
        state.tiendaQuery = "";
        state.tiendaResultados = [];
        const inp = document.getElementById("tienda-search-input");
        if (inp) {
          inp.value = "";
          inp.focus();
        }
        actualizarZonasTiendaPOS();
      } else if (action === "seleccionar-persona-tienda") {
        const pid = Number(target.getAttribute("data-id"));
        const encontrado = state.tiendaResultados.find((x) => Number(x.id) === pid);
        if (encontrado && !(state.tiendaGrupo || []).some((x) => Number(x.id) === pid)) {
          state.tiendaGrupo.push(encontrado);
        }
        state.tiendaQuery = "";
        state.tiendaResultados = [];
        const inp = document.getElementById("tienda-search-input");
        if (inp) inp.value = "";
        repartirAportesTiendaPartesIguales();
        actualizarZonasTiendaPOS();
      } else if (action === "quitar-miembro-tienda") {
        const pid = Number(target.getAttribute("data-id"));
        state.tiendaGrupo = (state.tiendaGrupo || []).filter((x) => Number(x.id) !== pid);
        delete state.tiendaAportes[pid];
        if (calcularTotalCarrito() > calcularSaldoTotalTienda()) {
          state.carrito = {};
        }
        repartirAportesTiendaPartesIguales();
        actualizarZonasTiendaPOS();
      } else if (action === "cambiar-persona-tienda") {
        state.tiendaGrupo = [];
        state.tiendaAportes = {};
        state.carrito = {};
        state.tiendaQuery = "";
        state.tiendaResultados = [];
        const inp = document.getElementById("tienda-search-input");
        if (inp) {
          inp.value = "";
          inp.focus();
        }
        actualizarZonasTiendaPOS();
      } else if (action === "repartir-aportes-iguales") {
        repartirAportesTiendaPartesIguales();
        actualizarZonasTiendaPOS();
      } else if (action === "repartir-aportes-proporcional") {
        repartirAportesTiendaProporcional();
        actualizarZonasTiendaPOS();
      } else if (action === "agregar-carrito") {
        const pid = Number(target.getAttribute("data-id"));
        const pr = state.premios.find((x) => Number(x.id) === pid);
        if (!pr || !(state.tiendaGrupo || []).length) return;
        const actual = state.carrito[pid] || 0;
        if (actual + 1 > pr.stock_actual) return toast("No hay más unidades en inventario.", "error");
        if (calcularTotalCarrito() + pr.costo_puntos > calcularSaldoTotalTienda()) {
          return toast("Puntos insuficientes para agregar este regalo.", "error");
        }
        state.carrito[pid] = actual + 1;
        repartirAportesTiendaPartesIguales();
        actualizarZonasTiendaPOS();
      } else if (action === "restar-carrito") {
        const pid = Number(target.getAttribute("data-id"));
        const actual = state.carrito[pid] || 0;
        if (actual <= 1) delete state.carrito[pid];
        else state.carrito[pid] = actual - 1;
        repartirAportesTiendaPartesIguales();
        actualizarZonasTiendaPOS();
      } else if (action === "confirmar-canje") {
        const grupo = state.tiendaGrupo || [];
        if (!grupo.length) return;
        const items = Object.keys(state.carrito)
          .filter((k) => state.carrito[k] > 0)
          .map((k) => ({ premio_id: Number(k), cantidad: state.carrito[k] }));
        if (items.length === 0) return;

        const totalCarrito = calcularTotalCarrito();
        let aportesPayload = [];
        if (grupo.length === 1) {
          aportesPayload = [{ participante_id: Number(grupo[0].id), puntos: totalCarrito }];
        } else {
          aportesPayload = grupo
            .map((m) => ({
              participante_id: Number(m.id),
              puntos: Math.max(0, Math.round(Number(state.tiendaAportes[m.id] || 0))),
            }))
            .filter((a) => a.puntos > 0);
        }

        target.disabled = true;
        try {
          const res = await api("/api/redenciones", {
            method: "POST",
            body: {
              participante_id: Number(grupo[0].id),
              aportes: aportesPayload,
              items: items,
              idempotency_key: generarIdempotencyKey(),
            },
          });
          const red = res.redencion;
          const dPremios = await api("/api/premios");
          state.premios = (dPremios.premios || []).filter((x) => x.activo);
          if (red.aportantes && red.aportantes.length) {
            state.tiendaGrupo = red.aportantes.map((a) => ({
              id: a.id,
              nombre: a.nombre,
              cedula: a.cedula,
              saldo_puntos: a.saldo_puntos,
            }));
          } else {
            state.tiendaGrupo = [red.participante];
          }
          state.carrito = {};
          state.tiendaAportes = {};
          actualizarZonasTiendaPOS();

          const detalleAportantesHtml =
            red.aportantes && red.aportantes.length > 1
              ? '<div style="text-align:left;background:var(--surface-alt);padding:10px 14px;border-radius:10px;margin-bottom:14px;font-size:0.88rem;">' +
                "  <strong>🤝 Detalle de puntos aportados por el grupo:</strong>" +
                '  <ul style="margin:6px 0 0;padding-left:18px;">' +
                red.aportantes
                  .map(
                    (a) =>
                      "<li><strong>" +
                      esc(a.nombre) +
                      "</strong> aportó <strong>-" +
                      esc(a.puntos_aportados) +
                      " pts</strong> (Nuevo saldo: " +
                      esc(a.saldo_puntos) +
                      " pts)</li>"
                  )
                  .join("") +
                "  </ul>" +
                "</div>"
              : '<p style="margin:0 0 16px;">Puntos descontados: <strong>-' +
                esc(red.total_puntos) +
                " pts</strong> · Nuevo saldo: <strong>" +
                esc(red.saldo_nuevo) +
                " pts</strong></p>";

          abrirModal(
            "🎉 ¡Redención " + (red.es_grupal ? "Grupal " : "") + "Exitosa! (Comprobante #" + red.redencion_id + ")",
            '<div style="text-align:center;padding:6px 0;">' +
              '  <div style="font-size:2.6rem;">🎁</div>' +
              '  <h3 style="margin:6px 0;">Entregar a: ' +
              esc(
                red.aportantes && red.aportantes.length > 1
                  ? "Grupo de " + red.aportantes.length + " personas (" + red.aportantes.map((a) => a.nombre).join(", ") + ")"
                  : red.participante.nombre
              ) +
              "</h3>" +
              '  <div style="background:var(--success-soft);border:2px solid #34d399;border-radius:12px;padding:14px;font-size:1.12rem;font-weight:800;margin:12px 0;">' +
              esc(red.resumen) +
              "  </div>" +
              detalleAportantesHtml +
              '  <button type="button" class="btn btn-primary btn-lg" data-action="finalizar-atencion-tienda">Atender Siguiente</button>' +
              "</div>"
          );
        } catch (err) {
          toast(err.message, "error");
          target.disabled = false;
        }
      } else if (action === "finalizar-atencion-tienda") {
        cerrarModal();
        state.tiendaGrupo = [];
        state.tiendaAportes = {};
        state.carrito = {};
        state.tiendaQuery = "";
        state.tiendaResultados = [];
        renderVistaTiendaPOS();
        const inp = document.getElementById("tienda-search-input");
        if (inp) inp.focus();
      } else if (action === "anular-redencion") {
        const rid = Number(target.getAttribute("data-id"));
        if (!window.confirm("¿Anular el canje #" + rid + "? Se devolverán los puntos al participante y los premios al inventario.")) {
          return;
        }
        await api("/api/redenciones/anular", { method: "POST", body: { redencion_id: rid } });
        toast("Canje anulado: puntos e inventario restaurados.", "success");
        await cambiarPestana("resumen");
      } else if (action === "modal-nuevo-usuario") {
        abrirModalUsuario(null);
      } else if (action === "cambiar-clave-usuario") {
        abrirModalUsuario(target.getAttribute("data-id"));
      } else if (action === "eliminar-usuario") {
        const uid = Number(target.getAttribute("data-id"));
        const uname = target.getAttribute("data-username") || "este operador";
        if (!window.confirm("¿Seguro que deseas eliminar la cuenta del operador '" + uname + "'?")) {
          return;
        }
        await api("/api/usuarios/eliminar", { method: "POST", body: { usuario_id: uid } });
        toast("Cuenta '" + uname + "' eliminada correctamente.", "success");
        await cambiarPestana("resumen");
      } else if (action === "eliminar-participante") {
        const pid = Number(target.getAttribute("data-id"));
        const pNombre = target.getAttribute("data-nombre") || "este participante";
        const pCedula = target.getAttribute("data-cedula") || "";
        const pPuntos = target.getAttribute("data-puntos") || "0";
        const msgConfirm =
          "¿Seguro que deseas eliminar a '" +
          pNombre +
          "'" +
          (pCedula ? " (Cédula: " + pCedula + ", Saldo: " + pPuntos + " PTS)" : "") +
          "?\n\nSe borrará su registro y su historial de puntos en esta feria. Esta acción no se puede deshacer.";
        if (!window.confirm(msgConfirm)) {
          return;
        }
        target.disabled = true;
        try {
          const inpBusqueda = document.getElementById("input-buscar-part-admin");
          const qActual = inpBusqueda ? inpBusqueda.value.trim() : "";
          await api("/api/participantes/eliminar", { method: "POST", body: { participante_id: pid } });
          cerrarModal();
          state.standGrupo = (state.standGrupo || []).filter(function (x) {
            return Number(x.id) !== pid;
          });
          state.tiendaGrupo = (state.tiendaGrupo || []).filter(function (x) {
            return Number(x.id) !== pid;
          });
          if (state.tiendaAportes && state.tiendaAportes[pid] !== undefined) {
            delete state.tiendaAportes[pid];
          }
          toast("Participante '" + pNombre + "' eliminado correctamente.", "success");
          if (state.activeTab === "participantes") {
            const dPart = await api("/api/participantes?q=" + encodeURIComponent(qActual) + "&limit=80");
            state.participantes = dPart.participantes || [];
            renderVistaParticipantesAdmin(qActual);
          } else {
            await cambiarPestana(state.activeTab);
          }
        } catch (err) {
          toast(err.message, "error");
          target.disabled = false;
        }
      } else if (action === "abrir-modal-registro-logistico") {
        abrirModalRegistroRapidoLogistico(target.getAttribute("data-origen") || "");
      } else if (action === "ir-asignar-recien-registrado") {
        const pid = Number(target.getAttribute("data-id"));
        const pEncontrado = (state.ultimosRegistradosLogistico || []).find(function (x) {
          return Number(x.id) === pid;
        });
        if (pEncontrado) {
          state.standGrupo = [pEncontrado];
        }
        await cambiarPestana("stand");
      }
    });

    // Cambios en archivos (Logos e Imágenes) y Selectores
    document.body.addEventListener("change", async function (e) {
      const id = e.target.id;
      try {
        if (id === "feria-logo-input" && e.target.files[0]) {
          state.tempFeriaLogo = await procesarArchivoImagen(e.target.files[0], 360);
          const prev = document.getElementById("feria-logo-preview");
          if (prev) prev.innerHTML = '<img src="' + esc(state.tempFeriaLogo) + '" alt="Logo" />';
        } else if (id === "nueva-feria-logo-input" && e.target.files[0]) {
          state.tempNuevaFeriaLogo = await procesarArchivoImagen(e.target.files[0], 360);
          const prev = document.getElementById("nueva-feria-logo-preview");
          if (prev) prev.innerHTML = '<img src="' + esc(state.tempNuevaFeriaLogo) + '" alt="Logo" />';
        } else if (id === "premio-img-input" && e.target.files[0]) {
          state.tempPremioImg = await procesarArchivoImagen(e.target.files[0], 360);
          const prev = document.getElementById("premio-img-preview");
          if (prev) prev.innerHTML = '<img src="' + esc(state.tempPremioImg) + '" alt="" />';
        } else if (id === "edit-premio-img-input" && e.target.files[0]) {
          state.tempPremioImg = await procesarArchivoImagen(e.target.files[0], 360);
          const prev = document.getElementById("edit-premio-img-preview");
          if (prev) prev.innerHTML = '<img src="' + esc(state.tempPremioImg) + '" alt="" />';
        } else if (id === "header-feria-switcher") {
          await cambiarFeriaSeleccionada(Number(e.target.value));
        } else if (id === "stand-selector-juego") {
          state.standQrToken = e.target.value;
          state.standGrupo = [];
          await cargarDatosStand(state.standQrToken);
          renderVistaStandQR();
        }
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Búsqueda instantánea y edición en vivo de aportes grupales
    document.body.addEventListener("input", function (e) {
      if (e.target.hasAttribute("data-aporte-pid")) {
        const pid = Number(e.target.getAttribute("data-aporte-pid"));
        const val = Math.max(0, Math.round(Number(e.target.value || 0)));
        state.tiendaAportes[pid] = val;
        const grupo = state.tiendaGrupo || [];
        const total = calcularTotalCarrito();
        const suma = calcularSumaAportesTienda();
        const dif = total - suma;
        const miembro = grupo.find((m) => Number(m.id) === pid);
        const rowEl = e.target.closest(".aporte-row");
        if (rowEl && miembro) {
          const exc = val > Number(miembro.saldo_puntos || 0);
          rowEl.style.borderColor = exc ? "var(--danger)" : "";
          rowEl.style.background = exc ? "var(--danger-soft)" : "";
        }
        const algunoExcede = grupo.some((m) => Number(state.tiendaAportes[m.id] || 0) > Number(m.saldo_puntos || 0));
        const statusEl = document.getElementById("tienda-aportes-status");
        if (statusEl) {
          if (algunoExcede) {
            statusEl.style.color = "var(--danger)";
            statusEl.textContent = "⚠️ Alguien supera sus puntos disponibles.";
          } else if (dif > 0) {
            statusEl.style.color = "var(--warning)";
            statusEl.textContent = "⚠️ Faltan repartir " + dif + " pts entre el grupo.";
          } else if (dif < 0) {
            statusEl.style.color = "var(--danger)";
            statusEl.textContent = "⚠️ Se pasaron por " + Math.abs(dif) + " pts del valor del premio.";
          } else {
            statusEl.style.color = "var(--success)";
            statusEl.textContent = "✅ Suma exacta (" + suma + " pts) lista para redimir.";
          }
        }
        const btnCanje = document.getElementById("btn-confirmar-canje");
        if (btnCanje) {
          btnCanje.disabled = dif !== 0 || algunoExcede || total <= 0;
        }
      } else if (e.target.id === "input-puntaje-libre-stand") {
        state.standPuntajeLibre = e.target.value;
        const prevSpan = document.getElementById("stand-libre-preview");
        const nJug = (state.standGrupo || []).length;
        const num = Number(e.target.value || 0);
        if (prevSpan) {
          prevSpan.textContent =
            nJug > 1 && num > 0
              ? state.standModoReparto === "DIVIDIR"
                ? " → Reciben +" + Math.floor(num / nJug) + " PTS cada uno"
                : " → Reciben +" + Math.round(num) + " PTS cada uno"
              : "";
        }
      } else if (e.target.id === "stand-search-input") {
        state.standQuery = e.target.value;
        clearTimeout(standSearchTimer);
        standSearchTimer = setTimeout(async function () {
          const q = state.standQuery.trim();
          if (!q) {
            state.standResultados = [];
            renderZonaDinamicaStand();
            return;
          }
          try {
            const d = await api("/api/participantes?q=" + encodeURIComponent(q) + "&limit=10");
            if (state.standQuery.trim() !== q) return;
            state.standResultados = d.participantes || [];
            renderZonaDinamicaStand();
          } catch (_err) {}
        }, 160);
      } else if (e.target.id === "tienda-search-input") {
        state.tiendaQuery = e.target.value;
        clearTimeout(tiendaSearchTimer);
        tiendaSearchTimer = setTimeout(async function () {
          const q = state.tiendaQuery.trim();
          if (!q) {
            state.tiendaResultados = [];
            actualizarZonasTiendaPOS();
            return;
          }
          try {
            const d = await api("/api/participantes?q=" + encodeURIComponent(q) + "&limit=12");
            if (state.tiendaQuery.trim() !== q) return;
            state.tiendaResultados = d.participantes || [];
            actualizarZonasTiendaPOS();
          } catch (_err) {}
        }, 160);
      }
    });

    // Envíos de formularios
    document.body.addEventListener("submit", async function (e) {
      e.preventDefault();
      const fid = e.target.id;
      const submitBtn = e.target.querySelector("button[type='submit']");
      if (submitBtn) submitBtn.disabled = true;

      try {
        if (fid === "form-login") {
          const btn = document.getElementById("btn-login-submit");
          if (btn) btn.disabled = true;
          try {
            const res = await api("/api/auth/login", {
              method: "POST",
              body: {
                username: document.getElementById("login-user").value,
                password: document.getElementById("login-pass").value,
              },
            });
            state.autenticado = true;
            state.usuario = res.usuario;
            state.csrfToken = res.csrf_token;
            toast("¡Bienvenido, " + res.usuario.nombre_mostrar + "!", "success");

            if (state.pendingQrToken) {
              state.standQrToken = state.pendingQrToken;
              state.pendingQrToken = null;
              renderHeader();
              await cambiarPestana("stand");
            } else {
              renderHeader();
              await cambiarPestana(res.usuario.rol === "ADMIN" ? "feria" : "stand");
            }
          } finally {
            if (btn) btn.disabled = false;
          }
        } else if (fid === "form-consulta-publica") {
          const ced = document.getElementById("consulta-cedula-input").value;
          await cargarYRenderConsultaPublica(ced);
        } else if (fid === "form-feria-activa") {
          const d = await api("/api/ferias/activa", {
            method: "PUT",
            body: {
              feria_id: state.feria.id,
              nombre: document.getElementById("feria-nombre").value,
              lema: document.getElementById("feria-lema").value,
              url_base_qr: document.getElementById("feria-url-qr").value,
              logo_data: state.tempFeriaLogo,
            },
          });
          state.feria = d.feria;
          state.feriasActivas = d.ferias_activas || state.feriasActivas;
          renderHeader();
          toast("Nombre y Logo de la Feria guardados con éxito.", "success");
          await cambiarPestana("feria");
        } else if (fid === "form-nueva-sesion-feria") {
          const d = await api("/api/ferias", {
            method: "POST",
            body: {
              nombre: document.getElementById("nueva-feria-nombre").value,
              lema: document.getElementById("nueva-feria-lema").value,
              logo_data: state.tempNuevaFeriaLogo,
              copiar_juegos_y_premios: document.getElementById("nueva-feria-copiar").checked,
              mantener_otras_activas: document.getElementById("nueva-feria-simultanea").checked,
            },
          });
          state.feria = d.feria;
          state.feriasActivas = d.ferias_activas || state.feriasActivas;
          try { sessionStorage.setItem("feria_seleccionada_id", String(d.feria.id)); } catch (_e) {}
          state.standQrToken = "";
          state.standGrupo = [];
          state.tiendaGrupo = [];
          state.tiendaAportes = {};
          state.carrito = {};
          cerrarModal();
          renderHeader();
          toast("¡Nueva feria creada y lista para trabajar!", "success");
          await cambiarPestana("feria");
        } else if (fid === "form-config-pantalla") {
          const d = await api("/api/pantalla/config", {
            method: "POST",
            body: {
              pantalla_mensaje: document.getElementById("pant-mensaje").value,
              pantalla_juego_id: Number(document.getElementById("pant-juego").value || 0),
              pantalla_modo_ranking: document.getElementById("pant-modo-rank").value,
            },
          });
          state.feria = d.feria;
          toast("¡Pantalla Gigante actualizada en vivo!", "success");
          renderVistaJuegosAdmin();
        } else if (fid === "form-nuevo-juego") {
          await api("/api/juegos", {
            method: "POST",
            body: {
              nombre: document.getElementById("juego-nombre").value,
              puntos_base: Number(document.getElementById("juego-puntos").value),
              tamano_grupo_sugerido: Number(document.getElementById("juego-grupo-sug").value || 1),
              num_turnos: Number(document.getElementById("juego-turnos").value || 3),
              opciones_puntos: document.getElementById("juego-opciones").value,
              descripcion: document.getElementById("juego-desc").value,
              cooldown_segundos: Number(document.getElementById("juego-cooldown").value || 0),
              permite_puntaje_libre: true,
            },
          });
          toast("Juego creado con su código QR.", "success");
          await cambiarPestana("juegos");
        } else if (fid === "form-editar-juego") {
          await api("/api/juegos", {
            method: "PUT",
            body: {
              id: Number(document.getElementById("edit-juego-id").value),
              nombre: document.getElementById("edit-juego-nombre").value,
              puntos_base: Number(document.getElementById("edit-juego-puntos").value),
              tamano_grupo_sugerido: Number(document.getElementById("edit-juego-grupo-sug").value || 1),
              num_turnos: Number(document.getElementById("edit-juego-turnos").value || 3),
              opciones_puntos: document.getElementById("edit-juego-opciones").value,
              descripcion: document.getElementById("edit-juego-desc").value,
              cooldown_segundos: Number(document.getElementById("edit-juego-cooldown").value || 0),
              puntaje_maximo: Number(document.getElementById("edit-juego-max").value || 50000),
              activo: document.getElementById("edit-juego-activo").value === "1",
              permite_puntaje_libre: true,
            },
          });
          cerrarModal();
          toast("Juego actualizado.", "success");
          await cambiarPestana("juegos");
        } else if (fid === "form-importar-excel") {
          const fileInput = document.getElementById("excel-file-input");
          const file = fileInput.files[0];
          if (!file) return;
          const btn = document.getElementById("btn-subir-excel");
          if (btn) btn.disabled = true;
          try {
            const b64 = await leerArchivoBase64(file);
            const res = await api("/api/participantes/importar-excel", {
              method: "POST",
              body: { filename: file.name, content_base64: b64 },
            });
            const rep = res.reporte;
            const dPart = await api("/api/participantes?limit=60");
            state.participantes = dPart.participantes || [];
            renderVistaParticipantesAdmin("");
            const box = document.getElementById("excel-reporte-box");
            if (box) {
              box.innerHTML =
                '<div style="padding:12px;border-radius:10px;background:var(--success-soft);border:1px solid #6ee7b7;font-size:0.9rem;">' +
                "<strong>✅ Archivo procesado:</strong> " +
                esc(rep.creados) +
                " nuevos registrados · " +
                esc(rep.actualizados) +
                " existentes conservados · " +
                esc(rep.total_errores) +
                " filas con error." +
                (rep.errores && rep.errores.length
                  ? "<div style='margin-top:6px;color:var(--danger);'>" + rep.errores.map(esc).join("<br/>") + "</div>"
                  : "") +
                "</div>";
            }
            toast("Importación completada (" + rep.creados + " nuevos).", "success");
          } finally {
            if (btn) btn.disabled = false;
          }
        } else if (fid === "form-registro-admin") {
          const res = await api("/api/participantes", {
            method: "POST",
            body: {
              cedula: document.getElementById("reg-cedula").value,
              nombre: document.getElementById("reg-nombre").value,
              puntos_iniciales: Number(document.getElementById("reg-puntos").value || 0),
            },
          });
          toast("Registrado: " + res.participante.nombre, "success");
          await cambiarPestana("participantes");
        } else if (fid === "form-registro-logistico") {
          const res = await api("/api/participantes", {
            method: "POST",
            body: {
              cedula: document.getElementById("reg-log-cedula").value,
              nombre: document.getElementById("reg-log-nombre").value,
            },
          });
          state.ultimosRegistradosLogistico = [res.participante].concat(
            (state.ultimosRegistradosLogistico || []).filter(function (x) {
              return Number(x.id) !== Number(res.participante.id);
            })
          );
          toast("Registrado: " + res.participante.nombre + " (CC " + res.participante.cedula + ")", "success");
          renderVistaRegistroRapido();
        } else if (fid === "form-modal-registro-logistico") {
          const origen = e.target.getAttribute("data-origen") || "";
          const res = await api("/api/participantes", {
            method: "POST",
            body: {
              cedula: document.getElementById("modal-reg-cedula").value,
              nombre: document.getElementById("modal-reg-nombre").value,
            },
          });
          const nuevoP = res.participante;
          state.ultimosRegistradosLogistico = [nuevoP].concat(
            (state.ultimosRegistradosLogistico || []).filter(function (x) {
              return Number(x.id) !== Number(nuevoP.id);
            })
          );
          cerrarModal();
          toast("Registrado: " + nuevoP.nombre + " (CC " + nuevoP.cedula + ")", "success");
          if (origen === "stand") {
            const yaEnStand = (state.standGrupo || []).some(function (x) {
              return Number(x.id) === Number(nuevoP.id);
            });
            if (!yaEnStand) {
              state.standGrupo = (state.standGrupo || []).concat([nuevoP]);
            }
            state.standQuery = "";
            state.standResultados = [];
            renderVistaStandQR();
          } else if (origen === "tienda") {
            const yaEnTienda = (state.tiendaGrupo || []).some(function (x) {
              return Number(x.id) === Number(nuevoP.id);
            });
            if (!yaEnTienda) {
              state.tiendaGrupo = (state.tiendaGrupo || []).concat([nuevoP]);
              repartirAportesTiendaPartesIguales();
            }
            state.tiendaQuery = "";
            state.tiendaResultados = [];
            actualizarZonasTiendaPOS();
          }
        } else if (fid === "form-buscar-part-admin") {
          const q = document.getElementById("input-buscar-part-admin").value;
          const d = await api("/api/participantes?q=" + encodeURIComponent(q) + "&limit=60");
          state.participantes = d.participantes || [];
          renderVistaParticipantesAdmin(q);
        } else if (fid === "form-editar-participante") {
          const pid = Number(document.getElementById("edit-part-id").value);
          await api("/api/participantes", {
            method: "PUT",
            body: {
              id: pid,
              cedula: document.getElementById("edit-part-cedula").value,
              nombre: document.getElementById("edit-part-nombre").value,
            },
          });
          toast("Datos del participante actualizados.", "success");
          await abrirModalHistorialParticipante(pid);
          if (state.activeTab === "participantes") {
            const d = await api("/api/participantes?limit=60");
            state.participantes = d.participantes || [];
            renderVistaParticipantesAdmin("");
          }
        } else if (fid === "form-ajuste-puntos") {
          const pid = Number(document.getElementById("ajuste-part-id").value);
          await api("/api/participantes/ajustar-puntos", {
            method: "POST",
            body: {
              participante_id: pid,
              delta_puntos: Number(document.getElementById("ajuste-delta").value),
              motivo: document.getElementById("ajuste-motivo").value,
            },
          });
          toast("Ajuste aplicado en el historial.", "success");
          await abrirModalHistorialParticipante(pid);
          if (state.activeTab === "participantes") {
            const d = await api("/api/participantes?limit=60");
            state.participantes = d.participantes || [];
            renderVistaParticipantesAdmin("");
          }
        } else if (fid === "form-puntaje-libre-stand") {
          const idsGrupo = (state.standGrupo || []).map((x) => Number(x.id));
          const pts = Number(document.getElementById("input-puntaje-libre-stand").value);
          if (!idsGrupo.length || !pts || pts <= 0) return toast("Ingresa una puntuación válida mayor a 0.", "error");
          await ejecutarAsignacionStand(
            {
              qr_token: state.standQrToken,
              participantes_ids: idsGrupo,
              modo_reparto_grupo: state.standModoReparto,
              puntos: Math.round(pts),
              idempotency_key: generarIdempotencyKey(),
            },
            e.target.querySelector("button[type='submit']")
          );
        } else if (fid === "form-registro-expres-stand") {
          if ((state.standGrupo || []).length > 0) {
            // Si ya estaba armando un grupo (ej. Bolirana), registrar a la persona nueva e incluirla al grupo
            const nuevoP = await api("/api/participantes", {
              method: "POST",
              body: {
                cedula: document.getElementById("expres-cedula").value,
                nombre: document.getElementById("expres-nombre").value,
              },
            });
            state.standGrupo.push(nuevoP.participante);
            state.standQuery = "";
            state.standResultados = [];
            const inpS = document.getElementById("stand-search-input");
            if (inpS) inpS.value = "";
            toast(nuevoP.participante.nombre + " registrado y agregado al grupo.", "success");
            renderZonaDinamicaStand();
          } else {
            const ptsExpres = Number(document.getElementById("expres-puntos").value || state.standJuego.puntos_base);
            await ejecutarAsignacionStand(
              {
                qr_token: state.standQrToken,
                cedula: document.getElementById("expres-cedula").value,
                nombre: document.getElementById("expres-nombre").value,
                puntos: Math.round(ptsExpres),
                idempotency_key: generarIdempotencyKey(),
              },
              e.target.querySelector("button[type='submit']")
            );
          }
        } else if (fid === "form-nuevo-premio") {
          await api("/api/premios", {
            method: "POST",
            body: {
              nombre: document.getElementById("premio-nombre").value,
              costo_puntos: Number(document.getElementById("premio-costo").value),
              stock_actual: Number(document.getElementById("premio-stock").value),
              stock_minimo: Number(document.getElementById("premio-minimo").value || 5),
              imagen_data: state.tempPremioImg || "",
            },
          });
          toast("Regalo agregado al inventario.", "success");
          await cambiarPestana("inventario");
        } else if (fid === "form-editar-premio") {
          await api("/api/premios", {
            method: "PUT",
            body: {
              id: Number(document.getElementById("edit-premio-id").value),
              nombre: document.getElementById("edit-premio-nombre").value,
              costo_puntos: Number(document.getElementById("edit-premio-costo").value),
              stock_actual: Number(document.getElementById("edit-premio-stock").value),
              stock_minimo: Number(document.getElementById("edit-premio-minimo").value || 0),
              activo: document.getElementById("edit-premio-activo").value === "1",
              imagen_data: state.tempPremioImg,
            },
          });
          cerrarModal();
          toast("Regalo actualizado.", "success");
          await cambiarPestana("inventario");
        } else if (fid === "form-guardar-usuario") {
          const uidVal = document.getElementById("usr-id").value;
          const actEl = document.getElementById("usr-activo");
          const feriaEl = document.getElementById("usr-feria");
          await api("/api/usuarios", {
            method: uidVal ? "PUT" : "POST",
            body: {
              id: uidVal ? Number(uidVal) : null,
              username: document.getElementById("usr-username").value,
              nombre_mostrar: document.getElementById("usr-nombre").value,
              rol: document.getElementById("usr-rol").value,
              password: document.getElementById("usr-pass").value,
              activo: actEl ? actEl.value === "1" : true,
              feria_asignada_id: feriaEl && Number(feriaEl.value) > 0 ? Number(feriaEl.value) : null,
            },
          });
          cerrarModal();
          toast("Cuenta de operador guardada.", "success");
          await cambiarPestana("resumen");
        }
      } catch (err) {
        toast(err.message, "error");
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  async function cambiarFeriaSeleccionada(feriaId) {
    if (!feriaId) return;
    try {
      sessionStorage.setItem("feria_seleccionada_id", String(feriaId));
    } catch (_e) {}
    const boot = await api("/api/bootstrap?feria=" + encodeURIComponent(feriaId), {
      headers: { "X-Feria-Id": String(feriaId) },
    });
    state.feria = boot.feria || state.feria;
    state.feriasActivas = boot.ferias_activas || state.feriasActivas;
    state.standQrToken = "";
    state.standGrupo = [];
    state.tiendaGrupo = [];
    state.tiendaAportes = {};
    state.carrito = {};
    renderHeader();
    await cambiarPestana(state.activeTab);
    toast("Trabajando ahora en: " + state.feria.nombre, "info");
  }

  // Inicialización de la aplicación
  async function init() {
    // Si abrió index.html directo como archivo (file://) o en Live Server (/static/index.html), redirigir a http://localhost:8000
    if (window.location.protocol === "file:" || window.location.pathname.indexOf("/static/") !== -1) {
      try {
        const probe = await fetch("http://localhost:8000/api/health", { mode: "cors" });
        if (probe.ok) {
          window.location.href = "http://localhost:8000/" + (window.location.search || "");
          return;
        }
      } catch (_e) {}
      document.getElementById("app-root").innerHTML =
        '<div class="card" style="max-width:580px;margin:24px auto;border:2px solid #fca5a5;">' +
        '  <h2 style="margin-top:0;color:var(--danger);">⚠️ El servidor de App Feria está apagado</h2>' +
        "  <p>Abriste el archivo HTML directamente, pero la base de datos necesita que el servidor esté encendido.</p>" +
        '  <p style="font-size:1.12rem;font-weight:800;"><a href="http://localhost:8000">👉 Entrar a http://localhost:8000</a></p>' +
        '  <p style="color:var(--text-muted);font-size:0.9rem;">Para encenderlo desde tu carpeta en Windows, haz doble clic en <strong>ABRIR_FERIA.vbs</strong> o <strong>INICIAR_FERIA.bat</strong>.</p>' +
        "</div>";
      return;
    }

    registrarListeners();
    const params = new URLSearchParams(window.location.search);
    const qrParam = params.get("juego");
    const consultaParam = params.get("consulta");
    const pantallaParam = params.get("pantalla");
    const esRutaPantalla =
      window.location.pathname === "/pantalla" ||
      window.location.pathname === "/pantalla/" ||
      pantallaParam === "1";

    if (esRutaPantalla) {
      await iniciarModoPantallaGigante();
      return;
    }

    if (qrParam) {
      state.pendingQrToken = qrParam.trim();
      window.history.replaceState({}, document.title, "/");
    }

    const feriaParam = params.get("feria") || params.get("feria_id");
    let feriaGuardada = feriaParam || "";
    if (!feriaGuardada) {
      try {
        feriaGuardada = sessionStorage.getItem("feria_seleccionada_id") || "";
      } catch (_e) {}
    }

    try {
      const bootUrl = "/api/bootstrap" + (feriaGuardada ? "?feria=" + encodeURIComponent(feriaGuardada) : "");
      const boot = await api(bootUrl);
      state.feria = boot.feria || state.feria;
      state.feriasActivas = boot.ferias_activas || [];
      state.urlRedLocal = boot.url_red_local || window.location.origin;
      state.autenticado = Boolean(boot.autenticado);
      state.usuario = boot.usuario;
      state.csrfToken = boot.csrf_token;

      if (consultaParam !== null && !state.pendingQrToken) {
        state.modoConsultaQr = true;
      }

      renderHeader();

      if (state.autenticado) {
        if (state.pendingQrToken) {
          state.standQrToken = state.pendingQrToken;
          state.pendingQrToken = null;
          await cambiarPestana("stand");
        } else if (state.modoConsultaQr) {
          await cambiarPestana("consulta");
        } else {
          await cambiarPestana(state.usuario.rol === "ADMIN" ? "feria" : "stand");
        }
      } else if (consultaParam !== null) {
        await cambiarPestana("consulta");
      } else {
        await cambiarPestana("login");
      }
    } catch (err) {
      document.getElementById("app-root").innerHTML =
        '<div class="card"><p style="color:var(--danger);font-weight:700;">No se pudo conectar con el servidor: ' +
        esc(err.message) +
        "</p></div>";
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
