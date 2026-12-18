# Roja Directa NET · API

[Frontend](https://github.com/riosventosalucas/rojadirectanet) · [API](https://github.com/riosventosalucas/rojadirectanetapi)

Aplicación para un grupo de fútbol. El frontend React se comunica con una API Express independiente mediante rutas relativas bajo `/api`. Docker usa MySQL 8.4. En desarrollo local sin Docker, la API usa SQLite por defecto. Usá Node 22.23 o posterior compatible con node:sqlite.

## Docker con MySQL 8.4

La instalación nueva crea una base sin datos de ejemplo. Si querés conservar un grupo SQLite, seguí la sección de migración antes de iniciar la API por primera vez.

Con Docker Compose y OpenSSL disponibles, ejecutá en el servidor

```sh
git clone https://github.com/riosventosalucas/rojadirectanetapi.git
cd rojadirectanetapi
sh init-env.sh
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:3100/api/health
docker compose exec api cat /data/setup.secret
```

Guardá el código en privado para **Ingresar → Configurar primer administrador**. El script genera contraseñas aleatorias en `.env` y no sobrescribe un archivo existente. Conservá ese archivo para actualizaciones. No lo subas a Git. Si el puerto está ocupado, agregá `API_PORT=3101` a `.env` y ajustá el proxy.

La API escucha en el puerto 3100 del contenedor. Compose publica ese puerto solo en la interfaz local del servidor. MySQL queda en la red interna. Publicá el frontend por HTTPS y reenviá `/api/*` sin quitar el prefijo a `127.0.0.1:3100`. Si el proxy también está en Docker, conectalo a la red del proyecto y usá `api:3100`. Con un único proxy de confianza que reescriba X-Forwarded-For, agregá `TRUST_PROXY=1` al archivo de entorno. El inicio de sesión en producción requiere HTTPS.

La base y las claves Web Push se conservan en el volumen `mysql_data`. El código de configuración se guarda en `api_data`. No uses `docker compose down -v` para actualizar porque elimina los volúmenes. El grupo se guarda como un documento JSON con revisión en la tabla `data`. Las escrituras bloquean esa fila durante la transacción. Cuentas, sesiones y suscripciones tienen tablas propias.

Para respaldar la base y actualizar desde la misma carpeta

```sh
umask 077
docker compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysqldump --single-transaction --no-tablespaces --set-gtid-purged=OFF -u "$MYSQL_USER" "$MYSQL_DATABASE"' > "../roja-$(date +%Y%m%d-%H%M%S).sql"
git pull --ff-only
docker compose up -d --build --wait
```

### Migrar un grupo existente desde SQLite

Detené la API anterior y prepará una copia consistente de la base SQLite. En un proyecto de Compose nuevo, ejecutá estos pasos después de generar el archivo `.env`. Dejá la copia en `grupo.sqlite` en la carpeta del backend con permiso de lectura para el UID 1000 del contenedor. En hosts SELinux podés agregar `,Z` a `:ro` usando únicamente la copia.

```sh
docker compose up -d --wait mysql
docker compose build api
docker compose run --rm --no-deps -v "$PWD/grupo.sqlite:/import.sqlite:ro" api node migrate.js /import.sqlite
```

Esperá el mensaje **Migración completada** antes de ejecutar `docker compose up -d --wait`. El importador abre el archivo en modo lectura, exige tablas de destino vacías y copia los registros en una transacción. Si ya existía una cuenta administradora, ingresá con sus credenciales. Conservá el original como respaldo.

### Usar una instancia MySQL propia

La imagen de la API acepta `DB_DRIVER=mysql`, `MYSQL_HOST`, `MYSQL_PORT` (3306 por defecto), `MYSQL_DATABASE`, `MYSQL_USER` y `MYSQL_PASSWORD`. Usá una base dedicada y una cuenta con permisos para crear tablas y leer y modificar registros. Para usar el contenedor de API sin el servicio mysql de este Compose, configurá esas variables en tu propio despliegue. Indicá `SEED_DEMO=false` para arrancar sin equipos ficticios.

## Inicio local sin Docker

Cloná ambos repositorios en carpetas hermanas para ejecutar también las pruebas de integración.

```sh
git clone https://github.com/riosventosalucas/rojadirectanet.git frontend
git clone https://github.com/riosventosalucas/rojadirectanetapi.git backend
```

En una terminal desde la carpeta que contiene ambos proyectos

```sh
cd backend
npm ci
npm start
```

En otra terminal

```sh
cd frontend
npm ci
npm run dev
```

Abrí [la aplicación](http://localhost:5173). Vite reenvía las llamadas a la API local en el puerto 3100.

## Configurar el grupo

1. Elegí **Ingresar → Configurar primer administrador**. Copiá el código privado de `backend/setup.secret` en desarrollo o de `/data/setup.secret` en Docker, ingresá correo y contraseña. En el paso siguiente, completá nombre y apellido. El código se elimina al crear el primer administrador.
2. Solo si arrancaste con la demo, antes de cargar partidos reales usá **Mi cuenta → Borrar datos de ejemplo y reiniciar grupo**. Esto elimina todos los equipos, competencias y partidos, incluidos los que hayas agregado. Conserva las cuentas reales sin equipo asignado. La opción solo existe mientras el grupo tiene datos de ejemplo.
3. En **Equipos** agregá equipos y jugadores. También podés crear usuarios desde **Mi cuenta** y otorgarles rol de administrador. Quienes se registren por su cuenta entran como jugadores sin equipo. Tocá su nombre en **Equipos** para asignarlos.
4. En **Competencias** agregá ligas o torneos y elegí sus equipos. Programá los cruces manualmente en **Nuevo partido**, con jornada o fase opcional. La clasificación suma 3 puntos por victoria, 1 por empate y desempata por diferencia de gol. No se generan llaves automáticas.
5. Compartí el enlace del partido. En **Confirmar asistencia** se ingresa el correo registrado y se elige ir o cancelar. Podés probar con `p8@example.com` en el partido inicial. La cuota se calcula en pesos argentinos con hasta dos decimales. El grupo se actualiza cada 15 segundos.
6. En el detalle del partido revisá los presentes antes de cargar el resultado. Los goles y pases de gol individuales son opcionales. Las presencias cuentan partidos finalizados.

## Acceso y datos

El tablero, los nombres y las estadísticas son públicos. La asistencia por correo permite responder por otra persona si se conoce su dirección. No se envían correos ni se comprueba la titularidad del email. El registro está abierto. Las cuentas reciben sesiones de siete días mediante cookies HttpOnly. Los correos se conservan en la base privada de la API. El estado de la aplicación omite los correos para todos los roles. Si el administrador da de alta una cuenta, su titular completará el nombre y apellido al iniciar sesión. Con sesión iniciada, la asistencia se confirma directamente.

La API admite GET y PUT en `/api/state` para leer y guardar el estado, con revisión para evitar sobrescrituras. La escritura requiere administrador. Las rutas POST son `/api/auth`, `/api/logout`, `/api/attendance`, `/api/profile` y `/api/reset`. En modo SQLite los datos se guardan en `backend/grupo.sqlite`. Podés definir DATA_DIR con una ruta persistente existente para la base y el código inicial. Mantené ambos archivos privados. Usá una sola instancia de la API y hacé copias de la base con el proceso detenido.

## Notificaciones de partidos

Tocá la campana, elegí **Activar notificaciones** y aceptá el permiso. La preferencia se aplica a ese navegador y dispositivo y se conserva al cerrar sesión. Para cancelar, volvé a la campana y elegí **Desactivar notificaciones**. En iPhone abrí la app desde la pantalla de inicio. Usá HTTPS o localhost para las pruebas.

La API genera y conserva las claves VAPID y las suscripciones en la base configurada. Conservá la base al actualizar. Podés configurar VAPID_SUBJECT con la URL HTTPS pública del sitio. El envío requiere acceso saliente a los servicios Web Push. GET `/api/push/key` devuelve la clave pública y POST `/api/push` registra o elimina una suscripción. Cada nuevo partido programado genera un aviso que abre su detalle. Editar, cargar resultados y confirmar asistencia no generan avisos.

## Instalación y publicación

En frontend ejecutá `npm run build`. Para probar el compilado local, ejecutá `npm run preview`. El service worker solo se activa en el compilado. Hace falta conexión con la API para cargar y modificar datos.

Publicá únicamente el contenido de `frontend/dist` en un servidor HTTPS. En la misma máquina, ejecutá la API con NODE_ENV=production y reenviá las rutas /api/* al puerto local 3100 sin quitar el prefijo. Ejemplo de configuración para Caddy, reemplazando dominio y ruta

```
futbol.example.com {
    handle /api/* {
        reverse_proxy 127.0.0.1:3100
    }
    handle {
        root * /srv/roja/frontend/dist
        file_server
    }
}
```

Desde la URL HTTPS del grupo, en Android abrí el menú de Chrome y elegí instalar o agregar a la pantalla principal. En iOS usá Safari → Compartir → Agregar a inicio.

## Pruebas

Con las dependencias de ambos proyectos instaladas, desde frontend ejecutá `npx playwright install chromium` y `npm test`. La prueba abre dos sesiones y una base temporal independiente. Las fotos de ejemplo provienen de [Random User](https://randomuser.me/). La ilustración del estadio se genera con `node stadium.mjs`.
