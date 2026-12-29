const fs = require('fs');
const path = require('path');
const io = require('./workflow-io.cjs');

const CONTRACT_REL = '.owk/project.json';
const CHECK_KINDS = ['command', 'file', 'api', 'browser', 'metric', 'manual'];
const SUITES = ['development', 'post_deploy', 'post_rollback', 'smoke'];

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) {
    throw new Error(`${label} 必须是安全标识符 (1-100 位字母、数字、点、下划线或连字符)`);
  }
}

function validateCommandSpec(spec, label) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${label} 必须是对象`);
  if (typeof spec.command !== 'string' || !spec.command.trim()) throw new Error(`${label}.command 不能为空`);
  if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some(a => typeof a !== 'string'))) {
    throw new Error(`${label}.args 必须是字符串数组`);
  }
  if (spec.cwd !== undefined && (typeof spec.cwd !== 'string' || path.isAbsolute(spec.cwd) || spec.cwd.split(/[\\/]/).includes('..'))) {
    throw new Error(`${label}.cwd 必须是安全相对路径`);
  }
  if (spec.timeout_ms !== undefined && (!Number.isFinite(spec.timeout_ms) || spec.timeout_ms <= 0)) {
    throw new Error(`${label}.timeout_ms 必须是正数`);
  }
  if (spec.env !== undefined && (!spec.env || typeof spec.env !== 'object' || Array.isArray(spec.env))) {
    throw new Error(`${label}.env 必须是对象`);
  }
}

function validateCheck(check, seenIds, defaultSuite = 'development') {
  if (!check || typeof check !== 'object' || Array.isArray(check)) throw new Error('check 必须是对象');
  safeId(check.id, 'check.id');
  if (seenIds.has(check.id)) throw new Error(`check.id 重复: ${check.id}`);
  seenIds.add(check.id);

  if (!CHECK_KINDS.includes(check.kind)) throw new Error(`不支持的检查类型: ${check.kind}`);
  const suite = check.suite || defaultSuite;
  if (!SUITES.includes(suite)) throw new Error(`无效检查 suite: ${suite}`);
  if (check.required !== undefined && typeof check.required !== 'boolean') throw new Error(`${check.id}.required 必须为布尔值`);
  if (check.idempotent !== undefined && typeof check.idempotent !== 'boolean') throw new Error(`${check.id}.idempotent 必须为布尔值`);
  if (check.deterministic !== undefined && typeof check.deterministic !== 'boolean') throw new Error(`${check.id}.deterministic 必须为布尔值`);
  if (check.ttl_ms !== undefined && (!Number.isFinite(check.ttl_ms) || check.ttl_ms <= 0)) throw new Error(`${check.id}.ttl_ms 必须为正数`);
  if (check.retry !== undefined) {
    if (!check.retry || !Number.isInteger(check.retry.attempts) || check.retry.attempts < 1 || check.retry.attempts > 10) {
      throw new Error(`${check.id}.retry.attempts 必须为 1-10 的整数`);
    }
  }
  if (check.dependencies !== undefined) {
    const deps = check.dependencies;
    if (!deps || typeof deps !== 'object' || !Array.isArray(deps.paths) || typeof deps.complete !== 'boolean') {
      throw new Error(`${check.id}.dependencies 需要 paths 数组与 complete 布尔值`);
    }
    for (const pattern of deps.paths) {
      if (typeof pattern !== 'string' || !pattern || path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) {
        throw new Error(`${check.id} 非法依赖路径: ${pattern}`);
      }
    }
    if (deps.env_keys !== undefined && (!Array.isArray(deps.env_keys) || deps.env_keys.some(k => typeof k !== 'string'))) {
      throw new Error(`${check.id}.dependencies.env_keys 必须是字符串数组`);
    }
  }

  const binding = check.binding || (check.command ? {
    type: 'command',
    command: check.command,
    args: check.args || [],
    cwd: check.cwd,
    env: check.env,
    expect: check.expect,
    timeout_ms: check.timeout_ms,
    max_output_bytes: check.max_output_bytes
  } : null);

  if (check.kind === 'command') {
    if (!binding || binding.type !== 'command') throw new Error(`${check.id} 缺少 command binding`);
    validateCommandSpec(binding, `${check.id}.binding`);
  } else if (check.kind === 'file') {
    if (!binding || typeof binding.path !== 'string' || !binding.expect || !Object.keys(binding.expect).length) {
      throw new Error(`${check.id} file 检查需要 binding.path 和 expect`);
    }
  } else if (check.kind === 'api') {
    if (!binding || typeof binding.plan !== 'string' || !Array.isArray(binding.allow_hosts) || !binding.allow_hosts.length) {
      throw new Error(`${check.id} api 检查需要 binding.plan 与 allow_hosts`);
    }
  } else if (check.kind === 'metric') {
    if (!check.metric || typeof check.metric.path !== 'string' || !['eq', 'gt', 'gte', 'lt', 'lte'].includes(check.metric.operator) || !Number.isFinite(check.metric.expected) || !Number.isFinite(check.ttl_ms)) {
      throw new Error(`${check.id} metric 检查需要 metric.path、operator、expected 和 ttl_ms`);
    }
    if (binding?.type === 'command') validateCommandSpec(binding, `${check.id}.binding`);
    else if (binding?.type !== 'host' || !binding.tool) throw new Error(`${check.id} metric 检查需要 command 或 host binding`);
  } else if (check.kind === 'browser' || check.kind === 'manual') {
    if (!binding) throw new Error(`${check.id} 缺少 binding`);
    if (binding.type === 'command') validateCommandSpec(binding, `${check.id}.binding`);
    else if (binding.type !== 'host' || !binding.tool) throw new Error(`${check.id} host 检查需要 binding.tool`);
  }

  return { ...check, suite, required: check.required !== false, binding };
}

function validateReleaseStep(step, seenStepIds) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error('release.steps 条目必须是对象');
  safeId(step.id, 'release.step.id');
  if (seenStepIds.has(step.id)) throw new Error(`release.step.id 重复: ${step.id}`);
  seenStepIds.add(step.id);

  const secretScan = step.secret_scan !== false;
  const cmdBinding = step.command && typeof step.command === 'object'
    ? step.command
    : { command: step.command, args: step.args || [], cwd: step.cwd, env: step.env, timeout_ms: step.timeout_ms };
  validateCommandSpec(cmdBinding, `release.steps.${step.id}.command`);

  if (secretScan) {
    if (typeof step.artifact !== 'string' || !step.artifact.trim()) {
      throw new Error(`release.steps.${step.id} 启用 secret_scan 时必须声明 artifact`);
    }
    if (!(cmdBinding.args || []).includes('{release_artifact}')) {
      throw new Error(`release.steps.${step.id} 启用 secret_scan 时 command.args 必须包含 {release_artifact}`);
    }
  }

  let rollbackBinding = null;
  if (step.rollback) {
    rollbackBinding = typeof step.rollback === 'object' && step.rollback.command
      ? step.rollback
      : step.rollback;
    validateCommandSpec(rollbackBinding, `release.steps.${step.id}.rollback`);
    if (secretScan && step.rollback_artifact && !(rollbackBinding.args || []).includes('{release_artifact}')) {
      throw new Error(`release.steps.${step.id}.rollback.args 必须包含 {release_artifact}`);
    }
  }

  return {
    id: step.id,
    target: step.target || 'production',
    artifact: step.artifact || null,
    rollback_artifact: step.rollback_artifact || null,
    secret_scan: secretScan,
    command: cmdBinding,
    rollback: rollbackBinding
  };
}

function validateContract(raw, root) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('.owk/project.json 必须是 JSON 对象');
  if (raw.schema_version !== '3.0') throw new Error('.owk/project.json schema_version 必须为 "3.0"');
  const project = raw.project || path.basename(root);
  safeId(project, 'project');

  const seenChecks = new Set();
  const verifyEnvKeys = raw.verify?.env_keys || [];
  if (!Array.isArray(verifyEnvKeys) || verifyEnvKeys.some(k => typeof k !== 'string')) {
    throw new Error('verify.env_keys 必须是字符串数组');
  }
  const verifyChecks = (raw.verify?.checks || []).map(c => validateCheck(c, seenChecks, 'development'));
  const smokeChecks = (raw.smoke?.checks || []).map(c => validateCheck({ ...c, suite: 'smoke' }, seenChecks, 'smoke'));

  const journeys = require('./owk-journeys.cjs').validate(
    raw.verify?.journeys === undefined ? [] : raw.verify.journeys, verifyChecks, root);
  const review = raw.review === undefined ? {} : raw.review;
  if (!review || typeof review !== 'object' || Array.isArray(review) ||
      (review.require_heterogeneous !== undefined && typeof review.require_heterogeneous !== 'boolean') ||
      (review.high_risk !== undefined && typeof review.high_risk !== 'boolean')) {
    throw new Error('review.high_risk 与 review.require_heterogeneous 必须是布尔值');
  }

  const seenSteps = new Set();
  const releaseSteps = (raw.release?.steps || []).map(s => validateReleaseStep(s, seenSteps));
  if (raw.release && raw.release.auto_prune_worktrees !== undefined && typeof raw.release.auto_prune_worktrees !== 'boolean') {
    throw new Error('release.auto_prune_worktrees 必须为布尔值');
  }

  const smokeConfig = {
    confirm_failures: raw.smoke?.confirm_failures ?? 2,
    cooldown_minutes: raw.smoke?.cooldown_minutes ?? 60,
    max_auto_fix_attempts: raw.smoke?.max_auto_fix_attempts ?? 2,
    checks: smokeChecks
  };
  if (!Number.isInteger(smokeConfig.confirm_failures) || smokeConfig.confirm_failures < 1 || smokeConfig.confirm_failures > 10) {
    throw new Error('smoke.confirm_failures 必须为 1-10 的整数');
  }
  if (!Number.isFinite(smokeConfig.cooldown_minutes) || smokeConfig.cooldown_minutes < 0) {
    throw new Error('smoke.cooldown_minutes 必须为非负数');
  }
  if (!Number.isInteger(smokeConfig.max_auto_fix_attempts) || smokeConfig.max_auto_fix_attempts < 1 || smokeConfig.max_auto_fix_attempts > 10) {
    throw new Error('smoke.max_auto_fix_attempts 必须为 1-10 的整数');
  }

  return {
    schema_version: '3.0',
    project,
    verify: {
      env_keys: [...new Set(['NODE_ENV', ...verifyEnvKeys])],
      checks: [...verifyChecks, ...smokeChecks],
      journeys
    },
    review,
    release: raw.release ? {
      target: raw.release.target || 'production',
      steps: releaseSteps,
      post_deploy_suite: raw.release.post_deploy_suite || 'post_deploy',
      post_rollback_suite: raw.release.post_rollback_suite || 'post_rollback',
      auto_prune_worktrees: raw.release.auto_prune_worktrees !== false
    } : null,
    smoke: smokeConfig,
    hardening: raw.hardening || {}
  };
}

function defaultContract(root) {
  return {
    schema_version: '3.0',
    project: path.basename(root).replace(/[^A-Za-z0-9._-]/g, '_') || 'project',
    verify: { env_keys: ['NODE_ENV'], checks: [], journeys: [] },
    review: {},
    release: null,
    smoke: { confirm_failures: 2, cooldown_minutes: 60, max_auto_fix_attempts: 2, checks: [] },
    hardening: {}
  };
}

function load(root) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const file = io.inside(realRoot, CONTRACT_REL);
  if (!fs.existsSync(file)) {
    return {
      present: false,
      file,
      zero_config: true,
      contract: defaultContract(realRoot)
    };
  }
  const raw = io.readJson(file);
  return {
    present: true,
    file,
    zero_config: false,
    contract: validateContract(raw, realRoot)
  };
}

function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))) return 'bun';
  return 'npm';
}

function detectScaffold(root) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const project = path.basename(realRoot).replace(/[^A-Za-z0-9._-]/g, '_') || 'project';
  const checks = [];
  const hardening = {};
  const detectedStack = [];

  const pkgPath = path.join(realRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    detectedStack.push('node');
    const pkg = io.readJson(pkgPath, {});
    const scripts = pkg.scripts || {};
    const pm = detectPackageManager(realRoot);
    const runPrefix = pm === 'npm' ? ['run'] : [];

    if (scripts.check) {
      checks.push({ id: 'project-check', kind: 'command', suite: 'development', idempotent: true, deterministic: true, binding: { type: 'command', command: pm, args: [...runPrefix, 'check'] } });
    } else {
      if (scripts.typecheck) {
        checks.push({ id: 'typecheck', kind: 'command', suite: 'development', idempotent: true, deterministic: true, binding: { type: 'command', command: pm, args: [...runPrefix, 'typecheck'] } });
      }
      if (scripts.test) {
        checks.push({ id: 'unit-test', kind: 'command', suite: 'development', idempotent: true, binding: { type: 'command', command: pm, args: [...runPrefix, 'test'] } });
      }
      if (scripts.lint) {
        checks.push({ id: 'lint', kind: 'command', suite: 'development', idempotent: true, deterministic: true, binding: { type: 'command', command: pm, args: [...runPrefix, 'lint'] } });
      }
    }
    if (scripts.typecheck) hardening.typecheck = `${pm} ${[...runPrefix, 'typecheck'].join(' ')}`.trim();
    if (scripts.lint) hardening.lint = `${pm} ${[...runPrefix, 'lint'].join(' ')}`.trim();
    if (fs.existsSync(path.join(realRoot, 'wrangler.jsonc')) || fs.existsSync(path.join(realRoot, 'wrangler.toml')) || fs.existsSync(path.join(realRoot, 'wrangler.json'))) {
      detectedStack.push('cloudflare-workers');
    }
  }

  if (fs.existsSync(path.join(realRoot, 'pyproject.toml')) || fs.existsSync(path.join(realRoot, 'requirements.txt'))) {
    detectedStack.push('python');
    checks.push({ id: 'pytest', kind: 'command', suite: 'development', idempotent: true, binding: { type: 'command', command: 'pytest', args: [] } });
  }
  if (fs.existsSync(path.join(realRoot, 'go.mod'))) {
    detectedStack.push('go');
    checks.push({ id: 'go-test', kind: 'command', suite: 'development', idempotent: true, binding: { type: 'command', command: 'go', args: ['test', './...'] } });
  }
  if (fs.existsSync(path.join(realRoot, 'Cargo.toml'))) {
    detectedStack.push('rust');
    checks.push({ id: 'cargo-test', kind: 'command', suite: 'development', idempotent: true, binding: { type: 'command', command: 'cargo', args: ['test'] } });
  }
  if (fs.existsSync(path.join(realRoot, 'Package.swift'))) {
    detectedStack.push('swift');
    checks.push({ id: 'swift-test', kind: 'command', suite: 'development', idempotent: true, binding: { type: 'command', command: 'swift', args: ['test'] } });
  }

  return {
    detected_stack: detectedStack,
    contract: {
      schema_version: '3.0',
      project,
      verify: {
        env_keys: ['NODE_ENV'],
        checks
      },
      smoke: {
        confirm_failures: 2,
        cooldown_minutes: 60,
        max_auto_fix_attempts: 2,
        checks: []
      },
      hardening
    }
  };
}

function initProject(root, options = {}) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const contractFile = io.inside(realRoot, CONTRACT_REL);
  const guideFile = io.inside(realRoot, '.owk/verify/README.md');
  const scaffold = detectScaffold(realRoot);
  const alreadyExists = fs.existsSync(contractFile);

  if (alreadyExists) {
    const loaded = load(realRoot);
    return {
      schema_version: '3.0',
      operation: 'init-project',
      created: false,
      dry_run: options.dryRun === true,
      path: CONTRACT_REL,
      detected_stack: scaffold.detected_stack,
      contract: loaded.contract,
      message: '.owk/project.json 已存在，未覆盖；可按需手动扩展实测套件与多组件发布步骤。',
      exit_code: 0
    };
  }

  const guide = `# 项目级真实产物验证（.owk/verify）

