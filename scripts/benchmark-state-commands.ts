/** CPU-only benchmark: one changed row among 10,000 historical messages. No service connections. */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createSeed, type Database } from "../server/seed.js";
import { createStateCommands } from "../server/state-commands.js";
import { captureDatabaseProjection, diffDatabaseProjection } from "../server/database-projection.js";

const count=Number(process.env.MEWA_PERF_MESSAGE_COUNT??10000),iterations=Number(process.env.MEWA_PERF_ITERATIONS??20);
if(!Number.isInteger(count)||count<2||count>100000||!Number.isInteger(iterations)||iterations<2||iterations>1000)throw new Error("Invalid benchmark dimensions");
const seed=createSeed();seed.revision=1;
seed.messages=Array.from({length:count},(_,i)=>({id:`message-${i}`,conversationId:"direct-corn",senderId:i%2?"corn":"me",text:`record ${i} `+"historical content ".repeat(40),createdAt:new Date(1_700_000_000_000+i).toISOString(),reactions:{}}));
const stats=(values:number[])=>{const sorted=values.slice().sort((a,b)=>a-b);return {p50_ms:sorted[Math.floor(sorted.length*0.5)],p95_ms:sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*0.95)-1)]};};
let old:Database=seed,oldProjection=captureDatabaseProjection(old);
const fullClone:number[]=[],oldCapture:number[]=[],oldTotal:number[]=[];
for(let i=0;i<iterations;i++){
  // No evidence field in this fixture: native structuredClone is the exact
  // pre-COW mutable-state baseline, without new draft-normalization overhead.
  const started=performance.now(),draft=structuredClone(old),cloned=performance.now();
  draft.messages[Math.floor(count/2)].text=`changed ${i}`;draft.revision=old.revision!+1;
  const projection=captureDatabaseProjection(draft),delta=diffDatabaseProjection(oldProjection,projection);
  assert.equal(delta.tables.messages.upserts.length,1);
  fullClone.push(cloned-started);oldCapture.push(performance.now()-cloned);oldTotal.push(performance.now()-started);
  old=draft;oldProjection=projection;
}
let projection:ReturnType<typeof captureDatabaseProjection>;
const capture:number[]=[],total:number[]=[],reused:number[]=[];
let bytes=0;
const commands=createStateCommands({initial:seed,adapter:{async acquire(){return async()=>{};},async loadIfChanged(){return undefined;},async persist(draft){
  const started=performance.now(),next=captureDatabaseProjection(draft),delta=diffDatabaseProjection(projection,next);
  capture.push(performance.now()-started);bytes=Buffer.byteLength(JSON.stringify(delta));
  reused.push([...next.tables.messages].filter(([key,row])=>projection.tables.messages.get(key)===row).length);
  assert.equal(delta.tables.messages.upserts.length,1);projection=next;
}}});
projection=captureDatabaseProjection(commands.snapshot() as Database);
for(let i=0;i<iterations;i++){
  const before=commands.snapshot(),started=performance.now();
  await commands.mutate(db=>{db.messages[Math.floor(count/2)].text=`changed ${i}`;commands.markDirty();});
  total.push(performance.now()-started);assert.equal(commands.snapshot().messages[0],before.messages[0]);
}
await commands.close();
console.log(JSON.stringify({benchmark:"10k message single-row command CPU",node:process.version,message_count:count,iterations,snapshot_bytes:Buffer.byteLength(JSON.stringify(seed)),delta_bytes:bytes,
  previous:{clone:stats(fullClone),capture_and_diff:stats(oldCapture),total:stats(oldTotal)},copy_on_write:{capture_and_diff:stats(capture),total:stats(total),unchanged_encoded_rows:Math.min(...reused)},
  limitation:"Array shallow copy, validation and projection key enumeration remain linear; unchanged message bodies are not cloned or re-encoded. CPU-only, no PG or HTTP SLO."},null,2));
