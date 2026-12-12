import base64
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

OPENER = build_opener(ProxyHandler({}))

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from app import crear_handler_class, crear_wsgi_app
from backend.database import FeriaDB
from backend.excel_utils import generar_xlsx_simple

TINY_PNG_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


class FeriaIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp_dir.name, "test_feria.db")
        self.db = FeriaDB(db_path=self.db_path)
        handler = crear_handler_class(self.db)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp_dir.cleanup()

    def _req(self, path, method="GET", body=None, cookie="", csrf="", extra_headers=None):
        headers = {"Accept": "application/json"}
        if extra_headers:
            headers.update(extra_headers)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if cookie:
            headers["Cookie"] = cookie
        if csrf:
            headers["X-CSRF-Token"] = csrf
        req = Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with OPENER.open(req, timeout=5) as resp:
                raw = resp.read()
                set_cookie = resp.headers.get("Set-Cookie", "")
                ctype = resp.headers.get("Content-Type", "")
                if "application/json" in ctype:
                    return resp.status, json.loads(raw.decode("utf-8")), set_cookie
                return resp.status, raw, set_cookie
        except HTTPError as herr:
            raw = herr.read()
            return herr.code, json.loads(raw.decode("utf-8")), ""

    def _login(self, username, password):
        st, payload, set_cookie = self._req(
            "/api/auth/login",
            method="POST",
            body={"username": username, "password": password},
        )
        self.assertEqual(st, 200)
        cookie_pair = set_cookie.split(";", 1)[0]
        return cookie_pair, payload["csrf_token"]

    def test_flujo_completo_feria_seguridad_excel_qr_y_concurrencia(self):
        admin_cookie, admin_csrf = self._login("admin", "admin123")
        log_cookie, log_csrf = self._login("logistico", "feria123")

        # 1. Crear Sesión de Feria con Nombre y Logo válido (y rechazar SVG/script malicioso)
        st_bad, bad_res, _ = self._req(
            "/api/ferias",
            method="POST",
            body={"nombre": "Feria X", "logo_data": "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+"},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_bad, 400)

        st_ok, feria_res, _ = self._req(
            "/api/ferias",
            method="POST",
            body={"nombre": "Gran Feria Navideña 2026", "lema": "Juega y Gana", "logo_data": TINY_PNG_DATA_URL},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_ok, 200)
        self.assertEqual(feria_res["feria"]["nombre"], "Gran Feria Navideña 2026")
        self.assertEqual(feria_res["feria"]["logo_data"], TINY_PNG_DATA_URL)

        # Logístico NO puede modificar la sesión de la feria
        st_forb, _, _ = self._req(
            "/api/ferias/activa",
            method="PUT",
            body={"nombre": "Hack"},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_forb, 403)

        # 2. Crear Juego y verificar QR SVG offline + bloqueo a visitantes no autenticados
        st_j, j_res, _ = self._req(
            "/api/juegos",
            method="POST",
            body={"nombre": "Tiro al Blanco", "puntos_base": 100, "opciones_puntos": "50, 100", "cooldown_segundos": 30},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_j, 200)
        qr_token = j_res["juego"]["qr_token"]

        st_qr, svg_bytes, _ = self._req(f"/api/qr.svg?text=http://localhost:8000/?juego={qr_token}")
        self.assertEqual(st_qr, 200)
        self.assertIn(b"<svg", svg_bytes)

        # Visitante sin login intenta usar el QR -> bloqueado con 401
        st_unauth, _, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_token, "cedula": "102030", "nombre": "Intruso"},
        )
        self.assertEqual(st_unauth, 401)

        # 3. Subida de archivo Excel .xlsx con cédulas con puntos/guiones y duplicados
        xlsx_bytes = generar_xlsx_simple(
            "Asistentes",
            [
                ["Cédula", "Nombre Completo"],
                [" 1.020.304-5 ", "Ana María Pérez"],
                ["79.555.444", "Luis Carlos Díaz"],
                ["10203045", "Ana María Pérez Duplicada"],
                ["", ""],
            ],
        )
        st_imp, imp_res, _ = self._req(
            "/api/participantes/importar-excel",
            method="POST",
            body={"filename": "lista.xlsx", "content_base64": base64.b64encode(xlsx_bytes).decode("ascii")},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_imp, 200)
        self.assertEqual(imp_res["reporte"]["creados"], 2)
        self.assertEqual(imp_res["reporte"]["duplicados_archivo"], 1)

        # 4. Logístico busca a Ana por cédula, asigna +100 pts (con prueba de idempotencia y cooldown)
        _, busq, _ = self._req("/api/participantes?q=10203045", cookie=log_cookie)
        ana = busq["participantes"][0]
        self.assertEqual(ana["cedula"], "10203045")

        st_asig1, asig1, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_token, "participante_id": ana["id"], "puntos": 100, "idempotency_key": "key_unica_1"},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_asig1, 200)
        self.assertEqual(asig1["resultado"]["saldo_nuevo"], 100)

        # Reenvío idempotente por red lenta -> no duplica puntos
        st_idem, idem_res, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_token, "participante_id": ana["id"], "puntos": 100, "idempotency_key": "key_unica_1"},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_idem, 200)
        self.assertEqual(idem_res["resultado"]["saldo_nuevo"], 100)

        # Segundo intento distinto inmediato -> activa alerta Cooldown 409
        st_cool, cool_res, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_token, "participante_id": ana["id"], "puntos": 100, "idempotency_key": "key_unica_2"},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_cool, 409)
        self.assertTrue(cool_res["cooldown"])

        # 4B. Puntaje libre escrito por el logístico (ej. 37 pts) y suma automática de 3 turnos (ej. 20 + 50 + 15 = 85 pts)
        _, busq_luis, _ = self._req("/api/participantes?q=79555444", cookie=log_cookie)
        luis = busq_luis["participantes"][0]

        st_libre, res_libre, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_token, "participante_id": luis["id"], "puntos": 37, "idempotency_key": "key_libre_1"},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_libre, 200)
        self.assertEqual(res_libre["resultado"]["saldo_nuevo"], 37)

        st_turnos, res_turnos, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={
                "qr_token": qr_token,
                "participante_id": luis["id"],
                "detalle_turnos": [20, 50, 15],
                "forzar_cooldown": True,
                "idempotency_key": "key_turnos_1",
            },
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_turnos, 200)
        self.assertEqual(res_turnos["resultado"]["puntos_asignados"], 85)
        self.assertEqual(res_turnos["resultado"]["saldo_nuevo"], 122)

        # Re-importar el mismo Excel a mitad de la feria NO debe borrar los 100 puntos de Ana
        self._req(
            "/api/participantes/importar-excel",
            method="POST",
            body={"filename": "lista.xlsx", "content_base64": base64.b64encode(xlsx_bytes).decode("ascii")},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        _, det_ana, _ = self._req(f"/api/participantes/detalle?id={ana['id']}", cookie=log_cookie)
        self.assertEqual(det_ana["participante"]["saldo_puntos"], 100)

        # 5. Prueba de Concurrencia Extrema en Tienda de Regalos (1 unidad en stock, 6 peticiones simultáneas)
        _, pr_res, _ = self._req(
            "/api/premios",
            method="POST",
            body={"nombre": "Bicicleta Especial", "costo_puntos": 100, "stock_actual": 1},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        premio_id = pr_res["premio"]["id"]

        # Crear 5 participantes adicionales con 100 puntos cada uno
        participantes_ids = [ana["id"]]
        for idx in range(5):
            _, p_new, _ = self._req(
                "/api/participantes",
                method="POST",
                body={"cedula": f"90000{idx}", "nombre": f"Jugador {idx}", "puntos_iniciales": 100},
                cookie=admin_cookie,
                csrf=admin_csrf,
            )
            participantes_ids.append(p_new["participante"]["id"])

        resultados_canje = []
        barrera = threading.Barrier(len(participantes_ids))

        def intentar_canje(pid):
            barrera.wait()
            st_c, payload_c, _ = self._req(
                "/api/redenciones",
                method="POST",
                body={"participante_id": pid, "items": [{"premio_id": premio_id, "cantidad": 1}]},
                cookie=log_cookie,
                csrf=log_csrf,
            )
            resultados_canje.append((st_c, payload_c))

        hilos = [threading.Thread(target=intentar_canje, args=(pid,)) for pid in participantes_ids]
        for h in hilos:
            h.start()
        for h in hilos:
            h.join()

        exitosos = [r for r in resultados_canje if r[0] == 200]
        fallidos = [r for r in resultados_canje if r[0] == 400]
        self.assertEqual(len(exitosos), 1, "Exactamente 1 persona debe llevarse el único premio en stock.")
        self.assertEqual(len(fallidos), 5)

        # Verificar que el stock quedó en 0 y la contabilidad del Ledger cuadra al 100%
        _, lista_pr, _ = self._req("/api/premios", cookie=admin_cookie)
        bici = [x for x in lista_pr["premios"] if x["id"] == premio_id][0]
        self.assertEqual(bici["stock_actual"], 0)

        # 6. Anular la redención y verificar devolución de puntos y stock
        red_id = exitosos[0][1]["redencion"]["redencion_id"]
        st_anul, _, _ = self._req(
            "/api/redenciones/anular",
            method="POST",
            body={"redencion_id": red_id},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_anul, 200)

        _, lista_pr2, _ = self._req("/api/premios", cookie=admin_cookie)
        bici2 = [x for x in lista_pr2["premios"] if x["id"] == premio_id][0]
        self.assertEqual(bici2["stock_actual"], 1)

        # 6B. Verificar Pantalla Gigante (/api/publico/pantalla): Logo, Ranking SIN cédula y Contador de premios en tienda
        st_pconf, _, _ = self._req(
            "/api/pantalla/config",
            method="POST",
            body={
                "pantalla_mensaje": "¡Gran Final en vivo!",
                "pantalla_juego_id": j_res["juego"]["id"],
                "pantalla_modo_ranking": "SALDO",
            },
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_pconf, 200)

        st_pant, pant_res, _ = self._req("/api/publico/pantalla")
        self.assertEqual(st_pant, 200)
        pant = pant_res["pantalla"]
        self.assertEqual(pant["feria"]["nombre"], "Gran Feria Navideña 2026")
        self.assertEqual(pant["feria"]["logo_data"], TINY_PNG_DATA_URL)
        self.assertEqual(pant["feria"]["pantalla_mensaje"], "¡Gran Final en vivo!")
        self.assertEqual(pant["juego_destacado"]["nombre"], "Tiro al Blanco")
        self.assertEqual(pant["tienda"]["total_unidades_restantes"], 1)
        self.assertGreater(len(pant["ranking"]), 0)
        self.assertEqual(pant["ranking"][0]["nombre"], "Luis Carlos Díaz")
        self.assertEqual(pant["ranking"][0]["puntos"], 122)
        for item_rank in pant["ranking"]:
            self.assertNotIn("cedula", item_rank, "La Pantalla Gigante jamás debe exponer la cédula.")
            self.assertNotIn("id", item_rank)

        # 7. Verificar que las métricas del Resumen cuadran exactamente tras anular un canje
        _, res_dash, _ = self._req("/api/resumen", cookie=admin_cookie)
        r = res_dash["resumen"]
        self.assertEqual(r["puntos_emitidos"] - r["puntos_redimidos"], r["puntos_circulacion"])

        # 7B. Juego Grupal (Bolirana de 3000 puntos entre 6 participantes = +500 pts c/u) + Individual en el mismo juego
        _, boli_res, _ = self._req(
            "/api/juegos",
            method="POST",
            body={
                "nombre": "Bolirana",
                "puntos_base": 3000,
                "tamano_grupo_sugerido": 6,
                "cooldown_segundos": 0,
            },
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        qr_bolirana = boli_res["juego"]["qr_token"]
        self.assertEqual(len(participantes_ids), 6)

        st_boli_grp, boli_grp_res, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={
                "qr_token": qr_bolirana,
                "participantes_ids": participantes_ids,
                "modo_reparto_grupo": "DIVIDIR",
                "puntos": 3000,
                "idempotency_key": "idem_bolirana_6",
            },
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_boli_grp, 200)
        self.assertTrue(boli_grp_res["resultado"]["es_grupal"])
        self.assertEqual(boli_grp_res["resultado"]["puntos_asignados"], 500)
        self.assertEqual(boli_grp_res["resultado"]["total_puntos_repartidos"], 3000)

        # La misma Bolirana también puede jugarse de forma individual (1 participante)
        st_boli_ind, boli_ind_res, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={
                "qr_token": qr_bolirana,
                "participantes_ids": [participantes_ids[0]],
                "puntos": 400,
            },
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_boli_ind, 200)
        self.assertFalse(boli_ind_res["resultado"]["es_grupal"])
        self.assertEqual(boli_ind_res["resultado"]["puntos_asignados"], 400)

        # 7C. Redención Grupal ("Vaca de Puntos": 3 personas unen puntos con aportes distintos) + Anulación Grupal
        _, pr_grande, _ = self._req(
            "/api/premios",
            method="POST",
            body={"nombre": "Parlante Grande Grupal", "costo_puntos": 1200, "stock_actual": 2},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        parlante_id = pr_grande["premio"]["id"]

        # Si la suma de aportes no coincide con 1200 -> rechaza con 400
        st_bad_vaca, _, _ = self._req(
            "/api/redenciones",
            method="POST",
            body={
                "aportes": [
                    {"participante_id": participantes_ids[0], "puntos": 500},
                    {"participante_id": participantes_ids[1], "puntos": 500},
                ],
                "items": [{"premio_id": parlante_id, "cantidad": 1}],
            },
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_bad_vaca, 400)

        # Suma exacta: 600 + 350 + 250 = 1200 pts
        _, det_p0_antes, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[0]}", cookie=log_cookie)
        _, det_p1_antes, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[1]}", cookie=log_cookie)
        _, det_p2_antes, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[2]}", cookie=log_cookie)
        s0_antes = det_p0_antes["participante"]["saldo_puntos"]
        s1_antes = det_p1_antes["participante"]["saldo_puntos"]
        s2_antes = det_p2_antes["participante"]["saldo_puntos"]

        st_vaca, vaca_res, _ = self._req(
            "/api/redenciones",
            method="POST",
            body={
                "aportes": [
                    {"participante_id": participantes_ids[0], "puntos": 600},
                    {"participante_id": participantes_ids[1], "puntos": 350},
                    {"participante_id": participantes_ids[2], "puntos": 250},
                ],
                "items": [{"premio_id": parlante_id, "cantidad": 1}],
                "idempotency_key": "idem_vaca_1",
            },
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_vaca, 200)
        self.assertTrue(vaca_res["redencion"]["es_grupal"])
        red_grupal_id = vaca_res["redencion"]["redencion_id"]

        _, det_p0_desp, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[0]}", cookie=log_cookie)
        _, det_p1_desp, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[1]}", cookie=log_cookie)
        _, det_p2_desp, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[2]}", cookie=log_cookie)
        self.assertEqual(det_p0_desp["participante"]["saldo_puntos"], s0_antes - 600)
        self.assertEqual(det_p1_desp["participante"]["saldo_puntos"], s1_antes - 350)
        self.assertEqual(det_p2_desp["participante"]["saldo_puntos"], s2_antes - 250)

        # Anular el canje grupal -> devuelve exactamente 600, 350 y 250 a cada aportante
        st_anul_vaca, _, _ = self._req(
            "/api/redenciones/anular",
            method="POST",
            body={"redencion_id": red_grupal_id},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_anul_vaca, 200)
        _, det_p0_rev, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[0]}", cookie=log_cookie)
        _, det_p1_rev, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[1]}", cookie=log_cookie)
        _, det_p2_rev, _ = self._req(f"/api/participantes/detalle?id={participantes_ids[2]}", cookie=log_cookie)
        self.assertEqual(det_p0_rev["participante"]["saldo_puntos"], s0_antes)
        self.assertEqual(det_p1_rev["participante"]["saldo_puntos"], s1_antes)
        self.assertEqual(det_p2_rev["participante"]["saldo_puntos"], s2_antes)

        # 8. Verificar cédula larga en notación científica de Excel y escape de comillas en QR SVG
        xlsx_sci = generar_xlsx_simple(
            "Cientifica",
            [
                ["Cedula", "Nombre"],
                ["1.02030405E9", "Persona Cientifica"],
            ],
        )
        self._req(
            "/api/participantes/importar-excel",
            method="POST",
            body={"filename": "sci.xlsx", "content_base64": base64.b64encode(xlsx_sci).decode("ascii")},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        _, busq_sci, _ = self._req("/api/participantes?q=1020304050", cookie=log_cookie)
        self.assertEqual(len(busq_sci["participantes"]), 1)
        self.assertEqual(busq_sci["participantes"][0]["cedula"], "1020304050")

        st_qr_q, svg_q, _ = self._req('/api/qr.svg?text=http://localhost/?a="test"')
        self.assertEqual(st_qr_q, 200)
        self.assertIn(b"&quot;test&quot;", svg_q)

        # 9. Multi-Feria Simultánea: crear Feria 2 manteniendo activa la Feria 1 al mismo tiempo
        feria1_id = feria_res["feria"]["id"]
        _, f2_res, _ = self._req(
            "/api/ferias",
            method="POST",
            body={"nombre": "Feria Infantil Paralela", "mantener_otras_activas": True},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        feria2_id = f2_res["feria"]["id"]
        self.assertGreaterEqual(len(f2_res["ferias_activas"]), 2)

        # El QR de la Feria 1 SIGUE funcionando en paralelo mientras la Feria 2 también está activa
        st_f1_alive, _, _ = self._req(f"/api/stand/juego?qr_token={qr_token}", cookie=log_cookie)
        self.assertEqual(st_f1_alive, 200)

        # Crear juego en Feria 2 y un logístico exclusivo para Feria 2
        _, j2_res, _ = self._req(
            "/api/juegos",
            method="POST",
            body={"feria_id": feria2_id, "nombre": "Aros Infantiles", "puntos_base": 40},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        qr_f2 = j2_res["juego"]["qr_token"]

        _, u2_res, _ = self._req(
            "/api/usuarios",
            method="POST",
            body={
                "username": "log_infantil",
                "nombre_mostrar": "Logístico Infantil",
                "rol": "LOGISTICO",
                "password": "clave22",
                "feria_asignada_id": feria2_id,
            },
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        log2_id = u2_res["usuario"]["id"]
        log2_cookie, log2_csrf = self._login("log_infantil", "clave22")

        # Logístico exclusivo de Feria 2 NO puede usar el QR de Feria 1, pero SÍ el QR de Feria 2
        st_cross_qr, _, _ = self._req(f"/api/stand/juego?qr_token={qr_token}", cookie=log2_cookie)
        self.assertEqual(st_cross_qr, 403)
        st_ok_f2, _, _ = self._req(
            "/api/stand/asignar",
            method="POST",
            body={"qr_token": qr_f2, "cedula": "555666", "nombre": "Niño Feliz", "puntos": 40},
            cookie=log2_cookie,
            csrf=log2_csrf,
        )
        self.assertEqual(st_ok_f2, 200)

        # Ambas Pantallas Gigantes responden simultáneamente con sus propios datos sin mezclarse
        _, pant1, _ = self._req(f"/api/publico/pantalla?feria={feria1_id}")
        _, pant2, _ = self._req(f"/api/publico/pantalla?feria={feria2_id}")
        self.assertEqual(pant1["pantalla"]["feria"]["nombre"], "Gran Feria Navideña 2026")
        self.assertEqual(pant2["pantalla"]["feria"]["nombre"], "Feria Infantil Paralela")
        self.assertEqual(pant2["pantalla"]["ranking"][0]["nombre"], "Niño Feliz")

        # Si se pausa la Feria 1, su QR queda bloqueado mientras la Feria 2 sigue activa
        self._req(
            "/api/ferias/activar",
            method="POST",
            body={"feria_id": feria1_id, "activa": False},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        st_paused_qr, _, _ = self._req(f"/api/stand/juego?qr_token={qr_token}", cookie=log_cookie)
        self.assertEqual(st_paused_qr, 400)

        # 9B. Eliminar Logístico que ya registró puntos -> funciona sin romper historial y revoca su sesión
        st_del_u, _, _ = self._req(
            "/api/usuarios/eliminar",
            method="POST",
            body={"usuario_id": log2_id},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_del_u, 200)
        st_del_u_sess, _, _ = self._req("/api/participantes", cookie=log2_cookie)
        self.assertEqual(st_del_u_sess, 401)

        # 9B-2. Eliminar Participante con historial de puntos y canjes -> solo ADMIN y mantiene resumen cuadrado
        st_del_p_forb, _, _ = self._req(
            "/api/participantes/eliminar",
            method="POST",
            body={"feria_id": feria1_id, "participante_id": participantes_ids[0]},
            cookie=log_cookie,
            csrf=log_csrf,
        )
        self.assertEqual(st_del_p_forb, 403)

        st_del_p, del_p_res, _ = self._req(
            "/api/participantes/eliminar",
            method="POST",
            body={"feria_id": feria1_id, "participante_id": participantes_ids[0]},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_del_p, 200)
        self.assertEqual(del_p_res["resultado"]["eliminado_id"], participantes_ids[0])

        st_det_gone, _, _ = self._req(
            f"/api/participantes/detalle?feria={feria1_id}&id={participantes_ids[0]}",
            cookie=admin_cookie,
        )
        self.assertEqual(st_det_gone, 404)

        _, res_after_del_p, _ = self._req(f"/api/resumen?feria={feria1_id}", cookie=admin_cookie)
        r_del = res_after_del_p["resumen"]
        self.assertEqual(r_del["puntos_emitidos"] - r_del["puntos_redimidos"], r_del["puntos_circulacion"])

        # 9C. Eliminar Feria creada -> borra limpiamente sin errores de llaves foráneas
        st_del_f, _, _ = self._req(
            "/api/ferias/eliminar",
            method="POST",
            body={"feria_id": feria1_id},
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        self.assertEqual(st_del_f, 200)

        # 10. Cambiar contraseña del logístico invalida su sesión anterior inmediatamente
        _, usrs, _ = self._req("/api/usuarios", cookie=admin_cookie)
        log_usr = [u for u in usrs["usuarios"] if u["username"] == "logistico"][0]
        self._req(
            "/api/usuarios",
            method="PUT",
            body={
                "id": log_usr["id"],
                "username": "logistico",
                "nombre_mostrar": "Logístico General",
                "rol": "LOGISTICO",
                "password": "nuevaClave99",
                "activo": True,
            },
            cookie=admin_cookie,
            csrf=admin_csrf,
        )
        st_revoked, _, _ = self._req("/api/participantes", cookie=log_cookie)
        self.assertEqual(st_revoked, 401)

        # Verificar invariante contable: SUM(delta_puntos) == saldo_puntos para todos
        with self.db.read_conn() as conn:
            descuadres = conn.execute(
                """
                SELECT p.id, p.saldo_puntos, COALESCE(SUM(m.delta_puntos), 0) AS suma_ledger
                FROM participantes p
                LEFT JOIN movimientos_puntos m ON m.participante_id = p.id
                GROUP BY p.id
                HAVING p.saldo_puntos != suma_ledger
                """
            ).fetchall()
            self.assertEqual(len(descuadres), 0)

        # 11. Verificar modo Nube HTTPS (Railway / Render detrás de proxy inverso)
        st_health, health_res, _ = self._req("/api/health")
        self.assertEqual(st_health, 200)
        self.assertTrue(health_res["ok"])

        cloud_headers = {
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "miferia.up.railway.app",
            "X-Forwarded-For": "203.0.113.10",
        }
        st_est_cloud, est_cloud, _ = self._req("/api/bootstrap", extra_headers=cloud_headers)
        self.assertEqual(st_est_cloud, 200)
        self.assertEqual(est_cloud["url_red_local"], "https://miferia.up.railway.app")

        st_login_cloud, _, set_cookie_cloud = self._req(
            "/api/auth/login",
            method="POST",
            body={"username": "admin", "password": "admin123"},
            extra_headers=cloud_headers,
        )
        self.assertEqual(st_login_cloud, 200)
        self.assertIn("Secure", set_cookie_cloud)

    def test_modo_wsgi_pythonanywhere_gratis(self):
        from wsgiref.simple_server import WSGIRequestHandler, make_server

        class _SilentWSGIHandler(WSGIRequestHandler):
            def log_message(self, format, *args):
                pass

        wsgi_app = crear_wsgi_app(db=self.db)
        wsgi_srv = make_server("127.0.0.1", 0, wsgi_app, handler_class=_SilentWSGIHandler)
        wsgi_port = wsgi_srv.server_port
        t = threading.Thread(target=wsgi_srv.serve_forever, daemon=True)
        t.start()
        try:
            url_base = f"http://127.0.0.1:{wsgi_port}"
            with OPENER.open(Request(url_base + "/"), timeout=5) as r_html:
                self.assertEqual(r_html.status, 200)
                self.assertIn(b"<!DOCTYPE html>", r_html.read())

            with OPENER.open(
                Request(
                    url_base + "/api/bootstrap",
                    headers={"Host": "tueventojv.pythonanywhere.com", "X-Forwarded-Proto": "https"},
                ),
                timeout=5,
            ) as r_boot:
                boot_json = json.loads(r_boot.read().decode("utf-8"))
                self.assertTrue(boot_json["ok"])
                self.assertEqual(boot_json["url_red_local"], "https://tueventojv.pythonanywhere.com")

            login_req = Request(
                url_base + "/api/auth/login",
                data=json.dumps({"username": "admin", "password": "admin123"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with OPENER.open(login_req, timeout=5) as r_log:
                self.assertEqual(r_log.status, 200)
                log_json = json.loads(r_log.read().decode("utf-8"))
                self.assertTrue(log_json["ok"])
        finally:
            wsgi_srv.shutdown()
            wsgi_srv.server_close()


if __name__ == "__main__":
    unittest.main()
