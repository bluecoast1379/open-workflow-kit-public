#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const io = require('./workflow-io.cjs');

const VALUE_OPTIONS = new Set([
  'root', 'ticket', 'suite', 'check', 'cmd', 'run', 'input', 'branch', 'base', 'target',
  'step', 'action', 'mode', 'artifact', 'report', 'since-days', 'min-occurrences',
  'confirm-count', 'cooldown-minutes', 'max-auto-fix', 'env',
  'proposal', 'fingerprint', 'incident', 'level', 'rationale', 'title', 'guard-cmd',
  'note', 'status', 'commit', 'reason', 'journey'
]);
const FLAG_OPTIONS = new Set(['force', 'dry-run', 'merged-only', 'clean-only', 'include-closed', 'allow-self-review', 'require-heterogeneous', 'help']);

function parseArgs(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') return { help: true };
  const command = argv[0];
  let subcommand = null;
  let start = 1;
  if (argv[1] && !argv[1].startsWith('-')) {
    subcommand = argv[1];
    start = 2;
  }
  const options = { command, subcommand, root: process.cwd() };
  for (let i = start; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') return { help: true };
    if (!token.startsWith('--')) throw new Error(`未知位置参数: ${token}`);
    const key = token.slice(2);
    if (FLAG_OPTIONS.has(key)) {
      options[key] = true;
    } else if (VALUE_OPTIONS.has(key)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`参数缺少值: ${token}`);
      options[key] = argv[++i];
    } else {
      throw new Error(`未知参数: ${token}`);
    }
  }
  return options;
}

function readInput(args) {
  if (!args.input) throw new Error('此命令需要 --input <JSON 文件>');
  return JSON.parse(fs.readFileSync(path.resolve(args.input), 'utf8'));
}

function splitCsv(value) {
  if (!value) return undefined;
  const list = String(value).split(',').map(v => v.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function parseStrictNumber(flagName, raw) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!text) throw new Error(`参数 --${flagName} 不能为空`);
  const num = Number(text);
  if (!Number.isFinite(num)) throw new Error(`参数 --${flagName} 必须为有效数字: ${raw}`);
  return num;
}

