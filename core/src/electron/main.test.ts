import { EventEmitter } from 'node:events'
const mockWorkers: Array<EventEmitter & { postMessage: jest.Mock }> = []
jest.mock('node:worker_threads', () => ({
  Worker: jest.fn().mockImplementation(() => {
    const worker = Object.assign(new EventEmitter(), {
      postMessage: jest.fn((cmd: { type: string }) => {
        if (cmd.type === 'close') {
          queueMicrotask(() => {
            worker.emit('message', { type: 'closed', drained: false })
            worker.emit('exit', 0)
          })
        }
      }),
    })
    mockWorkers.push(worker)
    return worker
  }),
}))
import { installAvatarHost, type MainPorts, type AvatarWindow } from './main'
import { avatarChannels } from './preload'
import type { AvatarNative, ConnectionEvent } from './attachmentRuntime'
import { encodeLocalMedia, ABGR8888 } from '../voice/localMediaProtocol'
import type { TextureMessage } from './mainTexture'
const target={sessionId:'dh',generation:'g',attachment:'a'}
const attachment={conversationSessionId:'voice',dh2dSessionId:'dh',generation:'g',attachment:'a'}
const layout={kind:'layout' as const,target,allocation:7n,width:4,height:3,fourcc:ABGR8888,stride:16n,offset:0n,modifier:0n,extent:48n,rowOrigin:1,colorSpace:1,sampleRate:16000,channels:1,sampleFormat:1}
const tick=async()=>{for(let i=0;i<12;i++)await Promise.resolve()}
function fixture(playbackFailure?: Error){
 const handlers=new Map<string,Function>(),windowHandlers=new Map<string,Function>(),appHandlers=new Map<string,Function>(),sent:any[]=[],controlsIpc=new Map<string,Function>()
 const contents={mainFrame:{},send:jest.fn((channel:string,payload:unknown)=>{sent.push([channel,payload])}),on:(name:string,listener:Function)=>{windowHandlers.set(name,listener)},removeListener:(name:string)=>{windowHandlers.delete(name)}}
 const window:AvatarWindow={webContents:contents,on:(name,listener)=>{windowHandlers.set(name,listener)},removeListener:name=>{windowHandlers.delete(name)}}
 let receive!:(event:ConnectionEvent)=>void,audio!:(event:{type:string})=>void
 const controls:any[]=[],release=jest.fn(),connection={retainAllocation:()=>({fd:43,close:release}),acceptLayout:jest.fn(),sendControl:jest.fn(),close:jest.fn(async()=>{})}
 const playback={submitEligible:jest.fn(),stop:jest.fn(async()=>{}),end:jest.fn(),close:jest.fn(async()=>{})}
 const native:AvatarNative={createConnection:(_path,_wire,callback)=>{receive=callback;return connection},createPlayback:(_wire,callback)=>{if(playbackFailure)throw playbackFailure;audio=callback;return playback},monotonicNs:()=>123n}
 const ports:MainPorts={ipcMain:{handle:(channel,handler)=>{controlsIpc.set(channel,handler)},removeHandler:channel=>{controlsIpc.delete(channel)},on:(channel,handler)=>{handlers.set(channel,handler)},removeListener:channel=>{handlers.delete(channel)}},sharedTexture:{importSharedTexture:options=>({release:()=>options.allReferencesReleased()}),sendSharedTexture:async(_options,message)=>{controls.push(message)}}}
 ports.app = { on: (name, listener) => { appHandlers.set(name, listener) }, removeListener: name => { appHandlers.delete(name) } }
 const host=installAvatarHost(window,{socketPath:'/trusted',nativeAddonPath:'/unused'},ports,native)
 const ipc=(channel:string,value:unknown,trusted=true)=>handlers.get(channel)?.({sender:trusted?contents:{},senderFrame:contents.mainFrame},value)
 const announce=(event:ConnectionEvent, layoutTarget = target)=>{
  receive(event)
  if(event.type==='layout')receive({...event,wire:encodeLocalMedia({...layout,target:layoutTarget,allocation:8n}),fd:44})
 }
 const acceptBoth=async(layoutTarget = target)=>{
  ipc(avatarChannels.accepted,{target:layoutTarget,allocation:7n});await tick()
  ipc(avatarChannels.accepted,{target:layoutTarget,allocation:8n});await tick()
 }
 return {host,controlsIpc,contents,handlers,sent,controls,connection,playback,release,ipc,windowHandlers,appHandlers,receive:announce,acceptBoth,audio:()=>audio({type:'audioReady'})}
}
it('closed window never sends to destroyed contents and removes host registrations after joined retirement',async()=>{
 const f=fixture();const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow();await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});await tick()
 f.contents.send.mockImplementation(()=>{throw Error('Object has been destroyed')})
 expect(()=>f.windowHandlers.get('closed')!()).not.toThrow();await failure;await tick();await f.host.dispose()
 expect(f.connection.close).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(2);expect(f.controlsIpc.size).toBe(0);expect(f.handlers.size).toBe(0)
 const replacement=fixture();expect(replacement.controlsIpc.has('mtai:avatar:control')).toBe(true);await replacement.host.dispose()
})

