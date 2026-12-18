import { canReadFile } from '@/shared/file-media'
import type { GenerationTurn } from './generation-turn'
import { stepCountIs, streamText, type LanguageModel, type ModelMessage, type StopCondition, type ToolSet } from 'ai'
import { INFLIGHT_FLUSH_INTERVAL_MS, TOOL_MAX_STEPS } from '@/shared/constants'
import type { Message, MessageNote, PersistedStatus, ConversationParams, ConversationPluginSettings, StepUsage, Usage } from '@/shared/models'
import { toolResultPart, type Part, type ToolCallPart, type ToolResultPart } from '@/shared/parts'
import type { SendCommand, WsCommand } from '@/shared/ws'
import { ASK_USER_TOOL_ID, parseConversationPluginSettings } from '@/shared/plugins'
import { pluginManifests } from '@/shared/plugin-manifests'
import { AskUserInputSchema } from '@/plugins/ask-user/shared'
import { createAskUserToolCallRepair } from '@/plugins/ask-user/server/repair'
import type { ModelRow, ProviderInterfaceRow, ProviderRow, ConversationRow } from '../../db/schema'
import { PartAccumulator } from '../llm/accumulator'
import { logLifecycle, partsBytes } from './lifecycle-log'
import { buildModelMessages, buildProviderOptions, carriesToolResultImages, INTERJECTED, interjectedUserMessage, requiredAttachmentIds, toolAttachmentsMessage, toolDeliveredAttachmentIds, type AttachmentInput } from '../llm/messages'
import { generationDurationMs, toStepUsage, toUsage, type GenerationStepPerformance } from '../llm/usage'
import { priceUsage } from '@/shared/cost'
import type { Hub, InflightJob } from './index'
import {
  resolveEffectiveConfig,
  type EffectiveConfig, type EffectiveModel, type ModelSource, type ConversationConfigSource,
} from './effective-config'
import { persistGeneratedImage } from './generated-images'
import { getProject } from './projects'
import {
  appendMessageNotes, appendToolResult, assertUserAttachments, compareAndSwapConversationHead, createConversation, deleteMessage, deleteMessageIfUnreferenced, finalizeMessage,
  getMessage, getModel, getProvider, getProviderInterface, getConversation, getUser, insertAssistantChildIfAbsent, insertMessage,
  lastGenerationModel, listAssistantChildren, listMessages, maxSeq, replaceMessagePartsIfCurrentHead, toMessage, updateConversation,
} from './conversations'
import { resolveAttachmentInputs } from './attachment-transport'
import { pathToRoot, titleFromParts, titleTextFromParts } from './tree'
import { completedToolState } from './tool-state'
import { projectContext } from './checkpoint'
import { checkpointOf } from '@/shared/checkpoint'
import { awaitsHuman, deliveredTaskIds, MAX_NOTIFICATION_TURNS, notificationTurnsSinceHuman, originOnPath, type TaskSettlement } from './tasks'
import { COMPACTING_MESSAGE, type OperationHandle } from './operations'
import type { ActiveContextManager, StepInput } from '../context-manager'
import {
  compactConversation, decide, definitionsOnly, isOverflow, pathTo, tryAcquire, turnInputOf, usageFromSteps,
  turnInputsOnPath, type CompactionOutcome, type ComposeRequestSource, type LogicalTurn,
} from './compaction'

/** Payload of the `message/before-send` event: feature plugins may inspect or amend the prompt. */
export interface BeforeSendPayload {
  conversationId: number
  systemPrompt: string | null
  /** Root → leaf; plugins may mutate (convention: only the last element). */
  path: Message[]
}

export interface Target {
  conversation: ConversationRow
  provider: ProviderRow
  providerInterface: ProviderInterfaceRow
  model: ModelRow
  /**
   * Snapshot taken once, at generation start; never re-read while the stream runs (spec §3.2).
   * `resolveTarget` has already proved the model resolved, so consumers never re-check it.
   */
  config: EffectiveConfig & { model: EffectiveModel }
  /** Selected tool ids that would actually run. Instances are built per generation, after the shell. */
  toolIds: string[]
  /** Snapshotted with the rest of the config (spec §3.2) so it is not re-read mid-stream. */
  enabledPlugins: Record<string, boolean>
}

/** The conversation-init draft carried by the first `send` of a new conversation (spec §5.2). */
interface ConversationDraft extends ConversationConfigSource {
  project_id: number | null
  tools: string[]
  tools_enabled: boolean
  plugin_settings: ConversationPluginSettings | null
}

const EMPTY_DRAFT: ConversationDraft = {
  project_id: null, system_prompt: null, provider_id: null, model_id: null, params: null, tools: [], tools_enabled: true,
  plugin_settings: null,
}

interface ResolveArgs {
  conversationId: number | null
  /** The client's current selection — the last layer of the precedence chain. */
  fallbackModel?: { provider_id: number; model_id: string }
  /**
   * A deliberate one-shot choice for this generation alone (`regenerate` or `edit` with a model).
   * It beats both inheritance layers, and is never persisted onto the conversation.
   */
  explicitModel?: { provider_id: number; model_id: string }
  /** Parts of the first user message, used to title a conversation created here. */
  firstParts: Part[]
  /** Only meaningful when `conversationId` is null. */
  draft?: ConversationDraft
}

/**
 * True once a step has called a tool the server cannot answer — one with no `execute`, which waits
 * on a durable human response. Such a turn ends here and resumes through `tool.respond`.
 */
export function awaitsHumanToolResult(tools: ToolSet): StopCondition<ToolSet> {
  return ({ steps }) => steps.at(-1)?.toolCalls.some(call => tools[call.toolName]?.execute === undefined) ?? false
}

function modelUnavailable(source: ModelSource): Error {
  if (source === 'project') return new Error('模型不可用（来源：Project）')
  if (source === 'conversation') return new Error('模型不可用（来源：会话）')
  return new Error('模型不可用')
}

// ---- stage 1: resolve conversation + effective config + model

async function resolveTarget(hub: Hub, args: ResolveArgs): Promise<Target> {
  const existing = args.conversationId === null ? undefined : await getConversation(hub.db, args.conversationId, hub.userId)
  if (args.conversationId !== null && !existing) throw new Error('conversation not found')

  // For a new conversation the draft stands in for the row that does not exist yet, so an unavailable
  // inherited model is rejected before anything is persisted.
  const draft: ConversationDraft = existing ?? args.draft ?? EMPTY_DRAFT
  const project = draft.project_id === null ? undefined : await getProject(hub.db, draft.project_id, hub.userId)
  if (draft.project_id !== null && !project) throw new Error('project not found')

  const resolved = resolveEffectiveConfig({ conversation: draft, project, fallbackModel: args.fallbackModel })
  // Only the model layer is overridden; the prompt and params keep inheriting as usual.
  const effectiveModel = args.explicitModel ? { ...args.explicitModel, source: 'command' as const } : resolved.model
  if (!effectiveModel) throw new Error('no model selected')
  const config = { ...resolved, model: effectiveModel }

  const provider = await getProvider(hub.db, effectiveModel.provider_id, hub.userId)
  const model = provider ? await getModel(hub.db, provider.id, effectiveModel.model_id, hub.userId) : undefined
  if (!provider || !provider.enabled || !model || !model.enabled) throw modelUnavailable(effectiveModel.source)
  const interfaceId = model.interface_id ?? provider.default_interface_id
  const providerInterface = interfaceId === null ? undefined : await getProviderInterface(hub.db, interfaceId, hub.userId)
  if (!providerInterface || providerInterface.provider_id !== provider.id) throw new Error('model interface is unavailable')

  const user = await getUser(hub.db, hub.userId)
  if (!user) throw new Error('user missing')
  // A model that cannot call tools simply generates without them, and so does a conversation whose
  // master switch is off. Refusing the turn would force the user to empty the selection by hand and
  // rebuild it afterwards.
  const toolIds = draft.tools_enabled && model.metadata_resolved.tool_call === true
    ? hub.app.tools.usable(draft.tools, user.settings.plugins, { projectId: draft.project_id })
    : []

  // The persisted override is the draft's, never this generation's model: copying the latter down
  // would silently end the conversation's Project inheritance.
  const conversation = existing ?? await createConversation(hub.db, {
    user_id: hub.userId,
    title: titleFromParts(args.firstParts),
    project_id: draft.project_id,
    system_prompt: draft.system_prompt,
    params: draft.params,
    tools: draft.tools,
    tools_enabled: draft.tools_enabled,
    plugin_settings: draft.plugin_settings,
    provider_id: draft.provider_id,
    model_id: draft.model_id,
  })
  if (!existing) {
    await hub.emitConversationCreated(conversation)
    // Not awaited: the reply must not wait on a name. The Durable Object outlives this turn, and
    // every failure inside is already swallowed, so a floating promise here cannot surface.
    void hub.nameConversation(conversation.id, conversation.title, titleTextFromParts(args.firstParts))
      .catch(() => {})
  }
  return { conversation, provider, providerInterface, model, config, toolIds, enabledPlugins: user.settings.plugins }
}

// ---- stage 2: persist a user message

async function persistUserMessage(
  hub: Hub,
  conversation: ConversationRow,
  parentId: number | null,
  parts: Part[],
  announce = true,
): Promise<Message> {
  const seq = await hub.seq.allocate(conversation.id, () => maxSeq(hub.db, conversation.id, hub.userId))
  const row = await insertMessage(hub.db, hub.userId, {
    conversation_id: conversation.id, parent_id: parentId, seq, role: 'user', parts,
    provider_id: null, model_id: null, usage: null, status: 'done', error: null, created_at: Date.now(),
  })
  const message = toMessage(row)
  if (announce) await hub.broadcast({ type: 'message.created', message })
  return message
}

