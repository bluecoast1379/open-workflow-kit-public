const fs=require('fs');
const path=require('path');

function selectCapabilities(context,root) {
  const candidates=root?[path.join(root,'workflow/core/capability-map.json')]:[path.resolve(__dirname,'../workflow/core/capability-map.json'),path.resolve(__dirname,'../core/capability-map.json')];
  const file=candidates.find(file=>fs.existsSync(file));if(!file)throw new Error('找不到轻量能力索引');
  const catalog=JSON.parse(fs.readFileSync(file,'utf8'));
  const selected=new Map();
  for(const effect of context.effects || [])for(const id of catalog.effects[effect] || [])selected.set(id,{id,required:false,reason:`实际影响: ${effect}`});
  for(const id of context.requested || [])selected.set(id,{id,required:false,reason:'用户请求的专门能力'});
  for(const id of context.required || [])selected.set(id,{id,required:true,reason:'当前验收或适用政策明确要求'});
  for(const item of selected.values()) {
    if(!catalog.documents[item.id])throw new Error(`未知 capability: ${item.id}`);
    item.reference=catalog.documents[item.id];item.mode='domain-guidance';
  }
  return [...selected.values()];
}
module.exports={selectCapabilities};
