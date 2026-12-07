// Dependency-free, bounded scan of Git snapshots and final artifact bytes.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const io = require('./workflow-io.cjs');

const SOURCE_LIMIT = 64 * 1024 * 1024;
const LIMIT = 256 * 1024 * 1024;
const TOTAL = 512 * 1024 * 1024;

const rules = [
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  ['provider-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/],
  ['bearer-token', /\bBearer[ \t]+([A-Za-z0-9._~+/-]{20,}=*)\b/g],
  ['credential-assignment', /(?:["']?\b(?:[a-z0-9]+[_-])*(?:api[_-]?key|api[_-]?token|access[_-]?key|refresh[_-]?token|access[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token|password|passwd)\b["']?\s*[:=]\s*|<key>\s*(?:[a-z0-9_]*(?:api[_-]?key|token|secret|password))\s*<\/key>\s*<string>)(?:["']|(?<=<string>))([A-Za-z0-9_+\/.=-]{12,})/ig],
  ['credential-yaml', /^[ \t]*(?:-[ \t]+)?(?:[a-z0-9]+[_-])*(?:api[_-]?key|api[_-]?token|access[_-]?key|refresh[_-]?token|access[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token|password|passwd)[ \t]*:[ \t]*([A-Za-z0-9_+\/.=-]{12,})(?:[ \t]+#.*)?[ \t]*$/igm],
  ['credential-env', /^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|API_TOKEN|ACCESS_KEY|ACCESS_TOKEN|CLIENT_SECRET|SECRET_KEY|AUTH_TOKEN|PASSWORD|PASSWD)[ \t]*=[ \t]*([A-Za-z0-9_+\/.=-]{12,})(?:[ \t]+#.*)?[ \t]*$/gm],
  ['credential-url', /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@]+:([^\s\/@]{8,})@/ig]
];

function scanError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function placeholder(value) {
  return value === 'TEST_VALUE_NOT_A_REAL_SECRET'
    || /^(?:YOUR[_-]|REPLACE[_-]|PLACEHOLDER|EXAMPLE[_-]|DUMMY[_-]|SAMPLE[_-]|CHANGEME|<|\$|\[REDACTED\]|\*{4,})/i.test(value)
    || /^(?:x{12,}|0{12,}|a{12,})$/i.test(value);
}

function git(root, args, encoding = 'utf8') {
  const r = spawnSync('git', ['-C', root, ...args], { encoding, maxBuffer: TOTAL });
  if (r.status !== 0) throw scanError('SCAN_GIT_UNAVAILABLE', 'Git scan input unavailable');
  return r.stdout;
}

function safeName(name) {
  return name.replace(/\\/g, '/');
}

function archiveName(name) {
  name = safeName(name);
  if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..') || /[\x00-\x1f]/.test(name)) {
    throw scanError('SCAN_UNSAFE_ARCHIVE_PATH', 'Unsafe archive path');
  }
  return name;
}

function scanner(allowlist = []) {
  if (!Array.isArray(allowlist) || allowlist.some(a => !a.path || !a.rule || !/^[a-f0-9]{64}$/.test(a.sha256 || '') || !a.reason?.trim())) {
    throw scanError('SCAN_INVALID_ALLOWLIST', 'Allowlist requires exact path, rule, sha256 and reason');
  }
  let bytes = 0;
  let count = 0;
  const hits = [];

  function hit(name, rule, data) {
    const sha256 = io.hash(data);
    if (!allowlist.some(a => a.path === name && a.rule === rule && a.sha256 === sha256)) {
      hits.push({ path: io.redact(name), rule, sha256 });
    }
  }

  function scan(name, data, depth = 0, containers = true) {
    if (depth > 6 || data.length > LIMIT || (bytes += data.length) > TOTAL || ++count > 100000) {
      throw scanError('SCAN_RESOURCE_LIMIT', 'Scan resource limit exceeded');
    }
    name = safeName(name);
    if (/(?:^|\/)(?:\.git|\.ssh|\.aws|\.azure|\.workflow-state|workflow\/local)(?:\/|$)/.test(name)) {
      hit(name, 'private-directory', data);
    }
    if (/(?:^|\/)(?:\.env(?:\.[^/]+)?|\.netrc|\.npmrc|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?\.(?:plist|json|ya?ml)|credentials(?:\.json)?|[^/]+\.(?:p12|pfx|jks|keystore|key))$/i.test(name) && !/\.(?:example|sample|template)$/i.test(name)) {
      hit(name, 'sensitive-file', data);
    }
    for (const encoding of ['utf8', 'utf16le']) {
      const text = data.toString(encoding);
      for (const [rule, re] of rules) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text))) {
          if (!match[1] || !placeholder(match[1])) {
            hit(name, rule, data);
            break;
          }
          if (!re.global) break;
        }
      }
    }
    if (!containers) return; // Git symlink blobs contain path text, never archive bytes.
    const visit = (child, body) => scan(`${name}!/${archiveName(child)}`, body, depth + 1);
    if (data.subarray(0, 8).toString() === 'bplist00') {
      visit('decoded.json', Buffer.from(JSON.stringify(binaryPlist(data))));
      return;
    }
    if (data[0] === 0x1f && data[1] === 0x8b) {
      visit(path.basename(name).replace(/\.(?:gz|tgz)$/i, '.unpacked'), zlib.gunzipSync(data, { maxOutputLength: LIMIT }));
      return;
    }
    if ((data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) || /\.(?:zip|ipa|jar|apk|docx|xlsx)$/i.test(name)) {
      zip(data, visit);
      return;
    }
    if ((data.length >= 512 && data.subarray(257, 262).toString() === 'ustar') || /\.tar$/i.test(name)) {
      tar(data, visit);
      return;
    }
    if (['377abcaf271c', '526172211a07', 'fd377a585a00', '425a68', '28b52ffd'].some(m => data.subarray(0, m.length / 2).toString('hex') === m)
      || /\.(?:7z|rar|dmg|xz|bz2|zst|br|enc|gpg|pgp|age|gz|tgz)$/i.test(name)) {
      throw scanError('SCAN_UNSUPPORTED_ARCHIVE', 'Unsupported archive; provide an inspectable final artifact');
    }
  }

  return {
    scan,
    result: () => ({ passed: hits.length === 0, scanned_files: count, scanned_bytes: bytes, findings: hits })
  };
}