async function reserveUserMessage(hub: Hub, conversation: ConversationRow, parentId: number | null, parts: Part[]): Promise<Message> {
  const message = await persistUserMessage(hub, conversation, parentId, parts, false)
  const updated = await compareAndSwapConversationHead(hub.db, conversation.id, hub.userId, parentId, message.id)
  if (!updated) {
    await deleteMessage(hub.db, message.id, hub.userId)
    throw new Error('conversation head changed; resync before sending')
  }
  await hub.broadcast({ type: 'message.created', message })
  await hub.broadcast({ type: 'head.changed', conversation_id: updated.id, message_id: message.id })
  await hub.emitConversationUpdated(updated)
  return message
}

// ---- stage 3: assistant shell (persisted as error until finalized) + head move

async function openAssistantShell(hub: Hub, target: Target, parentId: number): Promise<Message> {
  const seq = await hub.seq.allocate(target.conversation.id, () => maxSeq(hub.db, target.conversation.id, hub.userId))
  const row = await insertMessage(hub.db, hub.userId, {
    conversation_id: target.conversation.id, parent_id: parentId, seq, role: 'assistant', parts: [],
    provider_id: target.provider.id, model_id: target.model.model_id, usage: null,
    // "The DO died before finalizing" is the truthful reading of a row left in this state.
    status: 'error', error: 'interrupted', created_at: Date.now(),
  })
  const message = toMessage(row, 'streaming')
  await hub.broadcast({ type: 'message.created', message })
  const conversation = await updateConversation(hub.db, target.conversation.id, hub.userId, { head_message_id: row.id })
  await hub.broadcast({ type: 'head.changed', conversation_id: conversation.id, message_id: row.id })
  await hub.emitConversationUpdated(conversation)
  return message
}

async function openReservedAssistantShell(hub: Hub, target: Target, parentId: number): Promise<Message> {
  const seq = await hub.seq.allocate(target.conversation.id, () => maxSeq(hub.db, target.conversation.id, hub.userId))
  const row = await insertMessage(hub.db, hub.userId, {
    conversation_id: target.conversation.id, parent_id: parentId, seq, role: 'assistant', parts: [],
    provider_id: target.provider.id, model_id: target.model.model_id, usage: null,
    status: 'error', error: 'interrupted', created_at: Date.now(),
  })
  let conversation = await compareAndSwapConversationHead(hub.db, target.conversation.id, hub.userId, parentId, row.id)
  if (!conversation) {
    if (await deleteMessageIfUnreferenced(hub.db, row.id, hub.userId)) {
      throw new Error('conversation head changed; resync before generation')
    }
    // Reconfirm ownership atomically immediately before announcing: a separate read would leave
    // another interleaving window where this shell could stop being the durable head.
    conversation = await compareAndSwapConversationHead(hub.db, target.conversation.id, hub.userId, row.id, row.id)
    if (!conversation) {
      throw new Error('conversation head changed; resync before generation')
    }
  }
  const message = toMessage(row, 'streaming')
  await hub.broadcast({ type: 'message.created', message })
  await hub.broadcast({ type: 'head.changed', conversation_id: conversation.id, message_id: row.id })
  await hub.emitConversationUpdated(conversation)
  return message
}

async function openContinuationShell(hub: Hub, target: Target, parentId: number): Promise<Message | undefined> {
  const seq = await hub.seq.allocate(target.conversation.id, () => maxSeq(hub.db, target.conversation.id, hub.userId))
  const row = await insertAssistantChildIfAbsent(hub.db, hub.userId, {
    conversation_id: target.conversation.id, parent_id: parentId, seq, role: 'assistant', parts: [],
    provider_id: target.provider.id, model_id: target.model.model_id, usage: null,
    status: 'error', error: 'interrupted', created_at: Date.now(),
  })
  if (!row) return undefined
  let conversation = await compareAndSwapConversationHead(hub.db, target.conversation.id, hub.userId, parentId, row.id)
  if (!conversation) {
    if (await deleteMessageIfUnreferenced(hub.db, row.id, hub.userId)) return undefined
    // A concurrent recovery may have observed this inserted shell and completed the exact same
    // parent → child transition. The creator still owns announcing and generating that shell.
    conversation = await compareAndSwapConversationHead(hub.db, target.conversation.id, hub.userId, row.id, row.id)
    if (!conversation) return undefined
  }
  const message = toMessage(row, 'streaming')
  await hub.broadcast({ type: 'message.created', message })
  await hub.broadcast({ type: 'head.changed', conversation_id: conversation.id, message_id: row.id })
  await hub.emitConversationUpdated(conversation)
  return message
}

// ---- stage 4: context assembly

/** What this generation's model can take (spec §3.4). */
function canRead(target: Target): (mime: string) => boolean {
  return mime => canReadFile(target.model.metadata_resolved, target.providerInterface.protocol, mime)
}

async function assembleContext(hub: Hub, target: Target, leafMessageId: number): Promise<{ path: Message[]; attachments: Map<number, AttachmentInput> }> {
  const rows = await listMessages(hub.db, target.conversation.id, hub.userId)
  const byId = new Map(rows.map((r) => [r.id, toMessage(r)]))
  const path = pathToRoot(byId, leafMessageId)
  // Which ids the request needs is the message builder's own answer, not a second one kept in step
  // by convention: a part it drops must never be resolved here.
  const ids = requiredAttachmentIds(path)
  // Attachment transport shares this generation's resolved interface and credentials snapshot.
  const deps = { db: hub.db, userId: hub.userId, assets: hub.app.assets, llm: hub.app.llm }
  return { path, attachments: await resolveAttachmentInputs(deps, target.provider, target.providerInterface, ids, canRead(target), toolDeliveredAttachmentIds(path)) }
}

// ---- stage 5/6: stream + finalize

/**
 * Plugins add notes in parallel, so their arrival order is not an order: notes go by the plugin's
 * place in the manifest list, and keep the order each plugin added them in.
 */
export function notesByMessage(notes: GenerationTurn['notes']): Map<number, MessageNote[]> {
  const rank = new Map(pluginManifests.map((manifest, index) => [manifest.id, index]))
  const sorted = notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => (rank.get(a.note.pluginId) ?? Infinity) - (rank.get(b.note.pluginId) ?? Infinity) || a.index - b.index)
  const out = new Map<number, MessageNote[]>()
  for (const { note } of sorted) {
    const stored: MessageNote = note.at === 'start' ? { plugin: note.pluginId, text: note.text, at: 'start' } : { plugin: note.pluginId, text: note.text }
    out.set(note.messageId, [...(out.get(note.messageId) ?? []), stored])
  }
  return out
}

interface PreparedRequest {
  payload: BeforeSendPayload
  turn: GenerationTurn
  attachments: Map<number, AttachmentInput>
  messages: ModelMessage[]
}

/**
 * The request a reply under `leafMessageId` sends first: context, `generation/prepare`, its notes
 * stored, and the messages built. `prepared` receives the turn as soon as plugins are about to see
 * it, so a caller owes `generation/settled` even when this throws halfway.
 */
async function prepareRequest(
  hub: Hub,
  target: Target,
  leafMessageId: number,
  signal: AbortSignal,
  prepared: (turn: GenerationTurn) => void,
): Promise<PreparedRequest> {
  const { path, attachments } = await assembleContext(hub, target, leafMessageId)
  const systemPrompt = hub.app.promptSections.render(target.config.systemPrompt, { toolIds: target.toolIds })
  const payload: BeforeSendPayload = { conversationId: target.conversation.id, systemPrompt, path }
  hub.app.emit('message/before-send', payload)

  // Plugins prepare what their tools will need, and one may name files for the model (spec §4.5).
  // The same map is every tool's `ToolContext.turn`, so it is created once, here.
  const projection = projectContext(payload.path)
  const turn: GenerationTurn = {
    userId: hub.userId, conversationId: target.conversation.id, projectId: target.conversation.project_id,
    toolIds: target.toolIds, path: projection.path, checkpoint: projection.checkpoint, visible: projection.visible,
    state: new Map<string, unknown>(), signal, canReadFile: canRead(target), notes: [],
  }
  prepared(turn)
  await hub.app.parallel('generation/prepare', turn)
  // Stored before the prompt is built, so this turn and every later one read the same notes.
  for (const [messageId, notes] of notesByMessage(turn.notes)) {
    const stored = await appendMessageNotes(hub.db, messageId, hub.userId, notes)
    payload.path = payload.path.map(message => (message.id === messageId ? { ...message, notes: stored } : message))
  }
  const messages = buildModelMessages({
    protocol: target.providerInterface.protocol, systemPrompt: payload.systemPrompt, path: payload.path, attachments,
    labeler: turn.labeler,
  })
  return { payload, turn, attachments, messages }
}

function traceOf(target: Target, messageId: number) {
  return {
    conversationId: target.conversation.id,
    messageId,
    providerId: target.provider.id,
    interfaceId: target.providerInterface.id,
    protocol: target.providerInterface.protocol,
    modelId: target.model.model_id,
  }
}

/**
 * Built here rather than while the target was resolved: `assistantMessageId` does not exist any
 * earlier, and a tool that records provenance needs the message it is about to answer into.
 * One Map per generation (`turn.state`): tools that budget their own calls count into it, and it
 * dies with the assistant message. Anything longer-lived would leak a budget across conversations.
 */
