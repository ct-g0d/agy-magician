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
- **Model:** Always try **Neon** (`Deeper analysis` / `4 Neon` in Chat mode via default `"highest"`, and `Neon` in Task mode) first unless the user explicitly asks for another model. If `4 Neon` is unavailable, disabled, or stalls/errors on Google's side, the bridge automatically falls back to **Everyday help (`4 Hydrogen`)** — never `4 Carbon` unless explicitly requested. Leave `model` omitted so the bridge handles selection and fallback automatically.
- **Transient retries:** On Gemini Web `"Something went wrong"` toasts or bounced sends, the bridge automatically retries up to **5 times** (including follow-ups) before returning an error.
- **Effort (`effort` — Thinking level submenu):**
  - **Chat mode (`mode: "chat"`):** Pass `effort: "medium"` (`Balanced depth`, default for normal tasks), `effort: "high"` (`Extra thorough`, for big/complex tasks), or `effort: "low"` (`Fast and efficient`).
  - **Task mode (`mode: "task"`):** Omit `effort`. Runs on Google's remote Linux computer with **4 Neon** (`Deeper analysis`) **and** has full access to local Windows files via `AGY Magician` (`list_files`, `read_file`, `search_files`, plus `write_file` when `allowWrite: true`). Use Task mode for autonomous multi-step coding, shell/Python execution in the cloud sandbox, or combining remote compute with local Windows files.
- **Verify execution:** After calling `plan_with_my_gemini`, check the returned header/metadata (`modelUsed`, `modeUsed`). The bridge aborts instead of silently sending if the model picker or `@AGY Magician` fails to attach — surface any real error directly instead of pretending it worked.

## 4. File Access & Approval Rules
- **Local files:** Direct Gemini chats and delegated jobs can list, read, search (both filenames and contents), and write across local drives (except protected credential folders). Pass `allowWrite: true` only when the job should edit files.
- **Automatic in-chat approvals (delegated jobs):** Inside delegated Gemini tabs, the bridge automatically clicks **Always allow** (or **Allow all** / **Allow**) on recognized `@AGY Magician` prompts for `list_files`, `read_file`, `search_files` (plus `write_file` when `allowWrite: true`). Unrelated apps or external actions are never auto-clicked.
- **Remote / unattended failsafe:** If the user is away or running remotely, pass `remote: true` so the bridge stays strictly read-only. In attended Chat mode, unresolved write prompts fall back to read-only after `approvalTimeoutSeconds` (default 35s).
- **In-page popups & onboarding dialogs:** Dismiss harmless non-security promotional/welcome banners or tip popups (`Dismiss` / `Got it` / `No thanks` / `Close`) inside Gemini Web if they block the composer or picker (via the bridge, never desktop mouse automation). The bridge automatically clicks **Continue** on the one-time **"Hand off tasks to Gemini"** intro dialog when launching Task mode.
- **Never take over the user's mouse/desktop:** Do **not** use desktop/computer-use automation to click your Chromium browser dialogs. A dedicated headless Chromium profile (`--headless=new --remote-debugging-port=9223`) runs invisibly with zero Allow popups; if using a manual browser profile and it prompts, ask the user to click **Allow** once and retry.

## 5. Follow-Ups vs. Fresh Chats
- **Small follow-up to the same job:** Pass the latest `job_id` as `continue_job_id` with the same `folder` to stay in that open Gemini chat (kept open up to 30 minutes while idle).
- **New or unrelated task:** Omit `continue_job_id` — the bridge closes the previous tab (or clicks top-left **New chat** if closing fails) so old context never leaks.
- **Long runs / Task mode:** Default `wait: true` waits up to 140s inside the tool call with zero extra turns. If a job is still running (or you passed `wait: false` for Task mode), poll `check_gemini_job(job_id)` at **45–60 second** intervals (avoid tight 15–20s polling loops).
