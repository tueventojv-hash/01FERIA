---
name: experiencia-movil-feria
description: >-
  Usa esta habilidad cuando se diseñen vistas frontend, componentes visuales,
  dashboards en vivo o mejoras de usabilidad móvil para logísticos,
  administradores y pantallas de consulta en la feria.
---

# Habilidad: Experiencia Visual y Móvil para Evento Tipo Feria

Usa estas pautas de UI/UX para que la aplicación luzca moderna, festiva y sea sumamente ágil durante la operación real del evento.

## 1. Identidad Visual y Claridad Operativa

- **Estética de Feria Moderna**: Paleta vibrante pero con excelente contraste de lectura (fondos limpios claros o modo alto contraste, acentos energéticos para puntos y premios, tipografía grande en cifras de puntos).
- **Jerarquía de Datos Clave**:
  - En cualquier tarjeta de participante, los **Puntos Disponibles** deben ser el elemento visual más rápido de escanear (ej. badge grande `320 PTS`).

## 2. Ergonomía Móvil para Logísticos en Campo

- **Zona del Pulgar**: Botones primarios (*"Asignar +50 pts"*, *"Confirmar Canje"*, *"Siguiente Persona"*) anclados o fácilmente alcanzables en la parte inferior en pantallas móviles.
- **Teclado Correcto**:
  - Campos de Cédula: `inputMode="numeric"` o `type="tel"` si es solo numérica, con botón rápido `X` para limpiar en 1 toque.
- **Prevención de Errores Humanos**:
  - Modal o barra de confirmación clara solo en acciones destructivas o canjes altos, mostrando foto/nombre de los premios a entregar y puntos a descontar.
  - Deshabilitar botones con indicador de carga (*spinner*) durante cualquier petición al servidor.

## 3. Pantallas de Alto Valor para el Evento

1. **Consola Móvil de Stand (QR)**: Encabezado con el nombre del juego activo, puntos del juego, buscador de cédula, registro exprés y últimos 5 puntos asignados en ese stand (para que el logístico confirme visualmente *"sí, mira, aquí ya te quedaron cargados"*).
2. **Terminal POS de Tienda de Regalos**: Vista dividida en escritorio/tablet (buscador + catálogo a la izquierda, participante + carrito de canje a la derecha) y apilada con barra inferior fija en celular.
3. **Dashboard en Vivo del Administrador**: Total de participantes activos, puntos emitidos vs puntos redimidos, ranking de juegos más visitados y alertas de premios próximos a agotarse.
