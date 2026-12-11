# 🎪 APP FERIA — Juegos con QR, Puntos, Tienda de Regalos y Pantalla Gigante

Aplicación web rápida, segura y sin dependencias externas para gestionar eventos tipo **Feria** (funciona tanto en un computador local por Wi-Fi como desplegada en la nube con acceso por Internet).

---

## 💻 Opción A: Usar en tu computador local (sin Internet / por Wi-Fi)

Haz **doble clic** sobre cualquiera de estos archivos en Windows:
- 👉 **`ABRIR_FERIA.vbs`** (abre el servidor en segundo plano y lanza el navegador)
- 👉 **`INICIAR_FERIA.bat`** (abre la ventana del servidor y lanza `http://localhost:8000`)

### Conectar celulares en red local
1. Conecta el computador y los celulares a la **misma red Wi-Fi**.
2. En la pestaña **🎪 Sesión de Feria** verás la dirección de red local (ej. `http://192.168.1.25:8000`).

---

## ☁️ Opción B: Desplegar en la Nube (Railway o Render desde GitHub)

El proyecto ya incluye `Dockerfile`, `railway.json`, `render.yaml`, `Procfile` y `.gitignore`.

### En Railway.app (Recomendado)
1. Sube este proyecto a un repositorio de **GitHub**.
2. Entra a **Railway.app** con tu cuenta de GitHub → **New Project** → **Deploy from GitHub repo**.
3. Haz clic derecho sobre el servicio creado → **Add Volume** y pon como ruta de montaje (`Mount Path`): `/data` *(esto guarda permanentemente las ferias, puntos, premios y logos)*.
4. En **Settings → Networking**, haz clic en **Generate Domain** para obtener tu enlace público `https://...`.

### Variables de entorno opcionales en la nube
- `FERIA_DATA_DIR`: Carpeta donde se guarda la base de datos SQLite (por defecto `/data` en Docker o `./data` en local).
- `ADMIN_INITIAL_PASSWORD`: Contraseña inicial para el usuario `admin` al crear la base de datos por primera vez.
- `LOGISTICO_INITIAL_PASSWORD`: Contraseña inicial para el usuario `logistico` al crear la base de datos por primera vez.

---

## 🔐 Usuarios Iniciales por Defecto

| Rol | Usuario | Contraseña inicial | Permisos principales |
| :--- | :--- | :--- | :--- |
| **Administrador** | `admin` | `admin123` | Crear múltiples ferias simultáneas con Nombre y Logo, Juegos individuales/grupales con QR, Pantalla Gigante (`/pantalla`), carga Excel, Inventario de Tienda, usuarios y auditoría. |
| **Logístico** | `logistico` | `feria123` | Escanear QR de juegos (puntaje fijo, libre, por turnos o grupal), registrar personas en sitio y redimir premios individuales o en "vaca de puntos". |

> **Importante al publicar en Internet:** Apenas ingreses por primera vez a tu enlace en la nube, entra como `admin` → pestaña **Resumen y Usuarios** y cambia las contraseñas iniciales `admin123` y `feria123`.
