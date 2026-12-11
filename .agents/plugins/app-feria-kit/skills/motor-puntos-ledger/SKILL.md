---
name: motor-puntos-ledger
description: >-
  Usa esta habilidad cuando se diseñe o programe la lógica de suma, resta,
  consulta de saldo, historial auditable o anulación de puntos de los
  participantes de la feria.
---

# Habilidad: Motor Contable de Puntos (Points Ledger)

Esta habilidad define cómo implementar la contabilidad de puntos sin descuadres ni pérdidas de trazabilidad.

## 1. Arquitectura de Doble Garantía (Ledger + Saldo)

Para tener **consultas instantáneas** y **auditoría total**:
1. Tabla `movimientos_puntos` (inmutable, solo `INSERT`):
   - `id`
   - `participante_id`
   - `tipo`: `BONO_REGISTRO` | `GANADO_JUEGO` | `REDENCION_PREMIO` | `REVERSO_ADMIN`
   - `delta_puntos`: entero positivo (`+50`) cuando gana, entero negativo (`-120`) cuando redime.
   - `saldo_anterior` y `saldo_nuevo` (facilita auditoría inmediata ante reclamos en la feria).
   - `juego_id` (nullable) / `redencion_id` (nullable).
   - `operador_id` (logístico o admin que realizó la operación).
   - `motivo` / `nota` y `created_at`.
2. Columna `participantes.saldo_puntos`:
   - Se actualiza **únicamente** dentro de la misma transacción de base de datos que inserta la fila en `movimientos_puntos`.

## 2. Operaciones Permitidas

- **Acreditar Puntos por Juego**:
  - Verificar que el juego esté `activo` y el participante esté `activo`.
  - Incrementar `saldo_puntos = saldo_puntos + puntos` e insertar movimiento `GANADO_JUEGO`.
- **Debitar Puntos por Redención**:
  - Ejecutar actualización condicional atómica (ej. `UPDATE participantes SET saldo_puntos = saldo_puntos - :costo WHERE id = :id AND saldo_puntos >= :costo` o bloqueo de fila `SELECT ... FOR UPDATE`).
  - Si no afecta filas, abortar transacción con mensaje claro: *"Saldo insuficiente"*.
- **Anulación / Reverso por Administrador**:
  - Nunca hacer `DELETE` de movimientos pasados. Si un logístico se equivocó de persona o de premio, generar un movimiento compensatorio `REVERSO_ADMIN` (y devolver el stock al premio si fue una redención anulada).

## 3. Verificación

- Verificar que `SUM(delta_puntos)` en `movimientos_puntos` por participante sea exactamente igual a `participantes.saldo_puntos`.
