const fs = require('fs');
const path = require('path');
const io = require('./workflow-io.cjs');
const { inspectPathSensitivity } = require('./source-index-policy.cjs');

const ENTRY_PATTERNS = [
  { tool: 'codex', regex: /^\.agents\/skills\/(wf-[^/]+)\/SKILL\.md$/, invoke: slug => `$${slug}` },
  { tool: 'claude', regex: /^\.claude\/commands\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` },
  { tool: 'cursor', regex: /^\.cursor\/commands\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` },
  { tool: 'copilot', regex: /^\.github\/prompts\/(wf-[^/]+)\.prompt\.md$/, invoke: slug => `/${slug}` },
  { tool: 'codebuddy', regex: /^\.codebuddy\/commands\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` },
  { tool: 'kiro', regex: /^\.kiro\/steering\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` },
  { tool: 'kiro-cli', regex: /^\.kiro\/skills\/(wf-[^/]+)\/SKILL\.md$/, invoke: slug => `/${slug}` },
  { tool: 'trae', regex: /^\.trae\/commands\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` },
  { tool: 'opencode', regex: /^\.opencode\/commands\/(wf-[^/]+)\.md$/, invoke: slug => `/${slug}` }
];

function inspect(root) {
  root = fs.realpathSync(path.resolve(root));
  const findings = [];
  let location = root;
  let installed = true;

  while (!fs.existsSync(path.join(location, 'workflow/.open-workflow-kit-install.json'))) {
    const parent = path.dirname(location);
    if (parent === location) {
      installed = false;
      break;
    }
    location = parent;
  }

  let storageInfo = null;
  try {
    const s = require('./workflow-storage.cjs').resolve(root);
    storageInfo = {
      mode: s.mode,
      runtime_root: s.runtimeRoot,
      v3_root: s.v3Root,
      legacy_v2_archive: s.legacy_v2_archive
    };
    if (s.legacy_v2_archive) {
      findings.push({
        code: 'LEGACY_V2_ARCHIVE_PRESENT',
        path: s.runtimeRoot,
        message: '检测到历史 v2 运行态，已只读归档保留；v3 证据与状态位于独立 v3/ 子目录。'
      });
    }
  } catch (error) {
    findings.push({
      code: 'STORAGE_CONFIG_ERROR',
      message: error.message
    });
  }

  // Validate optional .owk/project.json without crashing doctor
  const projectContractPath = path.join(root, '.owk/project.json');
  let projectContract = { present: fs.existsSync(projectContractPath), valid: null };
  if (projectContract.present) {
    try {
      const loaded = require('./owk-project.cjs').load(root);
      projectContract = {
        present: true,
        valid: true,
        project: loaded.contract.project,
        journeys: loaded.contract.verify.journeys.length,
        checks: (loaded.contract.verify?.checks || []).length,
        release_steps: (loaded.contract.release?.steps || []).length
      };
    } catch (error) {
      projectContract = { present: true, valid: false, error: error.message };
      findings.push({
        code: 'INVALID_PROJECT_CONTRACT',
        path: '.owk/project.json',
        message: error.message
      });
    }
  }

  if (!installed) {
    findings.push({
      code: 'NOT_INSTALLED',
      message: '当前目录及父目录未找到工作流安装；请在已安装项目中打开聊天或运行 init-workspace.cjs。'
    });
    return {
      schema_version: '3.0',
      cwd: root,
      installation: null,
      storage: storageInfo,
      project_contract: projectContract,
      entries: [],
      findings,
      exit_code: 1
    };
  }

  let state;
  try {
    state = io.readJson(path.join(location, 'workflow/.open-workflow-kit-install.json'));
  } catch (error) {
    findings.push({
      code: 'CORRUPT_INSTALL_STATE',
      path: 'workflow/.open-workflow-kit-install.json',
      message: error.message
    });
    return {
      schema_version: '3.0',
      cwd: root,
      installation: location,
      storage: storageInfo,
      project_contract: projectContract,
      entries: [],
      findings,
      exit_code: 1
    };
  }

  if (state.schema_version !== '3.0') {
    findings.push({
      code: 'UNSUPPORTED_INSTALL_SCHEMA',
      path: 'workflow/.open-workflow-kit-install.json',
      message: `安装记录版本为 ${state.schema_version || 'unknown'}，v3.0 需要 schema_version 3.0；请清理旧元数据后重新安装。`
    });
  }

  for (const [rel, record] of Object.entries(state.files || {})) {
    try {
      const actualHash = io.hashFile(io.inside(location, rel)).sha256;
      if (actualHash !== record.installed_sha256) {
        findings.push({
          code: 'MODIFIED',
          path: rel,
          message: '安装后有修改；保留内容，升级前检查差异。'
        });
      }
    } catch (error) {
      findings.push({
        code: error.code === 'ENOENT' ? 'MISSING' : 'UNREADABLE',
        path: rel,
        message: error.message
      });
    }
  }

  try {
    const docs = require('./check-doc-hygiene.cjs').checkDocHygiene(location, { entriesOnly: true, checkTeamProfile: false });
    for (const issue of docs.findings) {
      findings.push({ code: 'ENTRY_DOC_ERROR', rule: issue.code, path: issue.file, line: issue.line, message: issue.fix_hint });
    }
  } catch {
    findings.push({ code: 'ENTRY_DOC_ERROR', message: '无法检查入口文档，请检查入口文件、命令清单及 package.json 是否可读且格式正确。' });
  }

  const entries = [];
  for (const rel of Object.keys(state.files || {}).sort()) {
    for (const spec of ENTRY_PATTERNS) {
      const m = rel.match(spec.regex);
      if (m) {
        entries.push({
          tool: spec.tool,
          slug: m[1],
          invocation: spec.invoke(m[1]),
          path: path.join(location, rel),
          exists: fs.existsSync(path.join(location, rel))
        });
        break;
      }
    }
  }

  if (root !== location) {
    findings.push({
      code: 'PARENT_INSTALL',
      message: '安装位于父目录；独立子仓库或其他聊天不一定发现父目录 Skills。请从安装目录打开聊天并明确目标子项目。'
    });
  }

  const profilePath = path.join(location, 'workflow/team-profile.yaml');
  if (fs.existsSync(profilePath)) {
    try {
      const profile = require('./data-codec.cjs').loadData(profilePath);
      const sourceIndex = profile && typeof profile.source_index === 'object' ? profile.source_index : null;
      if (sourceIndex) {
        for (const [bucket, info] of Object.entries(sourceIndex)) {
          const list = info && Array.isArray(info.paths) ? info.paths : [];
          for (const rawEntry of list) {
            const check = inspectPathSensitivity(location, rawEntry);
            if (check.sensitive) {
              findings.push({
                code: 'SENSITIVE_SOURCE_INDEX_PATH',
                path: check.sanitized_path,
                bucket,
                reason: check.reason,
                message: `workflow/team-profile.yaml 的 source_index.${bucket} 包含敏感/受限路径，请从共享索引移除。`
              });
            }
          }
        }
      }
    } catch {
      // Malformed profile handled separately; never crash doctor
    }
  }

  const blocking = ['ENTRY_DOC_ERROR', 'MISSING', 'UNREADABLE', 'CORRUPT_INSTALL_STATE', 'UNSUPPORTED_INSTALL_SCHEMA', 'INVALID_PROJECT_CONTRACT', 'STORAGE_CONFIG_ERROR', 'SENSITIVE_SOURCE_INDEX_PATH'];
  return {
    schema_version: '3.0',
    cwd: root,
    installation: location,
    kit_version: state.kit_version,
    install_schema_version: state.schema_version,
    storage: storageInfo,
    project_contract: projectContract,
    entries,
    findings,
    host_discovery: 'unverified',
    guidance: 'Codex 使用 Skill 选择器或 $wf-02build；Claude Code、Cursor、Copilot、CodeBuddy、Kiro、Trae、OpenCode 使用同名 /wf-02build。文件存在不代表客户端已加载；未出现时在安装目录新建聊天，必要时重启客户端。',
    exit_code: findings.some(f => blocking.includes(f.code)) ? 1 : 0
  };
}

module.exports = { inspect };