async function resolveTools(
  hub: Hub,
  target: Target,
  assistantMessageId: number,
  prepared: PreparedRequest,
  signal: AbortSignal,
): Promise<ToolSet> {
  return Object.fromEntries(await hub.app.tools.resolve(target.toolIds, target.enabledPlugins, {
    userId: hub.userId,
    conversationId: target.conversation.id,
    projectId: target.conversation.project_id,
    assistantMessageId,
    turn: prepared.turn.state,
    db: hub.db,
    assets: hub.app.assets,
    signal,
    pluginSettings: target.conversation.plugin_settings ?? null,
    toolIds: target.toolIds,
    canReadFile: prepared.turn.canReadFile,
    acceptsImages: target.model.metadata_resolved.modalities?.input.includes('image') ?? false,
    acceptsToolResultImages: carriesToolResultImages(target.providerInterface.protocol),
    publicOrigin: hub.publicOrigin,
    // What the model has seen, not the structural path: a file read before a checkpoint has to be
    // read again before it can be edited (spec §1.3).
    path: projectContext(prepared.payload.path).visible,
  }))
}

/**
 * The request a reply under `leafMessageId` would send, for a compaction that happens outside any
 * running generation (before a turn, or by hand). Prepared exactly like a generation's, so the
 * summary request can reuse its cached prefix; `dispose` settles what preparing opened.
 */
function standaloneRequest(hub: Hub, target: Target, leafMessageId: number): ComposeRequestSource {
  return async (signal) => {
    let turn: GenerationTurn | undefined
    const settle = async () => {
      if (!turn) return
      await hub.app.parallel('generation/settled', turn)
        .catch(err => console.error('generation/settled listener failed', err))
    }
    try {
      const prepared = await prepareRequest(hub, target, leafMessageId, signal, (prepared) => { turn = prepared })
      const languageModel = await hub.app.llm.createModel(target.provider, target.providerInterface, target.model, traceOf(target, leafMessageId))
      const tools = await resolveTools(hub, target, leafMessageId, prepared, signal)
      return {
        request: {
          messages: prepared.messages, tools: definitionsOnly(tools), languageModel,
          providerOptions: buildProviderOptions(target.providerInterface.protocol, target.config.params, target.model.metadata_resolved),
        },
        dispose: settle,
      }
    } catch (err) {
      await settle()
      throw err
    }
  }
}

/** Stream parts that mean the step in flight has produced something (spec §2, overflow). */
const OUTPUT_PARTS = new Set([
  'text-delta', 'reasoning-delta', 'tool-input-start', 'tool-input-delta', 'tool-call', 'tool-result', 'tool-error', 'file', 'source',
])

interface GenerateOptions {
  /** Shared with the continuations compaction starts; a reply of its own starts a fresh one. */
  logical?: LogicalTurn
  /** A conversation operation held for this reply, released the moment the reply is tracked. */
  handle?: OperationHandle
}

