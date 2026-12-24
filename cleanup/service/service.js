'use strict';
var Service=require('webos-service');
var fs=require('fs');
var path=require('path');
var service=new Service('io.github.pustal.prosperlgtv.service');
var TARGETS=['/media/internal/respos','/media/internal/respos-epg'];
function statInfo(p){
 try{var s=fs.lstatSync(p);return {uid:s.uid,gid:s.gid,mode:(s.mode&4095).toString(8),isDirectory:s.isDirectory(),isSymlink:s.isSymbolicLink()};}
 catch(e){return {error:(e.code||'')+': '+e.message};}
}
function removeTree(p){
 var st=fs.lstatSync(p);
 if(st.isDirectory()&&!st.isSymbolicLink()){
  fs.readdirSync(p).forEach(function(n){removeTree(path.join(p,n));});
  fs.rmdirSync(p);
 }else{fs.unlinkSync(p);}
}
service.register('cleanup',function(message){
 var results=[];
 TARGETS.forEach(function(dir){
  var item={path:dir,exists:false,deleted:false,owner:statInfo(dir),error:null};
  try{
   if(fs.existsSync(dir)){item.exists=true;removeTree(dir);item.deleted=!fs.existsSync(dir);}
  }catch(e){item.error=(e&&e.code?e.code+': ':'')+(e&&e.message?e.message:String(e));}
  results.push(item);
 });
 message.respond({returnValue:true,process:{uid:typeof process.getuid==='function'?process.getuid():null,gid:typeof process.getgid==='function'?process.getgid():null},results:results});
});
