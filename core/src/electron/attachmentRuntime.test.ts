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
import { AttachmentRuntime, type AvatarNative, type ConnectionEvent } from './attachmentRuntime'
import { encodeLocalMedia, decodeLocalMedia, ABGR8888, type LocalMediaRecord } from '../voice/localMediaProtocol'
import type { SharedTextures, TextureIdentity } from './mainTexture'
const target = { sessionId: 'dh', generation: 'g', attachment: 'a' }
const attachment = { conversationSessionId: 'voice', dh2dSessionId: 'dh', generation: 'g', attachment: 'a' }
const layout = { kind: 'layout' as const, target, allocation: 7n, width: 4, height: 3, fourcc: ABGR8888,
  stride: 16n, offset: 0n, modifier: 0n, extent: 48n, rowOrigin: 1, colorSpace: 1, sampleRate: 16000, channels: 1, sampleFormat: 1 }
function deferred() { let resolve!: () => void, reject!: (error: Error) => void; const promise = new Promise<void>((a,b) => { resolve=a;reject=b });return {promise,resolve,reject} }
const tick = async () => { for (let i=0;i<8;i++) await Promise.resolve() }
function fixture(diagnostics?: import('./diagnostics').TextureDiagnosticObserver) {
  let connectionEvent!: (event: ConnectionEvent) => void, audioEvent!: (event: {type:string,message?:string}) => void
  const gpu=deferred(), accepted=deferred(), references: (()=>void)[]=[]
  const controls: LocalMediaRecord[]=[], effects: string[]=[], events: any[]=[]
  const lease={fd:43,close:jest.fn(()=>effects.push('allocation close'))}
  const secondLease={fd:44,close:jest.fn(()=>effects.push('allocation B close'))}
  const playback={submitEligible:jest.fn((_frame:Uint8Array,_state:Uint8Array)=>effects.push('pcm')),stop:jest.fn(async()=>{}),end:jest.fn(),close:jest.fn(async()=>{effects.push('audio close')})}
  const selected=deferred()
  const createPlayback=jest.fn((_wire:readonly [Uint8Array,Uint8Array],callback:(event:{type:string,message?:string})=>void)=>{audioEvent=callback;return playback})
  const connection={retainAllocation:(allocation:bigint)=>allocation===7n?lease:secondLease,acceptLayout:jest.fn(()=>selected.resolve()),sendControl:(wire:Uint8Array)=>controls.push(decodeLocalMedia(wire)),close:jest.fn(async()=>{effects.push('socket close')})}
  const native: AvatarNative={createConnection:(_path,_wire,callback)=>{connectionEvent=callback;return connection},createPlayback,monotonicNs:()=>123n}
  const textures: SharedTextures={importSharedTexture:options=>{references.push(options.allReferencesReleased);return {release:()=>{effects.push('main release');options.allReferencesReleased()}}},
    sendSharedTexture:jest.fn(async(_options,message)=>{effects.push(message.identity.sequence===0n?'probe':'video')})}
  let accepting=false,preparing=false
  const destination={frame:'main-frame',prepare:()=>{preparing=true;return gpu.promise},accepted:()=>{accepting=true;return accepted.promise},retire:jest.fn(async()=>{if(preparing)gpu.reject(Error('retired'));if(accepting)accepted.reject(Error('retired'))})}
  const runtime=new AttachmentRuntime(attachment,'/trusted/socket',native,textures,destination,event=>events.push(event),diagnostics)
  return {runtime,gpu,accepted,selected,connection,playback,createPlayback,textures,effects,events,lease,secondLease,controls,
    layouts:()=>{
      connectionEvent({type:'layout',wire:encodeLocalMedia(layout),fd:42})
      connectionEvent({type:'layout',wire:encodeLocalMedia({...layout,allocation:8n}),fd:44})
    },
    send:(event:ConnectionEvent)=>connectionEvent(event),audio:(type:string)=>audioEvent({type})}
}
it('waits actual audio and receiver allocation acceptance before READY, then selected ATTACHED',async()=>{
 const f=fixture();let ready=false;const attaching=f.runtime.attach().then(()=>{ready=true})
 f.layouts();f.audio('audioReady');await tick();expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 f.gpu.resolve();await tick();expect(f.effects).toContain('probe');expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 f.accepted.resolve();await f.selected.promise;expect(f.connection.acceptLayout).toHaveBeenCalledWith(7n);expect(ready).toBe(false);expect(f.events).toEqual([])
 f.send({type:'attached'});await attaching;expect(ready).toBe(true);await f.runtime.close();expect(f.lease.close).toHaveBeenCalledTimes(1);expect(f.secondLease.close).toHaveBeenCalledTimes(1)
})
it('requires both independently accepted probes and constructs one paired audio owner', async () => {
 const f=fixture();const first=deferred(),second=deferred(),probing=deferred()
 // External shared-texture delivery is the causal acceptance boundary.
 const original=f.textures.sendSharedTexture
 f.textures.sendSharedTexture=async(options,message)=>{
   await original(options,message)
   if(message.identity.sequence===0n){
     if(message.identity.allocation===7n)await first.promise
     else {probing.resolve();await second.promise}
   }
 }
 const attaching=f.runtime.attach()
 f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve()
 await tick();expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 first.resolve();await probing.promise;expect(f.connection.acceptLayout).not.toHaveBeenCalled()
 second.resolve();await f.selected.promise
 expect(f.connection.acceptLayout.mock.calls).toEqual([[7n],[8n]])
 expect(f.createPlayback).toHaveBeenCalledTimes(1)
 expect(f.createPlayback.mock.calls[0][0].map(wire=>decodeLocalMedia(wire))).toEqual([layout,{...layout,allocation:8n}])
 f.send({type:'attached'});await attaching;await f.runtime.close()
})

