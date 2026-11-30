---
name: anti-gemini-magician
description: >-
  Anti-Gemini Magician bridges a coding agent provider to its own locked
  Gemini Web account (gemini.google.com) via the gemini-web-bridge MCP tools.
  Trigger whenever the user says "antigemini", "antigemini magician",
  "anti-gemini magician", "gemini magician", "magician", or "gemini bridge".
---

# Anti-Gemini Magician

Each agent provider is hard-locked to **its own** matching Google account on `gemini.google.com` through the `gemini-web-bridge` MCP server (`plan_with_my_gemini`, `check_gemini_job`, `check_gemini_limits`).

## 1. Know Your Own Provider Name
- Your exact provider identity is printed directly inside your `plan_with_my_gemini` and `check_gemini_limits` tool descriptions.
- `check_gemini_limits` reports the locked provider, available Gemini Web models, and visible remaining usage or reset times without submitting a prompt. If Gemini does not show a value, report it as unknown.

## 2. Protected Account Confirmation Rule (`requireExplicitApproval`)
- If your locked account is marked `requireExplicitApproval: true` in `accounts.json`:
  - Check whether the user **already explicitly stated** to use your account for this task.
  - If not, ask immediately before starting work or checking limits.
  - If the user declines or the question times out, continue without using that Gemini Web account.
  - Pass `userApproved: true` to `plan_with_my_gemini` or `check_gemini_limits` only after explicit user confirmation.

## 3. Model, Effort & Mode Rules
- **Model:** Leave `model` omitted unless the user asks for a specific model. Task mode selects **Gemini 4 Neon**. Chat mode uses `"highest"`.
- **Effort (`effort`):**
  - In **Chat** mode, use `effort: "medium"` by default or `"high"` for complex work.
  - For Gemini's remote computer, use `mode: "task"`. Send the actual task prompt and omit `effort`; the bridge leaves that control alone in Task mode.
- **File access (`allowWrite` & `remote`):**
  - Direct Gemini chats can list local drives and read or write using absolute paths such as `D:/Projects/notes.txt`. OS permissions and bridge credential-folder protections apply.
  - Delegated jobs can read across local drives. Enable `allowWrite: true` for jobs that need edits. Use `job:<jobId>/D:/Projects/notes.txt` for reads or writes outside the project. Follow the job's `TASK.md` for examples.
  - If running remotely or unattended (user is away), pass **`remote: true`** so the bridge stays strictly in read-only plan-only mode.

## 4. Bridge Permission Prompts
- In Gemini Chat and Task mode, the bridge handles recognized **AGY Magician** file tool prompts (`list_files`, `read_file`, `search_files`, plus `write_file` only when the current attended job has `allowWrite: true`).
- Leave unrelated connected-app permissions, sign-ins, and external action confirmations pending. For an unresolved Chat write approval, the bridge falls back to read-only after `approvalTimeoutSeconds` (default 35s).

## 5. Continue a Chat or Start Fresh
- For a small follow-up to the same job, pass its most recent `job_id` as `continue_job_id` with the same project folder. The bridge keeps the existing chat, model, and mode.
- For a new task or an unrelated subtask, omit `continue_job_id`, even if it uses the same folder. The bridge closes the previous tab (or clicks top-left **New chat** if closing fails) and begins a fresh chat.
- The most recently finished chat for the account is available for up to 30 minutes while idle.
- For Task mode or other long runs, use `wait: false` and poll `check_gemini_job(job_id)`.
