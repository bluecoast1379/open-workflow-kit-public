'use strict';
/**
 * Single source of truth for workspace source_index discovery & doctor privacy auditing.
 * Shared by bin/init-workspace.cjs, bin/workflow-doctor.cjs, and bin/check-doc-hygiene.cjs.
 */
const fs = require('fs');
const path = require('path');

const SENSITIVE_DIR_SUBSTRING = /(?:^|[^a-z])(?:private|secrets?|credentials?)(?:$|[^a-z])|(?:^|[._-])(?:ssh|aws|gnupg|kube)(?:$|[._-])/i;
const SENSITIVE_SEGMENT_CONTAINS = /(?:secret|credential|private[-_]?key|api[-_]?key|access[-_]?key|auth[-_]?token|keystore|passwd|password)/i;
const SENSITIVE_BASENAME_EXACT = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.secret-scan.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'known_hosts',
  'authorized_keys',
  'htpasswd',
  'shadow'
]);
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|jks|kdbx|keystore|der|crt|cer|ovpn|sqlite|db)$/i;

const NOISE_DIR_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'coverage',
  'output',
  'outputs',
  'drizzle',
  '__pycache__',
  '.git',
  '.next',
  '.turbo',
  '.output',
  '.venv',
  'venv',
  'vendor',
  'pods',
  'tmp',
  'temp',
  'logs',
  'artifacts',
  'test-results',
  'playwright-report'
]);

const NOISE_BASENAME_EXACT = new Set([
  'requirements.txt',
  'requirements-dev.txt',
  'package.json',
  'pyproject.toml',
  'components.json',
  'tsconfig.json',
  'jsconfig.json',
  '.pre-commit-config.yaml',
  '.prettierrc.json',
  '.eslintrc.json',
  '.secret-scan.json',
  'cargo.toml',
  'go.mod',
  'go.sum',
  'pipfile',
  'poetry.toml'
]);

const LOCKFILE_RE = /(?:^|[.-])lock(?:\.(?:json|yaml|yml|toml|txt))?$|^yarn\.lock$|^pnpm-lock\.yaml$|^package-lock\.json$|^packages\.lock\.json$|^cargo\.lock$|^gemfile\.lock$|^composer\.lock$|^poetry\.lock$|^uv\.lock$/i;
const NOISE_BASENAME_RE = /^requirements(?:[.-][a-z0-9_-]+)?\.txt$|^tsconfig(?:\.[a-z0-9_-]+)?\.json$|^\.prettierrc(?:\.[a-z0-9_-]+)?$|^\.eslintrc(?:\.[a-z0-9_-]+)?$|\.min\.(?:js|css)$|\.log$|\.tsbuildinfo$/i;

