#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const {loadCommandManifest} = require('./command-manifest.cjs');
const root = process.argv[2] === '--root' ? path.resolve(process.argv[3]) : fs.existsSync(path.resolve(__dirname,'../workflow/core')) ? path.resolve(__dirname,'..') : path.resolve(__dirname,'../..');
const forbidden = /(?:^|\/)(?:legacy|policy-packs|rules|definition-to-done|prototype-targets)(?:\/|$)|(?:completion-core|check-completion|completion-contract|execution-permit|ledger-anchor|sign-execution|sign-ledger|run-until-done|evaluate-dod|generate-done-cockpit|check-rule-catalog|check-definition-system|install-baselines-v1|owk-task|workflow-task|workflow-runtime|workflow-evals|workflow-knowledge|export-editable-prototype|render-html-prototype|render-figma-bundle|render-sketch-document|render-axure-handoff|deterministic-zip|check-prototype-tokens)/;
function walk(dir) {
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry => entry.isDirectory() ? walk(path.join(dir,entry.name)) : [path.join(dir,entry.name)]);
}
const files=walk(path.join(root,'workflow'));
const runtimeRoot=fs.existsSync(path.join(root,'bin'))?path.join(root,'bin'):path.join(root,'workflow/bin');
files.push(...walk(runtimeRoot));
for (const file of files) if (forbidden.test(path.relative(root,file).split(path.sep).join('/'))) throw new Error(`安装内容包含已移除架构: ${path.relative(root,file)}`);
const manifest=loadCommandManifest(path.join(root,'workflow/core/command-manifest.yaml'));
const expected=['wf-plan','wf-design','wf-build','wf-test','wf-deploy','wf-maintain'].sort();
if (JSON.stringify(manifest.commands.map(c=>c.id).sort())!==JSON.stringify(expected)) throw new Error('需要且仅需要六个入口');
const packageFile=path.join(root,'package.json');
if(fs.existsSync(packageFile)) {
  const pkg=JSON.parse(fs.readFileSync(packageFile,'utf8'));
  if(pkg.name==='open-workflow-kit')for(const [name,rel] of Object.entries(pkg.bin)) {
    if((name !== 'open-workflow' && !name.startsWith('open-workflow-')) || forbidden.test(rel) || !fs.existsSync(path.join(root,rel)))throw new Error(`无效公开 CLI: ${name}`);
  }
}
console.log('Architecture check passed: six commands, current runtime only.');
