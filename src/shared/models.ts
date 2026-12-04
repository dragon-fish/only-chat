import { z } from 'zod'
import { CatalogMatchesSchema, ModelMetadataSchema, ModelMetadataOverrideSchema } from './model-metadata'
import { PartsSchema } from './parts'
import { ModelRefSchema } from './model-ref'
import { ImageExtraBodySchema } from './artifacts'
import { PluginConfigStatusSchema } from './plugins'
import { KeyValueEntryViewSchema } from './key-value'

/** Supported provider interfaces. */
export const InterfaceProtocolSchema = z.enum(['responses', 'chat-completions', 'anthropic', 'vertex-compatible'])
export type InterfaceProtocol = z.infer<typeof InterfaceProtocolSchema>

/** undefined = provider did not report; 0 = reported zero. Never collapse the two. */
/**
 * One round trip to the model. A turn that calls tools makes several, each resending the whole
 * conversation, so the turn's totals are a cost and never a context size.
 */
export const StepUsageSchema = z.object({
  prompt: z.number().optional(),
  completion: z.number().optional(),
  cached: z.number().optional(),
  /** Tokens written to the provider's prompt cache; part of `prompt`, like `cached`. */
  cache_write: z.number().optional(),
  reasoning: z.number().optional(),
  /** USD for this round trip, frozen when the turn finished. Absent when the model had no price. */
  cost: z.number().nonnegative().optional(),
})
export type StepUsage = z.infer<typeof StepUsageSchema>

export const UsageCostSchema = z.object({
  total: z.number().nonnegative(),
  input: z.number().nonnegative(),
  cache_read: z.number().nonnegative(),
  cache_write: z.number().nonnegative(),
  output: z.number().nonnegative(),
})
export type UsageCost = z.infer<typeof UsageCostSchema>

export const UsageSchema = z.object({
  prompt: z.number().optional(),
  completion: z.number().optional(),
  cached: z.number().optional(),
  cache_write: z.number().optional(),
  reasoning: z.number().optional(),
  /**
   * USD by billing category, summed over every step, priced with the model's rates when the turn
   * finished. Never recomputed: a later price change must not rewrite what a turn cost.
   */
  cost: UsageCostSchema.optional(),
  time_to_first_token_ms: z.number().nonnegative().optional(),
  generation_duration_ms: z.number().nonnegative().optional(),
  total_duration_ms: z.number().nonnegative().optional(),
  /** Every round trip this turn made, in order. Absent on turns recorded before they were kept. */
  steps: z.array(StepUsageSchema).optional(),
})
export type Usage = z.infer<typeof UsageSchema>

export const MessageStatusSchema = z.enum(['streaming', 'done', 'error', 'aborted'])
export type MessageStatus = z.infer<typeof MessageStatusSchema>
export const PersistedStatusSchema = z.enum(['done', 'error', 'aborted'])
export type PersistedStatus = z.infer<typeof PersistedStatusSchema>

/** Reasoning effort levels across all protocols; not every model or protocol accepts every level. */
export const ReasoningEffortSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>

export const ConversationParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  /** Missing = inherit. Independent from `reasoning_effort`. */
  reasoning_enabled: z.boolean().optional(),
  /** Missing = inherit; `null` = explicit Auto (reasoning on, no effort sent); string = explicit effort. */
  reasoning_effort: ReasoningEffortSchema.nullable().optional(),
})
export type ConversationParams = z.infer<typeof ConversationParamsSchema>

/**
 * Settings a plugin keeps per conversation, keyed by plugin id. The core validates each entry
 * through that plugin's `conversationConfigSchema` on write and otherwise treats it as opaque.
 */
export const ConversationPluginSettingsSchema = z.record(z.string(), z.record(z.string(), z.unknown()))
export type ConversationPluginSettings = z.infer<typeof ConversationPluginSettingsSchema>

/** The same per-plugin shape kept on a Project, validated through `projectConfigSchema`. */
export const ProjectPluginSettingsSchema = z.record(z.string(), z.record(z.string(), z.unknown()))
export type ProjectPluginSettings = z.infer<typeof ProjectPluginSettingsSchema>