it('installed control entry rejects a foreign frame and routes only typed SDK attachment/stop operations',async()=>{
 const f=fixture(),control=f.controlsIpc.get('mtai:avatar:control')!
 await expect(control({sender:{},senderFrame:f.contents.mainFrame},{operation:'attach',target:attachment})).rejects.toThrow('sender rejected')
 await expect(control({sender:f.contents,senderFrame:f.contents.mainFrame},{operation:'arbitrary-native-call'})).rejects.toThrow('invalid avatar control')
 await control({sender:f.contents,senderFrame:f.contents.mainFrame},{operation:'stop',request:{generation:'g',reason:'detach'}})
 await f.host.dispose();expect(f.controlsIpc.size).toBe(0)
})

it('authenticates main-frame preparation/submission and resolves only selected ATTACHED',async()=>{
 const f=fixture(),events:any[]=[];f.host.subscribe(event=>events.push(event));let ready=false
 const attaching=f.host.attach(attachment).then(()=>{ready=true});await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});f.audio()
 f.ipc(avatarChannels.prepared,{target},false);await tick();expect(f.controls).toEqual([])
 f.ipc(avatarChannels.prepared,{target});await tick();expect(f.controls[0].identity.sequence).toBe(0n)
 f.ipc(avatarChannels.accepted,{target:{...target,generation:'stale'},allocation:7n});await tick();expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 f.ipc(avatarChannels.accepted,{target,allocation:7n});await tick()
 // B now awaits its own authenticated acceptance; A/unknown/untrusted cannot
 // satisfy it or allow either native READY.
 f.ipc(avatarChannels.accepted,{target,allocation:7n})
 f.ipc(avatarChannels.accepted,{target,allocation:99n})
 f.ipc(avatarChannels.accepted,{target,allocation:8n},false)
 await tick();expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 f.ipc(avatarChannels.accepted,{target,allocation:8n});await tick()
 expect(f.connection.acceptLayout).toHaveBeenCalledWith(7n);expect(f.connection.acceptLayout).toHaveBeenCalledWith(8n);expect(ready).toBe(false)
 f.receive({type:'attached'});await attaching
 f.receive({type:'eligible',frame:encodeLocalMedia({kind:'frame',target,sequence:1n,allocation:7n,rendererFrame:1n,producedNs:0n,sampleStart:0n,sampleCount:0n,pcm:new Uint8Array()}),state:encodeLocalMedia({kind:'state',target,effectiveFrame:1n,snapshot:true,turnId:'A1',audioActive:true}),originNs:1n,revision:0n});await tick()
 const message:TextureMessage=f.controls[2];f.ipc(avatarChannels.submitted,{identity:message.identity,ok:true},false);expect(events).toEqual([])
 f.ipc(avatarChannels.submitted,{identity:message.identity,ok:true});expect(events[0]).toMatchObject({type:'frameApplied',sequence:1n});expect(f.connection.sendControl).toHaveBeenCalledTimes(1)
 const disposal=f.host.dispose();await tick();expect(f.release).not.toHaveBeenCalled();f.ipc(avatarChannels.retired,{target});await disposal;expect(f.release).toHaveBeenCalledTimes(2);expect(f.handlers.size).toBe(0)
})
it('routes restoration for the failed attachment until an explicit detach', async () => {
 const f = fixture(), events: unknown[] = []
 f.host.subscribe(event => events.push(event))
 const attaching = f.host.attach(attachment)
 const failure = expect(attaching).rejects.toThrow()
 await tick()
 f.receive({ type: 'layout', wire: encodeLocalMedia(layout), fd: 42 })
 await tick()
 f.ipc(avatarChannels.failed, { target, message: 'avatar WebGL context lost' })
 await failure
 f.ipc(avatarChannels.contextRestored, { target }, false)
 f.ipc(avatarChannels.contextRestored, { target: { ...target, attachment: 'other' } })
 expect(events).toEqual([expect.objectContaining({ type: 'failed', generation: target.generation })])
 const retirement = f.sent.find(([channel]) => channel === avatarChannels.retire)
 expect(retirement).toEqual([avatarChannels.retire, target])
 f.ipc(avatarChannels.failed, { target, message: 'avatar WebGL unhealthy' })
 expect(events).toHaveLength(1)
 f.ipc(avatarChannels.retired, { target })
 await tick()
 f.ipc(avatarChannels.contextRestored, { target })
 expect(events[1]).toEqual({ type: 'contextRestored', generation: target.generation })
 await f.host.stop({ generation: target.generation, reason: 'detach' })
 f.ipc(avatarChannels.contextRestored, { target })
 expect(events).toHaveLength(2)
 await f.host.dispose()
})

