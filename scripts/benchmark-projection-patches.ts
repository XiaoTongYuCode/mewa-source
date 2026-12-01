/** CPU-only comparison; no database/network. Run after concurrent acceptance loads. */
import assert from "node:assert/strict";
import { Immer, enablePatches } from "immer";
import { createSeed } from "../server/seed.js";
import { freezeStateValue } from "../server/database-snapshot.js";
import { captureDatabaseProjection, diffDatabaseProjection, prepareDatabaseProjectionDelta } from "../server/database-projection.js";
enablePatches();
const sizes=(process.env.MEWA_PERF_MESSAGE_COUNTS??"1000,10000,100000").split(",").map(Number), iterations=Number(process.env.MEWA_PERF_ITERATIONS??10);
const autoFreeze=process.env.MEWA_PERF_IMMER_AUTO_FREEZE!=="false";
assert(sizes.every(n=>Number.isSafeInteger(n)&&n>=2&&n<=100000));assert(Number.isSafeInteger(iterations)&&iterations>=2&&iterations<=100);
const stats=(values:number[])=>{const sorted=values.toSorted((a,b)=>a-b);return{p50_ms:sorted[Math.floor(sorted.length/2)],p95_ms:sorted[Math.ceil(sorted.length*.95)-1]};};
const samples=[];
for(const count of sizes){
  const seed=createSeed();seed.revision=1;seed.messages=Array.from({length:count},(_,i)=>({...seed.messages[0],id:`message-${i}`,text:`metadata ${i}`}));
  let base=freezeStateValue(seed),index=captureDatabaseProjection(base);const immutable=new Immer({autoFreeze});
  const cow:number[]=[],full:number[]=[],selected:number[]=[],wire:number[]=[];
  for(let i=0;i<iterations;i++){
    const start=performance.now();const[next,patches]=immutable.produceWithPatches(base,draft=>{if(i%2)draft.messages.push({...draft.messages[0],id:`appended-${i}`});else draft.messages[Math.floor(count/2)].text=`changed ${i}`;draft.revision!++;});
    freezeStateValue(next);cow.push(performance.now()-start);
    const fullStart=performance.now();const projection=captureDatabaseProjection(next),oracle=diffDatabaseProjection(index,projection);full.push(performance.now()-fullStart);
    const partialStart=performance.now();const prepared=prepareDatabaseProjectionDelta(index,next,{base,patches});selected.push(performance.now()-partialStart);
    assert.deepEqual(prepared.delta,oracle);assert.equal(prepared.delta.tables.messages.upserts.length,1);wire.push(Buffer.byteLength(JSON.stringify(prepared.delta)));
    index=prepared.accept();base=next;
  }
  samples.push({messages:count,iterations,produce_patches_and_freeze:stats(cow),full_capture_diff:stats(full),selected_projection_diff:stats(selected),max_wire_bytes:Math.max(...wire)});
}
console.log(JSON.stringify({node:process.version,auto_freeze:autoFreeze,explicit_deep_freeze:true,samples,limits:"CPU-only exact oracle comparison. Alternates edit and append; initial capture excluded. Immer array copy/patch generation and freezing still scale with changed array length; changed operational/map collections reconcile as a unit. No PG/HTTP/resource SLO claim."},null,2));
