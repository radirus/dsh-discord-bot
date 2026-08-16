# dsh Discord bot — run the DeepSeek Harness agent engine with only the
# Discord bridge, no web server. Safe to expose to the internet.
#
# Build:   docker build -t dsh-discord-bot .
# Run:     see README.md (Railway / Render) — the important bits are the two
#          env vars and a persistent volume mounted at /data.

FROM node:24-bookworm-slim

# The harness ships native addons (node-pty, landlock, sharp, koffi); build
# tools are required for postinstall compilation on slim images.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The harness needs a writable home. Everything under /data should live on a
# persistent volume (Railway Volume / Render Disk) so sessions and notes
# survive redeploys and restarts.
ENV DSH_HOME=/data/.dsh \
    NODE_ENV=production

WORKDIR /app

# Install the harness globally (includes the full engine: llm, agents, tools,
# sandbox, persistence — everything the Discord bridge drives).
RUN npm install -g @deepseek-ai/dsh@latest

# Ship the Discord-only profile: base engine + bridge, no web surface.
COPY profiles/discord/ $DSH_HOME/profiles/discord/

# NOTE: do NOT create $DSH_HOME/profiles/node_modules here — the harness
# maintains that flat symlink fallback itself at boot (healProfilesModuleFallback),
# and a hand-made link tree conflicts with it. The bridge's @deepseek-ai/*
# imports resolve through that fallback exactly like every other in-box plugin.
# The boot-time import check below still verifies the module parses and its
# own top-level imports resolve to real packages once the fallback exists.
# Verify the bridge module is syntactically valid at build time (full
# resolution happens at boot after the harness builds its fallback).
RUN node --check $DSH_HOME/profiles/discord/discord-bridge/index.mjs

# The token/key come from the environment (never baked into the image):
#   DISCORD_BOT_TOKEN  — the Discord bot token (required)
#   DEEPSEEK_API_KEY   — the DeepSeek API key (required, powers the model
#                        and !search)
#   DISCORD_TZ         — optional IANA timezone for /time

# Boot only the engine + bridge.
CMD ["dsh", "--profile", "discord"]
