#!/usr/bin/env node
'use strict';
/**
 * Deterministic linter for agent-facing docs & installed workflow prose.
 * Replaces prose reminders ("don't reference removed v2 commands / broken links / secret paths")
 * with executable checks and actionable fix hints.
 */
const fs = require('fs');
const path = require('path');
const { inspectPathSensitivity } = require('./source-index-policy.cjs');

function extractOwkCommands(owkFile) {
  const src = fs.readFileSync(owkFile, 'utf8');
  const cmds = new Set();
  for (const m of src.matchAll(/case\s+'([a-z0-9-]+)'\s*:/g)) {
    cmds.add(m[1]);
  }
  return cmds;
}

const DEAD_V2_PATTERNS = [
  {
    id: 'DEAD_V2_CLI',
    regex: /\b(?:owk-task\.cjs|refine-knowledge|learn\s+candidate=true|learn\/knowledge)\b/g,
    hint: 'v2 task/knowledge CLI was removed in schema_version 3.0; replace with `owk.cjs` (`harden` / `documents` / `verify`) or delete the stale reference.'
  },
  {
    id: 'DEAD_V2_FEATURES_PATH',
    regex: /features\/(?:<feature>|\{feature\})/g,
    hint: 'v2 `features/<feature>/` layout was removed in v3.0; point to `.owk/project.json` or external `docs_root` / `runtime_root`.'
  },
  {
    id: 'DUPLICATE_RENAME_ARTIFACT',
    regex: /`?\/(wf-\d{2}[a-z]+)`?\s*(?:设计)?[与和]\s*`?\/\1`?\b/g,
    hint: 'Automated rename duplicated the same command twice; replace with the intended distinct roles or single command.'
  }
];

