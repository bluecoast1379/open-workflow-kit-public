#!/usr/bin/env node
'use strict';
/**
 * Deterministic repository policy linter for open-workflow-kit.
 * Enforces kit-level invariants previously maintained only as prose in docs/:
 * 1. Package distribution guardrails (private: true, Apache-2.0 license + LICENSE file, strict files allowlist)
 * 2. Template distribution allowlist (target bin/workflow-assets.cjs roots, filter, and synthetic leak probe)
 * 3. Script hygiene: .cjs-only in bin/ & scripts/, zero third-party deps, zero outbound network/LLM calls
 * 4. Automated scripts never write manual adapter certification status (native_verified)
 * 5. Release build invokes check:history before packing artifacts
 * 6. Docs hygiene (docs/ and INIT.md contain no removed v2 runtime references or unknown owk.cjs subcommands)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { builtinModules } = require('module');
const { extractOwkCommands } = require('../bin/check-doc-hygiene.cjs');

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`]))
);

const FORBIDDEN_NETWORK_BUILTINS = new Set([
  'http', 'node:http',
  'https', 'node:https',
  'http2', 'node:http2',
  'net', 'node:net',
  'tls', 'node:tls',
  'dgram', 'node:dgram',
  'dns', 'node:dns',
  'dns/promises', 'node:dns/promises'
]);

const FETCH_ALLOWED_FILES = new Set([
  'bin/run-api-tests.cjs'
]);

const SCRIPT_EXTENSIONS = new Set(['.cjs', '.js', '.mjs', '.cts', '.mts']);

const ALLOWED_PACKAGE_FILES = new Set([
  'README.md',
  'README.zh-CN.md',
  'INIT.md',
  'CHANGELOG.md',
  'LICENSE',
  'NOTICE',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'install.sh',
  'bin/',
  'scripts/',
  'workflow/core/',
  'workflow/adapters/',
  'examples/',
  'docs/',
  'test/'
]);

const REQUIRED_PACKAGE_EXCLUSIONS = [
  '!**/*.agent-workflow-new*',
  '!**/*.owk-tmp-*'
];

const EXPECTED_WORKFLOW_ASSET_ROOTS = ['workflow/core', 'workflow/adapters'];

const SYNTHETIC_FORBIDDEN_WORKFLOW_PATHS = [
  'workflow/bin/owk.cjs',
  'workflow/local/a.json',
  'workflow/config.json',
  'workflow/team-profile.yaml',
  'workflow/.open-workflow-kit-install.json',
  'workflow/WORKSPACE.md',
  'workflow/TOOLCHAIN_MCP_PLAN.md',
  'workflow/INSTALL_REPORT.md',
  'workflow/runtime-store.json',
  'workflow/core/x.md.agent-workflow-new',
  'workflow/core/x.md.agent-workflow-new-1',
  'workflow/core/x.md.agent-workflow-new-1.diff',
  'workflow/core/x.owk-tmp-1',
  'workflow/adapters/y.owk-tmp-2'
];

const MODEL_ENDPOINT_PATTERNS = [
  { regex: /api\.openai\.com/i, label: 'OpenAI API endpoint' },
  { regex: /api\.anthropic\.com/i, label: 'Anthropic API endpoint' },
  { regex: /generativelanguage\.googleapis\.com/i, label: 'Gemini API endpoint' },
  { regex: /openrouter\.ai\/api/i, label: 'OpenRouter API endpoint' },
  { regex: /api\.deepseek\.com/i, label: 'DeepSeek API endpoint' },
  { regex: /openai\.azure\.com/i, label: 'Azure OpenAI API endpoint' },
  { regex: /aiplatform\.googleapis\.com/i, label: 'Vertex AI API endpoint' },
  { regex: /\/v1\/(?:chat\/completions|completions|responses|messages|embeddings)\b/i, label: 'LLM API endpoint path' },
  { regex: /:(?:generateContent|streamGenerateContent)\b/i, label: 'Gemini/Vertex generateContent endpoint' },
  { regex: /\/api\/(?:chat|generate)\b/i, label: 'Ollama/local LLM endpoint path' }
];

