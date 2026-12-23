---
id: "S0009"
kind: "session"
title: "Claude Code session 2026-12-23"
date: "2026-12-23"
updated: "2026-12-23"
status: "active"
expires: "2026-12-30"
areas: []
files: []
host: "claude-code"
hostSession: "5f830f29-51f7-4c71-a0b1-a2511188e333"
---

# S0009: Claude Code session 2026-12-23

## Summary

- Bring the README up to v0.9.6 by checking every command and claim against the published package.

## Learned

- openSqliteStore needs Node 22.16 or newer: earlier Node 22 builds lack FTS5 or node:sqlite, though the package declares Node 22.

## Next

- Give the SQLite store a clear error below Node 22.16.
