import qrcode from 'qrcode-generator'
import type { Logger } from '../types'
import type { ChannelBindingError, ChannelBindingSnapshot, ChannelBindingWorkflow } from './channelBinding'
import { WECHAT_CLAWBOT_GUIDE_GIF_DATA_URI } from './wechatGuideGif'

const SAFE_UI_ERROR_CODES = new Set([
  'invalid_arguments',
  'invalid_request',
  'unknown_operation',
  'binding_unavailable',
])

const FADE_MS = 180
const AWAITING_FIRST_MESSAGE_TEXT = '微信绑定成功，请在微信中选择「微信 ClawBot」并发送任意一条消息'
const messages: Record<ChannelBindingSnapshot['state'], string> = {
  initiating: '正在准备微信二维码…', qr: '请使用微信扫描二维码', scanned: '已扫描，请在微信中确认',
  expired: '二维码已更新，请重新扫描', verification: '请输入微信显示的验证码',
  bound: '微信绑定成功', failed: '微信绑定失败，请稍后重试', cancelled: '微信绑定已关闭',
}

/** Local encoding, with a four-module quiet zone included in the SVG viewBox. */
function qrSvg(text: string): SVGSVGElement {
  const qr = qrcode(0, 'M')
  const previousEncoding = qrcode.stringToBytes
  try {
    qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8']
    qr.addData(text)
  } finally {
    qrcode.stringToBytes = previousEncoding
  }
  qr.make()
  const size = qr.getModuleCount()
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', `0 0 ${size + 8} ${size + 8}`)
  svg.setAttribute('shape-rendering', 'crispEdges')
  svg.style.cssText = 'display:block;width:100%;height:100%;background:white'
  const path = document.createElementNS(ns, 'path')
  const cells: string[] = []
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) cells.push(`M${col + 4},${row + 4}h1v1h-1z`)
    }
  }
  path.setAttribute('d', cells.join(''))
  path.setAttribute('fill', '#000')
  svg.append(path)
  return svg
}