function binaryPlist(data) {
  if (data.length < 40) throw scanError('SCAN_INVALID_PLIST', 'Invalid binary plist');
  const trailer = data.length - 32;
  const offsetSize = data[trailer + 6];
  const refSize = data[trailer + 7];
  function uint(pos, length) {
    if (length < 1 || length > 8 || pos < 0 || pos + length > data.length) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist integer');
    let value = 0;
    for (let i = 0; i < length; i++) value = value * 256 + data[pos + i];
    if (!Number.isSafeInteger(value)) throw scanError('SCAN_INVALID_PLIST', 'Plist integer exceeds safe range');
    return value;
  }
  const count = uint(trailer + 8, 8);
  const top = uint(trailer + 16, 8);
  const table = uint(trailer + 24, 8);
  if (count > 100000 || top >= count || table + count * offsetSize > trailer) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist offset table');
  function object(id, depth = 0) {
    if (id >= count || depth > 30) throw scanError('SCAN_INVALID_PLIST', 'Invalid or recursive plist');
    let pos = uint(table + id * offsetSize, offsetSize);
    if (pos < 8 || pos >= table) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist offset');
    const marker = data[pos++];
    const type = marker >> 4;
    let size = marker & 15;
    if ([4, 5, 6, 10, 13].includes(type) && size === 15) {
      const len = data[pos++];
      if ((len >> 4) !== 1) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist length');
      size = uint(pos, 2 ** (len & 15));
      pos += 2 ** (len & 15);
    }
    const end = n => { if (n > LIMIT || pos + n > table) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist bounds'); };
    if (type === 0) return marker === 9 ? true : marker === 8 ? false : null;
    if (type === 1) { end(2 ** size); return uint(pos, 2 ** size); }
    if (type === 2 || type === 3) { end(2 ** size); return 'numeric'; }
    if (type === 8) { end(size + 1); return uint(pos, size + 1); }
    if (type === 4 || type === 5 || type === 6) {
      const length = size * (type === 6 ? 2 : 1);
      end(length);
      const bytes = Buffer.from(data.subarray(pos, pos + length));
      if (type === 6) { bytes.swap16(); return bytes.toString('utf16le'); }
      return bytes.toString('utf8');
    }
    if (type === 10) { end(size * refSize); return Array.from({ length: size }, (_, i) => object(uint(pos + i * refSize, refSize), depth + 1)); }
    if (type === 13) {
      end(size * refSize * 2);
      const result = Object.create(null);
      for (let i = 0; i < size; i++) {
        const key = object(uint(pos + i * refSize, refSize), depth + 1);
        if (typeof key !== 'string' || Object.hasOwn(result, key)) throw scanError('SCAN_INVALID_PLIST', 'Invalid plist dictionary');
        result[key] = object(uint(pos + (size + i) * refSize, refSize), depth + 1);
      }
      return result;
    }
    throw scanError('SCAN_INVALID_PLIST', 'Unsupported plist object');
  }
  return object(top);
}

const SAFE_PAX_KEYS = new Set(['path', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'size', 'hdrcharset', 'comment']);

function isSafePaxKey(key) {
  return SAFE_PAX_KEYS.has(key)
    || key.startsWith('LIBARCHIVE.xattr.')
    || key.startsWith('SCHILY.xattr.');
}

function parsePaxRecords(body) {
  const parsed = {};
  let i = 0;
  while (i < body.length) {
    const space = body.indexOf(32, i);
    const n = Number(body.subarray(i, space).toString());
    if (space < 0 || !Number.isInteger(n) || n <= space - i + 1 || i + n > body.length) {
      throw scanError('SCAN_INVALID_TAR', 'Invalid PAX header');
    }
    const record = body.subarray(space + 1, i + n - 1).toString();
    const eq = record.indexOf('=');
    if (eq <= 0) throw scanError('SCAN_INVALID_TAR', 'Invalid PAX record');
    const key = record.slice(0, eq);
    if (!isSafePaxKey(key)) throw scanError('SCAN_UNSUPPORTED_PAX', `Unsupported PAX metadata: ${key}`);
    parsed[key] = record.slice(eq + 1);
    i += n;
  }
  return parsed;
}

function tar(data, visit) {
  let offset = 0;
  let longName = null;
  let pax = {};
  while (offset + 512 <= data.length) {
    const h = data.subarray(offset, offset + 512);
    offset += 512;
    if (h.every(v => v === 0)) {
      if (!data.subarray(offset).every(v => v === 0)) throw scanError('SCAN_INVALID_TAR', 'Unexpected data after tar terminator');
      return;
    }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const oct = (a, b) => {
      const value = str(a, b).trim();
      if (!/^[0-7]*$/.test(value)) throw scanError('SCAN_INVALID_TAR', 'Unsupported tar numeric field');
      return parseInt(value || '0', 8);
    };
    const checksum = oct(148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : h[i];
    if (sum !== checksum) throw scanError('SCAN_INVALID_TAR', 'Invalid tar checksum');
    const size = oct(124, 136);
    if (size > LIMIT || offset + size > data.length) throw scanError('SCAN_INVALID_TAR', 'Truncated or oversized tar entry');
    const body = data.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    const type = str(156, 157);
    if (type === 'L') { longName = body.toString().replace(/\0.*$/s, ''); continue; }
    if (type === 'x') { pax = parsePaxRecords(body); continue; }
    if (type === 'g') { parsePaxRecords(body); continue; } // Global PAX header (e.g. git archive comment)
    if (pax.size !== undefined && Number(pax.size) !== size) throw scanError('SCAN_INVALID_TAR', 'Inconsistent PAX size');
    const name = archiveName(pax.path || longName || [str(345, 500), str(0, 100)].filter(Boolean).join('/'));
    longName = null;
    pax = {};
    if (type === '5') continue;
    if (type !== '' && type !== '0') throw scanError('SCAN_ARCHIVE_LINK_FORBIDDEN', 'Archive links or special entries are not allowed');
    visit(name, body);
  }
  throw scanError('SCAN_INVALID_TAR', 'Truncated tar archive');
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc(data) {
  let n = 0xffffffff;
  for (const b of data) n = crcTable[(n ^ b) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}

function zip(data, visit) {
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length) { end = i; break; }
  }
  if (end < 0) throw scanError('SCAN_INVALID_ZIP', 'Invalid ZIP directory');
  const count = data.readUInt16LE(end + 10);
  const size = data.readUInt32LE(end + 12);
  const start = data.readUInt32LE(end + 16);
  if (data.readUInt32LE(end + 4) !== 0 || count === 65535 || start + size !== end || data.readUInt16LE(end + 8) !== count) {
    throw scanError('SCAN_UNSUPPORTED_ARCHIVE', 'ZIP64 or split ZIP is unsupported');
  }
  let p = start;
  const ranges = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > end || data.readUInt32LE(p) !== 0x02014b50) throw scanError('SCAN_INVALID_ZIP', 'Invalid ZIP entry');
    const flags = data.readUInt16LE(p + 8);
    const method = data.readUInt16LE(p + 10);
    const packed = data.readUInt32LE(p + 20);
    const length = data.readUInt32LE(p + 24);
    const nl = data.readUInt16LE(p + 28);
    const el = data.readUInt16LE(p + 30);
    const cl = data.readUInt16LE(p + 32);
    const off = data.readUInt32LE(p + 42);
    const mode = data.readUInt32LE(p + 38) >>> 16;
    if ((flags & 1) || ![0, 8].includes(method) || length > LIMIT || packed > LIMIT || (mode & 0xf000) === 0xa000) {
      throw scanError('SCAN_ARCHIVE_LINK_FORBIDDEN', 'Encrypted, linked or unsupported ZIP entry');
    }
    if (p + 46 + nl + el + cl > end || off + 30 > start || data.readUInt32LE(off) !== 0x04034b50) {
      throw scanError('SCAN_INVALID_ZIP', 'Invalid ZIP bounds');
    }
    const name = archiveName(data.subarray(p + 46, p + 46 + nl).toString('utf8'));
    const ln = data.readUInt16LE(off + 26);
    const le = data.readUInt16LE(off + 28);
    const bodyStart = off + 30 + ln + le;
    if (data.subarray(off + 30, off + 30 + ln).toString('utf8') !== name || data.readUInt16LE(off + 8) !== method || data.readUInt16LE(off + 6) !== flags || bodyStart + packed > start) {
      throw scanError('SCAN_INVALID_ZIP', 'Inconsistent ZIP local entry');
    }
    const compressed = data.subarray(bodyStart, bodyStart + packed);
    const body = method === 0 ? compressed : zlib.inflateRawSync(compressed, { maxOutputLength: LIMIT });
    if (body.length !== length || crc(body) !== data.readUInt32LE(p + 16)) throw scanError('SCAN_INVALID_ZIP', 'Invalid ZIP data');
    let stop = bodyStart + packed;
    if (flags & 8) {
      const signature = stop + 4 <= start && data.readUInt32LE(stop) === 0x08074b50 ? 4 : 0;
      const d = stop + signature;
      if (d + 12 > start || data.readUInt32LE(d) !== crc(body) || data.readUInt32LE(d + 4) !== packed || data.readUInt32LE(d + 8) !== length) {
        throw scanError('SCAN_INVALID_ZIP', 'Invalid ZIP data descriptor');
      }
      stop = d + 12;
    }
    ranges.push([off, stop]);
    if (!name.endsWith('/')) visit(name, body);
    p += 46 + nl + el + cl;
  }
  if (p !== end) throw scanError('SCAN_INVALID_ZIP', 'ZIP directory size mismatch');
  let next = 0;
  for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
    if (a !== next) throw scanError('SCAN_INVALID_ZIP', 'ZIP contains overlapping or unindexed data');
    next = b;
  }
  if (next !== start) throw scanError('SCAN_INVALID_ZIP', 'ZIP has unindexed data');
}

