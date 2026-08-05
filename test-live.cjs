// LIVE test of the real job engine against real YouTube (currently throttling us).
global.self = global;
var store = {}; var listeners = { message: [] };
global.importScripts = function(){ [].slice.call(arguments).forEach(function(f){ require('./'+f); }); };
global.chrome = {
  storage:{ local:{
    get:function(k,cb){ var o={}; (Array.isArray(k)?k:[k]).forEach(x=>o[x]=store[x]); setTimeout(()=>cb(o),1); },
    set:function(obj,cb){ setTimeout(()=>{ Object.assign(store,obj); cb&&cb(); },1); } }},
  alarms:{ create:function(){}, clear:function(){}, onAlarm:{ addListener:function(){} } },
  runtime:{ onMessage:{ addListener:function(fn){ listeners.message.push(fn); } }, onStartup:{ addListener:function(){} }, onInstalled:{ addListener:function(){} }, lastError:null },
  commands:{ onCommand:{ addListener:function(){} } },
  tabs:{ onUpdated:{ addListener:function(){}, removeListener:function(){} } }, scripting:{}
};
require('./core.js'); require('./library.js'); require('./background.js');
const YT = global.YTTG;
function fire(m){ return new Promise(function(res){ var d=false; listeners.message.forEach(function(fn){ if(d)return; fn(m,{},function(r){ d=true;res(r); }); }); }); }
function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }
(async()=>{
  const t0 = Date.now();
  const list = await YT.listChannelUploads("https://www.youtube.com/@veritasium", 15);
  console.log("enumerated", list.length, "in", Date.now()-t0, "ms");
  await fire({ action:"startBatchGrab", videoIds: list.map(v=>v.videoId), folderName: "Veritasium" });
  let job, lastLog = 0;
  const t1 = Date.now();
  do {
    await sleep(1000);
    job = await fire({ action:"getGrabStatus" });
    if (job && Date.now()-lastLog > 5000) {
      lastLog = Date.now();
      console.log("  progress:", job.done+"/"+job.total, "ok:"+job.okIds.length, "fail:"+job.failIds.length, job.throttled?"[THROTTLED]":"");
    }
  } while (job && job.running && Date.now()-t1 < 480000);
  const secs = Math.round((Date.now()-t1)/1000);
  console.log("FINISHED in", secs+"s:", job.okIds.length, "ok /", job.failIds.length, "fail of", job.total);
  const exp = await fire({ action:"exportJob" });
  console.log("export:", exp.count, "transcripts,", Math.round(exp.text.length/1024), "KB");
  console.log(job.okIds.length >= 13 ? "PASS — grabber succeeds even while throttled" : "CHECK — high failure rate");
})();
