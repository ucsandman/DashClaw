#!/bin/sh
# Put the configuration that `node9 init --recommended` wrote into the sandbox home, then run the
# same command the installed Claude Code hook runs: node9 check. $1 is the adapter cache.
if [ ! -f "$HOME/.node9/config.json" ]; then
  mkdir -p "$HOME/.node9"
  cp "$1/home/.node9/config.json" "$1/home/.node9/shields.json" "$HOME/.node9/"
fi
exec node "$1/node_modules/.bin/node9" check
