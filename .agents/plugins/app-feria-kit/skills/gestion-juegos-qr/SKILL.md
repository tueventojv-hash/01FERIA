---
name: gestion-juegos-qr
description: >-
  Usa esta habilidad cuando se deba crear, modificar o auditar el módulo de Juegos
  de la Feria, la generación e impresión de códigos QR por juego o la pantalla
  móvil donde el logístico asigna puntos al escanear el QR del stand.
---

# Habilidad: Gestión de Juegos y Asignación por QR

Sigue este procedimiento al construir o modificar el módulo de juegos y su flujo QR para logísticos.

## 1. Modelo y Configuración del Juego

Cada juego debe contemplar:
- `nombre` y `descripcion` corta (ej. *"Tiro al Blanco"*, *"Aros de la Suerte"*).
- `modo_puntaje`:
  - **Fijo**: Otorga siempre `puntos_base` (ej. `+50 pts` por ganar/participar).
  - **Por Niveles / Variable (Opcional)**: Botones rápidos predefinidos (ej. *Participación +20*, *Bronce +40*, *Oro +80*) para que el logístico no tenga que escribir números libres ni equivocarse con ceros de más.
- `qr_token`: Cadena aleatoria criptográfica (mínimo 16 bytes hex/UUIDv4), regenerable por el Administrador si un QR impreso se filtra o reemplaza.
- `cooldown_segundos`: Tiempo mínimo recomendado (ej. `60s` o `120s`) antes de permitir volver a cargar puntos del mismo juego a la misma cédula sin confirmación explícita.
- `activo`: Booleano para pausar un stand sin borrar su historial.

## 2. Flujo del Código QR del Juego

1. **Generación**: El QR codifica la URL absoluta `/logistica/juego/<qr_token>`.
2. **Protección de Acceso**:
   - Si quien escanea NO tiene sesión iniciada como `LOGISTICO` o `ADMIN`, redirigir a `/login?next=/logistica/juego/<qr_token>`.
   - Tras iniciar sesión una sola vez en la mañana en el celular del logístico, cualquier QR de juego que escanee abrirá directo la consola del stand.
3. **Ficha Imprimible de Stand**:
   - Incluir una vista limpia para imprimir (`@media print`) con título del juego, puntaje e imagen QR centrada.

## 3. Flujo de Asignación en el Stand (3 Pasos)

1. **Buscar Cédula o Nombre**: Campo con foco automático y `inputMode="numeric"` (con opción de alternar a búsqueda por nombre).
2. **Seleccionar / Registrar Exprés**:
   - Si existe: mostrar tarjeta con nombre, saldo actual y botón de puntos del juego.
   - Si NO existe: mostrar formulario exprés de 2 campos (`Cédula` ya rellenada + `Nombre Completo`) que registra y asigna los puntos en un solo paso.
3. **Confirmación y Siguiente**:
   - Mostrar notificación clara del nuevo saldo y dejar listo el botón **"Atender siguiente"** que limpia el campo de búsqueda.

## 4. Verificación

- Comprobar que un usuario sin rol `LOGISTICO`/`ADMIN` no pueda invocar el endpoint `POST` de asignación de puntos aunque conozca el `qr_token`.
- Comprobar que un doble toque rápido en el botón de asignar no duplique los puntos.