// Subcommand-lazy dispatch: diagnostic and stateless commands never crash on unrelated workspace files.
async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(help());
    return 0;
  }

  const root = path.resolve(args.root);
  let result;

  switch (args.command) {
    case 'doctor': {
      result = require('./workflow-doctor.cjs').inspect(root);
      break;
    }
    case 'storage': {
      const s = require('./workflow-storage.cjs').resolve(root);
      result = {
        schema_version: '3.0',
        operation: 'storage',
        project_root: s.root,
        mode: s.mode,
        store_root: s.store_root,
        runtime_root: s.runtimeRoot,
        v3_root: s.v3Root,
        worktrees_root: s.worktreesRoot,
        legacy_v2_archive: s.legacy_v2_archive,
        config_file: s.config_file,
        exit_code: 0
      };
      break;
    }
    case 'documents': {
      const s = require('./workflow-storage.cjs').resolve(root);
      const loc = require('./workflow-documents.cjs').locate(s.root, s.config);
      result = { schema_version: '3.0', operation: 'documents', ...loc, exit_code: 0 };
      break;
    }
    case 'init-project': {
      result = require('./owk-project.cjs').initProject(root, { dryRun: args['dry-run'] === true });
      break;
    }
    case 'capabilities': {
      result = {
        schema_version: '3.0',
        operation: 'capabilities',
        capabilities: require('./workflow-capabilities.cjs').selectCapabilities(readInput(args)),
        exit_code: 0
      };
      break;
    }
    case 'worktree': {
      const wt = require('./owk-worktree.cjs');
      const sub = args.subcommand || 'list';
      if (sub === 'create') result = await wt.create(root, { branch: args.branch, base: args.base, ticket: args.ticket });
      else if (sub === 'list') result = wt.list(root);
      else if (sub === 'verify-candidate') result = await wt.verifyCandidate(root, { branch: args.branch, target: args.target, suite: args.suite, cmd: args.cmd, ticket: args.ticket, force: args.force === true });
      else if (sub === 'checkpoint') result = await require('./owk-checkpoint.cjs').save(root, args.ticket, readInput(args));
      else if (sub === 'resume') result = require('./owk-checkpoint.cjs').resume(root, args.ticket);
      else if (sub === 'pr-status') result = require('./owk-pr.cjs').assess(readInput(args));
      else if (sub === 'prune') result = await wt.prune(root, { mergedOnly: args['merged-only'] === true, cleanOnly: args['clean-only'] === true, dryRun: args['dry-run'] === true });
      else throw new Error(`未知 worktree 子命令: ${sub}`);
      break;
    }
    case 'verify': {
      const v = require('./owk-verify.cjs');
      const sub = args.subcommand || 'run';
      if (args.check !== undefined && (sub === 'run' || sub === 'begin') &&
          args.check.split(',').some(id => !id.trim())) throw new Error('--check 需要非空检查名称');
      if (args.journey && sub !== 'run') throw new Error('--journey 仅适用于 verify run');
      if (sub === 'journeys') {
        const status = v.status(root, { suite: 'development' });
        result = { operation: 'verify.journeys', journeys: status.journeys, suite_passed: status.passed, exit_code: 0 };
      } else if (sub === 'run') {
        result = await v.run(root, {
          suite: args.suite || 'development',
          checkIds: splitCsv(args.check),
          journey: args.journey,
          ticket: args.ticket,
          cmd: args.cmd,
          force: args.force === true
        });
      } else if (sub === 'begin') {
        result = await v.begin(root, args.check, { ticket: args.ticket });
      } else if (sub === 'cancel') {
        result = await v.cancel(root, args.run, args.reason);
      } else if (sub === 'record') {
        result = await v.record(root, args.run, readInput(args), {});
      } else if (sub === 'status') {
        result = v.status(root, { suite: args.suite || 'development', ticket: args.ticket, cmd: args.cmd });
      } else {
        throw new Error(`未知 verify 子命令: ${sub}`);
      }
      break;
    }
    case 'review': {
      const rev = require('./owk-review.cjs');
      const sub = args.subcommand || 'gate';
      if (sub === 'record') result = await rev.record(root, readInput(args), { ticket: args.ticket, requireHeterogeneous: args['require-heterogeneous'] === true, allowSelfReview: args['allow-self-review'] === true });
      else if (sub === 'gate') result = rev.gate(root, { cmd: args.cmd, requireHeterogeneous: args['require-heterogeneous'] === true, suite: args.suite || 'development', ticket: args.ticket });
      else throw new Error(`未知 review 子命令: ${sub}`);
      break;
    }
    case 'secret-scan': {
      const scan = require('./release-secret-scan.cjs');
      const scanned = args.artifact
        ? scan.artifact(path.resolve(args.artifact), scan.policy(root))
        : scan.source(root, args.mode || 'worktree');
      if (args.report) io.atomic(path.resolve(args.report), scanned);
      result = { schema_version: '3.0', operation: 'secret-scan', ...scanned, exit_code: scanned.passed ? 0 : 1 };
      break;
    }
    case 'release': {
      const rel = require('./owk-release.cjs');
      const sub = args.subcommand || 'check';
      const opts = { action: args.action || (sub === 'rollback' ? 'rollback' : 'deploy'), stepIds: splitCsv(args.step), ticket: args.ticket, force: args.force === true };
      if (sub === 'check') result = await rel.check(root, opts);
      else if (sub === 'deploy') result = await rel.deploy(root, opts);
      else if (sub === 'rollback') result = await rel.rollback(root, opts);
      else throw new Error(`未知 release 子命令: ${sub}`);
      break;
    }
    case 'harden': {
      const harden = require('./owk-harden.cjs');
      const sub = args.subcommand || 'scan';
      if (sub === 'record') {
        const p = require('./workflow-storage.cjs').resolve(root);
        const inc = require('./owk-incidents.cjs');
        const entry = inc.recordIncident(p, readInput(args));
        result = {
          schema_version: '3.0',
          operation: 'harden.record',
          incident: entry,
          hardening_alert: harden.buildHardeningAlert(p, entry),
          exit_code: 0
        };
      } else if (sub === 'scan') {
        result = {
          operation: 'harden.scan',
          ...harden.scan(root, {
            sinceDays: args['since-days'] !== undefined ? Number(args['since-days']) : undefined,
            minOccurrences: args['min-occurrences'] !== undefined ? Number(args['min-occurrences']) : 1,
            includeClosed: args['include-closed'] === true
          })
        };
      } else if (sub === 'propose') {
        result = harden.propose(root, {
          fingerprint: args.fingerprint,
          incident: args.incident,
          proposal: args.proposal,
          level: args.level,
          rationale: args.rationale,
          title: args.title,
          branch: args.branch,
          guardCmd: args['guard-cmd'] || args.cmd,
          check: args.check,
          ticket: args.ticket
        });
      } else if (sub === 'list') {
        result = harden.listProposals(root, { status: args.status });
      } else if (sub === 'prove-red') {
        if (!args.proposal) throw new Error('harden prove-red 需要 --proposal <id>');
        result = await harden.proveRed(root, args.proposal, {
          cmd: args.cmd,
          check: args.check,
          suite: args.suite,
          note: args.note
        });
      } else if (sub === 'verify') {
        if (!args.proposal) throw new Error('harden verify 需要 --proposal <id>');
        result = await harden.verifyHardening(root, args.proposal, {
          cmd: args.cmd,
          check: args.check,
          suite: args.suite,
          force: args.force === true
        });
      } else if (sub === 'close') {
        if (!args.proposal) throw new Error('harden close 需要 --proposal <id>');
        result = harden.closeProposal(root, args.proposal, {
          status: args.status,
          commit: args.commit,
          reason: args.reason,
          force: args.force === true
        });
      } else {
        throw new Error(`未知 harden 子命令: ${sub}`);
      }
      break;
    }
    case 'smoke': {
      const smoke = require('./owk-smoke.cjs');
      const sub = args.subcommand || 'run';
      const policyOpts = {
        env: args.env,
        confirmCount: parseStrictNumber('confirm-count', args['confirm-count']),
        cooldownMinutes: parseStrictNumber('cooldown-minutes', args['cooldown-minutes']),
        maxAutoFix: parseStrictNumber('max-auto-fix', args['max-auto-fix'])
      };
      if (sub === 'run') {
        result = await smoke.run(root, { ...policyOpts, checkIds: splitCsv(args.check), cmd: args.cmd });
      } else if (sub === 'ingest') {
        result = await smoke.ingest(root, readInput(args), policyOpts);
      } else if (sub === 'attempt') {
        result = await smoke.attempt(root, args.fingerprint, { ...policyOpts, ticket: args.ticket });
      } else if (sub === 'status') {
        result = smoke.status(root, { env: args.env });
      } else if (sub === 'reset') {
        result = await smoke.reset(root, args.fingerprint, { reason: args.reason });
      } else {
        throw new Error(`未知 smoke 子命令: ${sub}`);
      }
      break;
    }
    default:
      throw new Error(`未知命令: ${args.command}`);
  }

  const exitCode = Number.isInteger(result.exit_code) ? result.exit_code : 0;
  process.stdout.write(`${JSON.stringify({ schema_version: '3.0', ...result, exit_code: exitCode }, null, 2)}\n`);
  return exitCode;
}

