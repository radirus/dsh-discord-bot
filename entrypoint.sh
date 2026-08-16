#!/bin/sh
# Seed the Discord profile into the persistent harness home, then boot dsh.
#
# The profile (configuration) always comes fresh from the image on every boot
# — it is replaced, never merged, so a redeploy ships the current profile.
# Everything else under $DSH_HOME lives on the persistent volume and is
# untouched: sessions, notes, state, and the module fallback tree.
set -e

mkdir -p "$DSH_HOME/profiles"
if [ -d /app/dsh-profile/discord ]; then
  rm -rf "$DSH_HOME/profiles/discord"
  cp -r /app/dsh-profile/discord "$DSH_HOME/profiles/"
fi

exec "$@"
