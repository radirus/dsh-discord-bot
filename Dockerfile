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

# The harness home lives on a persistent volume (Railway Volume / Render Disk
# mounted at /data) so sessions, notes, and state survive redeploys. The
# profile itself ships INSIDE the image (below) and is seeded into the home at
# boot — a fresh volume must not wipe the bot's configuration.
ENV DSH_HOME=/data/.dsh \
    NODE_ENV=production

WORKDIR /app

# Install the harness globally (includes the full engine: llm, agents, tools,
# sandbox, persistence — everything the Discord bridge drives).
RUN npm install -g @deepseek-ai/dsh@latest

# Ship the Discord-only profile inside the image at a NON-volume path.
COPY profiles/discord/ /app/dsh-profile/discord/

# Verify the bridge module is syntactically valid at build time (full import
# resolution happens at boot after the harness builds its module fallback).
RUN node --check /app/dsh-profile/discord/discord-bridge/index.mjs

# Seed the profile into $DSH_HOME at boot without clobbering a populated home
# (cp -n: no-clobber), then run the engine. `exec` keeps dsh as PID 1 so
# Railway restart policies see the real process.
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# The token/key come from the environment (never baked into the image):
#   DISCORD_BOT_TOKEN  — the Discord bot token (required)
#   DEEPSEEK_API_KEY   — the DeepSeek API key (required, powers the model
#                        and !search)
#   DISCORD_TZ         — optional IANA timezone for /time

ENTRYPOINT ["/entrypoint.sh"]
CMD ["dsh", "--profile", "discord"]