async function generate(hub: Hub, target: Target, shell: Message, leafMessageId: number, options: GenerateOptions = {}): Promise<void> {
  const logical: LogicalTurn = options.logical ?? { stepsUsed: 0, overflowRetried: false, inputs: [] }
  const stepsBefore = logical.stepsUsed
  const active = hub.app.contextManager.active(target.enabledPlugins)
  const controller = new AbortController()
  // Rotated by `handOff` when the operator speaks mid-turn: what they said becomes a real user
  // message, so the reply above it has to end and a new one has to begin.
  let acc = new PartAccumulator()
  /** Tool calls whose files the model has already been shown this turn. */
  const shown = new Set<string>()
  /** Those shown for the step most recently sent, which an overflow means were never answered. */
  let shownLast: string[] = []
  /** Parts of the replies this run already handed off. */
  const handedOff: Part[] = []
  const job = {
    message: shell, conversationId: target.conversation.id, controller,
    startedAt: Date.now(), lastProgressAt: Date.now(), toolsRunning: new Set<string>(), parts: acc.parts, stash: [] as Part[],
  }
  // `trackInflight` assigns `settled` onto this very object, so the reference stays usable. A held
  // compaction is released only now: from here on the reply itself keeps the conversation busy.
  try {
    await hub.trackInflight(job)
  } finally {
    await options.handle?.release()
  }
  let tracked = job as InflightJob

  /** False once the stream is no longer being read, which is when a result counts as late. */
  let consuming = true
  let status: PersistedStatus = 'done'
  let error: string | null = null
  let usage: Usage | null = null
  let failure: unknown
  /** Set once the turn exists; `generation/settled` is owed only for a turn plugins were told about. */
  let preparedTurn: GenerationTurn | undefined
  /** Set when `afterStep` asked for a checkpoint, which is what ended the run. */
  let checkpointRequested = false
  /** Whether the step in flight has produced anything; an overflow is retried only from one that did not. */
  let stepProduced = false
  /** The turn's request at a given head, for a compaction after the run. */
  let composeSource: ((expectedHead: number) => ComposeRequestSource) | undefined
  // One entry per round trip. The totals below are their sum, which is a cost and not a context.
  const stepUsage: StepUsage[] = []

  try {
    const prepared = await prepareRequest(hub, target, leafMessageId, controller.signal, (turn) => { preparedTurn = turn })
    const { payload, turn, attachments, messages } = prepared
    if (!options.logical) logical.inputs = turnInputsOnPath(payload.path)
    const params: ConversationParams = target.config.params
    const trace = traceOf(target, shell.id)
    const model: LanguageModel = await hub.app.llm.createModel(target.provider, target.providerInterface, target.model, trace)
    const tools = await resolveTools(hub, target, shell.id, prepared, controller.signal)
    const providerOptions = buildProviderOptions(target.providerInterface.protocol, params, target.model.metadata_resolved)

    // Rebuilt from the rows rather than taken from the SDK's list: `buildModelMessages` is what the
    // next request is built by, and building the same way keeps the cached prefix intact.
    composeSource = expectedHead => async () => {
      const path = await pathTo(hub, target.conversation.id, expectedHead)
      const missing = [...requiredAttachmentIds(path)].filter(id => !attachments.has(id))
      if (missing.length > 0) {
        const deps = { db: hub.db, userId: hub.userId, assets: hub.app.assets, llm: hub.app.llm }
        const added = await resolveAttachmentInputs(deps, target.provider, target.providerInterface, missing, canRead(target), toolDeliveredAttachmentIds(path))
        for (const [id, input] of added) attachments.set(id, input)
      }
      const rebuilt = buildModelMessages({
        protocol: target.providerInterface.protocol, systemPrompt: payload.systemPrompt, path, attachments, labeler: turn.labeler,
      })
      return { request: { messages: rebuilt, tools: definitionsOnly(tools), languageModel: model, providerOptions } }
    }

    // Interrupting is best effort. The abort reaches a tool that is already running, and plenty of
    // them cannot be stopped at all — a search over the network is away and billed the moment it
    // leaves, so `execute` finishes its work honestly and the charge stands either way. Dropping
    // that result would mean paying for it twice to get it again, and the call would be closed out
    // as "did not run", which is a lie the model would act on.
    //
    // Kept, then. But the loop stops there: a turn the operator ended does not get to carry on
    // because a tool happened to come back.
    const late = keepLateResults(tools, () => consuming, async (name, callId, output) => {
      await recordLateResult(hub, shell.id, target.conversation.id, name, callId, output)
    })

    const waitsForHuman = awaitsHumanToolResult(tools)
    /**
     * The context manager's say between two steps (spec §2). Asked only when the run would go on —
     * the SDK consults stop conditions only once every call of the step has its result — and never
     * while a person is being asked or on the last step the budget allows, which ends the turn anyway.
     * Read off the SDK's own steps: the consumer loop below may not have seen this step's parts yet.
     */
    const compactBetweenSteps: StopCondition<ToolSet> = async ({ steps }) => {
      if (!active || stepsBefore + steps.length >= TOOL_MAX_STEPS || await waitsForHuman({ steps })) return false
      const last = steps.at(-1)
      const toolResults = (last?.toolResults ?? []).map(result => toolResultPart(result.toolCallId, result.toolName, result.output))
      const queued = await hub.queuedTasks(target.conversation.id)
      const input: StepInput = {
        ...turnInputOf(hub, target, payload.path),
        steps: steps.map(step => toStepUsage(step.usage)),
        stepsUsed: stepsBefore + steps.length,
        toolResults,
        pendingAttachments: toolResults.flatMap(result => result.attachments ?? []),
        pendingInterjections: [...queued.map(entry => entry.notification), ...tracked.stash],
      }
      input.lastStep = { usage: input.steps.at(-1)!, messageId: shell.id }
      if (await decide(() => active.manager.afterStep(input)) !== 'checkpoint') return false
      checkpointRequested = true
      return true
    }

    const requestStartedAt = performance.now()
    let firstTokenAt: number | null = null
    const stepPerformance: GenerationStepPerformance[] = []
    const result = streamText({
      model,
      messages,
      tools: late,
      // Without a stop condition the SDK runs one step, so an executing tool would produce a result
      // the model never gets to answer from. The second condition is not optional: a tool with no
      // `execute` still yields a tool-error output, which satisfies the SDK's own continue check —
      // measured — so a bare step cap would make `ask_user` loop until the cap instead of stopping
      // for the human. The cap is what is left of this logical turn's budget.
      stopWhen: [stepCountIs(TOOL_MAX_STEPS - stepsBefore), waitsForHuman, compactBetweenSteps],
      // The system prompt travels as a `role: 'system'` message so cache breakpoints can attach to it.
      allowSystemInMessages: true,
      // Responses raw deltas preserve full-text versus summary provenance before SDK normalization.
      include: { rawChunks: target.providerInterface.protocol === 'responses' },
      abortSignal: controller.signal,
      temperature: params.temperature,
      topP: params.top_p,
      maxOutputTokens: params.max_tokens,
      repairToolCall: createAskUserToolCallRepair(model, controller.signal),
      /**
       * Where anything said mid-turn reaches the model.
       *
       * Between steps, which is the only place a user message may go: the API refuses one
       * interleaved among tool results. What they said becomes a real user message — the reply so
       * far is finalized, their words are stored as their own, and a fresh reply begins under
       * them. Anything else would put the operator's sentence inside the assistant's record, where
       * neither the tree nor the screen has any use for it.
       *
       * The same text is recorded on the message as it goes, so the transcript shows it where it
       * landed and a later prompt rebuild puts it back in the same place.
       */
      prepareStep: async ({ messages }) => {
        // Files a tool delivered in the step just finished, in the one message `buildModelMessages`
        // puts right after that batch of tool results. Taken before a handoff rotates the accumulator.
        const shownNow = acc.parts.filter((part): part is ToolResultPart =>
          part.type === 'tool_result' && (part.attachments?.length ?? 0) > 0 && !shown.has(part.call_id))
        shownLast = shownNow.map(part => part.call_id)
        const extra: ModelMessage[] = []
        if (shownNow.length > 0) {
          const delivered = shownNow.flatMap(part => part.attachments!)
          const missing = delivered.filter(id => !attachments.has(id))
          if (missing.length > 0) {
            const deps = { db: hub.db, userId: hub.userId, assets: hub.app.assets, llm: hub.app.llm }
            for (const [id, input] of await resolveAttachmentInputs(deps, target.provider, target.providerInterface, missing, canRead(target), new Set(missing))) attachments.set(id, input)
          }
          extra.push(toolAttachmentsMessage(shownNow, attachments, turn.labeler))
          for (const part of shownNow) shown.add(part.call_id)
        }
        // Notifications first, then what the person said: the order the stored message keeps.
        const notices = await takeTurnNotifications(hub, target.conversation.id)
        const said = [...notices.map(entry => entry.notification), ...hub.takeStash(shell.id)]
        if (said.length === 0) return extra.length > 0 ? { messages: [...messages, ...extra] } : {}
        const interrupted = said.length > notices.length
        await handOff(said, interrupted)
        for (const entry of notices) await hub.dropTask(entry.notification.task_id)
        // Writing the row is not enough — the SDK would carry on with the list it built at the
        // start, and the model would never hear what was said. The override carries forward, so
        // every later step sees it too.
        return { messages: [...messages, ...extra, interjectedUserMessage(said, attachments, turn.labeler, interrupted)] }
      },
      providerOptions,
    })

    /**
     * End the reply here, store what the operator said as their own message, and begin a new reply
     * under it.
     *
     * Queueing is sugar over what someone would otherwise do by hand: stop the reply, then say the
     * thing. The only difference is that they do not have to watch for the moment — they say it
     * whenever it occurs to them and the server picks the moment. So it leaves the same records
     * behind: a reply, their message, another reply.
     *
     * Called only from `prepareStep`, which is to say between two steps. That matters for the
     * accumulator: blocks opened by the step just finished are closed, so a fresh one starts on a
     * clean slate rather than meeting deltas whose openings it never saw.
     *
     * The stream is not restarted. The SDK keeps its own message list and carries on; all that
     * moves is which row the parts are written to, which is why usage for the whole run lands on
     * the last message rather than being split — a smaller wrong than either half of a turn
     * claiming all of it.
     */
    const handOff = async (said: Part[], interrupted: boolean): Promise<void> => {
      // `done`, because everything it produced is intact. Marked `INTERJECTED` only when the person
      // spoke, because nothing in those parts distinguishes a turn that was taken over from one that
      // simply ended. A notification alone cuts nobody off: a reply ending on tool results is
      // ordinary, and marking it would tell the model the user interrupted.
      const error = interrupted ? INTERJECTED : null
      await finalizeMessage(hub.db, shell.id, hub.userId, { parts: acc.parts, usage: null, status: 'done', error })
      await hub.broadcastGeneration({ type: 'message.done', message_id: shell.id, status: 'done', usage: null, error })
      await hub.untrackInflight(shell.id)
      logLifecycle('generation.handoff', {
        conversationId: target.conversation.id, messageId: shell.id, bytes: partsBytes(said),
      })
      handedOff.push(...acc.parts)

      const interjection = await reserveUserMessage(hub, target.conversation, shell.id, said)
      logical.inputs.push(interjection)
      await hub.broadcast({ type: 'interject.stash', conversation_id: target.conversation.id, parts: [] })

      // Pictures they attached are not in the map assembled before the run began. Which ids are
      // needed stays the message builder's answer, so the row just written is what gets asked.
      const deps = { db: hub.db, userId: hub.userId, assets: hub.app.assets, llm: hub.app.llm }
      const added = await resolveAttachmentInputs(deps, target.provider, target.providerInterface, requiredAttachmentIds([interjection]), canRead(target))
      for (const [id, input] of added) attachments.set(id, input)
      await hub.app.parallel('generation/interjected', turn, [interjection])

      shell = await openReservedAssistantShell(hub, target, interjection.id)
      acc = new PartAccumulator()
      const next = {
        message: shell, conversationId: target.conversation.id, controller,
        startedAt: Date.now(), lastProgressAt: Date.now(), toolsRunning: new Set<string>(), parts: acc.parts, stash: [] as Part[],
      }
      await hub.trackInflight(next)
      tracked = next as InflightJob
    }

    logLifecycle('generation.started', {
      conversationId: target.conversation.id, messageId: shell.id, userId: hub.userId,
      projectId: target.conversation.project_id, providerId: target.provider.id,
      modelId: target.model.model_id, count: messages.length, bytes: partsBytes(messages),
    })

    let lastFlush = Date.now()
    // Its own flag, not the time-to-first-token: that one is set by a content delta, which a turn
    // opening with a tool call never produces — and then every part of the stream logs this line.
    let announcedFirstChunk = false
    for await (const part of result.stream) {
      tracked.lastProgressAt = Date.now()
      if (part.type === 'tool-call' && !part.providerExecuted && tools[part.toolName]?.execute !== undefined) tracked.toolsRunning.add(part.toolCallId)
      else if (part.type === 'tool-result' || part.type === 'tool-error') tracked.toolsRunning.delete(part.toolCallId)
      // Cleared at both boundaries: a step whose request fails outright never emits `start-step`.
      if (part.type === 'start-step' || part.type === 'finish-step') stepProduced = false
      else if (OUTPUT_PARTS.has(part.type)) stepProduced = true
      // The gap this exists for: a turn that produces nothing looks identical to one that never
      // asked. Whichever chunk arrives first, the request is answered and the model is speaking.
      if (!announcedFirstChunk && part.type !== 'start' && part.type !== 'start-step') {
        announcedFirstChunk = true
        logLifecycle('generation.first_chunk', {
          conversationId: target.conversation.id, messageId: shell.id,
          durationMs: performance.now() - requestStartedAt, reason: part.type,
        })
      }
      if (part.type === 'reasoning-start') {
        logLifecycle('reasoning.started', { conversationId: target.conversation.id, messageId: shell.id })
      }
      if (part.type === 'reasoning-end') {
        logLifecycle('reasoning.ended', {
          conversationId: target.conversation.id, messageId: shell.id,
          durationMs: performance.now() - requestStartedAt,
        })
      }
      if (part.type === 'tool-call') {
        logLifecycle('tool.called', {
          conversationId: target.conversation.id, messageId: shell.id,
          toolId: part.toolName, bytes: partsBytes(part.input),
        })
      }
      if (part.type === 'tool-result') {
        logLifecycle('tool.returned', {
          conversationId: target.conversation.id, messageId: shell.id,
          toolId: part.toolName, bytes: partsBytes(part.output),
        })
      }
      if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(String(part.error))
      // An aborted stream ends with `abort` and never emits `finish`, so usage stays null.
      if (part.type === 'abort') { status = 'aborted'; break }
      if (part.type === 'finish-step') {
        stepPerformance.push({
          outputTokens: part.usage.outputTokens,
          outputTokensPerSecond: part.performance.outputTokensPerSecond,
        })
        stepUsage.push(toStepUsage(part.usage))
        continue
      }
      if (part.type === 'finish') {
        const counted = toUsage(part.totalUsage, {
          requestStartedAt,
          firstTokenAt,
          finishedAt: performance.now(),
          generationDurationMs: generationDurationMs(stepPerformance),
        }, stepUsage)
        // Priced now, with today's rates, and stored as is: a later price change must not rewrite it.
        usage = counted && priceUsage(counted, target.model.metadata_resolved.cost)
        // The line worth reading at a glance: what the turn cost, summed over every step it took.
        console.info({
          message: [
            '[llm.generation.usage]',
            `conversation_id=${trace.conversationId}`, `message_id=${trace.messageId}`,
            `model=${trace.modelId}`, `steps=${stepPerformance.length}`,
            `prompt=${usage?.prompt ?? '-'}`, `cached=${usage?.cached ?? '-'}`,
            `completion=${usage?.completion ?? '-'}`, `reasoning=${usage?.reasoning ?? '-'}`,
            `cost_usd=${usage?.cost?.total ?? '-'}`,
          ].join(' '),
          event: 'llm.generation.usage', ...trace, steps: stepPerformance.length,
          usage, rawUsage: part.totalUsage.raw ?? null,
        })
        continue
      }
      // Awaited before anything else sees the part: the accumulator, the inflight snapshot, D1 and
      // every socket may only ever carry the attachment id it returns (spec §5.8).
      if (part.type === 'file') {
        const image = await persistGeneratedImage(hub, part.file)
        const ev = acc.append(image)
        await hub.broadcastGeneration({ type: 'message.part', message_id: shell.id, part_index: ev.part_index, part: ev.part })
        await hub.flushInflight(tracked)
        continue
      }
      // A server tool that exists and failed — its input did not validate, or it threw — is
      // answered with the SDK's error text. Recording nothing left the call without a result: a
      // spinner forever on screen, and a rebuilt prompt that no longer matched this turn's.
      // Not a tool with no `execute` (a person answers it), not an absent one (the prompt
      // builder answers it as interrupted), and not a stopped turn (that is an interruption too).
      if (part.type === 'tool-error') {
        if (tools[part.toolName]?.execute !== undefined && !controller.signal.aborted) {
          const ev = acc.toolError(part)
          await hub.broadcastGeneration({ type: 'message.part', message_id: shell.id, part_index: ev.part_index, part: ev.part })
          await hub.flushInflight(tracked)
        }
        continue
      }
      for (const ev of acc.apply(part)) {
        if (ev.kind === 'delta') {
          if (firstTokenAt === null && ev.delta.length > 0) firstTokenAt = performance.now()
          await hub.broadcastGeneration({ type: 'message.delta', message_id: shell.id, part_index: ev.part_index, kind: ev.part_kind, delta: ev.delta })
        }
        else await hub.broadcastGeneration({ type: 'message.part', message_id: shell.id, part_index: ev.part_index, part: ev.part })
      }
      if (Date.now() - lastFlush > INFLIGHT_FLUSH_INTERVAL_MS) {
        lastFlush = Date.now()
        await hub.flushInflight(tracked)
      }
    }
    if (controller.signal.aborted) status = 'aborted'
  } catch (err) {
    if (controller.signal.aborted) {
      status = 'aborted'
    } else {
      status = 'error'
      failure = err
      error = err instanceof Error ? err.message : String(err)
      console.error('generation failed', err)
    }
  }
  logical.stepsUsed = stepsBefore + stepUsage.length
  // Whatever a plugin opened for this turn is released on every exit path, before the message is
  // finalized: nothing the stream could still use is left once it has stopped being read.
  if (preparedTurn) {
    await hub.app.parallel('generation/settled', preparedTurn)
      .catch(err => console.error('generation/settled listener failed', err))
  }

  // Which compaction this run ends in, if any (spec §2). Decided before the reply is finalized,
  // because an overflow changes how it is: the failed step is dropped and the reply closes on the
  // steps that completed — `error` only when none did. Retried once per logical turn.
  let flow: 'step' | 'overflow' | 'turn' | null = null
  if (active && composeSource) {
    if (status === 'done' && checkpointRequested) flow = 'step'
    else if (status === 'error' && !stepProduced && !logical.overflowRetried && isOverflow(active, failure)) {
      flow = 'overflow'
      logical.overflowRetried = true
      if (acc.parts.length > 0) {
        status = 'done'
        error = null
        const counted = usageFromSteps(stepUsage)
        usage = counted && priceUsage(counted, target.model.metadata_resolved.cost)
      }
    }
  }

  // Spec §8.3 step 4, in this order on every exit path: UPDATE D1 → broadcast the terminal event →
  // untrack. A failing finalize must not swallow `message.done`, or the client bubble would stay
  // `streaming` forever with nothing left in `inflight` for a snapshot to recover; its error is
  // therefore captured and rethrown only at the very end. `untrackInflight` resolves the promise
  // `hub.stop()` awaits, so it comes last: by the time `stop()` (and thus `conversationDelete`) returns,
  // every socket already has the terminal event.
  consuming = false
  let finalizeFailure: { err: unknown } | null = null
  logLifecycle('generation.finished', {
    conversationId: shell.conversation_id, messageId: shell.id, status, bytes: partsBytes(acc.parts),
    count: acc.parts.length, ...(error === null ? {} : { reason: error }),
  })
  try {
    await finalizeMessage(hub.db, shell.id, hub.userId, { parts: acc.parts, usage, status, error })
  } catch (err) {
    finalizeFailure = { err }
    console.error('finalize failed for message', shell.id, err)
  }
  const final: Message = { ...shell, parts: acc.parts, usage, status, error }

  // Taken while the reply is still in flight, so nothing can be sent into the gap between it and
  // the checkpoint: the conversation goes straight from generating to compacting.
  let handle: OperationHandle | undefined
  if (active && !finalizeFailure) {
    if (flow === null && status === 'done' && !awaitsHuman(final, name => hub.app.tools.human(name) !== undefined)) {
      const path = await pathTo(hub, shell.conversation_id, shell.id).catch(() => undefined)
      if (path && await decide(() => active.manager.afterTurn(turnInputOf(hub, target, path))) === 'checkpoint') flow = 'turn'
    }
    if (flow !== null) handle = tryAcquire(hub, shell.conversation_id)
  }
  // Taken while the job is still tracked: untracking it drops whatever it holds. A continuation takes it
  // over and it reaches the model there; otherwise it is said once this turn is over.
  const leftover = hub.takeStash(shell.id)
  const continues = handle !== undefined && flow !== 'turn'
  const stash = continues ? leftover : []
  const afterTurn = continues ? [] : leftover

  try {
    await hub.broadcastGeneration({ type: 'message.done', message_id: shell.id, status, usage, error })
    hub.app.emit('message/done', final)
  } finally {
    await hub.untrackInflight(shell.id)
  }
  if (finalizeFailure) {
    await handle?.release()
    if (afterTurn.length > 0) await handBackStash(hub, shell.conversation_id, afterTurn)
    throw finalizeFailure.err
  }

  // After the message is settled and untracked, so the result lands on a terminal message and the
  // continuation starts from one — the same state a person answering would have left behind.
  // Every call this turn cannot answer, whatever its own outcome. A message carrying one is a
  // conversation that can never be written to again, and the ways to acquire one are ordinary:
  // arguments repair could not fix, or a tool the model named that is not in its set.
  await closeUnanswerableCalls(hub, shell.id, shell.conversation_id, acc.parts, status)

  if (handle && flow !== null && active && composeSource) {
    // Files tools returned that no completed step answered: never shown, or shown only to the step
    // that overflowed. They go into the checkpoint, since the request that would carry them is gone.
    const unanswered = new Set(flow === 'overflow' ? shownLast : [])
    const pending = [...handedOff, ...acc.parts].flatMap(part => (
      part.type === 'tool_result' && (!shown.has(part.call_id) || unanswered.has(part.call_id)) ? part.attachments ?? [] : []
    ))
    await compactAfterRun(hub, target, active, handle, {
      flow, expectedHead: shell.id, pending, source: composeSource(shell.id), logical, stash,
    })
    if (afterTurn.length > 0) await sayAfterTurn(hub, target, final, afterTurn)
    return
  }
  // The turn that says it delivers any task that settled meanwhile, between its steps or as it ends.
  if (afterTurn.length > 0) await sayAfterTurn(hub, target, final, afterTurn)
  // Tasks that settled during this turn but after its last step had nowhere else to go.
  else await deliverTaskNotifications(hub, shell.conversation_id)
}

