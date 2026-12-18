/** @jest-environment jsdom */
import { installAvatarBridge, avatarChannels, type PreloadPorts } from './preload'
import type { TextureMessage } from './mainTexture'
import { ABGR8888 } from '../voice/localMediaProtocol'
import type { ImportedVideo } from './textureReceiver'
const submit=jest.fn(),dispose=jest.fn(),resize=jest.fn(),checkReady=jest.fn()
const defaultIpc={on:jest.fn(),removeListener:jest.fn(),send:jest.fn(),invoke:jest.fn(async()=>{})},defaultShared={setSharedTextureReceiver:jest.fn()},expose=jest.fn()
jest.mock('electron',()=>({ipcRenderer:defaultIpc,sharedTexture:defaultShared,contextBridge:{exposeInMainWorld:expose}}),{virtual:true})
jest.mock('./webglCover',()=>({WebGLCover:jest.fn().mockImplementation(()=>({checkReady:()=>checkReady(),submit:(...args:unknown[])=>submit(...args),dispose:()=>dispose(),resize:(...args:unknown[])=>resize(...args)}))}))
const target={sessionId:'dh',generation:'g',attachment:'a'}
const layout={allocation:7n,width:4,height:3,fourcc:ABGR8888,stride:16n,offset:0n,modifier:0n,extent:48n,rowOrigin:1,colorSpace:1,sampleRate:16000,channels:1,sampleFormat:1}
const layouts=[layout,{...layout,allocation:8n}] as const
function fixture(options?: Pick<PreloadPorts, "monotonicNs" | "diagnostics">){
 const handlers=new Map<string,Function>(),messages:[string,any][]=[];let receive!:(data:{importedSharedTexture:ImportedVideo},message:TextureMessage)=>Promise<void>
 const ports:PreloadPorts={diagnostics:options?.diagnostics,monotonicNs:options?.monotonicNs,ipc:{on:(channel,callback)=>{handlers.set(channel,callback)},removeListener:channel=>{handlers.delete(channel)},send:(channel,payload)=>{messages.push([channel,payload])}},sharedTexture:{setSharedTextureReceiver:callback=>{receive=callback}}}
 const canvas = document.createElement('canvas')
 const bridge=installAvatarBridge(canvas,ports)
 const retired = () => new Promise<void>(resolve => {
   const send = ports.ipc.send
   ports.ipc.send = (channel, payload) => { send(channel, payload); if (channel === avatarChannels.retired) resolve() }
   handlers.get(avatarChannels.retire)!(null,target)
 })
 const close=jest.fn(),release=jest.fn(),frame={displayWidth:4,displayHeight:3,close} as unknown as VideoFrame
 const imported={getVideoFrame:()=>frame,release}
 return {bridge,canvas,retired,handlers,messages,close,release,imported,receive:(sequence:bigint,generation='g',allocation=7n,samplePosition?:bigint)=>receive({importedSharedTexture:imported},{identity:{...target,generation,allocation,sequence},rowOrigin:1,...(samplePosition!==undefined?{samplePosition}:{})})}
}
beforeEach(()=>{submit.mockReset();dispose.mockReset();resize.mockReset();checkReady.mockReset();defaultIpc.on.mockClear();defaultIpc.invoke.mockClear();expose.mockClear();defaultShared.setSharedTextureReceiver.mockClear()})
it('window bridge owns the hidden receiver and moves its same-avatar cover without another native attachment',async()=>{
 let observe!: (entries: {contentRect:{width:number,height:number}}[])=>void
 ;(globalThis as any).ResizeObserver=class {constructor(callback:typeof observe){observe=callback}observe(){}disconnect(){}}
 const one=document.createElement('div'),two=document.createElement('div');one.id='one';two.id='two';document.body.append(one,two)
 installAvatarBridge();const bridge=expose.mock.calls[0][1]
 bridge.mount('#one','avatar');const canvas=one.querySelector('canvas')!;expect(canvas.style.visibility).toBe('hidden')
 await bridge.attach({conversationSessionId:'voice',dh2dSessionId:'dh',generation:'g',attachment:'a',avatarId:'avatar'})
 const event=defaultIpc.on.mock.calls.find(([channel])=>channel==='mtai:avatar:event')![1]
 event(null,{type:'frameApplied',generation:'old',sequence:1n});expect(canvas.style.visibility).toBe('hidden')
 event(null,{type:'frameApplied',generation:'g',sequence:1n});expect(canvas.style.visibility).toBe('visible')
 bridge.unmount();bridge.mount('#two','avatar');expect(two.querySelector('canvas')).toBe(canvas);expect(canvas.style.visibility).toBe('visible')
 bridge.mount('#one','replacement');expect(canvas.style.visibility).toBe('hidden')
  event(null,{type:'frameApplied',generation:'g',sequence:2n});expect(canvas.style.visibility).toBe('hidden')
  let failure:unknown;bridge.subscribe((value:unknown)=>{failure=value})
  await bridge.attach({conversationSessionId:'voice',dh2dSessionId:'new',generation:'next',attachment:'b',avatarId:'new-avatar'})
  bridge.mount('#two','new-avatar');event(null,{type:'frameApplied',generation:'next',sequence:1n});expect(canvas.style.visibility).toBe('visible')
  event(null,{type:'failed',generation:'next',message:'new graphics failed'});expect(failure).toMatchObject({type:'failed',generation:'next'})
 expect(defaultIpc.invoke).toHaveBeenCalledTimes(2);await bridge.dispose();one.remove();two.remove()
})

