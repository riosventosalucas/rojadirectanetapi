#!/bin/sh
# Ejecutar desde la raíz del repositorio con el nombre del contenedor MySQL.
set -eu
container=${1:?Indicá el nombre del contenedor MySQL}
mkdir -p .mysql-trust
chmod 755 .mysql-trust
tmp=$(mktemp .mysql-trust/key.XXXXXX)
trap 'rm -f "$tmp"' EXIT
docker exec "$container" cat /var/lib/mysql/public_key.pem > "$tmp"
openssl pkey -pubin -in "$tmp" -noout
chmod 644 "$tmp"
mv "$tmp" .mysql-trust/public_key.pem
trap - EXIT
echo "Clave pública guardada en .mysql-trust/public_key.pem"