/** Return what was queued to the person's box, for them to send or drop. */
async function handBackStash(hub: Hub, conversationId: number, parts: Part[]): Promise<void> {
  await hub.broadcast({ type: 'interject.withdrawn', conversation_id: conversationId, parts })
    .catch(err => console.error('returning an interjection failed', err))
}

/**
 * What was queued during a turn that ended before another step could carry it. Queueing promised to
 * say it when the model can listen, and a finished turn is that moment: it becomes the person's own
 * message and starts the next turn, as sending it by hand would. A turn that was stopped, failed, or
 * waits for the person to answer a tool hands it back to the box instead — sending then would talk
 * past what is on their screen. Dropping it is never an option: the composer still shows it as
 * queued, and with the job gone a withdrawal finds nothing and the words vanish.
 */
async function sayAfterTurn(hub: Hub, target: Target, ended: Message, parts: Part[]): Promise<void> {
  const conversationId = ended.conversation_id
  if (ended.status !== 'done' || awaitsHuman(ended, name => hub.app.tools.human(name) !== undefined)) {
    return handBackStash(hub, conversationId, parts)
  }
  let said: Message
  try {
    hub.operations.assertFree(conversationId)
    const conversation = await getConversation(hub.db, conversationId, hub.userId)
    if (!conversation) return
    said = await reserveUserMessage(hub, conversation, conversation.head_message_id, parts)
  } catch {
    // Held by an operation, or the head moved because something was sent meanwhile.
    return handBackStash(hub, conversationId, parts)
  }
  logLifecycle('interject.sent', { conversationId, messageId: ended.id, userId: hub.userId, bytes: partsBytes(parts) })
  await hub.broadcast({ type: 'interject.stash', conversation_id: conversationId, parts: [] })
  const next = await resolveTarget(hub, {
    conversationId,
    // The per-turn model is chosen by the client; the turn it was said during stands in for it.
    fallbackModel: { provider_id: target.provider.id, model_id: target.model.model_id },
    firstParts: parts,
  })
  const start = await checkpointBeforeTurn(hub, next, said.id)
  await startReply(hub, next, start, parentId => openReservedAssistantShell(hub, next, parentId))
}

/**
 * The compaction a run ended in, then — mid-turn or after an overflow — the reply that carries the
 * turn on under the checkpoint (spec §2). The continuation is opened while the conversation is still
 * held and releases it once tracked; whatever happens, the conversation is released on the way out,
 * which delivers any task notification held back meanwhile.
 *
 * What was interjected and not yet delivered becomes the person's own message under the checkpoint,
 * and the continuation answers it. Handing it to the new reply's stash instead would make that
 * reply's very first step hand off, leaving an empty reply in the transcript.
 */