在这里沉淀像真实用户一样驱动当前应用的验证脚本与说明（例如浏览器端到端检查、接口烟测、构建产物断言）。

- \`../project.json\` 声明 \`verify.checks\`、\`release.steps\`、\`smoke.checks\` 与 \`hardening\` 落点。
- 用可选的 \`verify.journeys\` 关联用户目标、启动、就绪探针、操作、可见结果、证据、清理与检查。用 \`owk verify journeys\` 检查映射。
- 所有配置随代码仓版本管理，严禁写入密钥或本机绝对路径；凭据仅通过环境变量名注入。
- 宿主浏览器检查（如 Chrome DevTools MCP）通过 \`owk verify begin\` / \`owk verify record\` 留存真实截图与断言证据。
`;

  if (!options.dryRun) {
    io.atomic(contractFile, scaffold.contract);
    if (!fs.existsSync(guideFile)) io.atomic(guideFile, guide);
  }

  return {
    schema_version: '3.0',
    operation: 'init-project',
    created: !options.dryRun,
    dry_run: options.dryRun === true,
    path: CONTRACT_REL,
    guide_path: '.owk/verify/README.md',
    detected_stack: scaffold.detected_stack,
    contract: scaffold.contract,
    exit_code: 0
  };
}

module.exports = {
  CONTRACT_REL,
  CHECK_KINDS,
  SUITES,
  load,
  validateContract,
  validateCheck,
  validateReleaseStep,
  detectScaffold,
  initProject
};
