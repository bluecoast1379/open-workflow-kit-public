# Open Workflow Kit (OWK)

**English** · [简体中文](README.zh-CN.md)

[![Check](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml/badge.svg?branch=prod)](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

> Skills like [pstack](https://github.com/cursor/plugins/tree/main/pstack) teach coding agents **how to think, design, and verify**.  
> **Open Workflow Kit** is the zero-dependency, **model-free** protocol underneath — making **worktree isolation, verification receipts, heterogeneous review separation, secret gates, and lesson hardening** deterministic across 8 coding tools.

Node.js ≥ 18. Zero runtime third-party dependencies. **No LLM API calls.** Official project-level adapters for Codex, Claude Code, Cursor, GitHub Copilot, CodeBuddy, Kiro, Trae, and OpenCode.

---

## Where OWK Fits vs. Prompt / Skill Packs

OWK does **not** compete with prompt or skill libraries — they sit at different layers and pair cleanly:

| Dimension | Prompt / Skill Packs (e.g., pstack) | Open Workflow Kit (`owk.cjs`) |
| --- | --- | --- |
| **Layer** | Model cognition (playbooks, principles, prompt habits) | Deterministic execution protocol (exit codes, JSON schemas, hashes) |
| **Runtime & LLM calls** | Host-bound, invokes models | Zero dependencies, **zero model calls**, orchestrator-agnostic |
| **Verification** | Teaches agents to run the real app | Immutable receipts + `.gitignore`-filtered snapshots + cross-agent reuse |
| **Code Review** | Multi-model critique prompts | Explicit review mode, bound `HEAD`, and `blast_radius` proof |
| **Repeat Mistakes** | Guidance to turn lessons into lints | Enforced 4-tier ladder requiring `prove-red` before green, blocking `prod`/`main` |
| **Parallelism** | Advises using separate worktrees | Managed external worktrees, candidate-tree verification, safe fail-closed pruning |

---

## What It Looks Like in Practice

### 1. Cross-agent verification receipts (`owk.cjs verify`)

A passing check produces a tamper-evident receipt tied to exact commit, tree SHA, and explicit `env_keys` — so Codex, Claude, Gemini, or CI can reuse valid evidence without noisy cache invalidation.

```json
{
  "operation": "verify",
  "commit": "85ceb5ce08cdd98a66a0f031e811e128f1ef8571",
  "tree_sha": "e7aa5d086caf85b763da3556e4ab052f55a203fe",
  "dirty": false,
  "passed": true,
  "checks": [
    {
      "check_id": "adhoc-cmd",
      "status": "pass",
      "run_id": "vr-c2ae8d88-fe6",
      "reused": false,
      "log_ref": "runtime:logs/f8ae549a-a058-483e-8780-92a99a0d7779.full.log"
    }
  ],
  "exit_code": 0
}
```

### 2. Review identity and evidence (`owk.cjs review record` / `gate`)

The current session reviews by default. Record that honestly with `--allow-self-review`. Without that flag the CLI rejects matching identities (`SELF_REVIEW_FORBIDDEN`). For independent review use `--require-heterogeneous` at record and gate. A passing gate requires fresh verification and an approved review of the current snapshot with intact evidence.

Use [journeys](workflow/core/runtime/verification.md) to bind user actions and observable outcomes to required checks. [High-risk reviews](workflow/core/runtime/review.md) include a safety assumption, counterexample and evidence hash. [Checkpoints and PR observations](workflow/core/runtime/worktrees.md) support recovery without replaying writes.

```json
{
  "schema_version": "3.0",
  "execution_status": "error",
  "error_code": "SELF_REVIEW_FORBIDDEN",
  "summary": "SELF_REVIEW_FORBIDDEN: 异构对抗审查要求 author 与 reviewer 使用不同的 Agent 或不同的模型",
  "exit_code": 2
}
```

```json
{
  "operation": "review.gate",
  "commit": "85ceb5ce08cdd98a66a0f031e811e128f1ef8571",
  "verify_passed": true,
  "review_passed": true,
  "passed": true,
  "blockers": [],
  "exit_code": 0
}
```

### 3. Lesson hardening with mandatory red-before-green (`owk.cjs harden`)

Instead of appending another warning to `AGENTS.md` the second time an agent makes a mistake, OWK forces a 4-tier ladder (`architecture_or_type` > `lint_with_fix_hint` > `regression_test` > `rule_or_doc`), blocks hardening directly on `prod`/`main`, and requires `harden prove-red` to prove the new guard actually catches the failure before `harden verify` can pass.

```bash
node workflow/bin/owk.cjs harden scan --root /path/to/repo --since-days 14
node workflow/bin/owk.cjs harden propose --root /path/to/repo --fingerprint <fp> --level regression_test
node workflow/bin/owk.cjs harden prove-red --root /path/to/repo --proposal <id> --cmd "<guard command>"
node workflow/bin/owk.cjs harden verify --root /path/to/repo --proposal <id> --cmd "<guard command>"
```

---

## Stop Dispatching "Please Implement X"

OWK is orchestrator-agnostic. External schedulers or humans can hand off work using the strict JSON contract in [`workflow/core/schemas/task-brief.schema.json`](workflow/core/schemas/task-brief.schema.json) (see [`task-brief.example.json`](workflow/core/templates/task-brief.example.json)) — requiring:

- `goal` — one crisp outcome
- `boundaries` — `in_scope`, `out_of_scope`, optional `max_changed_files`
- `failing_checks` — concrete checks that can actually fail (when `kind: "command"`, `command` is required)
- `expected_evidence` — exact proof formats (`verify_receipt`, `review_receipt`, `command_output`, `diff_summary`, `screenshot`, ...)
- optional `locked_decisions`, `reference_inputs`, `irreversible_actions`

---

## Core Principles

- **Config vs. evidence separation**: commit `.owk/project.json` (zero secrets, with zero-config `--cmd` fallback) to your repo; keep immutable receipts, review records, worktree registries, and incident logs in an external state directory (default `~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`, overridable via `OWK_STATE_HOME` or `workflow/runtime-store.json`).
- **Fail-closed safety guards**: `worktree prune` keeps `git_prune_skipped` strictly boolean (`true` whenever prune did not run — including `dry_run` and `disabled_by_contract`), verifies actual `HEAD` and clean untracked state right before removal, canonicalizes macOS APFS casing, and qualifies branch refs with `refs/heads/`.
- **Structure over prose**: every workflow invariant in this repository is checked by executable scripts (`npm run check`), not manual checklists.

---

## Six Intent-Based Entry Commands

| Command | Purpose | Key Deterministic Capability |
| --- | --- | --- |
| `/wf-00plan` | Plan | Scope boundaries, locked decisions (`Q1–Qn`), failing acceptance checks, optional `task-brief` |
| `/wf-01design` | Design | Architecture/API/UI design and `.owk/project.json` scaffolding |
| `/wf-02build` | Build | Managed worktree isolation (`owk worktree`) and branch commit/sync |
| `/wf-03test` | Verify & Review | Real-artifact verification (`owk verify`) + review gate (`owk review`) |
| `/wf-04deploy` | Deploy | 3-layer secret scan (`owk secret-scan`), ordered multi-step release, smoke convergence |
| `/wf-05maintain` | Maintain | Incident aggregation & hardening (`owk harden`), worktree pruning, 8-tool `doctor` |

Use `$wf-00plan` … `$wf-05maintain` in Codex, and `/wf-00plan` … `/wf-05maintain` in Claude Code, Cursor, Copilot, CodeBuddy, Kiro, Trae, and OpenCode.

---

## Quick Start & Upgrade

Requires Node.js ≥ 18 and Git:

```bash
git clone https://github.com/bluecoast1379/open-workflow-kit-public.git
cd open-workflow-kit-public
mkdir -p ../my-workspace
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --yes
```

Preview and apply a v3.x upgrade (3-way merge preserves local edits):

```bash
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --dry-run
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --yes
```

> **Upgrading from v2**: `v3.0` (`schema_version: "3.0"`) removed the legacy prototype exporter and heavy `owk-task` ledger. Clean old install metadata before installing v3; historical v2 state in the external state directory remains untouched as a read-only archive. See [INIT.md](INIT.md) and [tool install recipes](docs/tool-install-recipes.md) for details.

---

## Unified CLI (`workflow/bin/owk.cjs`)

```bash
# 1. Diagnostics & project contract scaffold
node workflow/bin/owk.cjs doctor --root .
node workflow/bin/owk.cjs init-project --root /path/to/repo

# 2. Managed worktrees & candidate-tree verification
node workflow/bin/owk.cjs worktree create --root /path/to/repo --branch dev-2026-12-22 --base prod
node workflow/bin/owk.cjs worktree verify-candidate --root /path/to/repo --branch dev-2026-12-22 --target prod
node workflow/bin/owk.cjs worktree prune --root /path/to/repo --merged-only --clean-only --dry-run

# 3. Verification receipts (Zero-Config --cmd or project contract + host begin/record)
node workflow/bin/owk.cjs verify --root /path/to/repo --suite development
node workflow/bin/owk.cjs verify --root /path/to/repo --cmd "npm test"

# 4. Current-session review (protocol only, no model calls)
node workflow/bin/owk.cjs review record --root /path/to/repo --input verdict.json --allow-self-review
node workflow/bin/owk.cjs review gate --root /path/to/repo

# 5. 3-layer secret scan & multi-step release
node workflow/bin/owk.cjs secret-scan --root /path/to/repo --mode worktree
node workflow/bin/owk.cjs release check --root /path/to/repo
node workflow/bin/owk.cjs release deploy --root /path/to/repo

# 6. Incident pool & lesson hardening loop
node workflow/bin/owk.cjs harden scan --root /path/to/repo
node workflow/bin/owk.cjs harden propose --root /path/to/repo --fingerprint <fp>
node workflow/bin/owk.cjs harden prove-red --root /path/to/repo --proposal <id> --cmd "<guard>"
node workflow/bin/owk.cjs harden verify --root /path/to/repo --proposal <id> --cmd "<guard>"

# 7. Scheduled smoke checks with debounce, cooldown, and circuit breaker
node workflow/bin/owk.cjs smoke run --root /path/to/repo --env production
node workflow/bin/owk.cjs smoke status --root /path/to/repo --env production
```

Full internal CLI routing (currently in Chinese): [workflow/core/runtime-guide.md](workflow/core/runtime-guide.md).  
Automated adapter checks stay separate from manual client certification: see [support-matrix.yaml](workflow/adapters/support-matrix.yaml) and [release-checklist.md](docs/release-checklist.md).

---

## Development Checks & Local Packaging

```bash
npm run check
npm run check:secrets
npm run check:history
npm run demo:v3
npm run build:release
```

*(Note: detailed internal docs under `workflow/core/` and `docs/` are currently written in Chinese.)*

---

## Contributing & License

Issues and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) (report vulnerabilities privately).

Licensed under [Apache License 2.0](LICENSE). Copyright notices: [NOTICE](NOTICE).