async function compactAfterRun(
  hub: Hub,
  target: Target,
  active: ActiveContextManager,
  handle: OperationHandle,
  run: {
    flow: 'step' | 'overflow' | 'turn'
    expectedHead: number
    pending: number[]
    source: ComposeRequestSource
    logical: LogicalTurn
    stash: Part[]
  },
): Promise<void> {
  const conversationId = target.conversation.id
  const continues = run.flow !== 'turn'
  let carried = false
  try {
    const outcome = await compactConversation(hub, target, active, handle, {
      trigger: run.flow === 'overflow' ? 'overflow' : 'auto',
      expectedHead: run.expectedHead,
      turn: continues ? { inputs: [...run.logical.inputs], pendingToolAttachments: [...new Set(run.pending)] } : null,
      focus: null,
    }, run.source)
    if (!outcome.ok || !continues || handle.signal.aborted) return
    // Like the continuation after a tool answer: the configuration is resolved afresh, and the turn's
    // model stands in for the per-turn selection only the client knows.
    const next = await resolveTarget(hub, {
      conversationId,
      fallbackModel: { provider_id: target.provider.id, model_id: target.model.model_id },
      firstParts: [],
    })
    if (handle.signal.aborted) return
    let parentId = outcome.message.id
    let shell: Message | undefined
    if (run.stash.length > 0) {
      const said = await reserveUserMessage(hub, next.conversation, parentId, run.stash)
      carried = true
      await hub.broadcast({ type: 'interject.stash', conversation_id: conversationId, parts: [] })
      run.logical.inputs.push(said)
      parentId = said.id
      shell = await openReservedAssistantShell(hub, next, parentId)
    } else {
      shell = await openContinuationShell(hub, next, parentId)
    }
    if (!shell) return
    await generate(hub, next, shell, parentId, { logical: run.logical, handle })
  } finally {
    // No reply took them over, so they go back to the person rather than vanish.
    if (!carried && run.stash.length > 0) {
      await hub.broadcast({ type: 'interject.withdrawn', conversation_id: conversationId, parts: run.stash })
        .catch(err => console.error('returning an interjection failed', err))
    }
    await handle.release()
  }
}

/**
 * Wrap each tool so a result landing after the turn stopped is still recorded.
 *
 * The SDK's stream is gone by then, so nothing else would ever see it — and what is thrown away is
 * not only effort but money, for any tool that bills per call. `isLive` reports whether the stream
 * is still being read; while it is, the wrapper stands aside.
 */
export function keepLateResults(
  tools: ToolSet,
  isLive: () => boolean,
  record: (name: string, callId: string, output: unknown) => Promise<void>,
): ToolSet {
  const wrapped: ToolSet = {}
  for (const [name, entry] of Object.entries(tools)) {
    const run = entry.execute
    if (!run) { wrapped[name] = entry; continue }
    wrapped[name] = {
      ...entry,
      execute: async (input: never, options: never) => {
        const output = await (run as (i: never, o: never) => unknown)(input, options)
        if (!isLive()) {
          const callId = (options as { toolCallId?: string }).toolCallId ?? ''
          await record(name, callId, output).catch(err => console.error('late tool result lost', err))
        }
        return output
      },
    } as typeof entry
  }
  return wrapped
}

/** Put a late result on the message that asked for it, without resuming anything. */
async function recordLateResult(
  hub: Hub,
  messageId: number,
  conversationId: number,
  name: string,
  callId: string,
  output: unknown,
): Promise<void> {
  if (!callId) return
  const part = toolResultPart(callId, name, output)
  // Loses to whatever closed the call out first; the row guard makes that decision once.
  if (!(await appendToolResult(hub.db, messageId, hub.userId, conversationId, part))) return
  const updated = await getMessage(hub.db, messageId, hub.userId)
  if (!updated) return
  await hub.broadcast({
    type: 'message.part', message_id: messageId, part_index: updated.parts.length - 1, part: updated.parts.at(-1)!,
  })
}

/**
 * Close out every call this turn left that nothing will ever answer.
 *
 * Recorded as an ordinary tool result and nothing more. Resuming from it looked right — the model
 * would see the reason and write a correct call — but repairToolCall has already given it that
 * chance, and a model that emits the same bad arguments again gets asked again, forever: the loop
 * ran 226 seconds in a test before anything stopped it. Left as a result, the conversation is
 * writable again and the reason is in the transcript for the next turn to read.
 *
 * Best effort on purpose: failing here must not turn a turn that otherwise finished into an error,
 * and the operator can still write to the conversation either way.
 */
async function closeUnanswerableCalls(
  hub: Hub,
  messageId: number,
  conversationId: number,
  parts: readonly Part[],
  outcome: PersistedStatus,
): Promise<void> {
  const answered = new Set(parts.filter(part => part.type === 'tool_result').map(part => part.call_id))
  type Closing = { call: ToolCallPart, content: unknown }
  const calls = parts.flatMap((part): Closing[] => {
    if (part.type !== 'tool_call' || answered.has(part.id)) return []
    const human = hub.app.tools.human(part.name)
    // Nothing is written for a server tool that never answered. Guessing why it did not — missing,
    // interrupted, still running somewhere — put a sentence in the transcript that was sometimes
    // false, and being told a working tool does not exist is a thing the model acts on. The prompt
    // builder drops the call instead, which is true of every case at once.
    if (!human) return []
    if (part.name !== ASK_USER_TOOL_ID) return []
    const parsed = AskUserInputSchema.safeParse(part.args)
    // A well-formed question is waiting on a person, which is not the same as waiting on nobody.
    if (parsed.success) return []
    const reason = parsed.error.issues.map(issue => `${issue.path.join('.') || 'questions'}: ${issue.message}`).join('; ')
    return [{
      call: part,
      content: {
        status: 'invalid' as const,
        message: `这些问题没有展示给用户，因为调用参数不合法：${reason}。修正后可以重新提问。`,
      },
    }]
  })
  if (calls.length === 0) return

  try {
    for (const { call, content } of calls) {
      const part = { type: 'tool_result' as const, call_id: call.id, name: call.name, content }
      const appended = await appendToolResult(hub.db, messageId, hub.userId, conversationId, part)
      if (!appended) continue
      const updated = await getMessage(hub.db, messageId, hub.userId)
      if (!updated) return
      await hub.broadcast({
        type: 'message.part', message_id: messageId, part_index: updated.parts.length - 1, part: updated.parts.at(-1)!,
      })
    }
  } catch (err) {
    console.error('could not close out an unanswerable tool call', err)
  }
}

// ---- entry points

/** Fields that initialize a brand-new conversation and are therefore meaningless on an existing one. */
const INIT_FIELDS = ['project_id', 'system_prompt', 'params', 'conversation_provider_id', 'conversation_model_id', 'tools', 'tools_enabled', 'plugin_settings'] as const

async function resolveSendParent(hub: Hub, conversation: ConversationRow, parentId: number) {
  const parent = await getMessage(hub.db, parentId, hub.userId)
  if (!parent || parent.conversation_id !== conversation.id) throw new Error('parent message not in conversation')
  const current = await getConversation(hub.db, conversation.id, hub.userId)
  if (!current || current.head_message_id !== parent.id) throw new Error('conversation head changed; resync before sending')
  const results = new Set(parent.parts.filter(part => part.type === 'tool_result').map(part => part.call_id))
  const pending = parent.parts.filter((part): part is ToolCallPart => part.type === 'tool_call' && !results.has(part.id))
  if (pending.length === 0) return parent
  // Only whether it is still running, which `inflight` is the one thing that knows. A persisted
  // message is already terminal — its status is done, error or aborted, never streaming — so
  // demanding `done` here only ever rejected turns that had finished badly, and a turn that errored
  // while holding an unanswered call left the conversation unwritable for good: no message could be
  // sent, and nothing in the UI offered a way out.
  if (parent.role !== 'assistant' || hub.inflight().some(job => job.message.id === parent.id)) {
    throw new Error('cannot skip tool calls on an incomplete message')
  }

  // Only a human tool has a skip worth recording — a person deciding not to answer is a fact about
  // the conversation. Anything else left unanswered needs nothing written for it: the prompt
  // builder drops a call with no result, so it can never be the reason a message cannot be sent.
  const skipped = pending.flatMap((call) => {
    const human = hub.app.tools.human(call.name)
    return human
      ? [{ type: 'tool_result' as const, call_id: call.id, name: call.name, content: human.skip(call.args) }]
      : []
  })
  const nextParts: Part[] = [...parent.parts, ...skipped]
  if (!(await replaceMessagePartsIfCurrentHead(hub.db, parent, hub.userId, nextParts))) {
    throw new Error('pending tool state changed; resync before sending')
  }
  for (const [offset, part] of skipped.entries()) {
    await hub.broadcast({
      type: 'message.part', message_id: parent.id, part_index: parent.parts.length + offset, part,
    })
  }
  return { ...parent, parts: nextParts }
}

/** Moves the head onto `messageId` unless something moved it first; true once it is there. */
async function moveHeadTo(hub: Hub, conversationId: number, messageId: number): Promise<boolean> {
  const current = await getConversation(hub.db, conversationId, hub.userId)
  if (!current) return false
  if (current.head_message_id === messageId) return true
  const updated = await compareAndSwapConversationHead(hub.db, conversationId, hub.userId, current.head_message_id, messageId)
  if (!updated) return false
  await hub.broadcast({ type: 'head.changed', conversation_id: conversationId, message_id: messageId })
  await hub.emitConversationUpdated(updated)
  return true
}

/** Where a reply opens, and the conversation operation it opens under, if one is held for it. */
interface ReplyStart {
  parentId: number
  handle?: OperationHandle
}

/**
 * `beforeTurn` (spec §2): asked before the reply exists, so a compaction never leaves an empty reply
 * to clean up. On 'checkpoint' the checkpoint goes right under `parentId` — the turn's user message,
 * or the tool message a continuation resumes from — and the reply opens under the checkpoint while
 * the conversation is still held; the caller hands the handle to `generate`. A compaction that
 * fails leaves the turn to run as it would have.
 */
