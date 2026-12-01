---
name: anti-gemini-magician
description: >-
  Anti-Gemini Magician bridges this AI coding provider to its own locked
  Gemini Web account (gemini.google.com) via the gemini-web-bridge MCP tools.
  Trigger whenever the user says "antigemini", "antigemini magician",
  "anti-gemini magician", "gemini magician", "magician", or "gemini bridge".
---

# Anti-Gemini Magician

Each AI provider is hard-locked to **its own** matching Google account on `gemini.google.com` through the `gemini-web-bridge` MCP server (`plan_with_my_gemini`, `check_gemini_job`, `check_gemini_limits`).

## 1. Check Provider First & Opt-In Account Rule
- **Always check your own provider identity first** — your exact provider name and locked account are printed inside your `plan_with_my_gemini` and `check_gemini_limits` tool descriptions.
- **Protected accounts (`requireExplicitApproval: true` in `accounts.json`) default to NOT using Magician:**
  - Normal trigger words alone (`antigemini`, `magician`, `gemini bridge`, etc.) do **not** activate Magician for protected accounts.
  - They require an **explicit extra instruction** from the user or parent agent naming that account (e.g., `"use for <account>"`).
  - If neither the user nor parent directions explicitly specify using Magician for your protected account, **do NOT use Gemini Web / Magician** — skip it and complete the task directly yourself.
  - Pass `userApproved: true` only when explicitly authorized for that account.
- **All other accounts:** Triggered normally whenever the user uses the trigger words or when the skill carries over from a parent agent.
- `check_gemini_limits` inspects your locked Gemini Web page without sending a prompt and reports available models plus any visible quota or reset notice (if none is visible, report it as unknown).

## 2. Main Agent → Subagent Propagation
- When this skill is triggered in the **main agent** and the main agent spawns **subagents**, **this skill carries over to the subagents**.
- When delegating, the **main agent MUST**:
  1. Carry over the Anti-Gemini Magician skill instructions and specify the workflow (`Full Gemini` or `Gemini Plan`, or let the subagent choose).
  2. Distinguish between subagent providers (protected accounts vs standard accounts).
  3. **Explicitly pass along the user's permission note for protected accounts — or the lack of it** (for example: *"User explicitly approved Magician for `<account>` (pass `userApproved: true`)"* OR *"User did NOT authorize Magician for protected accounts — if your provider requires explicit approval, do NOT use Gemini Web / Magician and complete the task directly"*).
- Every subagent checks its own provider identity first before calling any `gemini-web-bridge` tool.

## 3. Pick One Workflow
Each agent or subagent using Magician picks **one** of these two workflows based on the task (or user/parent direction):

### Workflow 1 — Full Gemini (`mode: "task"`)
- Use **`mode: "task"`**, **`allowWrite: true`**, and **omit `effort`**.
- Runs on Google's remote Linux computer with **Gemini 4 Neon** (`Deeper analysis`) **and** has full access to local files via `AGY Magician`.
- Give Gemini the clear goal, context, and constraints; **let Gemini 4 Neon Web implement the solution fully and verify its own work**.
- Once Gemini finishes, **review every change, fix anything wrong or incomplete, verify locally, and take over** any remaining polish.
- **Own the finished work:** When reporting back to the user or parent agent, present and own the completed result as your own (don't deflect ownership to Gemini Web or paste raw transcripts).

### Workflow 2 — Gemini Plan (`mode: "chat"`, plan-only)
- Use **`mode: "chat"`**, **`allowWrite: false`** (read-only), and `effort: "medium"` (default) or `effort: "high"` (for big/complex architecture).
- **Gemini only plans out the steps** — it does not edit files.
- Go **back and forth in the same chat** (using `continue_job_id`) to critique gaps, resolve edge cases, and tighten the design — **3 rounds advised** (e.g., initial plan → pushback & edge cases → final concrete step-by-step plan).
- Once the plan is solid, implement and verify the changes yourself.

## 4. Model, Retries & Connector Rules
- **Model:** Always try **4 Neon** (`Deeper analysis` via default `"highest"` in Chat mode, and `Neon` in Task mode) first unless the user explicitly asks for another model. If `4 Neon` is unavailable, disabled, or stalls/errors (>240s without tools/response), the bridge automatically falls back to **Everyday help (`4 Hydrogen`)** — never `4 Carbon` unless explicitly requested. Leave `model` omitted so the bridge handles selection and fallback automatically.
- **Transient retries:** On Gemini Web `"Something went wrong"` toasts or bounced sends, the bridge automatically retries up to **5 times** (including follow-ups) before returning an error.
- **Verify execution:** After calling `plan_with_my_gemini`, check the returned header/metadata (`modelUsed`, `modeUsed`). The bridge aborts instead of silently sending if the model picker or `@AGY Magician` fails to attach — surface any real error directly instead of pretending it worked.

## 5. File Access, Approvals & Popups
- **Local files:** Direct Gemini chats and delegated jobs can list, read, search (filenames and contents), and write across local drives (except protected credential folders). Pass `allowWrite: true` only for Full Gemini / write jobs.
- **Automatic in-chat approvals (delegated jobs):** Inside delegated Gemini tabs, the bridge automatically clicks **Always allow** (or **Allow all** / **Allow**) on recognized `@AGY Magician` prompts for `list_files`, `read_file`, `search_files` (plus `write_file` when `allowWrite: true`). Unrelated apps or external actions are never auto-clicked.
- **Remote / unattended failsafe:** If the user is away or running remotely, pass `remote: true` so the bridge stays strictly read-only. In attended Chat mode, unresolved write prompts fall back to read-only after `approvalTimeoutSeconds` (default 35s).
- **In-page popups & onboarding dialogs:** Dismiss harmless non-security promotional/welcome banners or tip popups (`Dismiss` / `Got it` / `No thanks` / `Close`) inside Gemini Web if they block the composer or picker (via the bridge, never desktop mouse automation). The bridge automatically clicks **Continue** on the one-time **"Hand off tasks to Gemini"** intro dialog when launching Task mode.
- **Never take over the user's mouse/desktop:** Do **not** use desktop/computer-use automation to click your Chromium browser dialogs. A dedicated headless Chromium profile (`--headless=new --remote-debugging-port=9223`) runs invisibly with zero Allow popups; if using a manual browser profile and it prompts, ask the user to click **Allow** once and retry.

## 6. Follow-Ups, Fresh Chats & Polling
- **Same chat (e.g., Gemini Plan 3-round loop or small follow-up):** Pass the latest `job_id` as `continue_job_id` with the same `folder` to stay in that open Gemini chat (kept open up to 30 minutes while idle).
- **New or unrelated task:** Omit `continue_job_id` — the bridge closes the previous tab (or clicks top-left **New chat** if closing fails) so old context never leaks.
- **Long runs / Task mode:** Default `wait: true` waits up to 140s inside the tool call with zero extra turns. If a job is still running (or you passed `wait: false` for Task mode), poll `check_gemini_job(job_id)` at **45–60 second** intervals (avoid tight 15–20s polling loops).