it('default installation adapts Electron ipcRenderer and registers the real receiver entry',async()=>{
 const bridge=installAvatarBridge(document.createElement('canvas'));expect(defaultIpc.on).toHaveBeenCalledWith(avatarChannels.prepare,expect.any(Function));expect(defaultShared.setSharedTextureReceiver).toHaveBeenCalled();await bridge.dispose()
})
it('lost graphics before prepare fails the new target without acknowledging acceptance',async()=>{
 const f=fixture();checkReady.mockImplementation(()=>{throw Error('context lost')});f.handlers.get(avatarChannels.prepare)!(null,{target,layouts});await expect(f.receive(0n)).rejects.toThrow('context lost');expect(f.messages.some(([channel])=>channel===avatarChannels.prepared||channel===avatarChannels.accepted)).toBe(false);expect(f.messages.some(([channel])=>channel===avatarChannels.failed)).toBe(true);await f.bridge.dispose()
})
it('explicit retry after joined retirement rebuilds failed graphics without replacing conversation bridge',async()=>{
 const f=fixture();checkReady.mockImplementationOnce(()=>{throw Error('context lost')})
 f.handlers.get(avatarChannels.prepare)!(null,{target,layouts});expect(f.messages.some(([channel])=>channel===avatarChannels.failed)).toBe(true)
 f.handlers.get(avatarChannels.retire)!(null,target);await Promise.resolve()
 f.handlers.get(avatarChannels.prepare)!(null,{target:{...target,generation:'next'},layouts})
 expect(dispose).toHaveBeenCalledTimes(1);expect(f.messages[f.messages.length-1]).toEqual([avatarChannels.prepared,{target:{...target,generation:'next'}}]);await f.bridge.dispose()
})

it('reports one restore for the failed canvas after its receiver has retired', async () => {
 const f = fixture()
 f.handlers.get(avatarChannels.prepare)!(null, { target, layouts })
 const loss = new Event('webglcontextlost', { cancelable: true })
 f.canvas.dispatchEvent(loss)
 expect(loss.defaultPrevented).toBe(true)
 await f.retired()
 const unrelated = document.createElement('canvas')
 unrelated.dispatchEvent(new Event('webglcontextrestored'))
 expect(f.messages.filter(([channel]) => channel === avatarChannels.contextRestored)).toEqual([])
 f.canvas.dispatchEvent(new Event('webglcontextrestored'))
 f.canvas.dispatchEvent(new Event('webglcontextrestored'))
 expect(f.messages.filter(([channel]) => channel === avatarChannels.contextRestored))
   .toEqual([[avatarChannels.contextRestored, { target }]])
 f.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
 await f.bridge.dispose()
 f.canvas.dispatchEvent(new Event('webglcontextrestored'))
 expect(f.messages.filter(([channel]) => channel === avatarChannels.contextRestored)).toHaveLength(1)
})

it('bridge disposal notifies main before removing its retirement listener',async()=>{
 const f=fixture();await f.bridge.dispose();expect(f.messages[0][0]).toBe(avatarChannels.disposed);expect(f.handlers.size).toBe(0)
})