function walkMarkdown(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

// Restrict project checks to the two entry files. Templates contain illustrative paths.
function entryChecker(root, findings) {
  const manifest = path.join(root, 'workflow/core/command-manifest.yaml');
  const slugs = fs.existsSync(manifest)
    ? new Set(require('./command-manifest.cjs').loadCommandManifest(manifest).commands.map(c => c.skill_slug))
    : null;
  const seen = new Map();
  let scripts;
  function checkPath(raw, report) {
    const ref = raw.split(/[?#]/)[0];
    if (!ref || /^(?:[a-z]+:|\/|~)/i.test(ref) || /[<>{}*$]/.test(ref)) return;
    let local;
    try { local = decodeURIComponent(ref); } catch { return; }
    const rel = path.relative(root, path.resolve(root, local));
    if (rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) return;
    if (!fs.existsSync(path.join(root, rel))) {
      report('MISSING_ENTRY_PATH', ref, 'Update the local reference or remove the obsolete instruction.');
    }
  }
  return function checkEntry(file, lines) {
    let fence = '';
    for (const [i, raw] of lines.entries()) {
      const line = raw.trim();
      const marker = line.match(/^(```+|~~~+)/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1].startsWith(fence)) fence = '';
        continue;
      }
      if (fence || !line || /^(?:#|<!--|>|\|)/.test(line)) continue;
      const report = (code, match, fix_hint) => findings.push({ code, file, line: i + 1, match, fix_hint });
      const rule = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ');
      if (rule.length >= 12) {
        const first = seen.get(rule);
        if (first) report('DUPLICATE_ENTRY_RULE', first, 'Keep the rule once and reference the first location.');
        else seen.set(rule, file + ':' + (i + 1));
      }
      const imported = line.match(/^@(\S+\.md)$/);
      if (imported) checkPath(imported[1], report);
      for (const m of line.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) checkPath(m[1], report);
      for (const [, ref] of line.matchAll(/`([^`\s]+)`/g)) {
        if (/^(?:\.\/)?(?:workflow|docs|src|apps|packages|scripts|\.agents)\/.+\.\w+(?:#.*)?$/.test(ref)) {
          checkPath(ref, report);
        }
      }
      if (slugs) {
        for (const [, slug] of line.matchAll(/(?:^|[^\w./-])[$/](wf-[a-z0-9-]+)\b/g)) {
          if (!slugs.has(slug)) report('UNKNOWN_ENTRY_COMMAND', slug, 'Use a skill_slug from workflow/core/command-manifest.yaml.');
        }
      }
      for (const [, name] of line.matchAll(/`(?:(?:npm|pnpm|yarn)\s+run\s+|pnpm\s+(?=[\w.-]+:))([\w][\w:.-]*)(?=`|\s)/g)) {
        const pkg = path.join(root, 'package.json');
        if (!fs.existsSync(pkg)) continue;
        scripts ??= JSON.parse(fs.readFileSync(pkg, 'utf8')).scripts || {};
        if (!Object.prototype.hasOwnProperty.call(scripts, name)) {
          report('UNKNOWN_PACKAGE_SCRIPT', name, 'Use a script defined in the root package.json.');
        }
      }
    }
  };
}

function checkDocHygiene(root, options = {}) {
  const findings = [];
  const owkFile = fs.existsSync(path.join(root, 'bin/owk.cjs'))
    ? path.join(root, 'bin/owk.cjs')
    : path.join(root, 'workflow/bin/owk.cjs');
  const validCommands = fs.existsSync(owkFile) ? extractOwkCommands(owkFile) : null;

  const checkEntry = entryChecker(root, findings);
  const scanDirs = options.entriesOnly ? [] : [
    path.join(root, 'workflow/core'),
    path.join(root, 'workflow/adapters')
  ];
  const files = [];
  for (const d of scanDirs) walkMarkdown(d, files);
  for (const top of ['AGENTS.md', 'CLAUDE.md']) {
    const p = path.join(root, top);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) files.push(p);
  }

  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);

    if (rel === 'AGENTS.md' || rel === 'CLAUDE.md') checkEntry(rel, lines);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of DEAD_V2_PATTERNS) {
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
              code: 'UNKNOWN_OWK_SUBCOMMAND',
              file: rel,
              line: i + 1,
              match: m[0],
              fix_hint: `Unknown owk.cjs subcommand "${cmd}". Valid subcommands: ${[...validCommands].sort().join(', ')}.`
            });
          }
        }
      }
    }

    if (rel === 'workflow/core/templates/ui-test-plan.md' && text.includes('小程序方案见')) {
      const target = path.join(root, 'workflow/core/testing-automation-guide.md');
      const targetText = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
      if (!targetText.includes('小程序')) {
        findings.push({
          code: 'PHANTOM_TOPIC_REFERENCE',
          file: rel,
          line: lines.findIndex(l => l.includes('小程序方案见')) + 1,
          match: '小程序方案见',
          fix_hint: 'Target workflow/core/testing-automation-guide.md does not document mini-programs; remove the dangling pointer.'
        });
      }
    }
  }

  const profilePath = path.join(root, 'workflow/team-profile.yaml');
  if (options.checkTeamProfile !== false && fs.existsSync(profilePath)) {
    const raw = fs.readFileSync(profilePath, 'utf8');
    const match = raw.match(/^source_index:\s*(\{.*\})\s*$/m);
    if (match) {
      try {
        const idx = JSON.parse(match[1]);
        for (const [bucket, info] of Object.entries(idx)) {
          for (const p of (info && info.paths) || []) {
            const check = inspectPathSensitivity(root, p);
            if (check.sensitive) {
              findings.push({
                code: 'SENSITIVE_SOURCE_INDEX_PATH',
                file: 'workflow/team-profile.yaml',
                line: 1,
                match: `${bucket}: ${check.sanitized_path}`,
                fix_hint: 'Never index secret/private config files in team-profile.yaml source_index; exclude them in init-workspace.cjs.'
              });
            }
          }
        }
      } catch (err) {
        findings.push({
          code: 'INVALID_SOURCE_INDEX_JSON',
          file: 'workflow/team-profile.yaml',
          line: 1,
          match: err.message,
          fix_hint: 'Ensure source_index is valid single-line JSON.'
        });
      }
    }
  }

  return { passed: findings.length === 0, files_checked: files.length, findings };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let root = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(root, 'core/command-manifest.yaml'))) root = path.dirname(root);
  const idx = args.indexOf('--root');
  if (idx !== -1 && args[idx + 1]) root = path.resolve(args[idx + 1]);
  const res = checkDocHygiene(root);
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else if (!res.passed) {
    console.error(`Doc hygiene check FAILED (${res.findings.length} finding(s) across ${res.files_checked} files):`);
    for (const f of res.findings) {
      console.error(`- [${f.code}] ${f.file}:${f.line} (${f.match}) -> ${f.fix_hint}`);
    }
  } else {
    console.log(`Doc hygiene check passed (${res.files_checked} files, 0 issues).`);
  }
  process.exit(res.passed ? 0 : 1);
}

module.exports = { checkDocHygiene, extractOwkCommands };
