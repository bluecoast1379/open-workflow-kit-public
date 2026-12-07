const fs=require('fs'),os=require('os'),path=require('path');
if(!process.env.OWK_STATE_HOME){const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'owk-test-state-')));process.env.OWK_STATE_HOME=root;process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));}