it('GPU process loss joins receiver retirement and allows recovery in the same document', async () => {
 const f = fixture(), events: unknown[] = []
 f.host.subscribe(event => events.push(event))
 const attaching = f.host.attach(attachment)
 await tick()
 f.receive({ type: 'layout', wire: encodeLocalMedia(layout), fd: 42 })
 f.audio()
 await tick()
 f.ipc(avatarChannels.prepared, { target })
 await tick()
 await f.acceptBoth()
 f.receive({ type: 'attached' })
 await attaching

 f.appHandlers.get('child-process-gone')!(null, { type: 'GPU' })
 await tick()
 expect(events).toEqual([expect.objectContaining({ type: 'failed', generation: target.generation })])
 expect(f.sent).toContainEqual([avatarChannels.retire, target])
 expect(f.release).not.toHaveBeenCalled()
 f.ipc(avatarChannels.retired, { target })
 await tick()
 expect(f.release).toHaveBeenCalledTimes(2)
 f.ipc(avatarChannels.contextRestored, { target })
 expect(events[1]).toEqual({ type: 'contextRestored', generation: target.generation })

 const next = { ...target, generation: 'replacement', attachment: 'replacement-a' }
 const replacing = f.host.attach({ ...attachment, generation: next.generation, attachment: next.attachment })
 await tick()
 f.receive({ type: 'layout', wire: encodeLocalMedia({ ...layout, target: next }), fd: 42 }, next)
 f.audio()
 await tick()
 expect(f.sent).toContainEqual([avatarChannels.prepare, expect.objectContaining({ target: next })])
 f.ipc(avatarChannels.prepared, { target: next })
 await tick()
 await f.acceptBoth(next)
 f.receive({ type: 'attached' })
 await replacing
 const disposal = f.host.dispose()
 await tick()
 f.ipc(avatarChannels.retired, { target: next })
 await disposal
})

it('blocks replacement when receiver retirement fails', async () => {
 const f = fixture()
 const attaching = f.host.attach(attachment)
 const failed = expect(attaching).rejects.toThrow()
 await tick()
 f.receive({ type: 'layout', wire: encodeLocalMedia(layout), fd: 42 })
 await tick()
 f.ipc(avatarChannels.failed, { target, message: 'avatar WebGL context lost' })
 await failed
 const replacing = f.host.attach({ ...attachment, generation: 'replacement' })
 const rejected = expect(replacing).rejects.toThrow('uncertain import release')
 f.ipc(avatarChannels.failed, { target, message: 'uncertain import release', retirementFailed: true })
 await rejected
 expect(f.release).not.toHaveBeenCalled()
})

it('navigation during delayed audio acceptance fences the old document and joins without an impossible receiver ack',async()=>{
 const f=fixture();const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow();await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});await tick();f.ipc(avatarChannels.prepared,{target});await tick()
 f.windowHandlers.get('did-start-navigation')!(null,'file:///replacement',false,true);await failure;await tick();f.audio();await tick();await f.host.dispose();expect(f.connection.acceptLayout).not.toHaveBeenCalled();expect(f.release).toHaveBeenCalledTimes(2)
})
it('bridge disposal while window survives cancels preparation and does not wait for a removed retire listener',async()=>{
 const f=fixture();const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow();await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});await tick()
 f.ipc(avatarChannels.disposed,{});await failure;await tick();await f.host.dispose();expect(f.release).toHaveBeenCalledTimes(2)
})

