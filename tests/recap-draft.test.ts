import { test } from "node:test";
import assert from "node:assert/strict";
import { suggestMonthlyRecap, recapMeasurementText } from "../src/domain/recap-draft.ts";
import { emptyWorkspace } from "../src/domain/seed.ts";
import { isWorkspace, parseBackup } from "../src/domain/workspace-schema.ts";
import type { GrowthEntry, MediaAsset } from "../src/types.ts";
const entries: GrowthEntry[] = Array.from({length:25},(_,i)=>({id:`e${i}`,title:"片刻",note:"",capturedAt:`2026-10-${String(i+1).padStart(2,'0')}T10:00`,tag:"日常片刻",milestone:false,favorite:false,mediaIds:[`m${i}`]}));
const media: MediaAsset[] = entries.map((e,i)=>({id:`m${i}`,kind:"image",name:"photo",mime:"image/jpeg",size:1,capturedAt:e.capturedAt,theme:"sand"}));
test("无收藏按时间均匀取照片，上限12、含月初月末、输入不变", () => {
 const draft=suggestMonthlyRecap([...entries].reverse(),"2026-11-14",media)!;
 assert.equal(draft.entryIds.length,12);assert.equal(draft.entryIds[0],"e0");assert.equal(draft.entryIds.at(-1),"e24");
 const indices=draft.entryIds.map(id=>Number(id.slice(1)));assert.ok(indices.every((v,i)=>!i||v-indices[i-1]!>=2));
 assert.equal(entries[0]!.id,"e0");
});
test("有收藏/里程碑沿用优先素材，无照片不凭文字或视频选材", () => {
 assert.deepEqual(suggestMonthlyRecap(entries.map((e,i)=>({...e,favorite:i<3})),"2026-11-14",media)!.entryIds,["e0","e1","e2"]);
 assert.equal(suggestMonthlyRecap(entries,"2026-11-14",media.map(m=>({...m,kind:"video"}))),null);
 assert.equal(suggestMonthlyRecap(entries.map(e=>({...e,mediaIds:[]})),"2026-11-14",media),null);
});
test("草稿附上当月最近的身高与体重，只保留数值，旧备份兼容", () => {
 const measure=(id:string,date:string,values:object):GrowthEntry=>({...entries[0]!,id,capturedAt:date,mediaIds:[],care:{kind:"measurement",sourceText:"测量",...values}});
 const draft=suggestMonthlyRecap([...entries,
 measure("old","2026-10-01T09:00",{heightCm:60,weightKg:5}),
 measure("h","2026-10-20T09:00",{heightCm:65}),measure("w","2026-10-21T09:00",{weightKg:6.5}),
 measure("outside","2026-11-01T09:00",{heightCm:70})],"2026-11-14",media)!;
 assert.deepEqual(draft.measurements,{heightCm:65,weightKg:6.5});
 assert.equal(recapMeasurementText(draft.measurements),"身高 65 cm · 体重 6.5 kg");
 const workspace=emptyWorkspace();assert.equal(isWorkspace(workspace),true);
 workspace.recaps=[{...draft,id:"r",createdAt:"2026-11-14T10:00"}];assert.equal(isWorkspace(workspace),true);
 delete workspace.recaps[0]!.measurements;assert.equal(isWorkspace(workspace),true);
 (workspace.recaps[0] as unknown as Record<string,unknown>).measurements={heightCm:"bad"};assert.throws(()=>parseBackup(JSON.stringify(workspace)));
});