async function checkpointBeforeTurn(hub: Hub, target: Target, parentId: number): Promise<ReplyStart> {
  const active = hub.app.contextManager.active(target.enabledPlugins)
  if (!active) return { parentId }
  const path = await pathTo(hub, target.conversation.id, parentId)
  if (await decide(() => active.manager.beforeTurn(turnInputOf(hub, target, path))) !== 'checkpoint') return { parentId }
  const handle = tryAcquire(hub, target.conversation.id)
  if (!handle) return { parentId }
  try {
    // An edit or a regenerate answers a message that is not the head yet; a checkpoint goes under the head.
    if (await moveHeadTo(hub, target.conversation.id, parentId)) {
      const leaf = path.at(-1)
      // A continuation resumes after tool results no request has carried yet.
      const pending = leaf?.role === 'assistant'
        ? leaf.parts.flatMap(part => (part.type === 'tool_result' ? part.attachments ?? [] : []))
        : []
      const outcome = await compactConversation(hub, target, active, handle, {
        trigger: 'auto', expectedHead: parentId, turn: { inputs: turnInputsOnPath(path), pendingToolAttachments: pending }, focus: null,
      }, standaloneRequest(hub, target, parentId))
      if (outcome.ok) return { parentId: outcome.message.id, handle }
    }
  } catch (err) {
    await handle.release()
    throw err
  }
  await handle.release()
  return { parentId }
}

/** Opens the reply under `start` and generates it, releasing a held operation however that goes. */
async function startReply(
  hub: Hub,
  target: Target,
  start: ReplyStart,
  open: (parentId: number) => Promise<Message>,
): Promise<void> {
  try {
    const shell = await open(start.parentId)
    await generate(hub, target, shell, start.parentId, { handle: start.handle })
  } finally {
    await start.handle?.release()
  }
}

export interface ManualCheckpointInput {
  conversationId: number
  /** What the person wants the summary to keep above all. */
  focus?: string | null
}

/**
 * A compaction asked for by hand (spec §3.7): the checkpoint goes under the current head and nothing
 * continues. Refused while the conversation is generating or already held, before it has any
 * message, while a tool waits on the person, and while no context manager is on.
 */
export async function requestCheckpoint(hub: Hub, input: ManualCheckpointInput): Promise<CompactionOutcome> {
  const { conversationId } = input
  // Checked and taken with no await between them, so nothing can start in the gap.
  if (hub.inflight().some(job => job.conversationId === conversationId)) return { ok: false, error: '正在生成回复' }
  const handle = tryAcquire(hub, conversationId)
  if (!handle) return { ok: false, error: COMPACTING_MESSAGE }
  try {
    const conversation = await getConversation(hub.db, conversationId, hub.userId)
    if (!conversation) return { ok: false, error: 'conversation not found' }
    const head = conversation.head_message_id
    if (head === null) return { ok: false, error: '会话还没有消息' }
    const headMessage = await getMessage(hub.db, head, hub.userId)
    if (awaitsHuman(headMessage, name => hub.app.tools.human(name) !== undefined)) return { ok: false, error: '有工具在等待回答' }
    const user = await getUser(hub.db, hub.userId)
    const active = user ? hub.app.contextManager.active(user.settings.plugins) : undefined
    if (!active) return { ok: false, error: '上下文管理未开启' }
    const fallbackModel = await lastGenerationModel(hub.db, conversationId, hub.userId)
    const target = await resolveTarget(hub, { conversationId, fallbackModel, firstParts: [] })
    return await compactConversation(hub, target, active, handle, {
      trigger: 'manual', expectedHead: head, turn: null, focus: input.focus ?? null,
    }, standaloneRequest(hub, target, head))
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await handle.release()
  }
}

export async function runSend(hub: Hub, cmd: SendCommand): Promise<void> {
  // Dropping them silently would let a client believe it had changed a conversation's settings (spec §9).
  if (cmd.conversation_id !== null && INIT_FIELDS.some((k) => cmd[k] !== undefined)) {
    throw new Error('conversation init fields are only allowed when conversation_id is null')
  }
  if (cmd.conversation_id !== null) hub.operations.assertFree(cmd.conversation_id)
  await assertUserAttachments(hub.db, hub.userId, cmd.parts)
  const target = await resolveTarget(hub, {
    conversationId: cmd.conversation_id,
    fallbackModel: { provider_id: cmd.provider_id, model_id: cmd.model_id },
    firstParts: cmd.parts,
    draft: {
      project_id: cmd.project_id ?? null,
      system_prompt: cmd.system_prompt ?? null,
      params: cmd.params ?? null,
      provider_id: cmd.conversation_provider_id ?? null,
      model_id: cmd.conversation_model_id ?? null,
      tools: hub.app.tools.normalize(cmd.tools ?? []),
      tools_enabled: cmd.tools_enabled ?? true,
      plugin_settings: cmd.plugin_settings === undefined ? null : parseConversationPluginSettings(pluginManifests, cmd.plugin_settings),
    },
  })
  const parentId = cmd.conversation_id === null ? null : (cmd.parent_id ?? target.conversation.head_message_id)
  if (parentId !== null) await resolveSendParent(hub, target.conversation, parentId)
  const user = await reserveUserMessage(hub, target.conversation, parentId, cmd.parts)
  logLifecycle('message.sent', {
    conversationId: target.conversation.id, messageId: user.id, userId: hub.userId,
    projectId: target.conversation.project_id, bytes: partsBytes(cmd.parts),
    ...(cmd.conversation_id === null ? { reason: 'new_conversation' } : {}),
  })
  const start = await checkpointBeforeTurn(hub, target, user.id)
  await startReply(hub, target, start, parentId => openReservedAssistantShell(hub, target, parentId))
}

/**
 * "Redo this with model X" is an explicit one-shot choice, so it outranks inheritance. A client that
 * sends none falls back to a past generation's model, which is stale the moment the model is switched.
 */
function commandModel(cmd: { provider_id?: number; model_id?: string }): { provider_id: number; model_id: string } | undefined {
  return cmd.provider_id !== undefined && cmd.model_id !== undefined
    ? { provider_id: cmd.provider_id, model_id: cmd.model_id }
    : undefined
}

export async function runRegenerate(hub: Hub, cmd: Extract<WsCommand, { type: 'regenerate' }>): Promise<void> {
  const old = await getMessage(hub.db, cmd.message_id, hub.userId)
  if (!old || old.role !== 'assistant' || old.parent_id === null) throw new Error('not an assistant message')
  // A checkpoint is not a reply. Skipping a compaction means editing a message before it (spec §1.4).
  if (checkpointOf(old)) throw new Error('a checkpoint cannot be regenerated')
  hub.operations.assertFree(old.conversation_id)
  const explicitModel = commandModel(cmd)
  // Without one, regenerate reuses the model that produced the reply being replaced.
  const fallbackModel = old.provider_id !== null && old.model_id !== null
    ? { provider_id: old.provider_id, model_id: old.model_id }
    : undefined
  const target = await resolveTarget(hub, { conversationId: old.conversation_id, explicitModel, fallbackModel, firstParts: [] })
  const start = await checkpointBeforeTurn(hub, target, old.parent_id)
  await startReply(hub, target, start, parentId => openAssistantShell(hub, target, parentId))
}

export async function runEdit(hub: Hub, cmd: Extract<WsCommand, { type: 'edit' }>): Promise<void> {
  const old = await getMessage(hub.db, cmd.message_id, hub.userId)
  // A checkpoint is an assistant message, so this refuses editing one too (spec §1.4).
  if (!old || old.role !== 'user') throw new Error('not a user message')
  hub.operations.assertFree(old.conversation_id)
  await assertUserAttachments(hub.db, hub.userId, cmd.parts)
  const explicitModel = commandModel(cmd)
  // Without one, the conversation's last generation stands in as the command layer.
  const fallbackModel = await lastGenerationModel(hub.db, old.conversation_id, hub.userId)
  const target = await resolveTarget(hub, { conversationId: old.conversation_id, explicitModel, fallbackModel, firstParts: cmd.parts })
  const user = await persistUserMessage(hub, target.conversation, old.parent_id, cmd.parts)
  const start = await checkpointBeforeTurn(hub, target, user.id)
  await startReply(hub, target, start, parentId => openAssistantShell(hub, target, parentId))
}

function toolResultFor(parts: Part[], callId: string): ToolResultPart | undefined {
  return parts.find((part): part is ToolResultPart => part.type === 'tool_result' && part.call_id === callId)
}