function help() {
  return `Open Workflow Kit v3.0 — 确定性工程闭环协议 CLI（零模型调用，零第三方依赖）

用法: node workflow/bin/owk.cjs <command> [subcommand] [options]

基础与脚手架:
  doctor [--root dir]                        只读巡检 8 平台安装、存储与 .owk/project.json
  storage [--root dir]                       只读查询外部状态目录的 v3 存储（默认 ~/.local/state/open-workflow-kit/<repo>-<hash>/v3/，可用 OWK_STATE_HOME 或 workflow/runtime-store.json 覆盖）
  documents [--root dir]                     只读解析外部 workflow-docs/<repo>-v<ver> 目录
  init-project [--root dir] [--dry-run]      按仓库技术栈起草 .owk/project.json 脚手架
  capabilities --input file.json             按实际影响选择领域参考文档

托管隔离 (Worktree):
  worktree create --root dir --branch name [--base prod] [--ticket id]
  worktree list --root dir
  worktree checkpoint --root dir --ticket id --input progress.json
  worktree resume --root dir --ticket id
  worktree pr-status --input observation.json
  worktree verify-candidate --root dir --branch name [--target prod] [--suite development] [--cmd "..."]
  worktree prune --root dir [--merged-only] [--clean-only] [--dry-run]

真实产物验证 (Zero-Config & 项目契约):
  verify [run] --root dir [--suite development|post_deploy|post_rollback|smoke] [--check a,b] [--cmd "..."] [--ticket id] [--force]
  verify journeys --root dir
  verify --root dir --journey id [--force]
  verify begin --root dir --check id [--ticket id]
  verify record --root dir --run run_id --input result.json
  verify cancel --root dir --run run_id --reason reason
  verify status --root dir [--suite name] [--ticket id] [--cmd "..."]

审查门禁 (纯协议，零模型调用):
  review record --root dir --input verdict.json [--ticket id] [--allow-self-review | --require-heterogeneous]
  review gate --root dir [--suite development] [--ticket id] [--cmd "..."] [--require-heterogeneous]

三层密钥门禁与多组件发布:
  secret-scan --root dir [--mode staged|worktree|history] [--artifact path] [--report file]
  release check --root dir [--action deploy|rollback] [--step a,b] [--ticket id]
  release deploy|rollback --root dir [--step a,b] [--ticket id]

缺陷信号与教训硬化 (M2 完整闭环):
  harden record --root dir --input incident.json
  harden scan --root dir [--since-days N] [--min-occurrences N] [--include-closed]
  harden propose --root dir [--fingerprint fp|--incident id|--proposal id] [--level tier] [--branch name] [--guard-cmd "..."] [--rationale "..."]
  harden list --root dir [--status open|in_progress|red_proven|verified_ready_for_approval|merged|dismissed]
  harden prove-red --root dir --proposal id (--cmd "..."|--check id) [--note "..."]
  harden verify --root dir --proposal id [--cmd "..."] [--check id] [--suite development] [--force]
  harden close --root dir --proposal id --status merged|dismissed [--commit sha] [--reason "..."]

线上定时烟测与监控告警闭环 (M3 防抖 + 熔断):
  smoke [run] --root dir [--env production] [--check a,b] [--cmd "..."] [--confirm-count 2] [--cooldown-minutes 60] [--max-auto-fix 2]
  smoke ingest --root dir --input alert.json [--env production] [--confirm-count 2] [--cooldown-minutes 60] [--max-auto-fix 2]
  smoke attempt --root dir --fingerprint fp [--ticket id] [--max-auto-fix 2]
  smoke status --root dir [--env production]
  smoke reset --root dir --fingerprint fp --reason "..."

退出码: 0 通过/查询成功 | 1 断言或门禁未通过 | 2 参数或设施错误 | 3 外部阻塞/安全门禁拦截/熔断升级人工
`;
}

if (require.main === module) {
  main()
    .then(code => { process.exitCode = code; })
    .catch(error => {
      const code = error?.code || 'OWK_ERROR';
      const extra = error?.partialCleanup
        ? {
            git_prune_skipped: error.partialCleanup.git_prune_skipped === true,
            ...(error.partialCleanup.git_prune_reason ? { git_prune_reason: error.partialCleanup.git_prune_reason } : {})
          }
        : {};
      process.stderr.write(`${JSON.stringify({ schema_version: '3.0', execution_status: 'error', error_code: code, summary: io.redact(error?.message || String(error)), ...extra, exit_code: 2 })}\n`);
      process.exitCode = 2;
    });
}

module.exports = { main, parseArgs, help };
