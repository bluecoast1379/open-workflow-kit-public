const fs = require('fs');
const path = require('path');
const io = require('./workflow-io.cjs');

function component(value, label) {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._+-]{0,119}$/u.test(value)) {
    throw new Error(`${label} 必须是安全的目录名`);
  }
  return value;
}

function projectVersion(root) {
  const pkg = io.readJson(path.join(root, 'package.json'), {});
  if (pkg.version) return pkg.version;
  const py = path.join(root, 'pyproject.toml');
  if (fs.existsSync(py)) {
    const section = fs.readFileSync(py, 'utf8').match(/^\[project\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m);
    const match = section?.[1].match(/^version\s*=\s*["']([^"']+)["']/m);
    if (match) return match[1];
  }
  const cargo = path.join(root, 'Cargo.toml');
  if (fs.existsSync(cargo)) {
    const section = fs.readFileSync(cargo, 'utf8').match(/^\[package\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m);
    const match = section?.[1].match(/^version\s*=\s*["']([^"']+)["']/m);
    if (match) return match[1];
  }
  throw new Error('无法确定文档版本；请在 storage 返回的 config_file 中用 document_store.version 明确指定目标版本');
}

function policy(root, config = {}) {
  if (config.document_store === false) return null;
  let directory = root;
  let found;
  while (true) {
    const file = path.join(directory, 'workflow/document-store.json');
    if (fs.existsSync(file)) {
      found = { ...io.readJson(file), base: path.dirname(file) };
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (config.document_store !== undefined) {
    if (!config.document_store || typeof config.document_store !== 'object' || Array.isArray(config.document_store)) {
      throw new Error('document_store 必须是对象或 false');
    }
    found = { ...found, ...config.document_store, base: config.document_store.root ? root : found?.base };
  }
  return found || null;
}

function locate(root, config = {}, binding) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const settings = policy(realRoot, config);
  if (!settings) {
    return {
      enabled: false,
      project_root: realRoot,
      docs_root: io.inside(realRoot, 'docs'),
      artifacts_root: io.inside(realRoot, config.artifacts_root || 'docs')
    };
  }
  if (typeof settings.root !== 'string' || !settings.root) throw new Error('document_store.root 不能为空');
  const store = io.assertSafeAbsolutePath(path.resolve(settings.base || realRoot, settings.root));
  if (!fs.existsSync(path.join(store, '.git'))) throw new Error(`文档仓库未初始化: ${store}`);
  const relation = path.relative(realRoot, store);
  if (!relation || (!relation.startsWith(`..${path.sep}`) && relation !== '..' && !path.isAbsolute(relation))) {
    throw new Error('文档仓库必须位于代码项目之外');
  }
  const repository = component(binding?.repository || settings.repository || path.basename(realRoot), 'repository');
  const version = component(String(binding?.version || settings.version || projectVersion(realRoot)).replace(/^v(?=\d)/, ''), 'version');
  const directory = io.inside(store, `${repository}-v${version}`);
  return {
    enabled: true,
    project_root: realRoot,
    store_root: store,
    repository,
    version,
    directory,
    docs_root: io.inside(directory, 'docs'),
    artifacts_root: io.inside(directory, config.artifacts_root || 'docs')
  };
}

module.exports = { locate };