export const UserSettingsSchema = z.object({
  plugins: z.record(z.string(), z.boolean()).default({}),
  /**
   * App-level models, one slot per capability rather than per job: a single text model does every
   * text chore (naming a conversation, rewriting a prompt), and the image slot is what Studio and
   * the image tools fall back to. File understanding serves explicit analyze_file calls. A slot that is unset, or points at something no longer usable,
   * means the job it serves simply does not happen.
   */
  service_models: z.object({
    text: ModelRefSchema.nullable().optional(),
    image: ModelRefSchema.nullable().optional(),
    file_understanding: ModelRefSchema.nullable().optional(),
    /** Writes a compaction summary when the conversation's own prompt no longer fits (spec context-compaction §3.4). */
    compaction: ModelRefSchema.nullable().optional(),
  }).optional(),
  /**
   * One template per service job. Stored unvalidated: a template that stopped being usable must
   * still load, or a bad save would lock the user out of the settings page that repairs it. The
   * write path is where a template is refused.
   */
  service_prompts: z.object({ conversation_title: z.string().optional(), file_understanding: z.string().optional(), compaction: z.string().optional() }).optional(),
})
export type UserSettings = z.infer<typeof UserSettingsSchema>

export const UserSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  settings: UserSettingsSchema,
  /**
   * Masked plugin configuration, delivered with the rest of the user's settings because every
   * consumer of one needs the other. Secrets never appear here — see PluginConfigStatus.
   */
  plugin_config: z.record(z.string(), PluginConfigStatusSchema),
  created_at: z.number(),
})
export type User = z.infer<typeof UserSchema>

export const ConversationSchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  project_id: z.number().int().nullable(),
  title: z.string(),
  kind: z.enum(['chat', 'image']).optional(),
  head_message_id: z.number().int().nullable(),
  provider_id: z.number().int().nullable(),
  model_id: z.string().nullable(),
  image_provider_id: z.number().int().nullable().optional(),
  image_model_id: z.string().nullable().optional(),
  system_prompt: z.string().nullable(),
  params: ConversationParamsSchema.nullable(),
  /** Stable selected tool IDs, captured when the Conversation is first created. */
  tools: z.array(z.string()),
  /** False silences every selected tool without clearing the selection. */
  tools_enabled: z.boolean(),
  /** Absent on rows written before the column existed; both mean "every plugin at its defaults". */
  plugin_settings: ConversationPluginSettingsSchema.nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
  archived_at: z.number().nullable(),
})
export type Conversation = z.infer<typeof ConversationSchema>

/** Only `name` is required; prompt, model and params may all be absent. */
export const ProjectSchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  name: z.string(),
  icon_attachment_id: z.number().int().nullable(),
  system_prompt: z.string().nullable(),
  provider_id: z.number().int().nullable(),
  model_id: z.string().nullable(),
  params: ConversationParamsSchema.nullable(),
  /** Null until a plugin's Project settings are first saved; both mean "every plugin at its defaults". */
  plugin_settings: ProjectPluginSettingsSchema.nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Project = z.infer<typeof ProjectSchema>

/**
 * A plugin's note on a user message, sent to the model as a reminder and never shown. It ends the
 * message unless `at` is `'start'`, which puts it ahead of what the person said.
 */
export const MessageNoteSchema = z.object({ plugin: z.string(), text: z.string(), at: z.literal('start').optional() })
export type MessageNote = z.infer<typeof MessageNoteSchema>

export const MessageSchema = z.object({
  id: z.number().int(),
  conversation_id: z.number().int(),
  parent_id: z.number().int().nullable(),
  seq: z.number().int(),
  role: z.enum(['user', 'assistant']),
  parts: PartsSchema,
  provider_id: z.number().int().nullable(),
  model_id: z.string().nullable(),
  usage: UsageSchema.nullable(),
  status: MessageStatusSchema,
  error: z.string().nullable(),
  /** Absent or null on most messages; see `MessageNote`. */
  notes: z.array(MessageNoteSchema).nullable().optional(),
  created_at: z.number(),
})
export type Message = z.infer<typeof MessageSchema>

/** Provider interface DTO. Credentials remain solely on the server-side provider record. */
const ProviderInterfaceBaseSchema = {
  id: z.number().int(),
  provider_id: z.number().int(),
  base_url: z.string().url(),
  created_at: z.number().int(),
}

