#!/usr/bin/env bash
# Starts the assistant server. Creates the venv and downloads the extension's
# speech runtime on first run.
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
fi
if [ ! -f ../extension/models/index.json ]; then
  .venv/bin/python fetch_assets.py || echo "In-browser transcription is not installed. Run fetch_assets.py to add it."
fi
exec .venv/bin/python server.py "$@"
