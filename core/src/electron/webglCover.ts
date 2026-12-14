import { textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import type { TextureIdentity } from './mainTexture'
import type { FrameCover } from './textureReceiver'

const vertexSource = `attribute vec2 position; varying vec2 uv;
void main(){gl_Position=vec4(position,0.,1.);uv=vec2((position.x+1.)*.5,(1.-position.y)*.5);}`
const fragmentSource = `precision mediump float; varying vec2 uv; uniform sampler2D image; uniform bool bottomOrigin;
void main(){vec2 source=vec2(uv.x,bottomOrigin?1.-uv.y:uv.y);gl_FragColor=vec4(texture2D(image,source).rgb,1.);}`

/** Independent GPU texture retains the last copied image for redraw after
 * source release. Completes texImage2D with gl.finish() before releasing the
 * shared source; no readback, rAF or visibility prerequisite.
 * Actual pixel/orientation parity requires separate hardware qualification. */
export class WebGLCover implements FrameCover {
  private gl: WebGLRenderingContext
  private program?: WebGLProgram
  private texture?: WebGLTexture
  private activeTexture?: WebGLTexture
  private stagingPool: WebGLTexture[] = []
  private staged = new Map<bigint, { texture: WebGLTexture, rowOrigin: number, stagedAtMs: number }>()
  private buffer?: WebGLBuffer
  private shaders: WebGLShader[] = []
  private bottomOrigin: WebGLUniformLocation | null = null
  private hasImage = false
  private failed = false
  private disposed = false
  private contextLost = false
  private loss = (event: Event) => {
    event.preventDefault()
    this.contextLost = true
    this.fail(new Error('avatar WebGL context lost'))
  }

  constructor(private canvas: HTMLCanvasElement, private onFailure: (error: Error) => void,
    private diagnostics?: TextureDiagnosticObserver) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: false })
    if (!gl) throw new Error('avatar WebGL unavailable')
    this.gl = gl
    canvas.addEventListener('webglcontextlost', this.loss)
    try {
      const shader = (kind: number, source: string) => {
        const value = gl.createShader(kind); if (!value) throw new Error('avatar shader allocation failed')
        this.shaders.push(value); gl.shaderSource(value, source); gl.compileShader(value)
        if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(value) ?? 'avatar shader compile failed')
        return value
      }
      const program = gl.createProgram(); if (!program) throw new Error('avatar program allocation failed')
      this.program = program
      gl.attachShader(program, shader(gl.VERTEX_SHADER, vertexSource)); gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragmentSource))
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'avatar shader link failed')
      gl.useProgram(program)
      const buffer = gl.createBuffer(), texture = gl.createTexture()
      if (buffer) this.buffer = buffer
      if (texture) { this.texture = texture; this.activeTexture = texture }
      if (!buffer || !texture) throw new Error('avatar storage allocation failed')
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
      const position = gl.getAttribLocation(program, 'position')
      if (position < 0) throw new Error('avatar shader position missing')
      gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
      this.bottomOrigin = gl.getUniformLocation(program, 'bottomOrigin')
      const image = gl.getUniformLocation(program, 'image')
      if (!this.bottomOrigin || !image) throw new Error('avatar shader uniforms missing')
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture); gl.uniform1i(image, 0)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      this.checkFast()
    } catch (error) { this.dispose(); throw error }
  }

  private acquireStagingTexture(): WebGLTexture {
    const inUse = new Set<WebGLTexture>()
    if (this.activeTexture) inUse.add(this.activeTexture)
    for (const entry of this.staged.values()) inUse.add(entry.texture)
    if (this.texture && !inUse.has(this.texture)) return this.texture
    for (const candidate of this.stagingPool) {
      if (!inUse.has(candidate)) return candidate
    }
    const gl = this.gl
    const created = gl.createTexture()
    if (!created) throw new Error('avatar staging texture allocation failed')
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, created)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this.stagingPool.push(created)
    return created
  }

  stage(allocation: bigint, frame: VideoFrame, rowOrigin: number, identity?: TextureIdentity): void {
    try {
      this.checkFast()
      if (rowOrigin !== 1 && rowOrigin !== 2) throw new Error('unsupported avatar row orientation')
      this.staged.delete(allocation)
      const gl = this.gl
      const target = this.acquireStagingTexture()
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, target)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      if (identity) textureDiagnostic(this.diagnostics, 'copy.begin', identity)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
      // Flush texImage2D to the GPU process asynchronously off the T_due path
      // without stalling the renderer main thread behind MUSA GPU work.
      // TextureReceiver holds the VideoFrame/imported custody until T_due
      // (~25-40ms later), and presentStaged/discardStaged fall back to
      // gl.finish() if released within <12ms of staging.
      if (typeof gl.flush === 'function') gl.flush()
      if (identity) textureDiagnostic(this.diagnostics, 'copy.end', identity)
      this.staged.set(allocation, { texture: target, rowOrigin, stagedAtMs: performance.now() })
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error }
  }

  presentStaged(allocation: bigint, identity?: TextureIdentity): void {
    try {
      this.checkFast()
      const entry = this.staged.get(allocation)
      if (!entry) throw new Error('staged avatar texture missing')
      this.staged.delete(allocation)
      const gl = this.gl
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, entry.texture)
      gl.uniform1i(this.bottomOrigin, entry.rowOrigin === 2 ? 1 : 0)
      this.draw(identity)
      if (performance.now() - entry.stagedAtMs < 12) {
        gl.finish()
      } else if (typeof gl.flush === 'function') {
        gl.flush()
      }
      this.activeTexture = entry.texture
      this.hasImage = true
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error }
  }

  discardStaged(allocation: bigint): void {
    const entry = this.staged.get(allocation)
    if (!entry) return
    this.staged.delete(allocation)
    if (!this.disposed && !this.failed && !this.contextLost && performance.now() - entry.stagedAtMs < 12) {
      try { this.gl.finish() } catch { /* ignore on discard */ }
    }
  }

  submit(frame: VideoFrame, rowOrigin: number, identity?: TextureIdentity): void {
    try {
      this.check()
      if (rowOrigin !== 1 && rowOrigin !== 2) throw new Error('unsupported avatar row orientation')
      const gl = this.gl
      const target = this.staged.size === 0 ? this.texture! : this.acquireStagingTexture()
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, target)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      if (identity) textureDiagnostic(this.diagnostics, 'copy.begin', identity)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
      // Wire v2 has no consumer-to-producer DMA-BUF sync fence FD, and
      // Chromium's sharedTexture/VideoFrame release can complete before GPU
      // execution of texImage2D finishes. Complete the copy from the shared
      // surface before returning so REUSE_ACK never permits overwriting an
      // unread allocation.
      gl.finish()
      if (identity) textureDiagnostic(this.diagnostics, 'copy.end', identity)
      gl.uniform1i(this.bottomOrigin, rowOrigin === 2 ? 1 : 0)
      this.draw(identity); this.check(); this.activeTexture = target; this.hasImage = true
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error }
  }

  checkReady(): void { this.checkFast() }

  resize(width: number, height: number): void {
    try {
      this.checkFast()
      if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) throw new Error('invalid avatar canvas dimensions')
      if (this.canvas.width !== width) this.canvas.width = width
      if (this.canvas.height !== height) this.canvas.height = height
      if (this.hasImage) {
        const gl = this.gl
        const current = this.activeTexture ?? this.texture
        if (current) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, current) }
        this.draw(); this.checkFast()
      }
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.canvas.removeEventListener('webglcontextlost', this.loss)
    // Context loss invalidates these handles. Deleting them after restoration
    // raises INVALID_OPERATION on the new context.
    if (!this.contextLost) {
      const gl = this.gl
      if (this.texture) gl.deleteTexture(this.texture)
      for (const tex of this.stagingPool) gl.deleteTexture(tex)
      if (this.buffer) gl.deleteBuffer(this.buffer)
      if (this.program) { gl.useProgram(null); gl.deleteProgram(this.program) }
      for (const shader of this.shaders) gl.deleteShader(shader)
    }
    this.texture = undefined
    this.activeTexture = undefined
    this.stagingPool = []
    this.staged.clear()
    this.buffer = undefined
    this.program = undefined
    this.shaders = []; this.hasImage = false
  }
  private draw(identity?: TextureIdentity) {
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    // Retained-cover resize redraws have no new publication identity/marker.
    if (identity) textureDiagnostic(this.diagnostics, 'draw.begin', identity)
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4)
    if (identity) textureDiagnostic(this.diagnostics, 'draw.end', identity)
  }
  private checkFast() {
    if (this.failed || this.disposed || this.gl.isContextLost()) throw new Error('avatar WebGL unhealthy')
  }
  private check() {
    if (this.failed || this.disposed || this.gl.isContextLost() || this.gl.getError() !== this.gl.NO_ERROR) throw new Error('avatar WebGL unhealthy')
  }
  private fail(error: Error) { if (this.failed || this.disposed) return; this.failed = true; try { this.onFailure(error) } catch { /* failure observer only */ } }
}
