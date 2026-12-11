# Reglas de Proyecto — APP FERIA (Sistema de Puntos, Juegos QR y Tienda de Regalos)

Este proyecto es una aplicación web Fullstack para gestionar la economía de puntos de un evento presencial tipo **Feria**.

## 1. Dominio y Roles del Sistema

- **Administrador (`ADMIN`)**:
  - Configura los **Juegos** (nombre, puntaje otorgado, límite de intentos opcional, estado activo/inactivo) y descarga/imprime sus **códigos QR**.
  - Carga participantes masivamente mediante **Excel/CSV** (`Nombre`, `Cédula`) o registra/edita participantes manualmente.
  - Gestiona el **Inventario de la Tienda de Regalos** (nombre del premio, imagen, valor en puntos, stock inicial/disponible, estado).
  - Audita movimientos, anula transacciones erróneas y consulta métricas en tiempo real.
- **Logístico de Juego (`LOGISTICO_JUEGO` / `LOGISTICO`)**:
  - Opera desde su teléfono móvil en el stand del juego.
  - Accede al juego escaneando el **QR del Juego** (o seleccionándolo en su panel autenticado).
  - Busca al participante por **Cédula** o **Nombre** (o lo registra en el momento si no existe) y le asigna los puntos ganados con confirmación rápida.
- **Logístico de Tienda / Canje (`LOGISTICO_TIENDA` / `LOGISTICO`)**:
  - Opera en la **Tienda de Regalos**.
  - Busca al participante por **Cédula** o **Nombre**, consulta su saldo disponible, selecciona uno o varios premios con stock disponible y ejecuta la **redención**.
- **Participante (Opcional - Consulta Pública)**:
  - Puede consultar su saldo actual e historial ingresando su número de cédula (sin exponer datos sensibles de otros participantes).

## 2. Reglas Críticas de Negocio e Integridad (Innegociables)

1. **Normalización de Cédula**:
   - Toda cédula debe normalizarse antes de guardar o buscar: eliminar espacios, puntos, comas y guiones (`" 1.020.304-5 "` -> `"10203045"`). La cédula normalizada es clave única (`UNIQUE`) del participante.
2. **Contabilidad por Libro Mayor (Points Ledger)**:
   - Nunca modificar un número de puntos "en seco" sin dejar rastro. Cada suma por juego, redención en tienda o ajuste administrativo debe registrar un movimiento en una tabla de transacciones (`MovimientoPuntos` / `PointTransaction`) con: `participante_id`, `tipo` (`GANADO_JUEGO`, `REDENCION_PREMIO`, `AJUSTE_ADMIN`, `BONO_REGISTRO`), `puntos` (`+` o `-`), `referencia_id` (juego o redención), `operador_id` (logístico que ejecutó la acción) y `created_at`.
3. **Atomicidad en Redención e Inventario**:
   - Toda redención de premios DEBE ejecutarse dentro de una **transacción atómica de base de datos**:
     1. Verificar `saldo_participante >= total_puntos_redencion`.
     2. Verificar `stock_premio >= cantidad_solicitada` para cada ítem.
     3. Descontar stock del inventario.
     4. Registrar la redención y el movimiento negativo de puntos.
   - Jamás permitir saldos negativos ni stock menor a `0`.
4. **Protección Anti-Doble Clic y Seguridad QR**:
   - Los QR de los juegos NO deben otorgar puntos por simple visita pública sin autenticación. El endpoint o vista del QR debe requerir sesión activa de rol `LOGISTICO` o `ADMIN` (o validación firmada del logístico).
   - Implementar prevención de doble envío (*idempotency* / deshabilitar botón durante petición + alerta de *cooldown* si se intenta asignar puntos del mismo juego a la misma cédula en menos de X segundos).
5. **UX Mobile-First para Evento en Vivo**:
   - Los logísticos trabajan de pie, desde celulares y con filas de personas esperando.
   - Priorizar botones grandes (*touch targets* >= 48px), teclado numérico automático (`inputMode="numeric"`) al buscar por cédula, alto contraste y flujos de máximo 2 a 3 toques por operación.
