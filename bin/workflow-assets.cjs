const fs = require('fs');
const path = require('path');

// Project-local configuration, runtime copies and journals are never distribution sources.
const WORKFLOW_ASSET_ROOTS = ['workflow/core', 'workflow/adapters'];

function isGeneratedWorkflowPath(rel) {
  const normalized = rel.split(path.sep).join('/');
  return !WORKFLOW_ASSET_ROOTS.some(root => normalized.startsWith(`${root}/`))
    || /(?:\.agent-workflow-new(?:-\d+)?(?:\.diff)?|\.owk-tmp-[^/]+)$/.test(normalized);
}

function listWorkflowAssets(root) {
  const files = [];
  function visit(directory) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        if (!isGeneratedWorkflowPath(rel)) files.push(rel);
      }
    }
  }
  for (const rel of WORKFLOW_ASSET_ROOTS) visit(path.join(root, rel));
  return files.sort();
}

module.exports = { WORKFLOW_ASSET_ROOTS, listWorkflowAssets, isGeneratedWorkflowPath };