it('load completion does not erase a preload failure or wait for a missing receiver',async()=>{
 const f=fixture()
 f.windowHandlers.get('preload-error')!(null,'preload.js',Error('WebGL unavailable'))
 f.windowHandlers.get('dom-ready')!()
 const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow('renderer unavailable')
 await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});await failure;await f.host.dispose()
 expect(f.sent.some(([channel])=>channel===avatarChannels.prepare)).toBe(false)
 expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 expect(f.playback.close).toHaveBeenCalledTimes(1);expect(f.connection.close).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(2)
})
it('a genuinely new document can prepare afresh after a previous preload failure',async()=>{
 const f=fixture()
 f.windowHandlers.get('preload-error')!(null,'preload.js',Error('WebGL unavailable'));f.windowHandlers.get('dom-ready')!()
 f.windowHandlers.get('did-start-navigation')!(null,'file:///replacement',false,true);f.windowHandlers.get('dom-ready')!()
 const challenge=f.sent.find(([channel])=>channel===avatarChannels.bridgeChallenge)![1];f.ipc(avatarChannels.bridgeReady,challenge)
 const attaching=f.host.attach(attachment);await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});f.audio();await tick()
 expect(f.sent.some(([channel])=>channel===avatarChannels.prepare)).toBe(true)
 f.ipc(avatarChannels.prepared,{target});await tick();await f.acceptBoth();f.receive({type:'attached'});await attaching
 const disposal=f.host.dispose();await tick();f.ipc(avatarChannels.retired,{target});await disposal
})

it('current bridge readiness unblocks preparation before full load and rejects old document signals',async()=>{
 const f=fixture()
 f.windowHandlers.get('did-start-navigation')!(null,'file:///replacement',false,true)
 f.ipc(avatarChannels.bridgeReady,undefined)
 const attaching=f.host.attach(attachment);await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});f.audio();await tick()
 expect(f.sent.some(([channel])=>channel===avatarChannels.prepare)).toBe(false)
 f.windowHandlers.get('dom-ready')!()
 const token=f.sent.find(([channel])=>channel===avatarChannels.bridgeChallenge)![1]
 f.ipc(avatarChannels.bridgeReady,'old-document');await tick();expect(f.sent.some(([channel])=>channel===avatarChannels.prepare)).toBe(false)
 f.ipc(avatarChannels.bridgeReady,token);await tick();expect(f.sent.some(([channel])=>channel===avatarChannels.prepare)).toBe(true)
 f.ipc(avatarChannels.prepared,{target});await tick();await f.acceptBoth();f.receive({type:'attached'});await attaching
 const closing=f.host.dispose();await tick();f.ipc(avatarChannels.retired,{target});await closing
})
it('synchronous native playback construction failure rejects attachment and joins without an unhandled audio rejection',async()=>{
 const f=fixture(Error('native playback initialization failed'))
 const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow('native playback initialization failed')
 await tick();f.receive({type:'layout',wire:encodeLocalMedia(layout),fd:42});await failure;await f.host.dispose()
 // Give unhandled-rejection reporting a full event-loop turn, without adding a
 // timeout or altering the runtime's lifecycle.
 await new Promise<void>(resolve=>setImmediate(resolve))
 expect(f.connection.acceptLayout).not.toHaveBeenCalled();expect(f.connection.close).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(2)
 expect(f.playback.close).not.toHaveBeenCalled()
})

it('peer failure before graphics preparation retires without waiting for an uncreated receiver',async()=>{
 const f=fixture();const attaching=f.host.attach(attachment);const failure=expect(attaching).rejects.toThrow('socket failed');await tick();f.receive({type:'failed',message:'socket failed'});await failure;await tick();await f.host.dispose();expect(f.connection.close).toHaveBeenCalled()
})

