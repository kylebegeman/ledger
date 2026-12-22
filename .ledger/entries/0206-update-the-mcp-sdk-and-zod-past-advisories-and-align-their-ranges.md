---
id: "0206"
kind: "change"
title: "Update the MCP SDK and Zod past advisories and align their ranges"
date: "2026-12-22"
updated: "2026-12-22"
status: "landed"
areas:
  - "dependencies"
  - "mcp"
files:
  - "package-lock.json"
  - "package.json"
symbols: []
docs: []
docsImpact:
  status: "not-needed"
  reason: "Version floors only; no documented behavior changes."
commits: []
release: "v0.9.6"
---

# 0206: Update the MCP SDK and Zod past advisories and align their ranges

## Summary

The MCP packages and Zod move past published advisories, and their version
floors now agree with each other. No production package is added.

## Why

CI's audit step failed on advisories published after the last release. Four are
in the MCP server SDK, among them unbounded request bodies and one HTTP client
receiving another's messages, and one is in Zod, which checks every event an
embedded Ledger receives from another computer.

The ranges also contradicted each other. `@modelcontextprotocol/node ^2.0.0`
resolves to a release that needs `@modelcontextprotocol/server ^2.6.0`, while
Ledger still allowed 2.0.0, so installs with strict peer checks failed when the
application already had an older server package. Loom hit this.

Rejected: lowering the audit level, which would hide the next one.

## Changed Files

### Dependencies

- Files: `package.json`, `package-lock.json`
- Changed: `@modelcontextprotocol/server` and `client` to `^2.6.0`,
  `@modelcontextprotocol/node` to `^2.1.3`, `zod` to `^4.6.6`, and Hono past its
  moderate advisories in the lockfile.
- Anchor: `@modelcontextprotocol/server`
- On conflict: Keep the `server` floor at or above what the allowed `node`
  releases ask for.

## Behavior And UX Impact

None for commands or records. Strict package managers can install Ledger beside
an older MCP server package.

## Invariants

- `npm audit --omit=dev --audit-level=high` reports nothing.
- The `server` floor satisfies the peer range of every `node` release the
  package allows.

## Verification

- `npm run ci`
- `npm audit --omit=dev --audit-level=high`

## Notes

The 2.1 SDK serves one connection per server object. Ledger already builds a
server per request, and the engine and MCP suites pass unchanged. This covers
what Dependabot proposed in PR #44.
