#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const root = process.argv[2] === '--root' ? path.resolve(process.argv[3]) : fs.existsSync(path.resolve(__dirname,'../workflow/core')) ? path.resolve(__dirname,'..') : path.resolve(__dirname,'../..');
const catalog = JSON.parse(fs.readFileSync(path.join(root,'workflow/core/capability-map.json'),'utf8'));
if (catalog.schema_version !== '3.0' || catalog.activation !== 'actual_effects_or_explicit_requirements') throw new Error('能力索引版本或激活方式无效');
for (const [id, rel] of Object.entries(catalog.documents)) {
  if (rel !== `workflow/core/capabilities/${id}.md` || !/^[a-z]+(?:-[a-z]+)*$/.test(id)) throw new Error(`能力路径无效: ${id}`);
  if (!fs.statSync(path.join(root,rel)).isFile()) throw new Error(`缺少能力: ${id}`);
}
for (const [effect, ids] of Object.entries(catalog.effects)) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error(`能力映射无效: ${effect}`);
  for (const id of ids) if (!catalog.documents[id]) throw new Error(`未知能力映射: ${effect}/${id}`);
}
for (const name of fs.readdirSync(path.join(root,'workflow/core/capabilities'))) {
  if (name !== 'README.md' && !catalog.documents[name.replace(/\.md$/,'')]) throw new Error(`孤立能力文档: ${name}`);
}
console.log(`Capability catalog passed: ${Object.keys(catalog.documents).length} on-demand references.`);