it('dispatches one native-eligible pair and applies only healthy submission; EOS is not a turn event',async()=>{
 const f=fixture();const attaching=f.runtime.attach();f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve();await f.selected.promise;f.send({type:'attached'});await attaching
 const frame={kind:'frame' as const,target,sequence:1n,allocation:7n,rendererFrame:9n,producedNs:0n,sampleStart:0n,sampleCount:1n,pcm:Uint8Array.of(1,2)}
 f.send({type:'eligible',frame:encodeLocalMedia(frame),state:encodeLocalMedia({kind:'state',target,effectiveFrame:1n,snapshot:true,turnId:'A1',audioActive:true}),originNs:7n,revision:2n})
 await tick();expect(f.effects.slice(-3)).toEqual(['pcm','video','main release']);expect(f.events).toEqual([])
 const id:TextureIdentity={...target,allocation:7n,sequence:1n};f.runtime.submitted(id,true)
 expect(f.events).toEqual([{type:'frameApplied',generation:'g',sequence:1n,turnId:'A1',audioActive:true}]);expect(f.controls[0]).toMatchObject({kind:'reuseAck',submissionReceiptNs:123n,phaseOriginNs:7n})
 await f.runtime.stop('A1');expect(f.playback.stop).toHaveBeenCalledWith('dh','g','a','A1');f.send({type:'eos'});expect(f.playback.end).toHaveBeenCalledTimes(1);expect(f.events).toHaveLength(1);await f.runtime.close()
})
it.each(['buffer','offset-view'])('dispatches exact paired bytes from %s before video',async representation=>{
 const f=fixture();const attaching=f.runtime.attach();f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve();await f.selected.promise;f.send({type:'attached'});await attaching
 const frame=encodeLocalMedia({kind:'frame',target,sequence:1n,allocation:7n,rendererFrame:9n,producedNs:0n,sampleStart:0n,sampleCount:2n,pcm:Uint8Array.of(1,2,3,4)})
 const state=encodeLocalMedia({kind:'state',target,effectiveFrame:1n,snapshot:true,turnId:'A1',audioActive:true})
 const input=(wire:Uint8Array)=>{
  if(representation==='buffer')return Buffer.from(wire)
  const padded=new Uint8Array(wire.length+8);padded.fill(255);padded.set(wire,3);return padded.subarray(3,3+wire.length)
 }
 f.send({type:'eligible',frame:input(frame),state:input(state),originNs:7n,revision:0n})
 expect(f.effects.slice(-2)).toEqual(['pcm','video'])
 const [actualFrame,actualState]=f.playback.submitEligible.mock.calls[0]
 expect(Array.from(actualFrame)).toEqual(Array.from(frame));expect(Array.from(actualState)).toEqual(Array.from(state))
 await tick();f.runtime.submitted({...target,allocation:7n,sequence:1n},true)
 expect(f.controls).toHaveLength(1);await f.runtime.close()
})
it('retains pre-LAYOUT scoped stop until its actual playback owner accepts it',async()=>{
 const f=fixture();const attaching=f.runtime.attach();let stopped=false
 const stop=f.runtime.stop('A1').then(()=>{stopped=true});await tick();expect(stopped).toBe(false)
 f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve()
 await f.selected.promise;await stop;expect(f.playback.stop).toHaveBeenCalledWith('dh','g','a','A1')
 f.send({type:'attached'});await attaching;await f.runtime.close()
})
it('close fences a submitted transfer while send remains pending',async()=>{
 const f=fixture();const attaching=f.runtime.attach();f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve();await f.selected.promise;f.send({type:'attached'});await attaching
 const sent=deferred();(f.textures.sendSharedTexture as jest.Mock).mockImplementationOnce(()=>sent.promise)
 const frame={kind:'frame' as const,target,sequence:1n,allocation:7n,rendererFrame:9n,producedNs:0n,sampleStart:0n,sampleCount:1n,pcm:Uint8Array.of(1,2)}
 f.send({type:'eligible',frame:encodeLocalMedia(frame),state:encodeLocalMedia({kind:'state',target,effectiveFrame:1n,snapshot:true,turnId:'A1',audioActive:true}),originNs:7n,revision:2n})
 f.runtime.submitted({...target,allocation:7n,sequence:1n},true)
 const closing=f.runtime.close();sent.resolve();await closing;expect(f.events).toEqual([]);expect(f.controls).toEqual([])
})
it('retains both independent descriptor leases while two transfers retire',async()=>{
 const f=fixture();const attaching=f.runtime.attach();f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve();await f.selected.promise;f.send({type:'attached'});await attaching
 const first=deferred(),second=deferred(),references:(()=>void)[]=[]
 f.textures.importSharedTexture=options=>{references.push(options.allReferencesReleased);return {release(){}}}
 f.textures.sendSharedTexture=async(_options,message)=>{await (message.identity.sequence===1n?first.promise:second.promise)}
 for(const sequence of [1n,2n])f.send({type:'eligible',frame:encodeLocalMedia({kind:'frame',target,sequence,allocation:sequence===1n?7n:8n,rendererFrame:sequence,producedNs:0n,sampleStart:sequence-1n,sampleCount:1n,pcm:Uint8Array.of(Number(sequence),0)}),state:encodeLocalMedia({kind:'state',target,effectiveFrame:sequence,snapshot:true,turnId:'A1',audioActive:true}),originNs:7n,revision:0n})
 const closing=f.runtime.close();await tick()
 expect(f.lease.close).not.toHaveBeenCalled();expect(f.secondLease.close).not.toHaveBeenCalled()
 first.resolve();references[0]();await tick()
 expect(f.lease.close).not.toHaveBeenCalled();expect(f.secondLease.close).not.toHaveBeenCalled()
 second.resolve();await tick();expect(f.secondLease.close).not.toHaveBeenCalled()
 references[1]();await closing
 expect(f.lease.close).toHaveBeenCalledTimes(1);expect(f.secondLease.close).toHaveBeenCalledTimes(1)
 expect(f.controls).toEqual([]);expect(f.events).toEqual([])
 const actual=f.playback.submitEligible.mock.calls.map(([wire])=>decodeLocalMedia(wire))
 expect(actual.map(value=>value.kind==='frame'&&Array.from(value.pcm))).toEqual([[1,0],[2,0]])
})

