# Skills & Plugins Registry

Installed 2026-12-03 on branch `chore/claude-plugins-and-skills`. Reviewers review; they do not generate and never deploy. Auto-update is OFF for both configured marketplaces (see below).

| Name | Source repo | Pinned version / SHA | Date | Scope | Hooks | MCP | AWS creds |
|---|---|---|---|---|---|---|---|
| security-guidance | anthropics/claude-plugins-official (`plugins/security-guidance`) | 2.0.21; last change `5cec6716767283f4675a05f5f8855b5b49c81783`; marketplace HEAD `e599fbcef8b361848e833ec5e3f5de10f450dac7` | 2026-12-03 | project | y | n | n (Bedrock path only if `CLAUDE_CODE_USE_BEDROCK` is set; it is not) |
| code-review | anthropics/claude-plugins-official (`plugins/code-review`) | 1.0.1; last change `9780cf407f5593727b668bae95a0c4ae2e0de1ae` | 2026-12-03 | project | n | n | n (uses `gh` login; can post PR comments) |
| aws-security (copied skill) | aws/agent-toolkit-for-aws (`plugins/aws-core/skills/aws-security`) | v2 @ `e70c297d880d88d9fd427d82318b0621d0ed3f06` | 2026-12-03 | project (`.claude/skills/`) | n | n | n by itself; text may steer Claude to `aws` CLI |
| aws-well-architected-review (copied skill) | aws/agent-toolkit-for-aws (`plugins/aws-core/skills/aws-well-architected-review`) | v5 @ `e70c297d880d88d9fd427d82318b0621d0ed3f06` | 2026-12-03 | project (`.claude/skills/`) | n | n | same as above |

Not installed (declined or deferred): `aws-core` plugin and its `aws-mcp` server (deferred, needs vetting of `aws/mcp-proxy-for-aws` first), `aws-serverless` plugin (awslabs source, skipped), `react-best-practices` (Vercel, declined: open test failure on its security review), `secret-safety` hook (not needed for the two copied skills). Licenses: Apache-2.0 for all four. Marketplace pin for aws-core was `34b3eccf` (not used).

## Security notes
- security-guidance: SessionStart may `pip install` the Claude Agent SDK into `~/.claude/security/agent-sdk-venv`; Stop/commit/push reviews send git diffs to Anthropic's API (uses `ANTHROPIC_*` credentials); async rewake hooks can add follow-up messages after commit/push. State and logs live under `~/.claude/security/`.
- code-review: it is PR-based and can run `gh pr comment`. Ask before letting it post.
- AWS guard rails (`.claude/settings.json`): `ask` on `aws *`, `cdk *`, `sam *`; `deny` on `cdk deploy*`, `cdk destroy*`, `aws cloudformation deploy*`, `aws cloudformation delete-stack*`. These are guard rails, not a boundary. The real control is which AWS credentials exist in the shell Claude runs in: use none, or a read-only profile. (Manual step for the owner.)

## Using the two code reviewers together
1. Built-in `/code-review` on the branch diff (local, before the PR).
2. Open a draft PR.
3. Plugin `code-review` on the PR (verify the exact command name in `/help`; do not post comments without asking).
4. Merge and de-duplicate both finding lists in the PR description.

## Marketplaces
`claude-plugins-official` and `fivetran-connector-sdk-ai`: `autoUpdate: false` in `~/.claude/plugins/known_marketplaces.json` (backup of the prior file was kept in the session scratchpad). Verify in `/plugin` > Marketplaces.

## Update / uninstall
- Plugins: update `claude plugin update <name>@claude-plugins-official --scope project` only after re-vetting the new version (clone, read `hooks/hooks.json`, `.mcp.json`, scripts, diff against the pins above), then update this table. Uninstall: `claude plugin uninstall <name>@claude-plugins-official --scope project`.
- Copied AWS skills: integrity check `cd .claude/skills && shasum -a 256 -c aws-vendored.sha256`. Refresh: re-clone `aws/agent-toolkit-for-aws`, diff the two skill dirs against the copy, re-vet (scripts, hooks, credential/CLI references, cross-skill references), copy, regenerate `aws-vendored.sha256`, update the SHA above. Remove: delete the two dirs and `aws-vendored.sha256`.

## Project-owned skills (converted from docs, 2026-12-03)
Single source of truth is `.claude/skills/<name>/SKILL.md` (body identical to the old doc). The old `.claude/docs/*.md` file is a one-line pointer, kept so existing references in comments, ADRs and applied migrations stay valid. Edit the skill, never the pointer.

| Skill | Old doc (pointer) |
|---|---|
| sql-conventions | sql.md |
| migration-rules | migrations.md |
| iac-review | iac-review.md |
| subletnu-security-review (named to avoid the built-in `security-review`) | security-review.md |
| data-validation | data-validation.md |
| react-state-placement | react-state.md |
| testing-strategy | testing.md |

Kept as docs: `cost-guardrails.md`, `cost-baseline.md`, `quality-verification.md` (read before every PR), this registry.

## Doc/skill counterpart hook
`.claude/hooks/doc_skill_counterpart.py`, registered as PostToolUse on `Edit|Write` in `.claude/settings.json`. It warns Claude (via `additionalContext`, exit 0, never blocks) when: a pointer doc holds more than its one line; a project-owned skill's pointer is missing or its frontmatter name/description is wrong; or a vendored `aws-*` skill is edited. It does not fire when a file is changed by a Bash command or outside Claude Code (hooks reference). Tested with 10 synthetic cases plus one live edit.
