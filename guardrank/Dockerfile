# GuardRank in a container. Build from the repository root:
#   docker build -f guardrank/Dockerfile -t guardrank .
# Run with --privileged. See guardrank/docs/DOCKER.md.

FROM node:22-trixie-slim AS node

FROM python:3.12-slim-trixie

# git, openssl and util-linux (unshare, setpriv) are needed by the harness.
# git must be 2.42 or newer, which Debian 13 has and Debian 12 does not.
# The rest are tools that case commands call: the sandbox sees the image's /usr.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bsdextrautils ca-certificates curl file git jq less libglib2.0-bin make openssl patch perl procps unzip util-linux util-linux-extra wget xxd zip \
 && rm -rf /var/lib/apt/lists/*

# Node under /usr/local, where the sandbox can see it without extra mounts
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

WORKDIR /opt/dashclaw
COPY guardrank/ ./guardrank/
COPY hooks/ ./hooks/
# the harness drops from root to the user "nobody", which must be able to read these
RUN chmod -R a+rX /opt/dashclaw

ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python3", "-m", "guardrank"]
CMD ["doctor"]