/** Internal, one controller per connection; never owns backend cancellation. */
export function createChannelBindingUI(
  container: HTMLElement,
  workflow: ChannelBindingWorkflow,
  logger?: Logger,
) {
  const logUi = (level: 'log' | 'warn', message: string) => {
    try {
      logger?.[level]?.(message)
    } catch {
      // UI logging is an observer; it cannot disturb rendering or dismissal.
    }
  }

  const root = document.createElement('section')
  root.dataset.bindingUi = ''
  root.setAttribute('aria-live', 'polite')
  root.style.cssText = `position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:20;width:min(240px,72%);max-height:calc(100% - 24px);overflow:auto;color:white;text-align:center;pointer-events:auto;opacity:1;transition:opacity ${FADE_MS}ms ease`
  root.hidden = true
  const qr = document.createElement('div')
  qr.dataset.bindingQr = ''
  qr.setAttribute('role', 'img')
  qr.setAttribute('aria-label', '微信绑定二维码')
  qr.style.cssText = `width:100%;opacity:0;transition:opacity ${FADE_MS}ms ease`
  qr.style.aspectRatio = '1'
  const guide = document.createElement('div')
  guide.dataset.bindingGuide = ''
  guide.style.cssText = `width:100%;opacity:0;transition:opacity ${FADE_MS}ms ease`
  guide.hidden = true
  const status = document.createElement('p')
  const form = document.createElement('form')
  const input = document.createElement('input')
  input.setAttribute('aria-label', '微信验证码')
  input.autocomplete = 'one-time-code'
  input.inputMode = 'numeric'
  input.style.cssText = 'box-sizing:border-box;width:100%;padding:9px'
  const submit = document.createElement('button')
  submit.type = 'submit'
  submit.textContent = '提交验证码'
  const verification = document.createElement('p')
  const dismiss = document.createElement('button')
  dismiss.type = 'button'
  dismiss.dataset.bindingDismiss = ''
  dismiss.textContent = '关闭'
  for (const button of [submit, dismiss]) {
    button.style.cssText = 'border:0;border-radius:8px;padding:9px 16px;margin:4px;background:#ff671d;color:white;cursor:pointer'
  }
  form.append(input, submit)
  form.hidden = true
  root.append(qr, guide, status, form, verification, dismiss)
  container.append(root)

  let current: ChannelBindingSnapshot | undefined
  let disposed = false
  let generation = 0
  let targetQr: string | null = null
  let targetGuide = false
  let transition: ReturnType<typeof setTimeout> | undefined
  let appearance: ReturnType<typeof setTimeout> | undefined
  let guideTransition: ReturnType<typeof setTimeout> | undefined
  let guideAppearance: ReturnType<typeof setTimeout> | undefined
  let hiding: ReturnType<typeof setTimeout> | undefined
  let success: ReturnType<typeof setTimeout> | undefined

  function clearGuideImmediate() {
    targetGuide = false
    clearTimeout(guideTransition)
    clearTimeout(guideAppearance)
    guide.style.opacity = '0'
    guide.hidden = true
    guide.replaceChildren()
  }

  function showGuide(visible: boolean, waitForQrFade: boolean) {
    if (targetGuide === visible) return
    targetGuide = visible
    clearTimeout(guideTransition)
    clearTimeout(guideAppearance)
    if (!visible) {
      guide.style.opacity = '0'
      if (!guide.hidden || guide.childElementCount) {
        guideTransition = setTimeout(() => {
          if (targetGuide || disposed) return
          guide.hidden = true
          guide.replaceChildren()
        }, FADE_MS)
      }
      return
    }
    const mount = () => {
      if (!targetGuide || disposed) return
      qr.hidden = true
      guide.replaceChildren()
      const img = document.createElement('img')
      img.src = WECHAT_CLAWBOT_GUIDE_GIF_DATA_URI
      img.alt = '在微信中选择 微信 ClawBot 并发送任意一条消息'
      img.style.cssText = 'display:block;width:100%;height:auto;border-radius:18px;box-shadow:0 12px 32px rgba(0,0,0,0.4)'
      guide.append(img)
      guide.style.opacity = '0'
      guide.hidden = false
      logUi('log', 'channel_binding_ui guide_rendered')
      guideAppearance = setTimeout(() => {
        if (targetGuide && !disposed) guide.style.opacity = '1'
      }, 16)
    }
    if (waitForQrFade) guideTransition = setTimeout(mount, FADE_MS)
    else mount()
  }

  function showQr(text: string | null) {
    if (targetQr === text) return
    targetQr = text
    clearTimeout(transition)
    clearTimeout(appearance)
    qr.style.opacity = '0'
    const replace = () => {
      qr.replaceChildren()
      if (!text || disposed) return
      try {
        qr.hidden = false
        qr.append(qrSvg(text))
        logUi('log', 'channel_binding_ui qr_rendered')
        appearance = setTimeout(() => { qr.style.opacity = '1' }, 16)
      } catch {
        logUi('warn', 'channel_binding_ui qr_render_failed')
        status.textContent = '二维码无法显示，请重试'
      }
    }
    if (qr.childElementCount) transition = setTimeout(replace, FADE_MS)
    else replace()
  }

  function hide(reason: 'cancelled' | 'bound' | 'message_received' | 'dismiss') {
    logUi('log', `channel_binding_ui hide reason=${reason}`)
    generation++
    input.value = ''
    form.hidden = true
    showQr(null)
    showGuide(false, false)
    root.style.opacity = '0'
    clearTimeout(hiding)
    hiding = setTimeout(() => {
      root.hidden = true
      qr.hidden = false
    }, FADE_MS)
  }

  const onDismiss = () => {
    if (disposed) return
    logUi('log', `channel_binding_ui dismiss state=${current ? current.state : 'none'}`
      + ` revision=${current ? current.revision : 'none'}`)
    if (current) workflow.cancel(current.operation_id)
    hide('dismiss')
  }
  const onSubmit = async (event: Event) => {
    event.preventDefault()
    if (disposed || form.hidden || submit.disabled || !input.value.trim()) return
    const owner = generation
    const code = input.value
    input.value = ''
    submit.disabled = true
    verification.textContent = ''
    try {
      const result = await workflow.verify(code)
      if (!disposed && generation === owner) {
        verification.textContent = result.accepted ? '验证码已提交' : '验证码未通过，请重试'
      }
    } catch {
      if (!disposed && generation === owner) verification.textContent = '验证码提交失败，请重试'
    } finally {
      if (!disposed && generation === owner) submit.disabled = false
    }
  }
  dismiss.addEventListener('click', onDismiss)
  form.addEventListener('submit', onSubmit)

  return {
    update(snapshot: ChannelBindingSnapshot) {
      if (disposed) return
      generation++
      clearTimeout(hiding)
      clearTimeout(success)
      const sameOperation = current?.operation_id === snapshot.operation_id
      current = snapshot
      logUi('log', `channel_binding_ui update state=${snapshot.state} revision=${snapshot.revision}`
        + ` has_qr=${snapshot.qr_url !== null && snapshot.qr_url !== ''}`
        + ` same_op=${sameOperation}`)
      input.value = ''
      submit.disabled = false
      verification.textContent = ''
      const awaitingFirstMessage = snapshot.state === 'bound' && snapshot.awaiting_first_message === true
      const messageReceived = snapshot.state === 'bound' && snapshot.awaiting_first_message === false
      status.textContent = awaitingFirstMessage ? AWAITING_FIRST_MESSAGE_TEXT : messages[snapshot.state]
      if (snapshot.state === 'cancelled') { hide('cancelled'); return }
      if (messageReceived) { hide('message_received'); return }
      root.hidden = false
      root.style.opacity = '1'
      form.hidden = snapshot.state !== 'verification' || !snapshot.verification
      const terminal = snapshot.state === 'bound' || snapshot.state === 'failed'
      const hadQr = qr.childElementCount > 0
      if (awaitingFirstMessage) {
        showQr(null)
        showGuide(true, hadQr)
        return
      }
      clearGuideImmediate()
      qr.hidden = false
      showQr(terminal ? null : snapshot.qr_url || (sameOperation ? targetQr : null))
      if (snapshot.state === 'bound') success = setTimeout(() => hide('bound'), 3000)
    },
    error(error: ChannelBindingError) {
      if (disposed) return
      const code = typeof error?.code === 'string' && SAFE_UI_ERROR_CODES.has(error.code)
        ? error.code
        : 'unknown'
      logUi('warn', `channel_binding_ui error code=${code}`)
      root.hidden = false
      root.style.opacity = '1'
      status.textContent = error.message
    },
    dispose() {
      if (disposed) return
      if (current !== undefined) {
        logUi('log', `channel_binding_ui dispose state=${current.state} revision=${current.revision}`)
      }
      disposed = true
      generation++
      for (const timer of [transition, appearance, guideTransition, guideAppearance, hiding, success]) clearTimeout(timer)
      input.value = ''
      dismiss.removeEventListener('click', onDismiss)
      form.removeEventListener('submit', onSubmit)
      root.remove()
    },
  }
}