it('prepares hidden receiver, validates allocation probe without copying/turn observation, then submits a real frame',async()=>{
 const f=fixture();f.handlers.get(avatarChannels.prepare)!(null,{target,layouts});expect(f.messages[0][0]).toBe(avatarChannels.prepared)
 await f.receive(0n);expect(submit).not.toHaveBeenCalled();expect(f.messages[1]).toEqual([avatarChannels.accepted,{target,allocation:7n}]);expect(f.close).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(1)
 await f.receive(0n,'g',8n);expect(f.messages[2]).toEqual([avatarChannels.accepted,{target,allocation:8n}])
 await f.receive(1n);expect(submit).toHaveBeenCalledTimes(1);expect(f.messages[3][0]).toBe(avatarChannels.submitted)
 await f.retired();expect(f.messages[4]).toEqual([avatarChannels.retired,{target}]);expect(dispose).not.toHaveBeenCalled()
 f.bridge.resize(8,6);expect(resize).toHaveBeenCalledWith(8,6);await f.bridge.dispose();expect(dispose).toHaveBeenCalledTimes(1)
})
it('rejects stale imported content without healthy callback and acknowledges retirement before prepare',async()=>{
 const f=fixture();f.handlers.get(avatarChannels.retire)!(null,target);expect(f.messages).toEqual([[avatarChannels.retired,{target}]])
 f.handlers.get(avatarChannels.prepare)!(null,{target,layouts});await f.receive(1n,'old');expect(f.release).toHaveBeenCalledTimes(1);expect(submit).not.toHaveBeenCalled();expect(f.messages.some(([channel])=>channel===avatarChannels.submitted)).toBe(false);await f.bridge.dispose()
})
it('draw failure releases actual imports, reports media failure and never healthy submission',async()=>{
 const f=fixture();f.handlers.get(avatarChannels.prepare)!(null,{target,layouts});await f.receive(0n);await f.receive(0n,'g',8n);f.close.mockClear();f.release.mockClear()
 submit.mockImplementationOnce(()=>{throw Error('GPU failed')});await f.receive(1n)
 expect(f.close).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(1);expect(f.messages.some(([channel])=>channel===avatarChannels.failed)).toBe(true);expect(f.messages.some(([channel])=>channel===avatarChannels.submitted)).toBe(false);await f.bridge.dispose()
})
it('keeps a failed receiver retirement failed across repeated retire and dispose',async()=>{
 const f=fixture();f.handlers.get(avatarChannels.prepare)!(null,{target,layouts})
 await f.receive(0n);await f.receive(0n,'g',8n);f.release.mockClear()
 f.release.mockImplementation(()=>{throw Error('uncertain import release')});await f.receive(1n)
 f.handlers.get(avatarChannels.retire)!(null,target)
 await expect(f.bridge.dispose()).rejects.toThrow('uncertain import release')
 await expect(f.bridge.dispose()).rejects.toThrow('uncertain import release')
 expect(f.messages.some(([channel])=>channel===avatarChannels.retired)).toBe(false)
 expect(f.release).toHaveBeenCalledTimes(1)
})
it('bootstrap closes independent references and retains uncertainty across retirement',async()=>{
 const f=fixture();f.handlers.get(avatarChannels.prepare)!(null,{target,layouts})
 f.close.mockImplementation(()=>{throw Error('uncertain probe frame')})
 await expect(f.receive(0n)).rejects.toThrow('uncertain probe frame')
 expect(f.release).toHaveBeenCalledTimes(1)
 f.handlers.get(avatarChannels.retire)!(null,target)
 await expect(f.bridge.dispose()).rejects.toThrow('uncertain probe frame')
 expect(f.messages.some(([channel])=>channel===avatarChannels.accepted||channel===avatarChannels.retired)).toBe(false)
 expect(f.close).toHaveBeenCalledTimes(1)
})
it('a throwing window subscriber does not suppress later subscribers',async()=>{
 ;(globalThis as any).ResizeObserver=class {observe(){}disconnect(){}}
 installAvatarBridge();const bridge=expose.mock.calls[0][1]
 await bridge.attach({conversationSessionId:'voice',dh2dSessionId:'dh',generation:'g',attachment:'a'})
 const error=jest.spyOn(console,'error').mockImplementation(()=>{})
 const later=jest.fn();bridge.subscribe(()=>{throw Error('observer failed')});bridge.subscribe(later)
 defaultIpc.on.mock.calls.find(([channel])=>channel==='mtai:avatar:event')![1](null,{type:'frameApplied',generation:'g',sequence:1n})
 expect(later).toHaveBeenCalledWith(expect.objectContaining({sequence:1n}));expect(error).toHaveBeenCalled();error.mockRestore();await bridge.dispose()
})

it('retires overdue v3 pictures unseen on position updates and receive while document is hidden without rAF', async () => {
 const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
 const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
 const caf = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
 Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
 try {
  const f = fixture()
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.release.mockClear(); submit.mockClear(); f.messages.length = 0
  // Picture arrives before audio position catches up; rAF is paused while hidden.
  await f.receive(1n, 'g', 7n, 100n)
  expect(f.messages).toEqual([])
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 100n, valid: true })
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.unseen, { identity: { ...target, allocation: 7n, sequence: 1n } }]])
  // Picture arriving already overdue while hidden retires immediately without rAF.
  await f.receive(2n, 'g', 8n, 90n)
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(2)
  expect(f.messages[1]).toEqual([avatarChannels.unseen, { identity: { ...target, allocation: 8n, sequence: 2n } }])
  await f.bridge.dispose()
 } finally {
  raf.mockRestore(); caf.mockRestore()
  if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
  else delete (document as any).hidden
 }
})

function mockRaf() {
 let nextId = 0
 const pending = new Map<number, FrameRequestCallback>()
 const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
  const id = ++nextId
  pending.set(id, cb)
  return id
 })
 const caf = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
  pending.delete(id)
 })
 return {
  tick() {
   const entries = [...pending.entries()]
   pending.clear()
   for (const [, cb] of entries) cb(0)
  },
  restore() { raf.mockRestore(); caf.mockRestore() },
 }
}

const layouts24k = [{ ...layout, sampleRate: 24000 }, { ...layout, allocation: 8n, sampleRate: 24000 }] as const

