# Glama.ai inspection image for @dashclaw/mcp-server (also usable standalone).
# With no env vars the server starts and answers initialize, but registers no
# tools: tools/list returns "Method not found". Tools and resources register
# only when DASHCLAW_URL and DASHCLAW_API_KEY are both non-empty. Placeholder
# values are enough to list them (no instance is contacted at startup).
# Evidence: docs/launch/listings/install-test-2026-12-29.md
# Glama builds from its own UI-provided build spec, not from this file.
FROM node:20-alpine

RUN npm install -g @dashclaw/mcp-server

ENTRYPOINT ["dashclaw-mcp"]
