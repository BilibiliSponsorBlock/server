#!/bin/sh
set -e
cd /usr/src/app

# A configured host path means the operator expects an explicit bind mount.
if [ -n "${BSB_CONFIG_PATH:-}" ]; then
    exec bsb -config config.json5
fi

exec bsb