it('extrapolates v3 samplePosition between PipeWire quanta on visible rAF ticks using floor math', async () => {
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  submit.mockClear(); f.messages.length = 0

  await f.receive(1n, 'g', 7n, 1000n)
  await f.receive(2n, 'g', 8n, 1960n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 760n, observedNs: 1_000_000_000n, valid: true })

  // +5 ms -> 760 + 120 = 880 < 1000
  nowNs = 1_005_000_000n; raf.tick()
  expect(submit).not.toHaveBeenCalled()

  // +10 ms -> 760 + 240 = 1000 -> Picture 1 draws
  nowNs = 1_010_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.submitted, { identity: { ...target, allocation: 7n, sequence: 1n }, ok: true }]])

  // +49.999999 ms -> 760 + floor(1199.999976) = 1959 < 1960 (floor, no early round-up)
  nowNs = 1_049_999_999n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)

  // +50 ms -> 760 + 1200 = 1960 -> Picture 2 draws
  nowNs = 1_050_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(2)
  expect(f.messages[1]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 8n, sequence: 2n }, ok: true }])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('does not extrapolate during startup pre-roll (samplePosition === 0n)', async () => {
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  submit.mockClear(); f.messages.length = 0

  await f.receive(1n, 'g', 7n, 0n)
  await f.receive(2n, 'g', 8n, 960n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 0n, observedNs: 1_000_000_000n, valid: true })

  nowNs = 1_060_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.submitted, { identity: { ...target, allocation: 7n, sequence: 1n }, ok: true }]])

  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 500n, observedNs: 1_065_000_000n, valid: true })
  nowNs = 1_085_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(2)
  expect(f.messages[1]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 8n, sequence: 2n }, ok: true }])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('handles negative elapsedNs, stale observedNs, and valid=false anchor reset', async () => {
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  submit.mockClear(); f.messages.length = 0

  // nowNs < observedNs -> 0 delta (draws 900n, holds 1000n)
  await f.receive(1n, 'g', 7n, 900n)
  await f.receive(2n, 'g', 8n, 1000n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 900n, observedNs: 1_020_000_000n, valid: true })
  raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages[0]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 7n, sequence: 1n }, ok: true }])

  // Stale observedNs ignored: anchor 1200n @ 2s followed by stale 800n @ 1.9s must not jump to 800 + 2400 = 3200
  await f.receive(3n, 'g', 7n, 2000n)
  nowNs = 2_000_000_000n
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1200n, observedNs: 2_000_000_000n, valid: true })
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 800n, observedNs: 1_900_000_000n, valid: true })
  raf.tick()
  expect(submit).toHaveBeenCalledTimes(2)
  expect(f.messages[1]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 8n, sequence: 2n }, ok: true }])

  // valid=false clears anchor so advancing clock does not draw Picture 3 (pos 2000n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1200n, observedNs: 2_001_000_000n, valid: false })
  nowNs = 2_100_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(2)

  // Resuming with valid=true extrapolates again cleanly
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1880n, observedNs: 2_100_000_000n, valid: true })
  nowNs = 2_105_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(3)
  expect(f.messages[2]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 7n, sequence: 3n }, ok: true }])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('falls back to raw samplePosition when observedNs is absent/zero, hrtime.bigint is missing, or sampleRate is invalid', async () => {
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 const expectedSeq1 = [[avatarChannels.submitted, { identity: { ...target, allocation: 7n, sequence: 1n }, ok: true }]]
 try {
  // Absent and zero observedNs
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  submit.mockClear(); f.messages.length = 0
  await f.receive(1n, 'g', 7n, 1000n)
  await f.receive(2n, 'g', 8n, 1200n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, valid: true })
  nowNs = 1_100_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual(expectedSeq1)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, observedNs: 0n, valid: true })
  nowNs = 1_200_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual(expectedSeq1)
  await f.bridge.dispose()

  // Missing process.hrtime.bigint
  const hrtimeDescriptor = Object.getOwnPropertyDescriptor(process, 'hrtime')
  Object.defineProperty(process, 'hrtime', { configurable: true, writable: true, value: {} })
  try {
   submit.mockClear()
   const f2 = fixture()
   f2.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
   await f2.receive(0n); await f2.receive(0n, 'g', 8n)
   f2.messages.length = 0
   await f2.receive(1n, 'g', 7n, 1000n)
   await f2.receive(2n, 'g', 8n, 1200n)
   f2.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, observedNs: 1_000_000_000n, valid: true })
   raf.tick()
   expect(submit).toHaveBeenCalledTimes(1)
   expect(f2.messages).toEqual(expectedSeq1)
   await f2.bridge.dispose()
  } finally {
   if (hrtimeDescriptor) Object.defineProperty(process, 'hrtime', hrtimeDescriptor)
  }

  // Invalid sampleRate: non-integer (would throw RangeError in BigInt) and negative (would regress below 1000n)
  for (const badRate of [16000.5, -24000]) {
   submit.mockClear()
   const f3 = fixture({ monotonicNs: () => nowNs })
   const badLayouts = [{ ...layout, sampleRate: badRate }, { ...layout, allocation: 8n, sampleRate: badRate }] as const
   f3.handlers.get(avatarChannels.prepare)!(null, { target, layouts: badLayouts, version: 3 })
   await f3.receive(0n); await f3.receive(0n, 'g', 8n)
   f3.messages.length = 0
   await f3.receive(1n, 'g', 7n, 1000n)
   await f3.receive(2n, 'g', 8n, 1100n)
   nowNs = 1_050_000_000n
   f3.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, observedNs: 1_000_000_000n, valid: true })
   raf.tick()
   expect(submit).toHaveBeenCalledTimes(1)
   expect(f3.messages).toEqual(expectedSeq1)
   await f3.bridge.dispose()
  }
 } finally { raf.restore() }
})