const REMOVED_ARCH_DOC_PATTERNS = [
  {
    id: 'DOCS_DEAD_V2_CLI',
    regex: /\b(?:owk-task(?:\.cjs)?|workflow-task(?:\.cjs)?|workflow-runtime(?:\.cjs)?|workflow-evals(?:\.cjs)?|workflow-knowledge(?:\.cjs)?|refine-knowledge|learn\s+candidate=true|learn\/knowledge|export-editable-prototype|render-html-prototype|render-figma-bundle|render-sketch-document|render-axure-handoff)\b/g,
    hint: 'Remove stale v2/removed-architecture identifier from docs/ or INIT.md; only schema_version 3.0 interfaces (`owk.cjs`) are maintained.'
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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void',
  'delete', 'else', 'do', 'yield', 'await', 'new', 'instanceof'
]);

function listAllFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else if (entry.isFile()) out.push(full);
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

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isAllowedWorkflowAssetPath(rel) {
  if (typeof rel !== 'string') return false;
  const normalized = rel.replace(/\\/g, '/');
  const allowedPrefix = normalized.startsWith('workflow/core/') || normalized.startsWith('workflow/adapters/');
  const forbiddenLocal = /(?:^workflow\/(?:bin|local)\/|^workflow\/(?:config\.json|team-profile\.yaml|WORKSPACE\.md|TOOLCHAIN_MCP_PLAN\.md|INSTALL_REPORT\.md|runtime-store\.json|\.open-workflow-kit)|\.agent-workflow-new|\.owk-tmp-)/.test(normalized);
  return allowedPrefix && !forbiddenLocal;
}

/**
 * Strip JS line and block comments while preserving exact line numbers and
 * leaving string, template, and regex literals intact.
 */
function stripJsComments(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let regexAllowed = true;
  let prevWasDot = false;
  const templateBraceStack = [];

  function skipQuoted(quote) {
    out.push(source[i++]);
    while (i < len) {
      const ch = source[i];
      out.push(ch);
      i++;
      if (ch === '\\' && i < len) {
        out.push(source[i++]);
      } else if (ch === quote) {
        break;
      }
    }
    regexAllowed = false;
  }

  function skipTemplateSegment() {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\' && i + 1 < len) {
        out.push(ch, source[i + 1]);
        i += 2;
      } else if (ch === '`') {
        out.push(ch);
        i++;
        regexAllowed = false;
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        out.push('${');
        i += 2;
        templateBraceStack.push(0);
        regexAllowed = true;
        return;
      } else {
        out.push(ch);
        i++;
      }
    }
  }

  function skipRegex() {
    out.push(source[i++]);
    let inClass = false;
    while (i < len) {
      const ch = source[i];
      out.push(ch);
      i++;
      if (ch === '\\' && i < len) {
        out.push(source[i++]);
      } else if (ch === '[') {
        inClass = true;
      } else if (ch === ']') {
        inClass = false;
      } else if (ch === '/' && !inClass) {
        while (i < len && /[a-z]/i.test(source[i])) out.push(source[i++]);
        break;
      } else if (ch === '\n') {
        break;
      }
    }
    regexAllowed = false;
  }

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    if (ch === '\'' || ch === '"') {
      skipQuoted(ch);
      continue;
    }

    if (ch === '`') {
      out.push(ch);
      i++;
      skipTemplateSegment();
      continue;
    }

    if (ch === '/' && regexAllowed) {
      skipRegex();
      continue;
    }

    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      out.push(ch);
      i++;
      regexAllowed = true;
      continue;
    }

    if (ch === '}' && templateBraceStack.length > 0) {
      const depth = templateBraceStack[templateBraceStack.length - 1];
      out.push(ch);
      i++;
      if (depth === 0) {
        templateBraceStack.pop();
        skipTemplateSegment();
      } else {
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        regexAllowed = false;
      }
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
      const word = source.slice(start, i);
      out.push(word);
      regexAllowed = !prevWasDot && REGEX_PRECEDING_KEYWORDS.has(word);
      prevWasDot = false;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let start = i;
      while (i < len && /[0-9A-Za-z._]/.test(source[i])) i++;
      out.push(source.slice(start, i));
      regexAllowed = false;
      prevWasDot = false;
      continue;
    }

    out.push(ch);
    i++;
    if (!/\s/.test(ch)) {
      prevWasDot = ch === '.';
      if ('([{,;: =!?&|^~+-*%<>'.includes(ch) && ch !== ' ') {
        regexAllowed = true;
      } else if (')]}'.includes(ch)) {
        regexAllowed = false;
      }
    }
  }

  return out.join('');
}

