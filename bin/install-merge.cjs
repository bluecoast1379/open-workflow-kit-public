const registryCache = new Map();
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const io = require('./workflow-io.cjs');

function edits(base,value) {
  if(base.join('')===value.join(''))return [];
  // Bound merge work. Large/conflicting user edits are preserved as proposals.
  if(base.length*value.length>8000000)return null;
  const width=value.length+1,table=new Uint32Array((base.length+1)*width);
  for(let i=base.length-1;i>=0;i--)for(let j=value.length-1;j>=0;j--)table[i*width+j]=base[i]===value[j]?table[(i+1)*width+j+1]+1:Math.max(table[(i+1)*width+j],table[i*width+j+1]);
  let i=0,j=0,start=null,replacement=[],result=[];
  function flush(){if(start!==null){result.push({start,end:i,lines:replacement});start=null;replacement=[];}}
  while(i<base.length || j<value.length) {
    if(i<base.length && j<value.length && base[i]===value[j]){flush();i++;j++;}
    else {if(start===null)start=i;if(j<value.length && (i===base.length || table[i*width+j+1]>=table[(i+1)*width+j]))replacement.push(value[j++]);else i++;}
  }
  flush();return result;
}
function split(text){return text.match(/[^\n]*\n|[^\n]+$/g)||[];}
function merge(base,current,next) {
  if(current.equals(base))return next;
  if(next.equals(base) || current.equals(next))return current;
  if([base,current,next].some(b=>b.includes(0)))return null;
  const lines=split(base.toString('utf8')),ours=edits(lines,split(current.toString('utf8'))),theirs=edits(lines,split(next.toString('utf8')));
  if(!ours || !theirs)return null;
  const all=[...ours];
  for(const change of theirs) {
    const conflict=ours.find(own=>own.start===change.start || (own.start<change.end && change.start<own.end) || (own.start===own.end && own.start>change.start && own.start<change.end) || (change.start===change.end && change.start>own.start && change.start<own.end));
    if(conflict){if(io.hash(conflict)!==io.hash(change))return null;}
    else all.push(change);
  }
  let position=0,output=[];
  for(const change of all.sort((a,b)=>a.start-b.start || a.end-b.end)){output.push(...lines.slice(position,change.start),...change.lines);position=change.end;}
  output.push(...lines.slice(position));return Buffer.from(output.join(''));
}
function registry(target){
  const file=path.join(target,'workflow/.open-workflow-kit-install.json');
  if(!fs.existsSync(file))return {};
  const stat=fs.statSync(file,{bigint:true}),key=`${stat.mtimeNs}:${stat.size}`;
  const cached=registryCache.get(file);if(cached?.key===key)return cached.value;
  const value=io.readJson(file);if(value.schema_version!=='3.0')throw new Error('安装记录不支持此版本（需要 schema_version 3.0）；请清理旧工作流安装元数据后重新安装 v3，不提供历史架构迁移（外部 .workflow-state 历史任务保持只读归档）');registryCache.set(file,{key,value});return value;
}
function baseline(target,rel,current) {
  const installed=registry(target),record=installed.files?.[rel];
  if(record?.base_content){const bytes=zlib.inflateSync(Buffer.from(record.base_content,'base64'));if(io.hash(bytes)!==record.generated_sha256)throw new Error(`安装基线损坏: ${rel}`);return bytes;}

  return null;
}
function isUnmodifiedManaged(target,file) {
  const rel=io.portable(path.relative(target,file));
  let current;try{current=fs.readFileSync(file);}catch{return false;}
  const record=registry(target).files?.[rel];
  if(record)return record.generated_sha256===io.hash(current) && !record.has_user_changes;
  return false;
}
function record(generated,installed) {return {generated_sha256:io.hash(generated),installed_sha256:io.hash(installed),has_user_changes:!generated.equals(installed),base_content:zlib.deflateSync(generated).toString('base64')};}
module.exports={merge,edits,baseline,registry,record,isUnmodifiedManaged};