it('hidden window retireOverdue uses raw confirmed samplePosition, not extrapolated position', async () => {
 const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.release.mockClear(); submit.mockClear(); f.messages.length = 0

  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, observedNs: 1_000_000_000n, valid: true })
  // Extrapolated would be 3400n, but confirmed is 1000n < 1500n: must NOT retire on receive
  nowNs = 1_100_000_000n
  await f.receive(1n, 'g', 7n, 1500n)
  expect(f.release).not.toHaveBeenCalled()
  expect(f.messages).toEqual([])

  // Position update to 1400n with extrapolated 2600n: still < 1500n confirmed
  nowNs = 1_150_000_000n
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1400n, observedNs: 1_100_000_000n, valid: true })
  expect(f.release).not.toHaveBeenCalled()
  expect(f.messages).toEqual([])

  // Confirmed position reaches 1500n -> now retires unseen
  nowNs = 1_160_000_000n
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1500n, observedNs: 1_160_000_000n, valid: true })
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.unseen, { identity: { ...target, allocation: 7n, sequence: 1n } }]])
  await f.bridge.dispose()
 } finally {
  raf.restore()
  if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
  else delete (document as any).hidden
 }
})

it('clears anchor across retire with in-flight position and adopts new sampleRate on re-prepare', async () => {
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts, version: 3 }) // 16 kHz
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 50000n, observedNs: 1_000_000_000n, valid: true })

  // Trigger retire and inject an in-flight position before retirement resolves
  const retiring = f.retired()
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 60000n, observedNs: 1_010_000_000n, valid: true })
  await retiring

  // Re-prepare with g2 at 24 kHz
  const target2 = { ...target, generation: 'g2' }
  submit.mockClear(); f.messages.length = 0
  f.handlers.get(avatarChannels.prepare)!(null, { target: target2, layouts: layouts24k, version: 3 })
  await f.receive(0n, 'g2', 7n); await f.receive(0n, 'g2', 8n)
  await f.receive(1n, 'g2', 7n, 100n)
  await f.receive(2n, 'g2', 8n, 740n)

  // Before any g2 position arrives, rAF must not draw using stale g1 anchor
  nowNs = 2_000_000_000n; raf.tick()
  expect(submit).not.toHaveBeenCalled()

  // Deliver g2 position at 24 kHz: 500n + 10ms * 24kHz = 740n (16kHz would only reach 660n)
  f.handlers.get(avatarChannels.position)!(null, { target: target2, samplePosition: 500n, observedNs: 2_000_000_000n, valid: true })
  nowNs = 2_010_000_000n; raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages).toContainEqual([avatarChannels.submitted, { identity: { ...target2, allocation: 8n, sequence: 2n }, ok: true }])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('retires overdue v3 pictures unseen when main window reports hidden even if document.hidden stays false, and resumes rAF when visible', async () => {
 const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
 const raf = mockRaf()
 Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
 try {
  const f = fixture()
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.release.mockClear(); submit.mockClear(); f.messages.length = 0

  // Buffer two pictures while visible (rAF paused by compositor before minimize).
  await f.receive(1n, 'g', 7n, 100n)
  await f.receive(2n, 'g', 8n, 200n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 150n, valid: true })
  expect(f.messages).toEqual([])

  // Main window minimizes while document.hidden remains false: overdue picture 1 retires immediately.
  f.handlers.get(avatarChannels.visibility)!(null, { hidden: true })
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.unseen, { identity: { ...target, allocation: 7n, sequence: 1n } }]])

  // Advancing position while minimized retires picture 2 unseen without rAF.
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 200n, valid: true })
  expect(f.release).toHaveBeenCalledTimes(2)
  expect(f.messages[1]).toEqual([avatarChannels.unseen, { identity: { ...target, allocation: 8n, sequence: 2n } }])

  // Already-overdue picture arriving while minimized retires immediately without rAF.
  await f.receive(3n, 'g', 7n, 180n)
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(3)
  expect(f.messages[2]).toEqual([avatarChannels.unseen, { identity: { ...target, allocation: 7n, sequence: 3n } }])

  // Window restores: new due picture is held for rAF and submitted normally.
  f.handlers.get(avatarChannels.visibility)!(null, { hidden: false })
  await f.receive(4n, 'g', 8n, 260n)
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 260n, valid: true })
  expect(f.release).toHaveBeenCalledTimes(3)
  expect(submit).not.toHaveBeenCalled()

  raf.tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(f.messages[3]).toEqual([avatarChannels.submitted, { identity: { ...target, allocation: 8n, sequence: 4n }, ok: true }])

  await f.bridge.dispose()
  expect(f.handlers.size).toBe(0)
 } finally {
  raf.restore()
  if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
  else delete (document as any).hidden
 }
})

