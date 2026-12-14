#!/usr/bin/env node
'use strict';
/**
 * Deterministic repository policy linter for open-workflow-kit.
 * Enforces kit-level invariants previously maintained only as prose in docs/:
 * 1. Package distribution guardrails (private: true, Apache-2.0 license + LICENSE file)
 * 2. Distribution allowlist (package.json files & workflow-assets.cjs never ship local state/config/bin)
 * 3. Zero third-party runtime dependencies and zero LLM model calls in bin/ & scripts/
 * 4. Automated scripts never write manual adapter certification status (native_verified)
 * 5. Docs hygiene (docs/ and INIT.md contain no removed v2 runtime references or unknown owk.cjs subcommands)
 */
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { extractOwkCommands } = require('../bin/check-doc-hygiene.cjs');
const { listWorkflowAssets } = require('../bin/workflow-assets.cjs');

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`]))
);

const FORBIDDEN_PACKAGE_FILE_PATTERNS = [
  { regex: /^workflow\/?$/, label: 'broad workflow/ directory' },
  { regex: /^workflow\/bin(?:\/|$)/, label: 'workflow/bin local install copy' },
  { regex: /^workflow\/local(?:\/|$)/, label: 'workflow/local private state' },
  { regex: /^workflow\/config\.json$/, label: 'workflow/config.json local config' },
  { regex: /^workflow\/team-profile\.yaml$/, label: 'workflow/team-profile.yaml generated profile' },
  { regex: /^workflow\/\.open-workflow-kit/, label: 'workflow install metadata' },
  { regex: /^\.env(?:\.|$)/, label: '.env secret file' },
  { regex: /^\.workflow-state(?:\/|$)/, label: '.workflow-state local runtime' },
  { regex: /^dist(?:\/|$)/, label: 'dist/ build output' }
];

const REQUIRED_PACKAGE_EXCLUSIONS = [
  '!**/*.agent-workflow-new*',
  '!**/*.owk-tmp-*'
];

const MODEL_ENDPOINT_PATTERNS = [
  { regex: /api\.openai\.com/i, label: 'OpenAI API endpoint' },
  { regex: /api\.anthropic\.com/i, label: 'Anthropic API endpoint' },
  { regex: /generativelanguage\.googleapis\.com/i, label: 'Gemini API endpoint' },
  { regex: /openrouter\.ai\/api/i, label: 'OpenRouter API endpoint' },
  { regex: /\/v1\/(?:chat\/completions|responses|messages)\b/i, label: 'LLM chat/messages endpoint path' }
];

const REMOVED_ARCH_DOC_PATTERNS = [
  {
    id: 'DOCS_DEAD_V2_CLI',
    regex: /\b(?:owk-task(?:\.cjs)?|workflow-task(?:\.cjs)?|workflow-runtime(?:\.cjs)?|workflow-evals(?:\.cjs)?|workflow-knowledge(?:\.cjs)?|refine-knowledge|learn\s+candidate=true|learn\/knowledge|export-editable-prototype|render-html-prototype|render-figma-bundle|render-sketch-document|render-axure-handoff)\b/g,
    hint: 'Remove stale v2/removed-architecture identifier from docs/; only schema_version 3.0 interfaces (`owk.cjs`) are maintained.'
  },
  {
    id: 'DOCS_DEAD_V2_FEATURES_PATH',
    regex: /features\/(?:<feature>|\{feature\})/g,
    hint: 'Remove legacy v2 `features/<feature>/` layout reference; use `.owk/project.json` or external runtime/docs storage.'
  },
  {
    id: 'DOCS_DUPLICATE_RENAME_ARTIFACT',
    regex: /`?\/(wf-\d{2}[a-z]+)`?\s*(?:设计)?[与和]\s*`?\/\1`?\b/g,
    hint: 'Remove duplicated command rename artifact and specify the intended distinct command(s).'
  }
];

function listCjsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.cjs')) out.push(full);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function listMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function toPortable(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function checkRepoPolicy(root) {
  const findings = [];
  const pkgPath = path.join(root, 'package.json');

  // 1. Package distribution policy: private: true, Apache-2.0 license, zero runtime deps, safe files allowlist
  let pkg = null;
  if (!fs.existsSync(pkgPath)) {
    findings.push({
      code: 'PACKAGE_JSON_MISSING',
      file: 'package.json',
      line: 1,
      match: 'package.json',
      fix_hint: 'Restore package.json at the repository root.'
    });
  } else {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (error) {
      findings.push({
        code: 'PACKAGE_JSON_INVALID',
        file: 'package.json',
        line: 1,
        match: error.message,
        fix_hint: 'Fix JSON syntax in package.json.'
      });
    }
  }

  if (pkg) {
    if (pkg.private !== true) {
      findings.push({
        code: 'PACKAGE_PRIVATE_REQUIRED',
        file: 'package.json',
        line: 1,
        match: `private=${JSON.stringify(pkg.private)}`,
        fix_hint: 'Set "private": true in package.json; this repository distributes via GitHub Releases, not public npm.'
      });
    }

    if (pkg.license !== 'Apache-2.0' || !fs.existsSync(path.join(root, 'LICENSE'))) {
      findings.push({
        code: 'PACKAGE_LICENSE_MISMATCH',
        file: 'package.json',
        line: 1,
        match: `license=${JSON.stringify(pkg.license)}`,
        fix_hint: 'Set "license": "Apache-2.0" in package.json and keep LICENSE at the repository root.'
      });
    }

    for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = pkg[depField];
      if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
        findings.push({
          code: 'ZERO_RUNTIME_DEPENDENCIES',
          file: 'package.json',
          line: 1,
          match: `${depField}: ${Object.keys(deps).join(', ')}`,
          fix_hint: `Remove entries from package.json "${depField}"; runtime CLIs must have zero third-party dependencies on Node.js >= 18.`
        });
      }
    }

    if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
      findings.push({
        code: 'DISTRIBUTION_ALLOWLIST_MISSING',
        file: 'package.json',
        line: 1,
        match: `files=${JSON.stringify(pkg.files)}`,
        fix_hint: 'Declare an explicit "files" allowlist in package.json covering only public kit assets.'
      });
    } else {
      for (const entry of pkg.files) {
        const normalized = String(entry).replace(/^\.\//, '');
        if (normalized.startsWith('!')) continue;
        for (const forbidden of FORBIDDEN_PACKAGE_FILE_PATTERNS) {
          if (forbidden.regex.test(normalized)) {
            findings.push({
              code: 'DISTRIBUTION_FORBIDDEN_ENTRY',
              file: 'package.json',
              line: 1,
              match: entry,
              fix_hint: `Remove ${JSON.stringify(entry)} (${forbidden.label}) from package.json "files"; ship only workflow/core/ and workflow/adapters/.`
            });
          }
        }
      }
      for (const requiredExclusion of REQUIRED_PACKAGE_EXCLUSIONS) {
        if (!pkg.files.includes(requiredExclusion)) {
          findings.push({
            code: 'DISTRIBUTION_EXCLUSION_MISSING',
            file: 'package.json',
            line: 1,
            match: requiredExclusion,
            fix_hint: `Add ${JSON.stringify(requiredExclusion)} to package.json "files" so temporary upgrade/candidate files are never packed.`
          });
        }
      }
    }
  }

  // 2. Template distribution allowlist via workflow-assets.cjs
  const assets = listWorkflowAssets(root);
  for (const rel of assets) {
    const allowedPrefix = rel.startsWith('workflow/core/') || rel.startsWith('workflow/adapters/');
    const forbiddenLocal = /(?:^workflow\/(?:bin|local)\/|^workflow\/(?:config\.json|team-profile\.yaml|\.open-workflow-kit)|\.agent-workflow-new|\.owk-tmp-)/.test(rel);
    if (!allowedPrefix || forbiddenLocal) {
      findings.push({
        code: 'WORKFLOW_ASSET_LEAK',
        file: 'bin/workflow-assets.cjs',
        line: 1,
        match: rel,
        fix_hint: `Ensure listWorkflowAssets() excludes ${rel}; only workflow/core/ and workflow/adapters/ may enter template distribution.`
      });
    }
  }

  // 3 & 4. Scan bin/*.cjs and scripts/*.cjs for third-party requires, LLM model endpoints, and auto-certification writes
  const codeFiles = [
    ...listCjsFiles(path.join(root, 'bin')),
    ...listCjsFiles(path.join(root, 'scripts'))
  ];
  for (const file of codeFiles) {
    const rel = toPortable(root, file);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    const isSelf = rel === 'scripts/check-repo-policy.cjs';
    const isSupportMatrixValidator = rel === 'bin/check-support-matrix.cjs';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const isCommentLine = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');

      // Check all static require calls (including self)
      if (!isCommentLine) {
        for (const match of line.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          const spec = match[1];
          if (!spec.startsWith('./') && !spec.startsWith('../') && !NODE_BUILTINS.has(spec)) {
            findings.push({
              code: 'THIRD_PARTY_REQUIRE_FORBIDDEN',
              file: rel,
              line: i + 1,
              match: match[0],
              fix_hint: `Remove third-party dependency ${JSON.stringify(spec)}; use Node.js built-ins or local ./ modules only.`
            });
          }
        }
      }

      if (!isSelf) {
        for (const endpoint of MODEL_ENDPOINT_PATTERNS) {
          const hit = line.match(endpoint.regex);
          if (hit) {
            findings.push({
              code: 'MODEL_CALL_FORBIDDEN',
              file: rel,
              line: i + 1,
              match: hit[0],
              fix_hint: `Remove ${endpoint.label}; deterministic CLI scripts must make zero model API calls and leave reasoning to the host agent.`
            });
          }
        }
      }

      if (!isSelf && !isSupportMatrixValidator && line.includes('native_verified')) {
        findings.push({
          code: 'AUTO_CERTIFICATION_FORBIDDEN',
          file: rel,
          line: i + 1,
          match: 'native_verified',
          fix_hint: 'Do not emit or write native_verified in automated scripts; only maintainers update workflow/adapters/support-matrix.yaml after manual client acceptance.'
        });
      }
    }
  }

  // 5. Docs hygiene on docs/*.md and INIT.md (no removed v2 identifiers or unknown owk.cjs subcommands)
  const owkFile = path.join(root, 'bin/owk.cjs');
  const validCommands = fs.existsSync(owkFile) ? extractOwkCommands(owkFile) : null;
  const docFiles = listMarkdownFiles(path.join(root, 'docs'));
  const initDoc = path.join(root, 'INIT.md');
  if (fs.existsSync(initDoc) && fs.statSync(initDoc).isFile()) docFiles.push(initDoc);

  for (const file of docFiles) {
    const rel = toPortable(root, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const checkRemovedArch = rel.startsWith('docs/');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (checkRemovedArch) {
        for (const rule of REMOVED_ARCH_DOC_PATTERNS) {
          rule.regex.lastIndex = 0;
          const m = rule.regex.exec(line);
          if (m) {
            findings.push({
              code: rule.id,
              file: rel,
              line: i + 1,
              match: m[0],
              fix_hint: rule.hint
            });
          }
        }
      }

      if (validCommands) {
        for (const m of line.matchAll(/\bowk\.cjs\s+([a-z][a-z0-9-]*)\b/g)) {
          const cmd = m[1];
          if (!validCommands.has(cmd)) {
            findings.push({
              code: 'DOCS_UNKNOWN_OWK_SUBCOMMAND',
              file: rel,
              line: i + 1,
              match: m[0],
              fix_hint: `Replace unknown owk.cjs subcommand "${cmd}" with a valid subcommand: ${[...validCommands].sort().join(', ')}.`
            });
          }
        }
      }
    }
  }

  return {
    passed: findings.length === 0,
    code_files_checked: codeFiles.length,
    doc_files_checked: docFiles.length,
    assets_checked: assets.length,
    findings
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let root = path.resolve(__dirname, '..');
  const idx = args.indexOf('--root');
  if (idx !== -1 && args[idx + 1]) root = path.resolve(args[idx + 1]);
  const res = checkRepoPolicy(root);
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else if (!res.passed) {
    console.error(`Repo policy check FAILED (${res.findings.length} finding(s)):`);
    for (const f of res.findings) {
      console.error(`- [${f.code}] ${f.file}:${f.line} (${f.match}) -> ${f.fix_hint}`);
    }
  } else {
    console.log(`Repo policy check passed (${res.code_files_checked} code files, ${res.doc_files_checked} docs, ${res.assets_checked} workflow assets, 0 issues).`);
  }
  process.exit(res.passed ? 0 : 1);
}

module.exports = { checkRepoPolicy };