function toPortable(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitSegments(rel) {
  return toPortable(rel).split('/').filter(Boolean);
}

/**
 * Lexical check for sensitive/private/secret file or directory paths.
 * Matches `.env*` (including `.envrc`, `.env-production`), secret/credential/private
 * segments anywhere in the path, SSH/key/cert files, and `.secret-scan.json`.
 */
function isLexicallySensitivePath(rawPath) {
  const portable = toPortable(rawPath);
  if (!portable) return false;
  const segments = splitSegments(portable);
  if (!segments.length) return false;

  const base = segments[segments.length - 1];
  const baseLower = base.toLowerCase();

  // `.env` and any `.env*` variant (.env, .env.local, .env.production, .envrc, .env-prod)
  if (/^\.env(?:$|[._-]|rc$)/i.test(base) || baseLower.startsWith('.env')) return true;
  if (SENSITIVE_BASENAME_EXACT.has(baseLower)) return true;
  if (SENSITIVE_EXT.test(baseLower)) return true;
  if (SENSITIVE_SEGMENT_CONTAINS.test(base)) return true;

  // Check every directory segment (both exact/delimited private/secret/ssh/aws and CamelCase/compound substrings)
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const segLower = seg.toLowerCase();
    if (segLower === 'private' || segLower === '.private' || segLower === '.ssh' || segLower === '.aws' || segLower === '.gnupg') {
      return true;
    }
    if (SENSITIVE_DIR_SUBSTRING.test(seg) || SENSITIVE_SEGMENT_CONTAINS.test(seg)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves symlinks along EVERY ancestor component and leaf inside `root`.
 * Flags:
 *  - workspace-escaping symlinks (target resolves outside `root`)
 *  - dangling symlinks whose link target text is sensitive or escapes workspace
 *  - file OR directory symlinks resolving to a lexically sensitive path
 */
function inspectPathSensitivity(root, rawPath) {
  const portable = toPortable(rawPath);
  if (!portable) return { sensitive: false, reason: null, sanitized_path: '' };

  // Absolute paths or parent traversal outside workspace are sensitive/unsafe for shared source_index
  if (path.isAbsolute(rawPath) || portable === '..' || portable.startsWith('../') || portable.includes('/../')) {
    return { sensitive: true, reason: 'path_outside_workspace', sanitized_path: portable };
  }

  if (isLexicallySensitivePath(portable)) {
    return { sensitive: true, reason: 'sensitive_path_pattern', sanitized_path: portable };
  }

  if (!root) return { sensitive: false, reason: null, sanitized_path: portable };

  let realRoot;
  try {
    realRoot = fs.realpathSync(path.resolve(root));
  } catch {
    return { sensitive: false, reason: null, sanitized_path: portable };
  }

  const segments = splitSegments(portable);
  let cursor = realRoot;
  let sawSymlink = false;

  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    let lst;
    try {
      lst = fs.lstatSync(cursor);
    } catch {
      // Path does not exist on disk — lexical check already passed
      return { sensitive: false, reason: null, sanitized_path: portable };
    }
    if (lst.isSymbolicLink()) {
      sawSymlink = true;
      let linkText = '';
      try {
        linkText = fs.readlinkSync(cursor);
      } catch {
        return { sensitive: true, reason: 'unreadable_symlink', sanitized_path: portable };
      }
      if (isLexicallySensitivePath(linkText)) {
        return { sensitive: true, reason: 'symlink_sensitive_target', sanitized_path: portable };
      }
      // Resolve symlink target
      let resolved;
      try {
        resolved = fs.realpathSync(cursor);
      } catch {
        // Dangling symlink: reject if it points outside root or looks sensitive
        const tentative = path.resolve(path.dirname(cursor), linkText);
        const relOut = path.relative(realRoot, tentative);
        if (relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut) || isLexicallySensitivePath(relOut)) {
          return { sensitive: true, reason: 'dangling_sensitive_or_external_symlink', sanitized_path: portable };
        }
        return { sensitive: true, reason: 'dangling_symlink', sanitized_path: portable };
      }
      const relResolved = path.relative(realRoot, resolved);
      if (relResolved === '..' || relResolved.startsWith(`..${path.sep}`) || path.isAbsolute(relResolved)) {
        return { sensitive: true, reason: 'symlink_escapes_workspace', sanitized_path: portable };
      }
      if (isLexicallySensitivePath(relResolved)) {
        return { sensitive: true, reason: 'symlink_resolves_sensitive', sanitized_path: portable };
      }
    }
  }

  // Final full-path canonical check (catches nested directory symlinks + full resolved tail)
  if (sawSymlink) {
    try {
      const fullReal = fs.realpathSync(path.join(realRoot, ...segments));
      const fullRel = path.relative(realRoot, fullReal);
      if (fullRel === '..' || fullRel.startsWith(`..${path.sep}`) || path.isAbsolute(fullRel)) {
        return { sensitive: true, reason: 'symlink_escapes_workspace', sanitized_path: portable };
      }
      if (isLexicallySensitivePath(fullRel)) {
        return { sensitive: true, reason: 'symlink_resolves_sensitive', sanitized_path: portable };
      }
    } catch {
      return { sensitive: true, reason: 'dangling_symlink', sanitized_path: portable };
    }
  }

  return { sensitive: false, reason: null, sanitized_path: portable };
}

/**
 * Excludes lockfiles, dependency/build manifests, drizzle snapshots, i18n message dumps,
 * and test/build output artifacts from source_index buckets.
 */
function isNoiseSourcePath(rawPath) {
  const portable = toPortable(rawPath);
  if (!portable) return true;
  const segments = splitSegments(portable);
  const base = segments[segments.length - 1];
  const baseLower = base.toLowerCase();

  if (LOCKFILE_RE.test(baseLower)) return true;
  if (NOISE_BASENAME_EXACT.has(baseLower) || NOISE_BASENAME_RE.test(baseLower)) return true;

  for (let i = 0; i < segments.length - 1; i++) {
    const segLower = segments[i].toLowerCase();
    if (NOISE_DIR_SEGMENTS.has(segLower)) return true;
    // Also exclude translation message bundles (messages/en.json etc.)
    if (segLower === 'messages' && baseLower.endsWith('.json')) return true;
  }
  return false;
}

/**
 * Single unified gate for automatic source discovery AND explicit classifySourcePaths.
 */
function isIndexableSourcePath(root, rawPath) {
  const portable = toPortable(rawPath);
  if (!portable) return false;
  if (isNoiseSourcePath(portable)) return false;
  const sens = inspectPathSensitivity(root, portable);
  if (sens.sensitive) return false;
  return true;
}

module.exports = {
  isLexicallySensitivePath,
  inspectPathSensitivity,
  isNoiseSourcePath,
  isIndexableSourcePath,
  toPortable
};
