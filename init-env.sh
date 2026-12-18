#!/bin/sh
set -eu
umask 077
set -C
password=$(openssl rand -hex 32)
root_password=$(openssl rand -hex 32)
printf 'MYSQL_PASSWORD=%s\nMYSQL_ROOT_PASSWORD=%s\n' "$password" "$root_password" > .env
