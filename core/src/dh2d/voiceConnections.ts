import type { ConversationBinding } from '../voice/conversationBinding'
import { withChild } from '../abortable'
import type { Abortable, Logger } from '../types'
import type { DH2DPlayerElements, ResolvedDH2DSessionConfig } from './types'
import { createConversationConnection } from '../voice/conversation'
import { createAvatarMediaHost } from '../voice/avatarBridge'
import { validateVoiceSessionId, VoiceProtocolError } from '../voice/conversationProtocol'
export { VoiceProtocolError, voiceClientWebSocketUrl, sendVoiceClientMessage } from '../voice/conversationProtocol'

export type VoiceClientConnection = ReturnType<typeof createConversationConnection>

async function connectOnce(logger: Logger, elements: DH2DPlayerElements, config: ResolvedDH2DSessionConfig, scope: Abortable,
  observe?: (connection: VoiceClientConnection) => () => void, binding?: ConversationBinding): Promise<VoiceClientConnection> {
  const connection = createConversationConnection({ voice: { ...config.voiceClient!, sessionId: config.voiceClient!.sessionId! },
    videoId: config.videoId, mediaHost: createAvatarMediaHost(), logger, audioInput: config.audioInput, bindingContainer: elements.container, binding })
  const unobserve = observe?.(connection)
  const unregister = scope.onabort(() => { void connection.close().catch(() => {}) })
  let failMedia!: (error: Error) => void
  const mediaFailure = new Promise<never>((_, reject) => { failMedia = reject })
  void mediaFailure.catch(() => {})
  const offMedia = connection.on('mediaStatus', status => {
    if (status === 'failed') failMedia(new Error('local media attachment failed'))
  })
  try {
    await Promise.race([connection.ready, mediaFailure])
    return connection
  } catch (error) {
    unobserve?.()
    await connection.close()
    throw error
  } finally {
    offMedia()
    unregister()
  }
}

/** Existing attempt timeout/retry coordinator; initial media failure rejects the
 * pending handshake attempt for the existing retry delay, while post-handshake
 * media remount/failure never creates another conversation attempt. */
export async function connectVoiceClient(logger: Logger, elements: DH2DPlayerElements, config: ResolvedDH2DSessionConfig, abortable: Abortable,
  observe?: (connection: VoiceClientConnection) => () => void, binding?: ConversationBinding): Promise<VoiceClientConnection> {
  if (!config.voiceClient) throw new Error('voiceClient configuration is required')
  const sessionConfig = { ...config, voiceClient: { ...config.voiceClient, sessionId: config.voiceClient.sessionId || 'avatar-channel-session' } }
  validateVoiceSessionId(sessionConfig.voiceClient.sessionId)
  const rootLogger = logger.push((_, ...args) => _('[voice-connect]', ...args))
  for (let i = 0; ; i++) {
    try {
      return await withChild(abortable, async innerAbortable => {
        const tasks: Promise<VoiceClientConnection>[] = [connectOnce(rootLogger, elements, sessionConfig, innerAbortable, observe, binding)]
        const connectTimeout = config.connectTimeout
        let timeout: ReturnType<typeof setTimeout> | undefined
        if (connectTimeout > 0) tasks.push(new Promise<VoiceClientConnection>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`connect timeout after ${connectTimeout}ms`)), connectTimeout)
        }))
        try { return await Promise.race(tasks) }
        catch (error) {
          innerAbortable.abort()
          const [attempt] = await Promise.allSettled([tasks[0]])
          if (attempt.status === 'rejected' && attempt.reason instanceof VoiceProtocolError) throw attempt.reason
          throw error
        } finally {
          if (timeout !== undefined) clearTimeout(timeout)
        }
      })
    } catch (error: any) {
      rootLogger.error(error)
      if (error instanceof VoiceProtocolError || error.message === 'connection aborted') throw error
      await withChild(abortable, scope => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 2000)
        scope.onabort(() => { clearTimeout(timer); reject(new Error('connection aborted')) })
      }))
    }
  }
}

export async function disconnectVoiceClient(_logger: Logger, connection: VoiceClientConnection) { await connection.close() }