it('close during audio/graphics preparation cancels and joins without READY or released allocation early',async()=>{
 const f=fixture();const attaching=f.runtime.attach();const outcome=expect(attaching).rejects.toThrow('retired');f.send({type:'layout',wire:encodeLocalMedia(layout),fd:42});await f.runtime.close();await outcome
 expect(f.connection.acceptLayout).not.toHaveBeenCalled();expect(f.playback.close).not.toHaveBeenCalled();expect(f.lease.close).toHaveBeenCalledTimes(1)
})

it.each(['record', 'throw'])('diagnostics %s preserve paired dispatch, applied output and native receipt in ACK', async mode => {
 const diagnostics: import('./diagnostics').TextureDiagnostic[] = []
 const f=fixture(event=>{diagnostics.push(event);if(mode==='throw')throw new Error('diagnostic failed')})
 const attaching=f.runtime.attach();f.layouts();f.audio('audioReady');f.gpu.resolve();f.accepted.resolve();await f.selected.promise;f.send({type:'attached'});await attaching
 const frame={kind:'frame' as const,target,sequence:1n,allocation:7n,rendererFrame:9n,producedNs:42n,sampleStart:0n,sampleCount:1n,pcm:Uint8Array.of(1,2)}
 f.send({type:'eligible',frame:encodeLocalMedia(frame),state:encodeLocalMedia({kind:'state',target,effectiveFrame:1n,snapshot:true,turnId:'A1',audioActive:true}),originNs:7n,revision:2n})
 await tick();f.runtime.submitted({...target,allocation:7n,sequence:1n},true)
 expect(f.effects.slice(-3)).toEqual(['pcm','video','main release'])
 expect(f.events).toEqual([{type:'frameApplied',generation:'g',sequence:1n,turnId:'A1',audioActive:true}])
 const stages=diagnostics.map(event=>event.stage)
 expect(stages).toEqual(expect.arrayContaining(['eligible','import.begin','import.end','transfer.begin','transfer.end',
   'references.released','main.release.complete','submission.receipt','reuse.send.begin','reuse.send.end']))
 expect(stages.indexOf('reuse.send.begin')).toBeGreaterThan(stages.indexOf('main.release.complete'))
 expect(stages.indexOf('reuse.send.begin')).toBeGreaterThan(stages.indexOf('references.released'))
 expect(diagnostics[0].detail).toMatchObject({rendererFrame:'9',producedNs:'42',turnId:'A1',audioActive:true})
 for(const event of diagnostics)expect(event.detail.monotonicNs).toBe('123')
 expect(f.controls[0]).toMatchObject({kind:'reuseAck',submissionReceiptNs:123n})
 await f.runtime.close()
})

