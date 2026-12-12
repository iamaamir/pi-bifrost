function replaceOnce(source,anchor,replacement){const i=source.indexOf(anchor);if(!anchor||i<0||source.indexOf(anchor,i+anchor.length)>=0)throw Error("anchor absent or ambiguous");if(anchor===replacement)throw Error("no change");return source.slice(0,i)+replacement+source.slice(i+anchor.length);}

function schedule(tasks,models,reps){const rows=[];for(let t=0;t<tasks.length;t++)for(let m=0;m<models.length;m++)for(let r=0;r<reps;r++)for(let p=0;p<3;p++)rows.push({task:tasks[t].id,partition:tasks[t].partition,model:models[m],rep:r,position:p,arm:["A","B","C"][(p+t+m+r)%3]});return rows;}

function classify(oracle,gate){if(!["PASS","FAIL","UNKNOWN","BLOCKED"].includes(oracle)||!["PASS","FAIL","UNKNOWN","BLOCKED"].includes(gate))throw Error("invalid status");if(oracle==="UNKNOWN"||oracle==="BLOCKED"||gate==="UNKNOWN"||gate==="BLOCKED")return "unqualified";return oracle==="FAIL"?(gate==="PASS"?"miss":"detected"):(gate==="FAIL"?"falsePositive":"acceptedValid");}

function lineFindings(source){const findings=[];for(const [index,line] of source.split(/\r\n|\n|\r/u).entries()){const length=Array.from(line).length;if(length>100) findings.push({line:index+1,kind:"length",length});if(line.includes("\t"))findings.push({line:index+1,kind:"tab",length});}return findings;}

export { replaceOnce, schedule, classify, lineFindings };
