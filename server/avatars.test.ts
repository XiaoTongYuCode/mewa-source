import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { createAttachmentStore } from './attachments.js';
import { saveAvatar, AVATAR_SIZE, MAX_AVATAR_BYTES } from './avatars.js';

function fixture(t: { after(fn: () => void): void }) {
  const directory=mkdtempSync(join(tmpdir(),'mewa-avatar-test-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return createAttachmentStore({directory});
}
const url=(data:Buffer,type='png')=>`data:image/${type};base64,${data.toString('base64')}`;

test('PNG, JPEG, WebP and GIF are reencoded as bounded square WebP files with no metadata', async t=>{
  const store=fixture(t);
  for(const format of ['png','jpeg','webp','gif'] as const){
    const input=await sharp({create:{width:800,height:600,channels:4,background:{r:80,g:160,b:240,alpha:0.6}}}).withMetadata().toFormat(format).toBuffer();
    const saved=await saveAvatar(store,'alice',url(input,format));
    const output=store.read(saved.id), metadata=await sharp(output.data).metadata();
    assert.equal(output.headers['Content-Type'],'image/webp');
    assert.match(output.headers['Content-Disposition'],/avatar\.webp/);
    assert.equal(metadata.format,'webp');assert.equal(metadata.width,AVATAR_SIZE);assert.equal(metadata.height,AVATAR_SIZE);
    assert.equal(metadata.exif,undefined);assert.equal(metadata.icc,undefined);assert.equal(metadata.orientation,undefined);
    assert.ok(output.bytes<=MAX_AVATAR_BYTES);assert.equal(saved.attachment.name,'avatar.webp');
    if(format==='png')assert.equal(metadata.hasAlpha,true);
  }
});

test('camera orientation is applied to real pixels before the center crop', async t=>{
  const store=fixture(t), pixels=Buffer.alloc(120*60*3);
  for(let y=0;y<60;y++)for(let x=0;x<120;x++)pixels[(y*120+x)*3+(x<60?0:2)]=255;
  const input=await sharp(pixels,{raw:{width:120,height:60,channels:3}}).jpeg().withMetadata({orientation:6}).toBuffer();
  const saved=await saveAvatar(store,'alice',url(input,'jpeg'));
  const {data,info}=await sharp(store.read(saved.id).data).raw().toBuffer({resolveWithObject:true});
  const top=(64*info.width+256)*info.channels, bottom=(448*info.width+256)*info.channels;
  assert.ok(data[top]>data[top+2]+150,'red half rotates to the top');
  assert.ok(data[bottom+2]>data[bottom]+150,'blue half rotates to the bottom');
});

test('a detailed upload is compressed and animated uploads become one static frame', async t=>{
  const store=fixture(t);
  const input=await sharp(randomBytes(768*768*3),{raw:{width:768,height:768,channels:3}}).png().toBuffer();
  const saved=await saveAvatar(store,'alice',url(input));
  assert.ok(saved.bytes<input.length/3);assert.ok(saved.bytes<=MAX_AVATAR_BYTES);
  const frames=Buffer.concat([Buffer.alloc(16*16*3,200),Buffer.alloc(16*16*3,50)]);
  const gif=await sharp(frames,{raw:{width:16,height:32,channels:3,pageHeight:16}}).gif({delay:[100,100],loop:0}).toBuffer();
  assert.equal((await sharp(gif).metadata()).pages,2);
  const still=await saveAvatar(store,'alice',url(gif,'gif'));
  const metadata=await sharp(store.read(still.id).data).metadata();
  assert.ok(!metadata.pages||metadata.pages===1);assert.equal(metadata.height,512);
});

test('corrupt pixels, disguised SVG, huge dimensions and invalid base64 never enter storage', async t=>{
  const store=fixture(t);
  const tooManyPixels=await sharp({create:{width:6000,height:6000,channels:3,background:'white'}}).png().toBuffer();
  for(const image of [url(Buffer.from([137,80,78,71,13,10,26,10])),url(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')),url(tooManyPixels),'data:image/png;base64,AB==']){
    await assert.rejects(saveAvatar(store,'alice',image),error=>(error as {status:number}).status===400);
  }
  assert.equal(store.usage('alice').files,0);
});
