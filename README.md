# Roja Directa NET · API

[Frontend](https://github.com/riosventosalucas/rojadirectanet) · [API](https://github.com/riosventosalucas/rojadirectanetapi)

Aplicación para un grupo de fútbol. El frontend React se comunica con una API Express independiente mediante rutas relativas bajo `/api`. En producción se puede conectar al MySQL 8.0 existente. El stack aislado incluye MySQL 8.4. En desarrollo local sin Docker, la API usa SQLite por defecto. Usá Node 22.23 o posterior compatible con node:sqlite.

## Producción con un MySQL existente en Docker

Probado con MySQL Community Server 8.0.45 y `caching_sha2_password`. El archivo `compose.prod.yaml` crea únicamente la API y su volumen de configuración. No inicia otro MySQL, no gestiona sus credenciales y no importa los datos del stack aislado. La API crea sus tablas en la base que indiques.

### Preparación

Usá una base dedicada y un usuario de aplicación con permisos sobre esa base. Si todavía no existen, un administrador de MySQL puede crearlos una sola vez. Adaptá el origen del usuario a la red de la API. Guardá la contraseña que devuelve MySQL de forma privada.

```sql
CREATE DATABASE rojadirectanet CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE USER 'roja'@'%' IDENTIFIED WITH caching_sha2_password BY RANDOM PASSWORD;
GRANT CREATE, SELECT, INSERT, UPDATE, DELETE ON rojadirectanet.* TO 'roja'@'%';
```

Si ya existen, conservá el usuario y su contraseña efectiva. Ejecutá desde la carpeta del backend, reemplazando el nombre del contenedor. Usá una red de Docker definida por el usuario que ya comparta MySQL.

```sh
git pull --ff-only
DB_CONTAINER=nombre_real_del_contenedor_mysql
docker inspect --format '{{range $name, $net := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$DB_CONTAINER"
sh mysql-trust.sh "$DB_CONTAINER"
umask 077
cp -n prod.env.example .env.prod
```

Editá `.env.prod`. Configurá `MYSQL_NETWORK` con el nombre de la red, `MYSQL_HOST` con el nombre del contenedor o su alias dentro de esa red y `MYSQL_PORT` con el puerto interno, normalmente 3306. Completá `MYSQL_DATABASE`, `MYSQL_USER` y `MYSQL_PASSWORD`. Conservá las comillas simples de la contraseña para evitar interpolaciones de Compose. Las variables exportadas en la terminal tienen prioridad sobre el archivo. Si el puerto 3100 ya está ocupado, elegí otro `API_PORT` y ajustá el proxy. El archivo del stack aislado, `.env`, es independiente.

El script copia solo la clave pública del contenedor en `.mysql-trust/public_key.pem`. Si usás otra ruta de clave pública, copiá la que corresponda a `caching_sha2_password_public_key_path`. Repetí la copia y recreá la API si se renueva la clave. La clave RSA protege el intercambio de contraseña. Para cifrar la sesión completa, montá el certificado de la CA en `.mysql-trust/ca.pem`, habilitá `MYSQL_SSL_CA_FILE=/mysql-trust/ca.pem` y usá como host un nombre incluido en el certificado del servidor. La configuración TLS tiene prioridad sobre la clave RSA. Ver [autenticación SHA-2 de MySQL](https://dev.mysql.com/doc/refman/8.0/en/caching-sha2-pluggable-authentication.html).

### Arranque y comprobación

Usá siempre el archivo de producción para este proyecto. Si el stack aislado está activo y usa el mismo puerto, detené solo su API con `docker compose -f compose.yaml stop api` desde la carpeta del stack original. Conservá los volúmenes.

```sh
docker compose --env-file .env.prod -f compose.prod.yaml up -d --build --wait
curl -fsS http://127.0.0.1:3100/api/health
docker compose --env-file .env.prod -f compose.prod.yaml logs --tail=40 api
```

Para una base nueva, obtené el código privado con `docker compose --env-file .env.prod -f compose.prod.yaml exec api cat /data/setup.secret`. Publicá `/api/*` mediante un proxy HTTPS que preserve el prefijo. Las cookies de producción requieren HTTPS.

- `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` indica que falta la clave pública confiable o TLS. Verificá la imagen desplegada y el montaje.
- `ER_ACCESS_DENIED_ERROR` requiere revisar la contraseña y la cuenta que corresponde al origen de la conexión. Modificar el archivo de entorno no actualiza la credencial almacenada en MySQL.
- `ENOTFOUND` o `ECONNREFUSED` requieren revisar la red, el host y el puerto interno.

## Alternativa aislada con MySQL 8.4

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
3. En **Equipos** agregá equipos y jugadores. También podés crear usuarios desde **Mi cuenta** y otorgarles rol de administrador. Los jugadores no pertenecen a un equipo fijo.
4. En **Competencias** agregá ligas o torneos y elegí sus equipos. Programá los cruces manualmente en **Nuevo partido**, con jornada o fase opcional. La clasificación suma 3 puntos por victoria, 1 por empate y desempata por diferencia de gol. No se generan llaves automáticas.
5. Compartí el enlace del partido. En **Confirmar asistencia** se ingresa el correo registrado y se elige ir o cancelar. Podés probar con `p8@example.com` en el partido inicial. La cuota se calcula en pesos argentinos con hasta dos decimales. El grupo se actualiza cada 15 segundos.
6. En el detalle del partido revisá los presentes antes de cargar el resultado. Los goles y pases de gol individuales son opcionales. Las presencias cuentan partidos finalizados.

## Equipos por partido

Creá un partido sin plantel previo. Los nombres predeterminados son **Equipo 1** y **Equipo 2**. Podés personalizarlos al crear el partido o después en **Ver detalle → Armar equipos**. Cada jugador confirma asistencia y el administrador elige 1, 2 o – (sin asignar). Cuando alguien se baja, se libera su lugar y se borra su asignación para ese partido. Las estadísticas siguen vinculadas al jugador. No se deducen las alineaciones anteriores a partir de los equipos de los perfiles.

Los partidos simultáneos tienen cupos, listas, costos, equipos y resultados independientes. Para que el resultado cuente en la tabla de una competencia, seleccioná en **Armar equipos** los dos equipos registrados que disputan ese encuentro.

## Perfiles y permisos

En **Mi cuenta → Editar mi perfil** cada integrante puede actualizar nombre y apellido. En **Cambiar contraseña** debe ingresar su clave actual. El cambio cierra sus otras sesiones.

En **Mi cuenta → Usuarios y roles** los administradores pueden buscar por nombre o por el identificador corto del perfil, cambiar el rol, deshabilitar o reactivar una cuenta y establecer una contraseña temporal. El titular debe cambiarla al ingresar. Comunicá la clave temporal en privado. Los correos quedan fuera del listado. Una cuenta pendiente completa su nombre al ingresar.

Los cambios de rol cierran las sesiones afectadas. Una cuenta deshabilitada no puede iniciar sesión ni responder por correo. Sus estadísticas y asistencias históricas se conservan. Ningún administrador puede deshabilitarse ni quitarse el rol a sí mismo.

La API crea automáticamente la tabla `account_flags` al iniciar. Los cambios se envían con PUT a `/api/profile`, `/api/password` y `/api/users/:pid`. El frontend muestra las herramientas de edición cuando el servidor anuncia la función en `/api/state`.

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
