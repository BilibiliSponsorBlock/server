#!/bin/sh
set -e
cd /usr/src/app

if [ ! -f config.json5 ] && [ ! -f config.json ]; then
    echo "Missing /usr/src/app/config.json5; mount the production config file into the container." >&2
    exit 1
fi

mkdir -p "${dumpDatabase_appExportPath:-/usr/src/export}"

exec bsb
