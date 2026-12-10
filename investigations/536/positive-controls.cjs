const { spawn } = require("node:child_process");
const fs = require("node:fs");
const mode = process.argv[2];
const code = "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));" +
  (mode === "child-stall" ? "process.on('exit',()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2300));" : "");
const child = spawn(process.execPath, ["-e",code,"--","--mode","rpc"],{stdio:["pipe","pipe","pipe"]});
let info;
const closed=new Promise(resolve=>child.once("close",(code,signal)=>{info={code,signal};resolve();}));
setTimeout(async()=>{
  child.stdin.end();
  const deadline=new Promise(resolve=>setTimeout(resolve,2000));
  if(mode==="parent-stall") {
    setTimeout(()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2300),25);
  }
  await Promise.race([closed,deadline]);
  if(!info){child.kill("SIGKILL");await closed;}
  console.log(JSON.stringify({mode,info}));
  if(mode==="child-stall" ? info.signal!=="SIGKILL" : info.code!==0) process.exitCode=1;
},150);
