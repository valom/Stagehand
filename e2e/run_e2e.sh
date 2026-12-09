#!/bin/sh
# Fresh SillyTavern data every run, so leftovers from earlier runs can never change a result.
set -e
ST=/home/claude/st2/ST
pkill -f "node server.js" 2>/dev/null || true
pkill -f "node mock_llm" 2>/dev/null || true
sleep 1
rm -rf "$ST/data"
rm -rf "$ST/public/scripts/extensions/third-party/Stagehand"
mkdir -p "$ST/public/scripts/extensions/third-party/Stagehand"
cd /home/claude/stagehand && cp -r index.js manifest.json style.css src "$ST/public/scripts/extensions/third-party/Stagehand/"
cd "$ST" && (nohup node server.js > /tmp/st.log 2>&1 &)
cd /home/claude/stagehand/e2e && (nohup node mock_llm.mjs > /tmp/mock.log 2>&1 &)
for i in $(seq 1 60); do sleep 2; curl -s -o /dev/null http://127.0.0.1:8123/ && break; done
sleep 3
cd /home/claude/stagehand/e2e && python3 e2e.py