it('forwards v3 timeline position observedNs over IPC to the renderer window', async () => {
 mockWorkers.length = 0
 const native: AvatarNative = {
  localMediaVersion: 3,
  claimAllocation: () => ({ fd: 43, close: jest.fn() }),
  createConnection: jest.fn(),
  createPlayback: jest.fn(),
  monotonicNs: () => 123n,
 }
 const sent: any[] = []
 const contents = {
  mainFrame: {},
  send: jest.fn((channel: string, payload: unknown) => { sent.push([channel, payload]) }),
  on: jest.fn(),
  removeListener: jest.fn(),
 }
 const window: AvatarWindow = { webContents: contents, on: jest.fn(), removeListener: jest.fn() }
 const ports: MainPorts = {
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn(), on: jest.fn(), removeListener: jest.fn() },
  sharedTexture: { importSharedTexture: options => ({ release: () => options.allReferencesReleased() }), sendSharedTexture: jest.fn(async () => {}) },
 }
 const host = installAvatarHost(window, { socketPath: '/trusted', nativeAddonPath: '/trusted/native.node' }, ports, native)
 const attaching = host.attach({ ...attachment, localMediaVersion: 3 })
 await tick()
 const worker = mockWorkers[0]
 expect(worker).toBeDefined()
 worker.emit('message', { type: 'attached' })
 await attaching

 worker.emit('message', { type: 'position', samplePosition: 512n, observedNs: 1_000_000_000n, valid: true })
 worker.emit('message', { type: 'position', samplePosition: 512n, observedNs: 1_021_333_333n, valid: false })
 expect(sent.filter(([ch]) => ch === avatarChannels.position)).toEqual([
  [avatarChannels.position, { target, samplePosition: 512n, observedNs: 1_000_000_000n, valid: true }],
  [avatarChannels.position, { target, samplePosition: 512n, observedNs: 1_021_333_333n, valid: false }],
 ])
 await host.dispose()
})

it('forwards BrowserWindow visibility transitions, syncs initial state on prepare/bridgeReady, and removes listeners on dispose', async () => {
 let minimized = true, visible = true
 const ipcHandlers = new Map<string, Function>()
 const webHandlers = new Map<string, Function>()
 const winHandlers = new Map<string, Function>()
 const sent: Array<[string, unknown]> = []
 const contents = {
  mainFrame: {},
  send: jest.fn((channel: string, payload: unknown) => { sent.push([channel, payload]) }),
  on: (name: string, listener: Function) => { webHandlers.set(name, listener) },
  removeListener: (name: string) => { webHandlers.delete(name) },
 }
 const window: AvatarWindow = {
  webContents: contents,
  on: (name, listener) => { winHandlers.set(name, listener) },
  removeListener: name => { winHandlers.delete(name) },
  isDestroyed: () => false,
  isMinimized: () => minimized,
  isVisible: () => visible,
 }
 let receive!: (event: ConnectionEvent) => void
 const connection = { retainAllocation: () => ({ fd: 43, close: jest.fn() }), acceptLayout: jest.fn(), sendControl: jest.fn(), close: jest.fn(async () => {}) }
 const playback = { submitEligible: jest.fn(), stop: jest.fn(async () => {}), end: jest.fn(), close: jest.fn(async () => {}) }
 const native: AvatarNative = {
  createConnection: (_path, _wire, callback) => { receive = callback; return connection },
  createPlayback: () => playback,
  monotonicNs: () => 123n,
 }
 const ports: MainPorts = {
  ipcMain: {
   handle: jest.fn(),
   removeHandler: jest.fn(),
   on: (channel, handler) => { ipcHandlers.set(channel, handler) },
   removeListener: channel => { ipcHandlers.delete(channel) },
  },
  sharedTexture: { importSharedTexture: options => ({ release: () => options.allReferencesReleased() }), sendSharedTexture: jest.fn(async () => {}) },
 }
 const host = installAvatarHost(window, { socketPath: '/trusted', nativeAddonPath: '/unused' }, ports, native)
 const visibilitySent = () => sent.filter(([ch]) => ch === avatarChannels.visibility).map(([, payload]) => payload)

 // Initial attach while window is already minimized sends { hidden: true } before prepare.
 const attaching = host.attach(attachment)
 await tick()
 receive({ type: 'layout', wire: encodeLocalMedia(layout), fd: 42 })
 receive({ type: 'layout', wire: encodeLocalMedia({ ...layout, allocation: 8n }), fd: 44 })
 await tick()
 const visIdx = sent.findIndex(([ch]) => ch === avatarChannels.visibility)
 const prepIdx = sent.findIndex(([ch]) => ch === avatarChannels.prepare)
 expect(visIdx).toBeGreaterThanOrEqual(0)
 expect(visIdx).toBeLessThan(prepIdx)
 expect(visibilitySent()).toEqual([{ hidden: true }])

 // Spurious focus while still minimized does not report visible.
 winHandlers.get('focus')!()
 expect(visibilitySent()).toEqual([{ hidden: true }])

 // Restore clears hidden once; subsequent focus/enter-full-screen deduplicate.
 minimized = false
 winHandlers.get('restore')!()
 winHandlers.get('focus')!()
 winHandlers.get('enter-full-screen')!()
 expect(visibilitySent()).toEqual([{ hidden: true }, { hidden: false }])

 // Out-of-order minimize while already restored does not report hidden.
 winHandlers.get('minimize')!()
 expect(visibilitySent()).toEqual([{ hidden: true }, { hidden: false }])

 // Genuine minimize reports hidden; restore while still invisible stays hidden until show.
 minimized = true
 winHandlers.get('minimize')!()
 minimized = false; visible = false
 winHandlers.get('restore')!()
 expect(visibilitySent()).toEqual([{ hidden: true }, { hidden: false }, { hidden: true }])
 visible = true
 winHandlers.get('show')!()
 expect(visibilitySent()).toEqual([{ hidden: true }, { hidden: false }, { hidden: true }, { hidden: false }])

 // Hide reports hidden; new document bridgeReady re-syncs current hidden state.
 visible = false
 winHandlers.get('hide')!()
 expect(visibilitySent()).toEqual([{ hidden: true }, { hidden: false }, { hidden: true }, { hidden: false }, { hidden: true }])

 const failure = expect(attaching).rejects.toThrow()
 webHandlers.get('did-start-navigation')!(null, 'file:///next', false, true)
 await failure
 webHandlers.get('dom-ready')!()
 const token = sent.find(([ch]) => ch === avatarChannels.bridgeChallenge)![1]
 ipcHandlers.get(avatarChannels.bridgeReady)!({ sender: contents, senderFrame: contents.mainFrame }, token)
 expect(visibilitySent()).toEqual([
  { hidden: true }, { hidden: false }, { hidden: true }, { hidden: false }, { hidden: true }, { hidden: true },
 ])

 await host.dispose()
 expect(winHandlers.size).toBe(0)
 expect(webHandlers.size).toBe(0)
})

