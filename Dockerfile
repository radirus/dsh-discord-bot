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

# Module resolution: the bridge module sits inside the profile tree and
# imports @deepseek-ai/* packages by bare specifier. `npm install -g` nests
# the harness's dependencies under the dsh package itself, so point the flat
# fallback directory ($DSH_HOME/profiles/node_modules) at THAT scope, and
# FAIL THE BUILD if the bridge cannot actually resolve its imports — a broken
# import must never ship.
RUN mkdir -p $DSH_HOME/profiles/node_modules \
 && ln -s "$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai" $DSH_HOME/profiles/node_modules/@deepseek-ai \
 && node -e "import('file://' + process.env.DSH_HOME + '/profiles/discord/discord-bridge/index.mjs').then(m => { if (!m.name) process.exit(1); console.log('bridge import OK:', m.name) }).catch(e => { console.error('bridge import FAILED:', e.message); process.exit(1) })"

# The token/key come from the environment (never baked into the image):
#   DISCORD_BOT_TOKEN  — the Discord bot token (required)
#   DEEPSEEK_API_KEY   — the DeepSeek API key (required, powers the model
#                        and !search)
#   DISCORD_TZ         — optional IANA timezone for /time

# Boot only the engine + bridge.
CMD ["dsh", "--profile", "discord"]