it('preserves main-window hidden state sent before prepare and retires using raw confirmed samplePosition', async () => {
 const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
 const raf = mockRaf()
 let nowNs = 1_000_000_000n
 Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
 try {
  const f = fixture({ monotonicNs: () => nowNs })
  f.handlers.get(avatarChannels.visibility)!(null, { hidden: true })
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.release.mockClear(); submit.mockClear(); f.messages.length = 0

  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1000n, observedNs: 1_000_000_000n, valid: true })
  nowNs = 1_100_000_000n
  await f.receive(1n, 'g', 7n, 1500n)
  expect(f.release).not.toHaveBeenCalled()

  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1500n, observedNs: 1_160_000_000n, valid: true })
  expect(submit).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(f.messages).toEqual([[avatarChannels.unseen, { identity: { ...target, allocation: 7n, sequence: 1n } }]])
  await f.bridge.dispose()
 } finally {
  raf.restore()
  if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
  else delete (document as any).hidden
 }
})

it('traces v3 receiver and actual refresh selection separately, including retirement without display', async () => {
  const raf = mockRaf()
  const events: import('./diagnostics').TextureDiagnostic[] = []
  const f = fixture({ monotonicNs: () => 1_010_000_000n, diagnostics: event => events.push(event) })
  try {
    f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
    await f.receive(0n)
    await f.receive(0n, 'g', 8n)
    expect(events).toEqual([])
    f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 500n, observedNs: 1_000_000_000n, valid: true })
    raf.tick()
    await f.receive(1n, 'g', 7n, 900n)
    await f.receive(2n, 'g', 8n, 1000n)
    expect(events.map(e => e.stage)).toEqual(['receiver.entry', 'receiver.entry'])
    expect(events[1].detail).toEqual({ monotonicNs: '1010000000', samplePosition: '1000' })
    f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 760n, observedNs: 1_000_000_000n, valid: true })
    raf.tick()
    expect(events.filter(e => e.stage === 'picture.unseen').map(e => e.identity.sequence)).toEqual([1n])
    expect(events.filter(e => e.stage === 'picture.eligible')).toEqual([expect.objectContaining({
      identity: { ...target, allocation: 8n, sequence: 2n },
      detail: { samplePosition: '1000', outputSample: '1000', confirmedSample: '760',
        observedNs: '1000000000', monotonicNs: '1010000000',
        previousRefreshSample: '740', previousRefreshNs: '1010000000' },
    })])
    expect(f.messages.filter(([channel]) => channel === avatarChannels.submitted)).toHaveLength(1)
  } finally {
    await f.bridge.dispose()
    raf.restore()
  }
})

it('marks the application callback only for current v3 pictures and isolates a failing trace sink', async () => {
  const originalFlag = process.env.MTAI_TEXTURE_TRACE
  const originalStamp = console.timeStamp
  const stamp = jest.fn()
  try {
    process.env.MTAI_TEXTURE_TRACE = '1'
    console.timeStamp = stamp
    installAvatarBridge()
    const bridge = expose.mock.calls[0][1]
    const listener = jest.fn()
    bridge.subscribe(listener)
    await bridge.attach({ conversationSessionId: 'voice', dh2dSessionId: 'dh', generation: 'g', attachment: 'a' })
    const event = defaultIpc.on.mock.calls.find(([channel]) => channel === 'mtai:avatar:event')![1]
    event(null, { type: 'pictureApplied', generation: 'old', sequence: 1n })
    event(null, { type: 'frameApplied', generation: 'g', sequence: 1n })
    expect(stamp).not.toHaveBeenCalled()
    event(null, { type: 'pictureApplied', generation: 'g', sequence: 9007199254740993n })
    const applied = JSON.parse(stamp.mock.calls[0][0].slice('mtai.texture '.length))
    expect(applied.stage).toBe('picture.callback')
    expect(applied.identity).toEqual({ ...target, sequence: '9007199254740993' })
    expect(BigInt(applied.detail.monotonicNs)).toBeGreaterThan(0n)
    stamp.mockImplementation(() => { throw Error('trace unavailable') })
    const next = { type: 'pictureApplied', generation: 'g', sequence: 9007199254740994n }
    event(null, next)
    expect(listener).toHaveBeenLastCalledWith(next)
    await bridge.dispose()
  } finally {
    console.timeStamp = originalStamp
    if (originalFlag === undefined) delete process.env.MTAI_TEXTURE_TRACE
    else process.env.MTAI_TEXTURE_TRACE = originalFlag
  }
})

