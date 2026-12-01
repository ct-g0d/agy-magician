---
name: anti-gemini-magician
description: >-
  Anti-Gemini Magician bridges this Antigravity provider to its own locked
  Gemini Web account (gemini.google.com) via the gemini-web-bridge MCP tools.
  Trigger whenever the user says "antigemini", "antigemini magician",
  "anti-gemini magician", "gemini magician", "magician", or "gemini bridge".
---

# Anti-Gemini Magician

Each Antigravity provider in T3 Code is hard-locked to **its own** matching Google account on `gemini.google.com` through the `gemini-web-bridge` MCP server (`plan_with_my_gemini`, `check_gemini_job`, `check_gemini_limits`).

## 1. Know Your Own Provider Identity
- Your exact provider name and locked account are printed inside your `plan_with_my_gemini` and `check_gemini_limits` tool descriptions.
- `check_gemini_limits` inspects your locked Gemini Web page without sending a prompt and reports available models plus any visible quota or reset notice (if none is visible, report it as unknown).

## 2. Protected Account Confirmation Rule (`requireExplicitApproval`)
- If your locked account is marked `requireExplicitApproval: true` in `accounts.json`:
  - If the user did **not** explicitly say to use your account for this task, ask immediately before calling `plan_with_my_gemini` or `check_gemini_limits`.
  - If the user declines or does not answer, skip Gemini Web and continue without it.
  - Pass `userApproved: true` only after explicit approval for your account and this task.

## 3. Model, Effort & Connector Rules
- **Model:** Always use **Neon** (`Deeper analysis` / `4 Neon` in Chat mode via default `"highest"`, and `Neon` in Task mode) unless the user explicitly asks for another model. Leave `model` omitted so the bridge selects it automatically (skipping locked/unavailable models like `4 Carbon`).
- **Effort (`effort` — Thinking level submenu):**
  - **Chat mode (`mode: "chat"`):** Pass `effort: "medium"` (`Balanced depth`, default for normal tasks), `effort: "high"` (`Extra thorough`, for big/complex tasks), or `effort: "low"` (`Fast and efficient`). The bridge opens the **Thinking level** submenu inside the model picker and selects the matching option automatically.
  - **Task mode (`mode: "task"`):** Omit `effort` (uses Google's remote computer with Neon).
- **Verify execution:** After calling `plan_with_my_gemini`, check the returned header/metadata (`modelUsed`, `modeUsed`). The bridge aborts instead of silently sending if Neon or `@AGY Magician` fails to attach — if it reports a model-picker or `@AGY Magician` attachment failure, surface that error directly instead of pretending it worked.

## 4. File Access & Approval Rules
- **Local files:** Direct Gemini chats and delegated jobs can list, read, search (both filenames and contents), and write across local drives (except protected credential folders). Pass `allowWrite: true` only when the job should edit files.
- **Automatic in-chat approvals (delegated jobs):** Inside delegated Gemini tabs, the bridge automatically clicks **Always allow** (or **Allow all** / **Allow**) on recognized `@AGY Magician` prompts for `list_files`, `read_file`, `search_files` (plus `write_file` when `allowWrite: true`). Unrelated apps or external actions are never auto-clicked.
- **Remote / unattended failsafe:** If the user is away or running remotely, pass `remote: true` so the bridge stays strictly read-only. In attended Chat mode, unresolved write prompts fall back to read-only after `approvalTimeoutSeconds` (default 35s).
- **Never take over the user's mouse/desktop:** Do **not** use desktop/computer-use automation to click your Chromium browser dialogs. your Chromium browser only asks to click **Allow** on its native remote-debugging prompt once per bridge process / reboot; once connected, new tabs reuse the same connection without prompting again. If your Chromium browser prompts, ask the user to click **Allow** once in your Chromium browser and retry.

## 5. Follow-Ups vs. Fresh Chats
- **Small follow-up to the same job:** Pass the latest `job_id` as `continue_job_id` with the same `folder` to stay in that open Gemini chat (kept open up to 30 minutes while idle).
- **New or unrelated task:** Omit `continue_job_id` — the bridge closes the previous tab (or clicks top-left **New chat** if closing fails) so old context never leaks.
- **Long runs / Task mode:** Pass `wait: false` and poll with `check_gemini_job(job_id)`.