export const ProviderInterfaceSchema = z.discriminatedUnion('protocol', [
  z.strictObject({ ...ProviderInterfaceBaseSchema, protocol: z.literal('responses'), native_files: z.boolean() }),
  z.strictObject({ ...ProviderInterfaceBaseSchema, protocol: z.literal('chat-completions'), native_files: z.boolean() }),
  z.strictObject({ ...ProviderInterfaceBaseSchema, protocol: z.literal('anthropic'), native_files: z.boolean() }),
  z.strictObject({ ...ProviderInterfaceBaseSchema, protocol: z.literal('vertex-compatible'), native_files: z.literal(false) }),
])
export type ProviderInterface = z.infer<typeof ProviderInterfaceSchema>

/** Wire DTO: credentials never leave the server; has_key only reports their presence. */
export const ProviderWithInterfacesSchema = z.strictObject({
  id: z.number().int(),
  user_id: z.number().int(),
  name: z.string(),
  has_key: z.boolean(),
  /** A secret header's value is null, like the key behind `has_key`. */
  headers: z.array(KeyValueEntryViewSchema),
  enabled: z.boolean(),
  models_dev_provider_id: z.string().nullable(),
  models_dev_provider_source: z.enum(['manual', 'endpoint']).nullable(),
  default_image_model_id: z.string().nullable().optional(),
  default_interface_id: z.number().int().nullable(),
  credential_version: z.number().int(),
  interfaces: z.array(ProviderInterfaceSchema),
  created_at: z.number().int(),
})
export type ProviderWithInterfaces = z.infer<typeof ProviderWithInterfacesSchema>

/** Model wire DTO with effective metadata and the separate user override layer. */
export const ModelWithMetadataSchema = z.strictObject({
  id: z.number().int(),
  provider_id: z.number().int(),
  model_id: z.string(),
  interface_id: z.number().int().nullable(),
  metadata: ModelMetadataSchema,
  metadata_override: ModelMetadataOverrideSchema,
  image_extra_body: ImageExtraBodySchema,
  catalog_matches: CatalogMatchesSchema,
  lab_id: z.string().nullable(),
  enabled: z.boolean(),
  manual_pinned: z.boolean(),
  upstream_available: z.boolean().nullable(),
  sort: z.number().int(),
})
export type ModelWithMetadata = z.infer<typeof ModelWithMetadataSchema>

/** Compact, non-authoritative projection used only by model lists and selectors. */
export const ModelListMetadataSchema = ModelMetadataSchema.pick({
  name: true,
  family: true,
  reasoning: true,
  reasoning_options: true,
  tool_call: true,
  modalities: true,
  limit: true,
  interleaved: true,
  cost: true,
})
export type ModelListMetadata = z.infer<typeof ModelListMetadataSchema>

export const ModelListItemSchema = z.strictObject({
  id: z.number().int(),
  provider_id: z.number().int(),
  model_id: z.string(),
  interface_id: z.number().int().nullable(),
  metadata: ModelListMetadataSchema,
  /** Studio shows it beside the per-run editor, whose entries override it. */
  image_extra_body: ImageExtraBodySchema,
  lab_id: z.string().nullable(),
  enabled: z.boolean(),
  manual_pinned: z.boolean(),
  upstream_available: z.boolean().nullable(),
  sort: z.number().int(),
})
export type ModelListItem = z.infer<typeof ModelListItemSchema>

export const ModelListSnapshotSchema = z.strictObject({ models: z.array(ModelListItemSchema) })
export type ModelListSnapshot = z.infer<typeof ModelListSnapshotSchema>

/**
 * The browser's local filter state. Model lists arrive whole via `/api/models/summary`, so filtering
 * happens client-side; nothing here reaches a server query. The paged `/api/models` endpoint this
 * once described is gone.
 */
export const ModelQuerySchema = z.strictObject({
  provider_id: z.number().int().optional(),
  enabled: z.boolean().optional(),
  interface_id: z.number().int().optional(),
  lab_id: z.string().min(1).optional(),
  vision: z.boolean().optional(),
  pdf: z.boolean().optional(),
  audio: z.boolean().optional(),
  video: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  tools: z.boolean().optional(),
  image_output: z.boolean().optional(),
  min_context: z.number().int().nonnegative().optional(),
  search: z.string().min(1).optional(),
})
export type ModelQuery = z.infer<typeof ModelQuerySchema>

export const AttachmentSchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  sha256: z.string(),
  mime: z.string(),
  size: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  origin: z.enum(['upload', 'generated']),
  created_at: z.number(),
})
export type Attachment = z.infer<typeof AttachmentSchema>
