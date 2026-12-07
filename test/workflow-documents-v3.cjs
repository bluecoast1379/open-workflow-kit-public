require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const io = require('../bin/workflow-io.cjs');
const storage = require('../bin/workflow-storage.cjs');
const docs = require('../bin/workflow-documents.cjs');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-docs-v3-')));
try {
  const root = path.join(base, 'sample');
  const store = path.join(base, 'workflow-docs');
  fs.mkdirSync(root);
  fs.mkdirSync(store);
  assert.equal(spawnSync('git', ['init', '-q', store]).status, 0);
  io.atomic(path.join(root, 'package.json'), { version: '1.2.3' });

  // Without document-store.json, gracefully falls back to repo-local docs/
  const local = docs.locate(root, storage.resolve(root).config);
  assert.equal(local.enabled, false);
  assert.equal(local.docs_root, path.join(root, 'docs'));

  // With parent workflow/document-store.json, routes to <store>/<repo>-v<ver>/docs
  io.atomic(path.join(base, 'workflow/document-store.json'), { root: '../workflow-docs' });
  const ext = docs.locate(root, storage.resolve(root).config);
  assert.equal(ext.enabled, true);
  assert.equal(ext.directory, path.join(store, 'sample-v1.2.3'));
  assert.equal(ext.docs_root, path.join(store, 'sample-v1.2.3/docs'));

  // Path traversal and symlinks rejected
  for (const version of ['../escape', '/tmp/escape']) {
    assert.throws(() => docs.locate(root, { document_store: { version } }), /安全/);
  }
  assert.throws(() => docs.locate(root, { document_store: { root: 'missing' } }), /未初始化/);
  fs.symlinkSync(store, path.join(base, 'linked'));
  assert.throws(() => docs.locate(root, { document_store: { root: '../linked' } }), /符号链接/);

  // Python pyproject.toml & Cargo.toml version detection
  fs.unlinkSync(path.join(root, 'package.json'));
  assert.throws(() => docs.locate(root, storage.resolve(root).config), /无法确定/);
  fs.writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname = "sample"\nversion = "3.1.0"\n');
  assert.equal(docs.locate(root, storage.resolve(root).config).version, '3.1.0');
  fs.unlinkSync(path.join(root, 'pyproject.toml'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.9.1"\n');
  assert.equal(docs.locate(root, storage.resolve(root).config).version, '0.9.1');
  assert.equal(docs.locate(root, { document_store: false }).enabled, false);

  console.log('PASS v3 external document routing, fallback, Python/Cargo version detection and path boundaries');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
