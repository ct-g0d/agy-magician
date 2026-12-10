# AGENTS.md

Zero-dependency Node.js 22+ local MCP bridge (`server.mjs`, `agy-mcp.mjs`) connecting coding agents to personal Gemini Web accounts via CDP and Tailscale Funnel.

## Verify
- Run `node --check` on edited `.mjs` / `.js` files.
- Keep zero runtime npm dependencies (use Node 22+ built-ins).

## Repo invariants
- **Security & secret boundaries:** Never commit `accounts.json`, `folders.json`, `passcode.txt`, `local-api-token.txt`, backups, or session data. Preserve protected-path blocks (`.ssh`, `.aws`, `.gnupg`, browser `User Data`, `.t3/userdata`, `.gemini`, `.gemini-bridge`, `.git`, `.env`) and OAuth 2.1 + PKCE / passcode gates.
- **1-to-1 account lock & remote failsafe:** Preserve per-agent `BRIDGE_ACCOUNT` locking and read-only fallback on unattended/remote jobs.
- **Hidden spawns:** Always spawn background processes hidden (`windowsHide: true` / `run-hidden.vbs`).
- **UI & design:** Follow [DESIGN.md](DESIGN.md) for any local web/auth UI.
- **Git & PRs:** Branch off `main`, open a PR, verify checks pass, and **always merge your PR** once ready—then sync local `main` and delete the merged branch. Never leave completed PRs sitting open unless asked.