function toolCallFor(parts: Part[], callId: string): ToolCallPart | undefined {
  return parts.find((part): part is ToolCallPart => part.type === 'tool_call' && part.id === callId)
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

async function ownedTerminalToolMessage(hub: Hub, messageId: number) {
  const message = await getMessage(hub.db, messageId, hub.userId)
  if (!message || message.role !== 'assistant') throw new Error('tool-call message not found')
  const conversation = await getConversation(hub.db, message.conversation_id, hub.userId)
  if (!conversation || conversation.user_id !== hub.userId) throw new Error('tool-call message not found')
  if (hub.inflight().some(job => job.message.id === messageId) || message.status !== 'done') {
    throw new Error('cannot respond to a streaming or incomplete message')
  }
  return { message, conversation }
}

async function listContinuations(hub: Hub, messageId: number) {
  return (await listAssistantChildren(hub.db, messageId, hub.userId)).filter(row => !checkpointOf(row))
}

async function continueFromToolMessage(hub: Hub, messageId: number): Promise<void> {
  const { message, conversation } = await ownedTerminalToolMessage(hub, messageId)
  const state = completedToolState(message.parts, hub.app.tools.skipped.bind(hub.app.tools))
  if (state === 'waiting') throw new Error('tool calls are still waiting for responses')
  if (state === 'cancelled') throw new Error('cancelled tool calls cannot continue automatically')

  const reconcileChildHead = async (child: Message): Promise<void> => {
    const current = await getConversation(hub.db, conversation.id, hub.userId)
    if (!current) throw new Error('conversation not found')
    if (current.head_message_id === child.id) return
    if (current.head_message_id !== message.id) return
    const updated = await compareAndSwapConversationHead(hub.db, current.id, hub.userId, message.id, child.id)
    if (!updated) return
    await hub.broadcast({ type: 'head.changed', conversation_id: updated.id, message_id: child.id })
    await hub.emitConversationUpdated(updated)
  }

  // A checkpoint under the tool message is not its continuation (spec §1.4).
  const existingChildren = await listContinuations(hub, message.id)
  if (existingChildren.length > 1) throw new Error('tool-call message has multiple continuation children')
  if (existingChildren.length === 1) {
    const child = toMessage(existingChildren[0]!)
    await reconcileChildHead(child)
    return
  }

  const headStillParent = async (): Promise<boolean> => {
    const current = await getConversation(hub.db, conversation.id, hub.userId)
    if (!current) throw new Error('conversation not found')
    if (current.head_message_id === message.id) return true
    return false
  }
  if (!(await headStillParent())) return

  const fallbackModel = message.provider_id !== null && message.model_id !== null
    ? { provider_id: message.provider_id, model_id: message.model_id }
    : await lastGenerationModel(hub.db, message.conversation_id, hub.userId)
  const target = await resolveTarget(hub, { conversationId: message.conversation_id, fallbackModel, firstParts: [] })
  if (!(await headStillParent())) return
  const start = await checkpointBeforeTurn(hub, target, message.id)
  if (start.parentId !== message.id) {
    // Under a fresh checkpoint nothing else can have opened a reply: the conversation is still held.
    await startReply(hub, target, start, async (parentId) => {
      const shell = await openContinuationShell(hub, target, parentId)
      if (!shell) throw new Error('continuation could not be opened under the checkpoint')
      return shell
    })
    return
  }
  const shell = await openContinuationShell(hub, target, message.id)
  if (!shell) {
    const raced = await listContinuations(hub, message.id)
    if (raced.length === 0) {
      if (!(await headStillParent())) return
      throw new Error('continuation child could not be resolved')
    }
    if (raced.length !== 1) throw new Error('tool-call message has multiple continuation children')
    await reconcileChildHead(toMessage(raced[0]!))
    return
  }
  await generate(hub, target, shell, message.id)
}

/**
 * Stop the turn and say the stash straight away.
 *
 * An abort and an ordinary send, in that order. Interrupting creates the position the message
 * needs — a turn that has ended is a place a user message may follow — so nothing here has to
 * invent a way to put one somewhere the API would refuse it. The alternative, folding it into the
 * message that was just abandoned, would have the transcript claim the model read something it was
 * cut off before reaching.
 *
 * The stash is taken before the abort: a withdrawal arriving in between must find it already gone,
 * or the same words would be both taken back and sent.
 */
export async function runInterjectInterrupt(
  hub: Hub,
  cmd: Extract<WsCommand, { type: 'interject.interrupt' }>,
): Promise<void> {
  const conversation = await getConversation(hub.db, cmd.conversation_id, hub.userId)
  if (!conversation) throw new Error('conversation not found')
  // Before the stash is taken: the send it ends in would be refused, and the words lost with it.
  hub.operations.assertFree(cmd.conversation_id)
  const job = hub.inflight().find(entry => entry.conversationId === cmd.conversation_id)
  if (!job) throw new Error('nothing is generating in this conversation')

  const parts = hub.takeStash(job.message.id)
  if (parts.length === 0) throw new Error('nothing was waiting to be said')
  logLifecycle('interject.sent', {
    conversationId: cmd.conversation_id, messageId: job.message.id, userId: hub.userId,
    bytes: partsBytes(parts),
  })
  await hub.broadcast({ type: 'interject.stash', conversation_id: cmd.conversation_id, parts: [] })

  // `stop` waits for the job to settle, so by the time the send resolves its parent the aborted
  // message is terminal and the conversation head is where the new turn should hang from.
  await hub.stop(cmd.conversation_id)
  await runSend(hub, {
    type: 'send',
    request_id: cmd.request_id,
    conversation_id: cmd.conversation_id,
    parent_id: null,
    parts,
    provider_id: cmd.provider_id,
    model_id: cmd.model_id,
  })
}

export async function runToolRespond(hub: Hub, cmd: Extract<WsCommand, { type: 'tool.respond' }>): Promise<void> {
  const { message } = await ownedTerminalToolMessage(hub, cmd.message_id)
  const call = toolCallFor(message.parts, cmd.call_id)
  if (!call) throw new Error('tool call not found')
  const human = hub.app.tools.human(call.name)
  if (!human) throw new Error(`unsupported tool: ${call.name}`)

  const content = human.respond(call.args, cmd.result, {
    userId: hub.userId, conversationId: message.conversation_id, messageId: message.id, callId: call.id,
  })
  const part = { type: 'tool_result' as const, call_id: call.id, name: call.name, content }
  const appended = await appendToolResult(hub.db, message.id, hub.userId, message.conversation_id, part)
  if (!appended) {
    const current = await getMessage(hub.db, message.id, hub.userId)
    const existing = current && toolResultFor(current.parts, call.id)
    if (!existing || existing.name !== part.name || !sameJson(existing.content, part.content)) {
      throw new Error('tool result conflict')
    }
    if (current && completedToolState(current.parts, hub.app.tools.skipped.bind(hub.app.tools)) === 'answered') {
      await continueFromToolMessage(hub, current.id)
    }
    return
  }

  const updated = await getMessage(hub.db, message.id, hub.userId)
  if (!updated) throw new Error('tool-call message disappeared')
  await hub.broadcast({
    type: 'message.part', message_id: updated.id, part_index: updated.parts.length - 1,
    part: updated.parts.at(-1)!,
  })
  if (completedToolState(updated.parts, hub.app.tools.skipped.bind(hub.app.tools)) === 'answered') await continueFromToolMessage(hub, updated.id)
}

export async function runToolContinue(hub: Hub, cmd: Extract<WsCommand, { type: 'tool.continue' }>): Promise<void> {
  await continueFromToolMessage(hub, cmd.message_id)
}

/**
 * Splits queued notifications into those the current path may still read and those it never will —
 * delivered already, or started on a branch the person left — dropping the latter from the queue.
 */
async function deliverableTasks(hub: Hub, conversationId: number): Promise<{ deliverable: TaskSettlement[]; path: Message[]; byId: Map<number, Message> } | null> {
  const queued = await hub.queuedTasks(conversationId)
  if (queued.length === 0) return null
  const conversation = await getConversation(hub.db, conversationId, hub.userId)
  if (!conversation) {
    for (const entry of queued) await hub.dropTask(entry.notification.task_id)
    return null
  }
  const messages = (await listMessages(hub.db, conversationId, hub.userId)).map(row => toMessage(row))
  const byId = new Map(messages.map(message => [message.id, message]))
  const path = pathToRoot(byId, conversation.head_message_id)
  const delivered = deliveredTaskIds(messages)
  const deliverable: TaskSettlement[] = []
  for (const entry of queued) {
    if (delivered.has(entry.notification.task_id) || !originOnPath(path, entry.origin_message_id)) {
      await hub.dropTask(entry.notification.task_id)
    } else deliverable.push(entry)
  }
  return { deliverable, path, byId }
}

/** Queued notifications a running turn may read between steps. They leave the queue once written. */
async function takeTurnNotifications(hub: Hub, conversationId: number): Promise<TaskSettlement[]> {
  return (await deliverableTasks(hub, conversationId))?.deliverable ?? []
}

/**
 * Writes queued notifications for one conversation as a user message under its head and, within
 * `MAX_NOTIFICATION_TURNS`, starts the turn that reads them. Idempotent per task id, so a retried
 * `settleTask` never delivers twice.
 */
export async function deliverTaskNotifications(hub: Hub, conversationId: number): Promise<void> {
  if (hub.inflight().some(job => job.conversationId === conversationId)) return
  // Held until the operation releases the conversation, which delivers them then (spec §1.4).
  if (hub.operations.isHeld(conversationId)) return
  const found = await deliverableTasks(hub, conversationId)
  if (!found || found.deliverable.length === 0) return
  const { deliverable, path, byId } = found
  if (awaitsHuman(path.at(-1), name => hub.app.tools.human(name) !== undefined)) return
  const conversation = await getConversation(hub.db, conversationId, hub.userId)
  if (!conversation) return

  const parts = deliverable.map(entry => entry.notification)
  let written: Message
  try {
    written = await reserveUserMessage(hub, conversation, conversation.head_message_id, parts)
  } catch {
    // Head moved: a send won the race. That turn delivers these when it settles.
    return
  }
  for (const entry of deliverable) await hub.dropTask(entry.notification.task_id)
  if (notificationTurnsSinceHuman([...path, written]) >= MAX_NOTIFICATION_TURNS) return

  const origin = byId.get(deliverable[0]!.origin_message_id)!
  if (origin.provider_id === null || origin.model_id === null) return
  const target = await resolveTarget(hub, {
    conversationId,
    // The per-turn model is chosen by the client; a turn the server starts reuses the one that launched the task.
    fallbackModel: { provider_id: origin.provider_id, model_id: origin.model_id },
    firstParts: parts,
  })
  const start = await checkpointBeforeTurn(hub, target, written.id)
  await startReply(hub, target, start, parentId => openReservedAssistantShell(hub, target, parentId))
}
