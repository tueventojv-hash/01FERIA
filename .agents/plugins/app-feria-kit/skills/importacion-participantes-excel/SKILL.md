---
name: importacion-participantes-excel
description: >-
  Usa esta habilidad cuando se implemente o ajuste el registro de participantes,
  la subida masiva de archivos Excel (.xlsx) o CSV con Nombre y Cédula, la
  descarga de plantilla Excel o el buscador rápido de personas registradas.
---

# Habilidad: Registro e Importación Masiva de Participantes (Excel / CSV)

Sigue este procedimiento para garantizar una carga limpia de asistentes antes y durante la feria.

## 1. Regla de Oro de Normalización de Cédula

Crear una función utilitaria única compartida entre importación Excel, registro manual y buscador:
- Convertir a texto (`String(valor)`), recortar espacios extremos.
- Eliminar puntos, comas, espacios internos y guiones (`1.032.456.789` -> `1032456789`).
- Validar que no quede vacía y tenga longitud razonable (ej. 4 a 15 caracteres alfanuméricos/numéricos según documento local).

## 2. Flujo de Importación de Excel (`.xlsx` / `.csv`)

1. **Plantilla Descargable**:
   - Ofrecer siempre en la interfaz un botón **"Descargar plantilla Excel"** con columnas claras: `Cedula`, `Nombre` (y opcionalmente `PuntosIniciales` o `Grupo/Empresa`).
2. **Mapeo Flexible de Encabezados**:
   - Aceptar variaciones comunes sin fallar por tildes o mayúsculas:
     - Cédula: `cedula`, `cédula`, `documento`, `cc`, `identificacion`, `id`.
     - Nombre: `nombre`, `nombres`, `nombre completo`, `participante`.
3. **Vista Previa Antes de Guardar (Recomendado)**:
   - Mostrar cuántas filas válidas se detectaron, cuántas son nuevas, cuántas ya existen y cuántas tienen errores (ej. fila sin cédula o sin nombre).
4. **Estrategia Upsert Segura**:
   - Si la cédula **NO existe**: crear participante (con `saldo_puntos = puntos_iniciales || 0`; si hay puntos iniciales > 0, crear su movimiento `BONO_REGISTRO` en el ledger).
   - Si la cédula **YA existe**: actualizar únicamente el nombre/datos informativos si cambiaron, **NUNCA sobrescribir ni reiniciar a cero los puntos que ya haya ganado en la feria**.

## 3. Registro en el Momento (On-the-Spot)

- Permitir registrar personas que llegaron al evento sin estar en el Excel previo tanto desde el panel de Administración/Recepción como desde el módulo móvil del Logístico.
- Si se intenta registrar manualmente una cédula que ya existe, informar inmediatamente su nombre y saldo actual en lugar de lanzar un error críptico de base de datos.

## 4. Verificación

- Probar un archivo con: (a) cédulas con puntos `1.122.334`, (b) una fila vacía intermedia, (c) una cédula repetida dos veces en el mismo Excel, y (d) re-importación con participantes que ya tienen puntos acumulados.
