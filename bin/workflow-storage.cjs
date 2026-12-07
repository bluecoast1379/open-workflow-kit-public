const fs = require('fs');
const path = require('path');
const os = require('os');
const io = require('./workflow-io.cjs');

// Read-only external state resolution.
// v3 state lives under <runtimeRoot>/v3 so historical v2 tasks remain untouched
// as read-only archives without migration collisions.
function location(root) {
  root = fs.realpathSync(path.resolve(root));
  let directory = root;
  let settings;
  let base;
  while (true) {
    const file = path.join(directory, 'workflow/runtime-store.json');
    if (fs.existsSync(file)) {
      settings = io.readJson(file);
      base = path.dirname(file);
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (settings && (settings.schema_version !== '1.0' || typeof settings.root !== 'string' || !settings.root)) {
    throw new Error('runtime-store 需要 schema_version 1.0 和 root');
  }
  if (process.env.OWK_STATE_HOME && !path.isAbsolute(process.env.OWK_STATE_HOME)) {
    throw new Error('OWK_STATE_HOME 必须是绝对路径');
  }
  const rawStore = process.env.OWK_STATE_HOME
    || path.resolve(base || os.homedir(), settings?.root || '.local/state/open-workflow-kit');
  const store = io.assertSafeAbsolutePath(rawStore);
  const relative = path.relative(root, store);
  const container = settings?.allow_container === true
    && !fs.existsSync(path.join(root, '.git'))
    && base === path.join(root, 'workflow')
    && relative === '.workflow-state';
  if (!container && (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)))) {
    throw new Error('运行状态库必须位于目标项目之外');
  }
  const slugRoot = process.platform === 'win32' ? io.realPath(root) : root;
  const slug = `${path.basename(slugRoot).replace(/[^\p{L}\p{N}._-]/gu, '_')}-${io.hash(slugRoot).slice(0, 20)}`;
  const runtimeRoot = io.inside(store, slug);
  const v3Root = io.inside(runtimeRoot, 'v3');
  const worktreesRoot = io.inside(store, `worktrees/${slug}`);
  return {
    root,
    slug,
    store_root: store,
    runtimeRoot,
    v3Root,
    worktreesRoot,
    config_file: io.inside(runtimeRoot, 'project-config.json')
  };
}

function resolve(root) {
  const loc = location(root);
  const externalConfig = io.readJson(loc.config_file, {});
  const repoConfig = io.readJson(io.inside(loc.root, 'workflow/config.json'), {});
  const config = { schema_version: '3.0', artifacts_root: 'docs', ...externalConfig, ...repoConfig };
  const legacyV2Archive = ['tasks', 'active-task.json', 'knowledge.json'].some(name =>
    fs.existsSync(path.join(loc.runtimeRoot, name))
  );
  return {
    ...loc,
    config,
    mode: 'external-v3',
    legacy_v2_archive: legacyV2Archive
  };
}

function reference(p, relative) {
  io.inside(p.v3Root, relative);
  return `runtime:${io.portable(relative)}`;
}

function resolveReference(p, ref) {
  if (typeof ref !== 'string' || !ref) throw new Error('无效状态引用');
  if (ref.startsWith('runtime:')) return io.inside(p.v3Root, ref.slice(8));
  throw new Error(`日志或状态引用必须以 runtime: 开头: ${ref}`);
}

function resolveArtifact(p, ref, documents = null) {
  if (typeof ref !== 'string' || !ref) throw new Error('无效证据路径引用');
  if (ref.startsWith('runtime:')) return resolveReference(p, ref);
  if (ref.startsWith('docs:')) {
    const docs = documents || require('./workflow-documents.cjs').locate(p.root, p.config);
    const docsBase = docs.enabled ? docs.directory : io.inside(p.root, 'docs');
    return io.inside(docsBase, ref.slice(5));
  }
  if (path.isAbsolute(ref)) {
    const normalized = io.assertSafeAbsolutePath(ref);
    const docs = documents || require('./workflow-documents.cjs').locate(p.root, p.config);
    if (docs.enabled) {
      const relDocs = path.relative(docs.directory, normalized);
      if (relDocs && relDocs !== '..' && !relDocs.startsWith(`..${path.sep}`) && !path.isAbsolute(relDocs)) {
        return io.inside(docs.directory, relDocs);
      }
    }
    const relV3 = path.relative(p.v3Root, normalized);
    if (relV3 && relV3 !== '..' && !relV3.startsWith(`..${path.sep}`) && !path.isAbsolute(relV3)) {
      return io.inside(p.v3Root, relV3);
    }
    return io.inside(p.root, normalized);
  }
  return io.inside(p.root, ref);
}

module.exports = {
  location,
  resolve,
  reference,
  resolveReference,
  resolveArtifact
};
