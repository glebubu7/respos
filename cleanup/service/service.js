'use strict';
var Service=require('webos-service');
var fs=require('fs');
var path=require('path');
var service=new Service('io.github.pustal.prosperlgtv.service');
var TARGETS=['/media/internal/respos','/media/internal/respos-epg'];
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
  var item={path:dir,exists:false,deleted:false,error:null};
  try{
   if(fs.existsSync(dir)){item.exists=true;removeTree(dir);item.deleted=!fs.existsSync(dir);}
  }catch(e){item.error=(e&&e.code?e.code+': ':'')+(e&&e.message?e.message:String(e));}
  results.push(item);
 });
 message.respond({returnValue:true,results:results});
});