function policy(root) {
  const file = path.join(root, '.secret-scan.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).allowlist || [] : [];
}

function source(root, mode = 'worktree') {
  let allow = policy(root);
  if (mode === 'staged') {
    const names = git(root, ['ls-files', '-z']).split('\0');
    allow = names.includes('.secret-scan.json') ? JSON.parse(git(root, ['show', ':.secret-scan.json'])).allowlist || [] : [];
  }
  const scan = scanner(allow);
  const seen = new Set();
  const links = [];

  function link(name, data) {
    scan.scan(name, data, 0, false);
    links.push({ path: io.redact(name), sha256: io.hash(data), target_contents_scanned: false });
  }

  function blob(name, oid, kind) {
    const key = `${name}\0${kind}\0${oid}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!['100644', '100755', '120000'].includes(kind)) {
      throw scanError('SCAN_SUBMODULE_FORBIDDEN', 'Git submodules and special entries require separate scanning');
    }
    const size = Number(git(root, ['cat-file', '-s', oid]));
    if (size > SOURCE_LIMIT) throw scanError('SCAN_RESOURCE_LIMIT', 'Git blob exceeds scan limit');
    const data = git(root, ['cat-file', 'blob', oid], null);
    if (kind === '120000') link(name, data);
    else scan.scan(name, data);
  }

  if (mode === 'history') {
    if (git(root, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') {
      throw scanError('SCAN_SHALLOW_REPO', 'History scan requires a full clone');
    }
    const trees = [...new Set(git(root, ['log', '--all', '--format=%T']).trim().split('\n').filter(Boolean))];
    if (!trees.length) throw scanError('SCAN_GIT_UNAVAILABLE', 'No Git history to scan');
    for (const tree of trees) {
      for (const item of git(root, ['ls-tree', '-rz', tree]).split('\0').filter(Boolean)) {
        const [meta, ...parts] = item.split('\t');
        const [entryMode, , oid] = meta.split(' ');
        blob(parts.join('\t'), oid, entryMode);
      }
    }
  } else if (mode === 'staged') {
    for (const item of git(root, ['ls-files', '--stage', '-z']).split('\0').filter(Boolean)) {
      const tab = item.indexOf('\t');
      const [kind, oid, stage] = item.slice(0, tab).split(' ');
      if (stage !== '0') throw scanError('SCAN_UNMERGED_INDEX', 'Unmerged Git index');
      blob(item.slice(tab + 1), oid, kind);
    }
  } else if (mode === 'worktree') {
    for (const name of git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
      const parent = io.inside(root, path.dirname(name));
      const file = path.join(parent, path.basename(name));
      let stat;
      try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      if (stat.size > SOURCE_LIMIT) throw scanError('SCAN_RESOURCE_LIMIT', 'Source file exceeds scan limit');
      if (stat.isSymbolicLink()) link(name, fs.readlinkSync(file, { encoding: 'buffer' }));
      else if (stat.isFile()) scan.scan(name, fs.readFileSync(file));
      else throw scanError('SCAN_SPECIAL_FILE', 'Source entry is not a regular file');
    }
  } else {
    throw scanError('SCAN_UNKNOWN_MODE', 'Unknown scan mode');
  }

  return {
    ...scan.result(),
    source_links: links,
    link_policy: 'scan-link-text-without-following; repository files scanned independently; artifact links rejected'
  };
}

function artifact(file, allowlist = []) {
  file = io.assertSafeAbsolutePath(file);
  const scan = scanner(allowlist);
  const manifest = [];
  function walk(full, name) {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw scanError('SCAN_SYMLINK_FORBIDDEN', 'Artifact symbolic links are unsupported');
    if (stat.isDirectory()) {
      for (const item of fs.readdirSync(full).sort()) walk(path.join(full, item), name ? `${name}/${item}` : item);
    } else if (stat.isFile()) {
      if (stat.size > LIMIT) throw scanError('SCAN_RESOURCE_LIMIT', 'Artifact file exceeds scan limit');
      const data = fs.readFileSync(full);
      manifest.push([name, io.hash(data)]);
      scan.scan(name, data);
    } else {
      throw scanError('SCAN_SPECIAL_FILE', 'Unsupported artifact file');
    }
  }
  const directory = fs.lstatSync(file).isDirectory();
  walk(file, directory ? '' : path.basename(file));
  if (!manifest.length) throw scanError('SCAN_EMPTY_ARTIFACT', 'Empty artifact');
  return {
    ...scan.result(),
    artifact: file,
    artifact_sha256: directory ? io.hash(manifest) : manifest[0][1],
    manifest_sha256: io.hash(manifest)
  };
}

function identity(root) {
  return {
    commit: git(root, ['rev-parse', 'HEAD']).trim(),
    tree: git(root, ['rev-parse', 'HEAD^{tree}']).trim(),
    dirty: Boolean(git(root, ['status', '--porcelain=v1', '--untracked-files=all']).trim())
  };
}

module.exports = { source, artifact, identity, policy, scanner };
