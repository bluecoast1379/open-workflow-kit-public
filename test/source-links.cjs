const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os');
const {spawnSync}=require('child_process');
const scan=require('../bin/release-secret-scan.cjs');
const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'owk-source-links-')));
const root=path.join(base,'repo');fs.mkdirSync(root);
function git(...args){const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
function commit(){git('add','.');git('commit','-qm','fixture');}
const token='gh'+'p_'+'synthetic1234'.repeat(4);
try{
 git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'target.txt'),'clean');
 fs.symlinkSync('target.txt',path.join(root,'alias.txt'));
 fs.symlinkSync('missing',path.join(root,'dangling.zip'));
 fs.symlinkSync('cycle-b',path.join(root,'cycle-a'));fs.symlinkSync('cycle-a',path.join(root,'cycle-b'));
 const outside=path.join(base,'outside.txt');fs.writeFileSync(outside,token);
 fs.symlinkSync(outside,path.join(root,'external'));commit();
 for(const mode of ['worktree','staged','history']){
  const r=scan.source(root,mode);assert.equal(r.passed,true);assert.equal(r.source_links.length,5);
  assert.ok(r.source_links.every(l=>/^[a-f0-9]{64}$/.test(l.sha256)&&l.target_contents_scanned===false));
 }
 // Targets are never implicitly opened, but tracked target contents must be scanned.
 fs.writeFileSync(path.join(root,'target.txt'),token);git('add','.');
 for(const mode of ['worktree','staged'])assert.equal(scan.source(root,mode).passed,false);
 commit();fs.writeFileSync(path.join(root,'target.txt'),'clean');commit();
 assert.equal(scan.source(root,'history').passed,false);
 // A secret in a dangling symlink's text is still a finding, never leaked in reports.
 fs.symlinkSync(token,path.join(root,'secret-link'));git('add','.');
 for(const mode of ['worktree','staged']){
  const r=scan.source(root,mode);assert.equal(r.passed,false);
  assert.ok(r.findings.some(f=>f.path==='secret-link'));assert.ok(!JSON.stringify(r).includes(token));
 }
 // The staged snapshot cannot be hidden by changing the working tree link.
 fs.unlinkSync(path.join(root,'secret-link'));fs.symlinkSync('safe',path.join(root,'secret-link'));
 assert.equal(scan.source(root,'worktree').passed,true);assert.equal(scan.source(root,'staged').passed,false);
 git('commit','-qm','secret link fixture');commit();
 assert.ok(scan.source(root,'history').findings.some(f=>f.path==='secret-link'));
 // Never traverse a swapped parent, or silently accept a gitlink/submodule.
 fs.mkdirSync(path.join(root,'dir'));fs.writeFileSync(path.join(root,'dir','tracked'),'safe');commit();
 fs.rmSync(path.join(root,'dir'),{recursive:true});fs.symlinkSync(base,path.join(root,'dir'));
 assert.throws(()=>scan.source(root,'worktree'),/符号链接/);
 git('update-index','--add','--cacheinfo','160000,'+git('rev-parse','HEAD')+',submodule');
 assert.throws(()=>scan.source(root,'staged'),/submodules/);
 // Final artifacts retain their strict no-link boundary, including safe links.
 const artifact=path.join(base,'artifact');fs.mkdirSync(artifact);fs.symlinkSync(outside,path.join(artifact,'alias'));
 assert.throws(()=>scan.artifact(artifact),/symbolic links/);
 console.log('PASS source symlink snapshots, dangling/cyclic/external links, secret text and targets, history, parent traversal, submodules and artifact rejection');
}finally{fs.rmSync(base,{recursive:true,force:true});}
