
export const LogLevel = ["debug", "log", "warn", "error"] as const
export type Logger = Pick<typeof console, typeof LogLevel[number]> & {
  push: (_: (parent: (...args: any) => void, ...args: any) => void) => Logger
}

export const DHStatus = ["sleeping", "listening", "talking", "sleep_talking"] as const
export const DHAsrSessionCommand = ["start", "stop"] as const
export const DHInputMessageType = ["wakeup", "sleep", "input", "asr_session", "config", "ping"] as const
export type ChatMessage = {
  role: | 'system' | 'user' | 'assistant',
  content: string,
}

/**
 * Represents messages sent from the client to the server.
 */
export type DHInputMessage =
  /**
   * Control messages to manage the session state.
   * @property type - The type of control message: 'wakeup', 'sleep', or 'input'.
   * @property text - Optional text input from the user.
   * @property bot_text - Optional text to be spoken by the bot.
   */
  | { type: | 'wakeup' | 'sleep' | 'input', text?: string, bot_text?: string }
  /**
   * Messages to control the Automatic Speech Recognition session.
   * @property type - Indicates this is an ASR session message.
   * @property command - The command to execute: 'start' or 'stop' the ASR session.
   * @property should_respond - Optional flag indicating if the system should generate a response.
   */
  | { type: 'asr_session', command: typeof DHAsrSessionCommand[number], should_respond?: boolean }
  /**
   * Message to configure the digital human's settings.
   * @property type - Indicates this is a configuration message.
   * @property message_prefix - Optional array of initial messages to send to the digital human.
   * @property voice - Optional voice to use for the digital human.
   * @property asr_model - Optional ASR model to use for the digital human.
   * @property llm_service - Optional LLM service configuration.
   * @property llm_config - Optional LLM configuration.
   * @property history - Optional array of chat messages to use as history.
   */
  | {
    type: 'config',
    message_prefix?: ChatMessage[],
    voice?: string,
    asr_model?: | 'local' | 'remote',
    tts_model?: | 'local' | 'remote',
    mode?: | 'duplex' | 'half_duplex',
    llm_service?: | {
      provider: 'openai',
      endpoint?: string,
      token?: string,
    }
    | {
      provider: 'musachat'
    }
    | {
      provider: 'musachat_local'
    }
    | {
      provider: 'faq',
      config_file: string
    },
    llm_config?: {
      model?: string,
      temperature?: number,
      max_tokens?: number,
      top_p?: number,
    },
    tts_config?: {
      provider: 'aliyun',
      voice: string,
      appkey: string,
      token: string,
      endpoint?: string,
    }
    | {
      provider: 'volcengine',
      voice: string,
      appid: string,
      token: string,
      cluster: string,
      endpoint?: string,
    }
    | {
      provider: 'mthreads',
      voice: string,
      endpoint?: string
    }
    | {
      provider: 'local',
      voice: string,
      endpoint?: string
    }
    history?: ChatMessage[],
  }
  /**
   * Message to send a ping to the server.
   * @property type - Indicates this is a ping message.
   * @property timestamp - The timestamp of the ping message.
   */
  | { type: 'ping', timestamp: string }


export const DHOutputMessageType = ["audio_text", "bot_output", "message_record", "status_change", "pong", "asr_session", "asr_process", "session_ended", "start_tool_call", "finish_tool_call", "error", "rtt", "command", "command.result", "history.reset", "tool.update"] as const
type ToolCall = {type: 'function' | 'official', function: {name: string, arguments?: Record<string, any>}} | {
  type: 'unknown'
}

export type ToolUpdateProducer = 'client' | 'server'
export type ToolUpdateState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export type ToolUpdateTimingScope = 'server_execution' | 'pi_execution' | 'frontend_round_trip'
export type ToolUpdateTiming = {
  scope: ToolUpdateTimingScope,
  elapsed_ms: number,
}
export type ToolUpdateError = {
  code?: string,
  kind?: string,
  message: string,
  phase?: string,
  [key: string]: any,
}
export type ToolUpdateOutputMessage = {
  type: 'tool.update',
  session_id: string,
  client_connection_id: string,
  turn_id: string,
  call_id: string,
  producer: ToolUpdateProducer,
  name: string,
  state: ToolUpdateState,
  generation?: number,
  server_generation?: number,
  call_instance_id?: string,
  arguments?: Record<string, any>,
  result?: any,
  error?: ToolUpdateError,
  timing?: ToolUpdateTiming,
}

/**
 * Represents messages received from the server.
 */
