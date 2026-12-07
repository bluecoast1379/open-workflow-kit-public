require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const io = require('../bin/workflow-io.cjs');
const storage = require('../bin/workflow-storage.cjs');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-storage-v3-')));
try {
  const one = path.join(base, 'one/sample');
  const two = path.join(base, 'two/sample');
  fs.mkdirSync(one, { recursive: true });
  fs.mkdirSync(two, { recursive: true });

  // Checkout isolation & read-only lookup
  const r1 = storage.resolve(one);
  const r2 = storage.resolve(two);
  assert.equal(fs.existsSync(r1.v3Root), false);
  assert.notEqual(r1.v3Root, r2.v3Root);
  assert.equal(r1.mode, 'external-v3');
  assert.equal(r1.legacy_v2_archive, false);

  // Legacy v2 tasks archive coexists peacefully as read-only archive!
  io.atomic(path.join(r1.runtimeRoot, 'tasks/old-v2/state.json'), { schema_version: '2.0' });
  const r1Again = storage.resolve(one);
  assert.equal(r1Again.legacy_v2_archive, true);
  assert.equal(r1Again.mode, 'external-v3');

  // Reference containment
  assert.equal(storage.reference(r1, 'logs/a.log'), 'runtime:logs/a.log');
  assert.equal(storage.resolveReference(r1, 'runtime:logs/a.log'), path.join(r1.v3Root, 'logs/a.log'));
  assert.throws(() => storage.resolveReference(r1, 'runtime:../../escape'), /超出/);
  assert.throws(() => storage.resolveReference(r1, 'workflow/local/old.log'), /runtime:/);

  // Runtime-store boundary checks + macOS /tmp compatibility
  const prev = process.env.OWK_STATE_HOME;
  delete process.env.OWK_STATE_HOME;
  io.atomic(path.join(base, 'workflow/runtime-store.json'), { schema_version: '1.0', root: '../state' });
  assert.equal(storage.location(two).store_root, path.join(base, 'state'));
  io.atomic(path.join(base, 'workflow/runtime-store.json'), { schema_version: '1.0', root: '../two/sample/inside' });
  assert.throws(() => storage.location(two), /项目之外/);

  if (process.platform === 'darwin') {
    process.env.OWK_STATE_HOME = '/tmp/owk-mac-compat-test-state';
    const macLoc = storage.location(one);
    assert.ok(macLoc.store_root.startsWith('/private/tmp/'));
  }
  process.env.OWK_STATE_HOME = prev;

  console.log('PASS v3 external state isolation, read-only v2 archive coexistence, reference containment and macOS path handling');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