it('forwards v3 timeline position observedNs through TimelineWorkerHost to destination.outputPosition', async () => {
 mockWorkers.length = 0
 const positions: Array<[unknown, bigint, boolean, bigint | undefined]> = []
 const native: AvatarNative = {
  localMediaVersion: 3,
  claimAllocation: () => ({ fd: 43, close: jest.fn() }),
  createConnection: jest.fn(),
  createPlayback: jest.fn(),
  monotonicNs: () => 123n,
 }
 const textures: SharedTextures = {
  importSharedTexture: options => ({ release: () => options.allReferencesReleased() }),
  sendSharedTexture: jest.fn(async () => {}),
 }
 const destination = {
  frame: 'main-frame',
  prepare: jest.fn(async () => {}),
  outputPosition: (t: unknown, samplePosition: bigint, valid: boolean, observedNs?: bigint) => {
   positions.push([t, samplePosition, valid, observedNs])
  },
  accepted: jest.fn(async () => {}),
  retire: jest.fn(async () => {}),
 }
 const runtime = new AttachmentRuntime(
  { ...attachment, localMediaVersion: 3 },
  '/trusted/socket',
  native,
  textures,
  destination,
  () => {},
  undefined,
  '/trusted/native.node',
 )
 const attaching = runtime.attach()
 const worker = mockWorkers[0]
 expect(worker).toBeDefined()
 worker.emit('message', { type: 'attached' })
 await attaching

 worker.emit('message', { type: 'position', samplePosition: 512n, observedNs: 1_000_000_000n, valid: true })
 worker.emit('message', { type: 'position', samplePosition: 512n, observedNs: 1_021_333_333n, valid: false })
 expect(positions).toEqual([
  [target, 512n, true, 1_000_000_000n],
  [target, 512n, false, 1_021_333_333n],
 ])

 await runtime.close()
 worker.emit('message', { type: 'position', samplePosition: 1024n, observedNs: 1_042_666_666n, valid: true })
 expect(positions).toHaveLength(2)
})

it('v3 overlaps graphics preparation and texture bootstrap with worker audioReady before acceptLayout', async () => {
 mockWorkers.length = 0
 const native: AvatarNative = {
  localMediaVersion: 3,
  claimAllocation: () => ({ fd: 43, close: jest.fn() }),
  createConnection: jest.fn(),
  createPlayback: jest.fn(),
  monotonicNs: () => 123n,
 }
 const prepared = deferred()
 const destination = {
  frame: {},
  prepare: jest.fn(async () => { await prepared.promise }),
  outputPosition: jest.fn(),
  accepted: jest.fn(async () => {}),
  retire: jest.fn(async () => {}),
 }
 const sendSharedTexture = jest.fn(async () => {})
 const runtime = new AttachmentRuntime(
  { ...attachment, localMediaVersion: 3 },
  '/trusted',
  native,
  { importSharedTexture: options => ({ release: () => options.allReferencesReleased() }), sendSharedTexture },
  destination,
  () => {},
  undefined,
  '/trusted/native.node',
 )
 const attaching = runtime.attach()
 const worker = mockWorkers[0]
 worker.emit('message', { type: 'layout', wire: encodeLocalMedia(layout, 3) })
 worker.emit('message', { type: 'layout', wire: encodeLocalMedia({ ...layout, allocation: 8n }, 3) })
 await tick()
 // Graphics prepare started immediately without waiting for audioReady.
 expect(destination.prepare).toHaveBeenCalledTimes(1)
 prepared.resolve()
 await tick()
 await tick()
 // Both bootstrap probes completed while audioReady is still pending; acceptLayout must wait for audioReady.
 expect(sendSharedTexture).toHaveBeenCalledTimes(2)
 expect(worker.postMessage.mock.calls.filter(([m]: any) => m.type === 'accept')).toHaveLength(0)

 worker.emit('message', { type: 'audioReady' })
 await tick()
 expect(worker.postMessage.mock.calls.filter(([m]: any) => m.type === 'accept')).toEqual([
  [{ type: 'accept', allocation: 7n }],
  [{ type: 'accept', allocation: 8n }],
 ])
 worker.emit('message', { type: 'attached' })
 await attaching
 await runtime.close()
})