export type DHOutputMessage =
  /**
   * Message containing transcribed audio text.
   * @property type - Indicates this message contains audio text.
   * @property text - The transcribed text from audio.
   */
  | { type: 'audio_text', text: string, }
  /**
   * Message containing text output from the LLM (Large Language Model).
   * @property type - Indicates this message contains bot output text.
   * @property text - The text generated by the LLM.
   */
  | { type: 'bot_output', text: string, }
  /**
   * Message containing a conversation record.
   * @property type - Indicates this is a message record.
   * @property message - The conversation message details.
   * @property message.role - The role of the message sender: 'user' or 'assistant'.
   * @property message.content - The content of the message.
   */
  | {
    type: 'message_record',
    message: ChatMessage,
  }
  /**
 * Message to change the digital human's status.
 * @property type - Indicates this is a status change message.
 * @property status - The new status to set for the digital human.
 */
  | { type: 'status_change', status: typeof DHStatus[number] }
  /**
   * Message containing ASR (Automatic Speech Recognition) session information.
   * @property type - Indicates this is an ASR session message.
   * @property sentence - Optional partial or complete transcription of the current utterance.
   * @property completed - Optional flag indicating if the current utterance is complete.
   * @property should_respond - Optional flag indicating if the system should generate a response.
   */
  | { type: 'asr_session', sentence?: string, completed?: boolean, should_respond?: boolean }
  /**
   * Message containing streaming ASR progress for wakeup-driven conversations.
   * @property type - Indicates this message contains ASR progress updates.
   * @property sentence - Optional partial or complete transcription of the current utterance.
   * @property completed - Optional flag indicating if the current utterance is complete.
   */
  | { type: 'asr_process', sentence?: string, completed?: boolean }
  /**
   * Message to acknowledge a ping.
   * @property type - Indicates this is a pong message.
   * @property timestamp - The timestamp of the ping message.
   */
  | { type: 'pong', timestamp: string }
  /**
 * Message to indicate the session has ended.
 * @property type - Indicates this is a session ended message.
 */
  | { type: 'session_ended' }
  /**
   * Message indicating the start of a tool call.
   * @property type - Indicates this is a tool call initiation message.
   * @property tool_call - The details of the tool call being started.
   */
  | { type: 'start_tool_call', tool_call: ToolCall }
  /**
   * Message indicating the completion of a tool call.
   * @property type - Indicates this is a tool call completion message.
   * @property tool_call - The details of the finished tool call.
   * @property result - (Optional) The result returned by the tool call.
   */
  | { type: 'finish_tool_call', tool_call: ToolCall, result?: string }
  /**
   * Message indicating an error has occurred.
   * @property type - Indicates this is an error message.
   * @property code - The numeric error code representing the specific error.
   */
  | { type: 'error', code: number }
  /**
   * Message reporting round-trip time (RTT) metrics.
   * @property type - Indicates this is an RTT message.
   * @property service - The name of the measured service.
   * @property rtt_ms - The measured round-trip time in milliseconds.
   * @property session_id - (Optional) Identifier of the session the RTT measurement relates to.
   * @property timestamp - (Optional) Timestamp when the RTT was measured.
   */
  | {
    type: 'rtt',
    service: string,
    rtt_ms: number,
    session_id?: string,
    timestamp?: string
  }
  /**
   * Message to indicate a command has been received.
   * @property type - Indicates this is a command message.
   * @property name - The command to execute.
   */
  | {
    type: 'command'
    name?: string
    /** Frontend-interpreted payload; transport does not restrict actions. */
    [key: string]: any
  }
  /** Voice command outcomes and history notifications, forwarded unchanged. */
  | {
    type: 'command.result' | 'history.reset'
    session_id: string
    request_id?: string
    [key: string]: any
  }
  /** Validated tool-call lifecycle updates forwarded from the voice client. */
  | ToolUpdateOutputMessage


export type EventSource<T> = {
  on<K extends keyof T>(event: K, handler: (_: T[K]) => void): () => void
  off<K extends keyof T>(event: K, handler: (_: T[K]) => void): void
  off<K extends keyof T>(event: K): void
}

export type EventTarget<T> = {
  emit<K extends keyof T>(event: K, data: T[K]): void
}

export type Observable<T> = EventSource<T> & T
export type Box<T> = Observable<{ value: T }>

/**
 * Interface for objects that can be aborted.
 */
export type Abortable = {
  /**
   * Aborts the operation and calls all registered abort handlers.
   */
  abort: () => void
  /**
   * Registers a handler to be called when abort is triggered.
   * @param _ - The handler function to call on abort.
   * @returns A function that, when called, removes the handler.
   */
  onabort: (_: () => void) => (() => void)
}

export type Config = {
  /** Show the encoded top stripe; omitted/false crops it visually only. */
  show_turn_id?: boolean,
  /**
   * The server endpoint URL.
   * @default 'http://localhost:32101'
   */
  endpoint: string
  /**
   * Optional voice client configuration shared by sessions that do not
   * explicitly configure their own. When set, DH2D sessions default to
   * voice-client mode; `https` URLs are upgraded to `wss` when connecting.
   * `voiceClient.dh2d_endpoint` routes the voice-client avatar HTTP
   * operations (avatar discovery and the WebRTC offer exchange) while this
   * top-level `endpoint` stays the legacy service endpoint for all other
   * requests; when `dh2d_endpoint` is omitted in a partial runtime config,
   * those operations fall back to this `endpoint`.
   */
  voiceClient?: import("./dh2d/types").DH2DVoiceClientConfig
}

export const DHConnectionEventTypes = ["message", "audio"] as const;
export type DHConnectionEvents = {
  message: DHOutputMessage;
  audio: ArrayBuffer | Blob;
};


export type UnionEqual<T, U> = [T] extends [U] ? [U] extends [T] ? true : false : false;
export type Diff<L, R> = {
  [K in keyof L as K extends keyof R ? never : K]: L[K]
};

true satisfies
  UnionEqual<DHOutputMessage['type'], typeof DHOutputMessageType[number]>
  & UnionEqual<DHInputMessage['type'], typeof DHInputMessageType[number]>
  & UnionEqual<keyof DHConnectionEvents, typeof DHConnectionEventTypes[number]>