it('draws a late eligible picture once between visible refreshes and keeps the next one queued', async () => {
 const raf = mockRaf()
 try {
  const f = fixture()
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.messages.length = 0
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1500n, valid: true })
  raf.tick()
  await f.receive(1n, 'g', 7n, 1000n)
  expect(f.messages.map(x => x[1].identity.sequence)).toEqual([1n])
  await f.receive(2n, 'g', 8n, 1400n)
  expect(f.messages.map(x => x[1].identity.sequence)).toEqual([1n])
  raf.tick()
  expect(f.messages.map(x => x[1].identity.sequence)).toEqual([1n,2n])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('never draws future samples on arrival or uses an invalidated refresh', async () => {
 const raf = mockRaf()
 try {
  const f = fixture()
  f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.messages.length = 0
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1500n, valid: true })
  raf.tick()
  await f.receive(1n, 'g', 7n, 1501n)
  expect(f.messages).toEqual([])
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1600n, valid: false })
  f.handlers.get(avatarChannels.position)!(null, { target, samplePosition: 1700n, valid: true })
  await f.receive(2n, 'g', 8n, 1600n)
  expect(f.messages).toEqual([])
  raf.tick()
  expect(f.messages.map(x => x[0])).toEqual([avatarChannels.unseen,avatarChannels.submitted])
  await f.bridge.dispose()
 } finally { raf.restore() }
})

it('consumes an unused visible draw only when the reported position reaches a queued picture', async () => {
 const raf = mockRaf()
 try {
  let now = 1_000_000_000n
  const f = fixture({monotonicNs: () => now})
  const position = (samplePosition: bigint) => f.handlers.get(avatarChannels.position)!(null,
    {target, samplePosition, observedNs: now, valid: true})
  f.handlers.get(avatarChannels.prepare)!(null, {target, layouts: layouts24k, version: 3})
  await f.receive(0n); await f.receive(0n, 'g', 8n)
  f.messages.length = 0
  position(880n)
  await f.receive(1n, 'g', 7n, 1000n)
  raf.tick()
  now += 4_000_000n; position(976n)
  expect(f.messages).toEqual([])
  now += 1_000_000n; position(1000n)
  expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n])
  await f.receive(2n, 'g', 8n, 1024n)
  now += 1_000_000n; position(1024n)
  expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n])
  raf.tick()
  expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n,2n])
  await f.bridge.dispose()
 } finally {raf.restore()}
})

it('offers an unused visible draw at the projected sample without a second rAF or early receipt', async () => {
  jest.useFakeTimers()
  const raf = mockRaf()
  try {
    let now = 1_000_000_000n
    const f = fixture({monotonicNs: () => now})
    f.handlers.get(avatarChannels.prepare)!(null, {target, layouts: layouts24k, version: 3})
    await f.receive(0n); await f.receive(0n, 'g', 8n)
    f.messages.length = 0
    f.handlers.get(avatarChannels.position)!(null, {target, samplePosition: 1000n, observedNs: now, valid: true})
    raf.tick()
    await f.receive(1n,'g',7n,1120n)
    now += 4_000_000n; jest.advanceTimersByTime(4)
    expect(submit).not.toHaveBeenCalled()
    now += 1_000_000n; jest.advanceTimersByTime(1)
    expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n])
    await f.receive(2n,'g',8n,1144n)
    now += 2_000_000n; jest.advanceTimersByTime(2)
    expect(submit).toHaveBeenCalledTimes(1)
    raf.tick()
    expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n,2n])
    await f.bridge.dispose()
  } finally {raf.restore(); jest.useRealTimers()}
})

it.each(['hidden','invalid','retire','dispose','context loss'])('a queued sample cannot draw after %s', async cause => {
  jest.useFakeTimers()
  const raf = mockRaf()
  try {
    let now = 1_000_000_000n
    const f = fixture({monotonicNs: () => now})
    f.handlers.get(avatarChannels.prepare)!(null,{target,layouts:layouts24k,version:3})
    await f.receive(0n); await f.receive(0n,'g',8n)
    f.close.mockClear(); f.release.mockClear()
    f.handlers.get(avatarChannels.position)!(null,{target,samplePosition:1000n,observedNs:now,valid:true})
    raf.tick()
    await f.receive(1n,'g',7n,1120n)
    if (cause==='hidden') f.handlers.get(avatarChannels.visibility)!(null,{hidden:true})
    if (cause==='invalid') f.handlers.get(avatarChannels.position)!(null,{target,valid:false})
    if (cause==='retire') await f.retired()
    if (cause==='dispose') await f.bridge.dispose()
    if (cause==='context loss') f.canvas.dispatchEvent(new Event('webglcontextlost',{cancelable:true}))
    now += 6_000_000n; jest.advanceTimersByTime(6)
    expect(submit).not.toHaveBeenCalled()
    expect(f.messages.some(([channel])=>channel===avatarChannels.submitted)).toBe(false)
    await f.bridge.dispose()
    expect(f.release).toHaveBeenCalledTimes(1)
  } finally {raf.restore(); jest.useRealTimers()}
})

