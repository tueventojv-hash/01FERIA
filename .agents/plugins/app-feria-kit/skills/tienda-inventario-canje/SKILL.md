---
name: tienda-inventario-canje
description: >-
  Usa esta habilidad cuando se construya o mejore la Tienda de Regalos, la
  gestión de inventario de premios, el buscador de participantes para redimir o
  el flujo de canje y descuento de stock.
---

# Habilidad: Tienda de Regalos, Inventario y Punto de Canje (POS)

Sigue este procedimiento para construir la gestión de premios y la terminal de redención del logístico en la tienda.

## 1. Gestión de Inventario de Premios

Cada premio del catálogo debe manejar:
- `nombre`, `categoria` opcional, `imagen_url` (o ícono/ilustración de respaldo).
- `costo_puntos` (entero mayor a 0).
- `stock_inicial` y `stock_actual` (entero >= 0).
- `stock_minimo_alerta` (ej. `5` unidades para mostrar etiqueta amarilla *"¡Últimas unidades!"*).
- **Movimientos de Stock**: Permitir al `ADMIN` reabastecer stock durante la feria (`+N unidades` si sacan otra caja de premios en bodega) sin perder el conteo de cuántos ya se entregaron.

## 2. Flujo de Redención del Logístico (Diseño POS)

1. **Búsqueda Instantánea**:
   - Un único buscador inteligente: si el texto contiene dígitos, prioriza coincidencia por `cedula_normalizada`; si contiene letras, busca por `nombre_completo`.
2. **Semáforo Visual de Premios según Saldo**:
   - Al cargar al participante (ej. *Carlos Gómez — 250 pts*):
     - **Canjeables** (`costo <= saldo_restante` y `stock_actual > 0`): borde/acento verde, botón activo para agregar al canje.
     - **Saldo insuficiente** (`costo > saldo_restante` y `stock_actual > 0`): mostrar etiqueta *"Faltan X pts"* (muy útil cuando el asistente pregunta *"¿cuánto me falta para la gorra?"*).
     - **Agotados** (`stock_actual == 0`): etiqueta *"Agotado"*, botón deshabilitado.
3. **Carrito de Canje Rápido**:
   - Permitir redimir **1 o varios regalos en una sola transacción** (ej. 1 termo de 150 pts + 1 llavero de 80 pts = 230 pts).
   - Validar en tiempo real que la cantidad seleccionada de un premio no supere su `stock_actual` ni el `saldo_puntos` del participante.

## 3. Transacción Atómica de Redención (Backend)

Dentro de una sola transacción DB:
1. Recalcular el costo total en el servidor a partir de los precios reales en BD (nunca confiar en el costo enviado desde el frontend).
2. Descontar stock de cada premio de forma atómica (`WHERE id = :premioId AND stock_actual >= :cantidad`). Si algún premio se agotó un segundo antes en otra caja, hacer *rollback* e indicar cuál premio se agotó.
3. Descontar `costo_total` del saldo del participante (`WHERE id = :participanteId AND saldo_puntos >= :costoTotal`).
4. Crear registro en `redenciones`, `redencion_items` y `movimientos_puntos` (`-costo_total`).
5. Retornar comprobante digital en pantalla con número de canje, premios a entregar físicamente y nuevo saldo del participante.

## 4. Verificación

- Simular el canje del último premio disponible (`stock_actual = 1`) y verificar que pase a `0` y quede inmediatamente bloqueado para el siguiente canje.
