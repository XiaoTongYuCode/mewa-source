import test from "node:test";
import assert from "node:assert/strict";
import { Immer } from "immer";
import { cloneStateValue } from "./clone-state-value.js";

test("draft-bearing nested DTOs become independent data before drafts are revoked",()=>{
  const immutable=new Immer(),base={rows:[{id:"first",nested:{value:1}},{id:"second",nested:{value:2}}]};
  let dto!: {row:typeof base.rows[number];list:typeof base.rows;map:Map<string,typeof base.rows[number]>};
  const next=immutable.produce(base,draft=>{
    draft.rows[0].nested.value=3;
    dto=cloneStateValue({row:draft.rows[0],list:[draft.rows[1]],map:new Map([["a",draft.rows[0]]])});
  });
  assert.equal(dto.row.nested.value,3);assert.equal(dto.map.get("a")!.nested.value,3);
  dto.row.nested.value=99;assert.equal(next.rows[0].nested.value,3);
  assert.equal(next.rows[1],base.rows[1],"unchanged records remain structurally shared");
});
test("cloneStateValue preserves cycles, sparse arrays and structured-clone scalar types",()=>{
  const value:{self?:unknown;rows:unknown[];date:Date;error:Error;bytes:Uint8Array}={rows:new Array(3),date:new Date(10),error:new Error("message"),bytes:new Uint8Array([1,2])};
  value.self=value;value.rows[1]="middle";
  const copy=cloneStateValue(value);assert.equal(copy.self,copy);assert.equal(copy.rows.length,3);assert.equal(0 in copy.rows,false);
  assert.equal(copy.date.getTime(),10);assert.equal(copy.error.message,"message");assert.deepEqual(copy.bytes,value.bytes);
});
test("uncloneable values cannot silently become valid command DTOs",()=>{
  for(const value of [()=>{},new WeakMap(),new WeakSet(),Promise.resolve(1)]) assert.throws(()=>cloneStateValue({value}),/could not be cloned|could not clone/i);
});