it('falls back to event direction when AvatarWindow omits isMinimized and isVisible', async () => {
 const f = fixture()
 f.windowHandlers.get('minimize')!()
 f.windowHandlers.get('hide')!()
 f.windowHandlers.get('restore')!()
 f.windowHandlers.get('show')!()
  expect(f.sent.filter(([ch]) => ch === avatarChannels.visibility)).toEqual([
   [avatarChannels.visibility, { hidden: true }],
   [avatarChannels.visibility, { hidden: false }],
  ])
  await f.host.dispose()
 })

 it('prewarms one v3 standby timeline worker, claims it on first attach, and disposes unused standby on host dispose', async () => {
  mockWorkers.length = 0
  const native: AvatarNative = {
   localMediaVersion: 3,
   claimAllocation: () => ({ fd: 43, close: jest.fn() }),
   createConnection: jest.fn(),
   createPlayback: jest.fn(),
   monotonicNs: () => 123n,
  }
  const contents = { mainFrame: {}, send: jest.fn(), on: jest.fn(), removeListener: jest.fn() }
  const window: AvatarWindow = { webContents: contents, on: jest.fn(), removeListener: jest.fn() }
  const ports: MainPorts = {
   ipcMain: { handle: jest.fn(), removeHandler: jest.fn(), on: jest.fn(), removeListener: jest.fn() },
   sharedTexture: { importSharedTexture: options => ({ release: () => options.allReferencesReleased() }), sendSharedTexture: jest.fn(async () => {}) },
  }
  const host1 = installAvatarHost(window, { socketPath: '/trusted', nativeAddonPath: '/trusted/native.node' }, ports, native)
  expect(mockWorkers).toHaveLength(1)
  const attaching = host1.attach({ ...attachment, localMediaVersion: 3 })
  await tick()
  // Claimed the standby worker instead of spawning a second one.
  expect(mockWorkers).toHaveLength(1)
  expect(mockWorkers[0].postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'start', socketPath: '/trusted', target }))
  mockWorkers[0].emit('message', { type: 'attached' })
  await attaching
  await host1.dispose()

  mockWorkers.length = 0
  const host2 = installAvatarHost(window, { socketPath: '/trusted', nativeAddonPath: '/trusted/native.node' }, ports, native)
  expect(mockWorkers).toHaveLength(1)
  await host2.dispose()
  expect(mockWorkers[0].postMessage).toHaveBeenCalledWith({ type: 'close' })
 })