function parseStaticCallSpecifier(stripped, argStart) {
  const tail = stripped.slice(argStart);
  const single = tail.match(/^\s*'([^'\\\r\n]+)'\s*\)/);
  if (single) return { static: true, spec: single[1], raw: single[0] };
  const dbl = tail.match(/^\s*"([^"\\\r\n]+)"\s*\)/);
  if (dbl) return { static: true, spec: dbl[1], raw: dbl[0] };
  const tpl = tail.match(/^\s*`((?:[^`\\$\r\n]|\$(?!\{))+)`\s*\)/);
  if (tpl) return { static: true, spec: tpl[1], raw: tpl[0] };
  const preview = tail.slice(0, 48).replace(/\s+/g, ' ').trim();
  return { static: false, spec: null, raw: preview };
}

function inspectModuleSpecifier(spec, rel, line, rawMatch, findings) {
  if (FORBIDDEN_NETWORK_BUILTINS.has(spec)) {
    findings.push({
      code: 'OUTBOUND_NETWORK_FORBIDDEN',
      file: rel,
      line,
      match: rawMatch,
      fix_hint: `Remove Node network module ${JSON.stringify(spec)}; deterministic CLI scripts must make zero outbound network or model calls (only bin/run-api-tests.cjs may use fetch).`
    });
    return;
  }
  if (!spec.startsWith('./') && !spec.startsWith('../') && !NODE_BUILTINS.has(spec)) {
    findings.push({
      code: 'THIRD_PARTY_REQUIRE_FORBIDDEN',
      file: rel,
      line,
      match: rawMatch,
      fix_hint: `Remove third-party dependency ${JSON.stringify(spec)}; use Node.js built-ins or local ./ modules only.`
    });
  }
}

function checkWorkflowAssetsPolicy(root, findings) {
  const assetsModulePath = path.join(root, 'bin/workflow-assets.cjs');
  if (!fs.existsSync(assetsModulePath)) {
    findings.push({
      code: 'WORKFLOW_ASSET_LEAK',
      file: 'bin/workflow-assets.cjs',
      line: 1,
      match: 'missing bin/workflow-assets.cjs',
      fix_hint: 'Restore bin/workflow-assets.cjs exporting WORKFLOW_ASSET_ROOTS, listWorkflowAssets, and isGeneratedWorkflowPath.'
    });
    return 0;
  }

  let resolvedAssetsPath = null;
  let assetsMod = null;
  try {
    resolvedAssetsPath = require.resolve(assetsModulePath);
    delete require.cache[resolvedAssetsPath];
    assetsMod = require(resolvedAssetsPath);
  } catch (error) {
    findings.push({
      code: 'WORKFLOW_ASSET_LEAK',
      file: 'bin/workflow-assets.cjs',
      line: 1,
      match: error.message,
      fix_hint: 'Fix bin/workflow-assets.cjs so it loads cleanly without third-party dependencies.'
    });
    return 0;
  }

  let assetsChecked = 0;
  try {
    const roots = assetsMod && assetsMod.WORKFLOW_ASSET_ROOTS;
    const rootsValid = Array.isArray(roots)
      && roots.length === EXPECTED_WORKFLOW_ASSET_ROOTS.length
      && EXPECTED_WORKFLOW_ASSET_ROOTS.every((expected, idx) => roots[idx] === expected);
    if (!rootsValid) {
      findings.push({
        code: 'WORKFLOW_ASSET_LEAK',
        file: 'bin/workflow-assets.cjs',
        line: 1,
        match: `WORKFLOW_ASSET_ROOTS=${JSON.stringify(roots)}`,
        fix_hint: `Set WORKFLOW_ASSET_ROOTS strictly to ${JSON.stringify(EXPECTED_WORKFLOW_ASSET_ROOTS)} so local state, config, and bin copies never enter template distribution.`
      });
    }

    if (typeof assetsMod.isGeneratedWorkflowPath !== 'function') {
      findings.push({
        code: 'WORKFLOW_ASSET_LEAK',
        file: 'bin/workflow-assets.cjs',
        line: 1,
        match: 'missing isGeneratedWorkflowPath()',
        fix_hint: 'Export isGeneratedWorkflowPath(rel) from bin/workflow-assets.cjs to block generated/local/temp paths.'
      });
    } else {
      for (const sample of SYNTHETIC_FORBIDDEN_WORKFLOW_PATHS) {
        let blocked = false;
        try {
          blocked = assetsMod.isGeneratedWorkflowPath(sample) === true;
        } catch {
          blocked = false;
        }
        if (!blocked) {
          findings.push({
            code: 'WORKFLOW_ASSET_LEAK',
            file: 'bin/workflow-assets.cjs',
            line: 1,
            match: `isGeneratedWorkflowPath(${JSON.stringify(sample)}) !== true`,
            fix_hint: `Update isGeneratedWorkflowPath() in bin/workflow-assets.cjs to return true for ${JSON.stringify(sample)}.`
          });
        }
      }
    }

    if (typeof assetsMod.listWorkflowAssets !== 'function') {
      findings.push({
        code: 'WORKFLOW_ASSET_LEAK',
        file: 'bin/workflow-assets.cjs',
        line: 1,
        match: 'missing listWorkflowAssets()',
        fix_hint: 'Export listWorkflowAssets(root) from bin/workflow-assets.cjs.'
      });
      return 0;
    }

    // Probe listWorkflowAssets() against a synthetic fixture containing forbidden/local/temp files
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-assets-probe-'));
    try {
      const seed = (rel) => {
        const full = path.join(probeDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, 'probe\n');
      };
      seed('workflow/core/ok.md');
      seed('workflow/adapters/ok.md');
      for (const forbiddenRel of SYNTHETIC_FORBIDDEN_WORKFLOW_PATHS) seed(forbiddenRel);

      const probeAssets = assetsMod.listWorkflowAssets(probeDir);
      if (!Array.isArray(probeAssets)) {
        findings.push({
          code: 'WORKFLOW_ASSET_LEAK',
          file: 'bin/workflow-assets.cjs',
          line: 1,
          match: 'listWorkflowAssets() did not return an array',
          fix_hint: 'Ensure listWorkflowAssets(root) returns an array of relative asset paths.'
        });
      } else {
        for (const rel of probeAssets) {
          if (!isAllowedWorkflowAssetPath(rel)) {
            findings.push({
              code: 'WORKFLOW_ASSET_LEAK',
              file: 'bin/workflow-assets.cjs',
              line: 1,
              match: `probe leaked: ${rel}`,
              fix_hint: `Ensure listWorkflowAssets() excludes ${rel}; only workflow/core/ and workflow/adapters/ non-temp files may enter template distribution.`
            });
          }
        }
      }
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }

    // Also validate live assets under target root
    const liveAssets = assetsMod.listWorkflowAssets(root);
    if (!Array.isArray(liveAssets)) {
      findings.push({
        code: 'WORKFLOW_ASSET_LEAK',
        file: 'bin/workflow-assets.cjs',
        line: 1,
        match: 'listWorkflowAssets(root) did not return an array',
        fix_hint: 'Ensure listWorkflowAssets(root) returns an array of relative paths.'
      });
    } else {
      assetsChecked = liveAssets.length;
      for (const rel of liveAssets) {
        if (!isAllowedWorkflowAssetPath(rel)) {
          findings.push({
            code: 'WORKFLOW_ASSET_LEAK',
            file: 'bin/workflow-assets.cjs',
            line: 1,
            match: rel,
            fix_hint: `Ensure listWorkflowAssets() excludes ${rel}; only workflow/core/ and workflow/adapters/ may enter template distribution.`
          });
        }
      }
    }
  } catch (error) {
    findings.push({
      code: 'WORKFLOW_ASSET_LEAK',
      file: 'bin/workflow-assets.cjs',
      line: 1,
      match: error.message,
      fix_hint: 'Fix runtime errors in bin/workflow-assets.cjs so workflow asset listing stays deterministic and fail-closed.'
    });
  } finally {
    if (resolvedAssetsPath) delete require.cache[resolvedAssetsPath];
  }

  return assetsChecked;
}

function checkRepoPolicy(root) {
  const findings = [];
  const pkgPath = path.join(root, 'package.json');

  // 1. Package distribution policy: private: true, Apache-2.0 license, zero runtime deps, strict files allowlist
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
      let lastPositiveIndex = -1;
      for (let i = 0; i < pkg.files.length; i++) {
        const entry = pkg.files[i];
        if (typeof entry !== 'string' || entry.length === 0) {
          findings.push({
            code: 'DISTRIBUTION_FORBIDDEN_ENTRY',
            file: 'package.json',
            line: 1,
            match: JSON.stringify(entry),
            fix_hint: 'Use only non-empty canonical allowlist strings in package.json "files".'
          });
          continue;
        }
        if (entry.startsWith('!')) {
          if (entry.startsWith('!!') || entry.length === 1) {
            findings.push({
              code: 'DISTRIBUTION_FORBIDDEN_ENTRY',
              file: 'package.json',
              line: 1,
              match: entry,
              fix_hint: `Remove malformed negation ${JSON.stringify(entry)} from package.json "files".`
            });
          }
          continue;
        }
        lastPositiveIndex = i;
        if (!ALLOWED_PACKAGE_FILES.has(entry)) {
          findings.push({
            code: 'DISTRIBUTION_FORBIDDEN_ENTRY',
            file: 'package.json',
            line: 1,
            match: entry,
            fix_hint: `Remove ${JSON.stringify(entry)} from package.json "files"; only explicit public allowlist entries (${[...ALLOWED_PACKAGE_FILES].join(', ')}) are permitted so local state, config, wildcards, and adapter artifacts can never be packed.`
          });
        }
      }
      for (const requiredExclusion of REQUIRED_PACKAGE_EXCLUSIONS) {
        const idx = pkg.files.lastIndexOf(requiredExclusion);
        if (idx === -1 || idx < lastPositiveIndex) {
          findings.push({
            code: 'DISTRIBUTION_EXCLUSION_MISSING',
            file: 'package.json',
            line: 1,
            match: requiredExclusion,
            fix_hint: `Place ${JSON.stringify(requiredExclusion)} after all positive entries in package.json "files" so temporary upgrade/candidate files are never packed.`
          });
        }
      }
    }
  }

  // 2. Template distribution allowlist via target root's bin/workflow-assets.cjs
  const assetsChecked = checkWorkflowAssetsPolicy(root, findings);

  // 3 & 4. Scan bin/ and scripts/ for non-.cjs files, third-party requires/imports, outbound network/model calls, and auto-certification writes
  const allDirFiles = [
    ...listAllFiles(path.join(root, 'bin')),
    ...listAllFiles(path.join(root, 'scripts'))
  ];
  let codeFilesChecked = 0;

  for (const file of allDirFiles) {
    const rel = toPortable(root, file);
    const ext = path.extname(file).toLowerCase();

    if (ext !== '.cjs') {
      findings.push({
        code: 'NON_CJS_SCRIPT_FORBIDDEN',
        file: rel,
        line: 1,
        match: rel,
        fix_hint: 'Only .cjs scripts are permitted under bin/ and scripts/; convert or remove non-.cjs files so syntax and policy gates cover every script.'
      });
    }

    if (!SCRIPT_EXTENSIONS.has(ext)) continue;
    codeFilesChecked++;

    const text = fs.readFileSync(file, 'utf8');
    const stripped = stripJsComments(text);
    const lines = text.split(/\r?\n/);
    const isSelf = rel === 'scripts/check-repo-policy.cjs';
    const isSupportMatrixValidator = rel === 'bin/check-support-matrix.cjs';
    const isFetchAllowed = FETCH_ALLOWED_FILES.has(rel);

    // Check require(...) calls on comment-stripped source
    for (const match of stripped.matchAll(/\brequire\s*\(/g)) {
      const parsed = parseStaticCallSpecifier(stripped, match.index + match[0].length);
      const line = lineAt(stripped, match.index);
      if (parsed.static) {
        inspectModuleSpecifier(parsed.spec, rel, line, `require(${parsed.raw}`, findings);
      } else if (!isSelf) {
        findings.push({
          code: 'THIRD_PARTY_REQUIRE_FORBIDDEN',
          file: rel,
          line,
          match: `require(${parsed.raw}`,
          fix_hint: 'Use static string literal require() with Node.js built-ins or local ./ modules only; dynamic require() expressions are forbidden.'
        });
      }
    }

    if (!isSelf) {
      // Dynamic import(...) calls
      for (const match of stripped.matchAll(/\bimport\s*\(/g)) {
        const parsed = parseStaticCallSpecifier(stripped, match.index + match[0].length);
        const line = lineAt(stripped, match.index);
        if (parsed.static) {
          inspectModuleSpecifier(parsed.spec, rel, line, `import(${parsed.raw}`, findings);
        } else {
          findings.push({
            code: 'THIRD_PARTY_REQUIRE_FORBIDDEN',
            file: rel,
            line,
            match: `import(${parsed.raw}`,
            fix_hint: 'Remove dynamic import(); runtime scripts must use static require() with Node.js built-ins or local ./ modules only.'
          });
        }
      }

      // Static ESM import / export ... from '...' and side-effect import '...'
      for (const match of stripped.matchAll(/(?:^|[;{}\r\n])\s*(?:import|export)(?:\s+|(?=[{*]))[\w\s{},*$]+\bfrom\s*(['"])([^'"\r\n]+)\1/g)) {
        const line = lineAt(stripped, match.index + match[0].search(/\b(?:import|export)\b/));
        inspectModuleSpecifier(match[2], rel, line, match[0].trim(), findings);
      }
      for (const match of stripped.matchAll(/(?:^|[;{}\r\n])\s*import\s*(['"])([^'"\r\n]+)\1/g)) {
        const line = lineAt(stripped, match.index + match[0].search(/\bimport\b/));
        inspectModuleSpecifier(match[2], rel, line, match[0].trim(), findings);
      }

      // Dynamic module loader escape hatches
      for (const match of stripped.matchAll(/\b(?:createRequire|getBuiltinModule)\s*\(|\bModule\._load\b/g)) {
        findings.push({
          code: 'THIRD_PARTY_REQUIRE_FORBIDDEN',
          file: rel,
          line: lineAt(stripped, match.index),
          match: match[0],
          fix_hint: 'Remove dynamic module loader escape hatch; use static Node.js built-in or local ./ require() only.'
        });
      }

      // Outbound network APIs (fetch only allowlisted in bin/run-api-tests.cjs; WebSocket/XMLHttpRequest forbidden everywhere)
      if (!isFetchAllowed) {
        for (const match of stripped.matchAll(/\bfetch\b/g)) {
          findings.push({
            code: 'OUTBOUND_NETWORK_FORBIDDEN',
            file: rel,
            line: lineAt(stripped, match.index),
            match: match[0],
            fix_hint: 'Remove fetch usage; only bin/run-api-tests.cjs is allowlisted for HTTP calls, and deterministic CLI scripts must make zero outbound network or model calls.'
          });
        }
      }
      for (const match of stripped.matchAll(/\b(?:WebSocket|XMLHttpRequest)\b/g)) {
        findings.push({
          code: 'OUTBOUND_NETWORK_FORBIDDEN',
          file: rel,
          line: lineAt(stripped, match.index),
          match: match[0],
          fix_hint: 'Remove outbound network API usage; deterministic CLI scripts must make zero model or network calls.'
        });
      }

      // Hardcoded LLM endpoint patterns & auto-certification guard on raw lines
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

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

        if (!isSupportMatrixValidator && line.includes('native_verified')) {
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
  }

  // 5. Release build script must invoke history sanitization (check:history / check-history.cjs)
  const buildReleasePath = path.join(root, 'scripts/build-release.cjs');
  if (!fs.existsSync(buildReleasePath)) {
    findings.push({
      code: 'RELEASE_HISTORY_CHECK_MISSING',
      file: 'scripts/build-release.cjs',
      line: 1,
      match: 'missing scripts/build-release.cjs',
      fix_hint: 'Restore scripts/build-release.cjs and ensure it runs npm run check:history before packing release artifacts.'
    });
  } else {
    const buildStripped = stripJsComments(fs.readFileSync(buildReleasePath, 'utf8'));
    if (!/['"]check:history['"]|check-history\.cjs/.test(buildStripped)) {
      findings.push({
        code: 'RELEASE_HISTORY_CHECK_MISSING',
        file: 'scripts/build-release.cjs',
        line: 1,
        match: 'check:history not invoked',
        fix_hint: 'Run `check:history` (or `bin/check-history.cjs`) in scripts/build-release.cjs so intranet URLs and history sanitization patterns are verified before publishing.'
      });
    }
  }

  // 6. Docs hygiene on docs/*.md and INIT.md (no removed v2 identifiers or unknown owk.cjs subcommands)
  const owkFile = path.join(root, 'bin/owk.cjs');
  let validCommands = null;
  if (!fs.existsSync(owkFile)) {
    findings.push({
      code: 'OWK_CLI_MISSING',
      file: 'bin/owk.cjs',
      line: 1,
      match: 'bin/owk.cjs',
      fix_hint: 'Restore bin/owk.cjs so docs subcommand validation can verify every documented owk.cjs subcommand.'
    });
  } else {
    validCommands = extractOwkCommands(owkFile);
  }

  const docFiles = listMarkdownFiles(path.join(root, 'docs'));
  const initDoc = path.join(root, 'INIT.md');
  if (fs.existsSync(initDoc) && fs.statSync(initDoc).isFile()) {
    docFiles.push(initDoc);
  } else {
    findings.push({
      code: 'INIT_DOC_MISSING',
      file: 'INIT.md',
      line: 1,
      match: 'INIT.md',
      fix_hint: 'Restore INIT.md at the repository root.'
    });
  }

  for (const file of docFiles) {
    const rel = toPortable(root, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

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
    code_files_checked: codeFilesChecked,
    doc_files_checked: docFiles.length,
    assets_checked: assetsChecked,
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

module.exports = { checkRepoPolicy, stripJsComments };
