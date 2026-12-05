#!/bin/zsh
# POC #1 v5 — watch service logs.
# Usage: ./logs.sh            (tail all logs)
#        ./logs.sh <service>  (tail one service, e.g. ./logs.sh workflow-engine)
#        ./logs.sh ui         (demo UI log)
cd "$(dirname "$0")"
if [ -n "$1" ]; then
  if [ -f "logs/$1.log" ]; then
    tail -f "logs/$1.log"
  else
    echo "No log logs/$1.log. Available:"
    ls logs/
    exit 1
  fi
else
  tail -f logs/*.log
fi