it('rechecks audio on early timer dispatch and waits for real progress', async () => {
  jest.useFakeTimers()
  const raf = mockRaf()
  try {
    let now = 1_000_000_000n
    const f = fixture({monotonicNs: () => now})
    f.handlers.get(avatarChannels.prepare)!(null,{target,layouts:layouts24k,version:3})
    await f.receive(0n); await f.receive(0n,'g',8n)
    f.messages.length = 0
    const position = (samplePosition: bigint) => f.handlers.get(avatarChannels.position)!(null,
      {target,samplePosition,observedNs:now,valid:true})
    position(1000n); raf.tick()
    await f.receive(1n,'g',7n,1120n)
    now += 4_999_999n
    jest.advanceTimersByTime(5)
    expect(f.messages).toEqual([])
    now += 1n
    position(1120n)
    expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n])
    await f.bridge.dispose()
  } finally {raf.restore();jest.useRealTimers()}
})

it('a corrected playout anchor postpones a wakeup and ignores stale feedback', async () => {
  jest.useFakeTimers()
  const raf = mockRaf()
  try {
    let now = 1_000_000_000n
    const f = fixture({monotonicNs: () => now})
    f.handlers.get(avatarChannels.prepare)!(null,{target,layouts:layouts24k,version:3})
    await f.receive(0n); await f.receive(0n,'g',8n)
    f.messages.length = 0
    const position = (samplePosition: bigint,observedNs: bigint) =>
      f.handlers.get(avatarChannels.position)!(null,{target,samplePosition,observedNs,valid:true})
    position(1000n,now); raf.tick()
    await f.receive(1n,'g',7n,1120n)
    now+=3_000_000n; jest.advanceTimersByTime(3)
    position(1024n,now)
    position(1120n,now-1n)
    now+=2_000_000n; jest.advanceTimersByTime(2)
    expect(f.messages).toEqual([])
    now+=2_000_000n; jest.advanceTimersByTime(2)
    expect(f.messages.map(x=>x[1].identity.sequence)).toEqual([1n])
    await f.bridge.dispose()
  } finally {raf.restore();jest.useRealTimers()}
})

it('keeps the pending sample wake when feedback arrives just after the target', async () => {
  jest.useFakeTimers()
  const raf = mockRaf()
  try {
    let now = 1_000_000_000n
    const f = fixture({monotonicNs: () => now})
    f.handlers.get(avatarChannels.prepare)!(null, {target, layouts: layouts24k, version: 3})
    await f.receive(0n); await f.receive(0n, 'g', 8n)
    f.messages.length = 0
    const position = (samplePosition: bigint, observedNs: bigint) =>
      f.handlers.get(avatarChannels.position)!(null, {target, samplePosition, observedNs, valid: true})
    position(1000n, now)
    raf.tick()
    await f.receive(1n, 'g', 7n, 1304n)
    // The next 10 ms progress report arrives 3 ms after observation.
    // The target was 64 samples after that observation, or 2.67 ms.
    now += 13_000_000n
    position(1240n, now - 3_000_000n)
    expect(submit).not.toHaveBeenCalled()
    jest.advanceTimersByTime(13)
    expect(f.messages.map(x => x[1].identity.sequence)).toEqual([1n])
    position(1480n, now + 7_000_000n)
    raf.tick()
    expect(submit).toHaveBeenCalledTimes(1)
    await f.bridge.dispose()
  } finally { raf.restore(); jest.useRealTimers() }
})

it('synchronously releases queued v3 shared textures on pagehide without poisoning a navigating host', async () => {
  const raf = mockRaf()
  try {
    const f = fixture()
    f.handlers.get(avatarChannels.prepare)!(null, { target, layouts: layouts24k, version: 3 })
    await f.receive(0n); await f.receive(0n, 'g', 8n)
    f.release.mockClear(); submit.mockClear(); f.messages.length = 0

    // Two double-buffered pictures are queued waiting for their audio positions.
    await f.receive(1n, 'g', 7n, 1000n)
    await f.receive(2n, 'g', 8n, 1960n)
    expect(f.release).not.toHaveBeenCalled()

    // Document unloads on reload (Ctrl+R): held textures must release synchronously
    // inside the pagehide turn, without sending avatarChannels.disposed to main.
    window.dispatchEvent(new Event('pagehide'))
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(f.messages.some(([channel]) => channel === avatarChannels.disposed)).toBe(false)
    expect(f.handlers.size).toBe(0)

    // Any late shared texture arriving before context teardown is released immediately.
    await f.receive(3n, 'g', 7n, 2920n)
    expect(f.release).toHaveBeenCalledTimes(3)
    expect(submit).not.toHaveBeenCalled()
    expect(f.messages).toEqual([])
  } finally { raf.restore() }
})
