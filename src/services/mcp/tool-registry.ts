import { z } from "zod"

import type { ApplicationService } from "../app/application-service.js"
import type { OperationManager } from "../app/operation-manager.js"
import type { AuditLog } from "../audit/audit-log.js"
import { DomainError, invalidInput, toDomainError } from "../app/errors.js"
import { calendarSchema } from "../calendar/calendar-schema.js"
import { contentPackageSchema } from "../content/content-schema.js"
import { scopeDescriptions, type InfluenceScope, type OAuthService } from "../oauth/oauth-service.js"

export interface McpToolContext {
  subject: string
  clientId: string
  scopes: InfluenceScope[]
  resource: string
}

export interface McpRuntime {
  app: ApplicationService
  operations: OperationManager
  audit: AuditLog
  oauth: OAuthService
  env?: Record<string, string | undefined>
}

export interface McpToolDefinition {
  name: string
  title: string
  family: string
  description: string
  scopes: InfluenceScope[]
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
  inputSchema: z.ZodObject<z.ZodRawShape>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, context: McpToolContext, runtime: McpRuntime) => Promise<unknown>
}

const emptyInput = z.object({})
const paginationShape = {
  limit: z.number().int().min(1).max(200).optional().describe("Maximum items to return (1-200)."),
  offset: z.number().int().min(0).optional().describe("Zero-based pagination offset.")
}
const postIdSchema = z.string().min(1).max(200).describe("Calendar post identifier, e.g. post-0001")
const expectedRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Expected semantic content revision hash. Rejects stale edits.")
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("ISO date YYYY-MM-DD")
const monthSchema = z.string().regex(/^\d{4}-\d{2}$/).describe("ISO month YYYY-MM")
const isoDateTimeSchema = z.string().min(1).describe("ISO timestamp with timezone, or 'now' for immediate scheduling")
const platformSchema = z.enum(["instagram", "mastodon", "threads", "bluesky", "linkedin", "facebook", "blog"])
const blogSchema = z.object({
  title: z.string().optional(),
  slug: z.string().optional(),
  excerpt: z.string().optional(),
  body: z.string().optional(),
  author: z.string().optional(),
  publication_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  last_modified_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  categories: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  language: z.string().optional(),
  media: z.array(z.object({
    path: z.string().min(1),
    alt_text: z.string(),
    credit: z.string().optional(),
    caption: z.string().optional(),
    role: z.enum(["lead", "inline", "gallery"]).optional()
  })).optional(),
  sources: z.array(z.object({
    title: z.string(),
    url: z.string(),
    note: z.string().optional()
  })).optional(),
  seo: z.object({
    meta_title: z.string().optional(),
    meta_description: z.string().optional(),
    canonical_url: z.string().optional(),
    no_index: z.boolean().optional(),
    og_image: z.string().optional()
  }).optional(),
  site_metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional()
})

export const mcpTools: McpToolDefinition[] = []

function registerTool(definition: McpToolDefinition): void {
  mcpTools.push(definition)
}

function readTool(
  name: string,
  family: string,
  description: string,
  inputSchema: z.ZodObject<z.ZodRawShape>,
  handler: McpToolDefinition["handler"]
): void {
  registerTool({
    name, title: name.replaceAll("_", " "), family, description,
    scopes: ["influence.read"],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema, handler
  })
}

function writeTool(
  name: string,
  family: string,
  description: string,
  scopes: InfluenceScope[],
  inputSchema: z.ZodObject<z.ZodRawShape>,
  handler: McpToolDefinition["handler"],
  annotations: Partial<McpToolDefinition["annotations"]> = {}
): void {
  registerTool({
    name, title: name.replaceAll("_", " "), family, description,
    scopes,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      ...annotations
    },
    inputSchema, handler
  })
}

async function runSlow(
  context: McpToolContext,
  runtime: McpRuntime,
  kind: string,
  invokeAsync: boolean | undefined,
  worker: (progress: (progress: { step?: string; current?: number; total?: number; message?: string }) => Promise<void>) => Promise<unknown>
): Promise<unknown> {
  if (invokeAsync === false) {
    return worker(async () => undefined)
  }
  const record = await runtime.operations.start(
    kind,
    async (operation) => worker(async (progress) => { await operation.progress(progress) })
      .then(async (result) => {
        operation.throwIfCancelled()
        return result
      }),
    { principal: context.subject, clientId: context.clientId }
  )
  return {
    operationId: record.id,
    kind: record.kind,
    status: record.status,
    message: "Long-running operation started. Poll get_operation and cancel with cancel_operation if needed.",
    pollTool: "get_operation"
  }
}

const asyncOption = z.boolean().optional().describe("Run as a trackable background operation (default true). Set false to wait synchronously.")
const jsonObjectSchema = z.object({}).catchall(z.unknown()).describe("Any JSON object document")
const publicationTimeSchema = z.string().regex(/^$|^([01]\d|2[0-3]):[0-5]\d$/, "Expected time HH:MM or an empty string")

registerTool({
  name: "get_operation",
  title: "Get operation status",
  family: "Operations",
  description: "Poll status, progress, and result of a background Influence operation.",
  scopes: ["influence.read"],
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({ operationId: z.string().min(1) }),
  handler: async (args, _context, runtime) => {
    const record = await runtime.operations.get(args.operationId)
    if (!record) throw invalidInput("Operation not found.")
    return record
  }
})

// ---------------------------------------------------------------------------
// Discovery and planning
// ---------------------------------------------------------------------------

readTool("list_weeks", "Discovery and planning", "List editorial calendar weeks with dates, focus, post counts and post summaries.", z.object({ month: monthSchema.optional(), ...paginationShape }), async (args, _ctx, rt) => rt.app.listWeeks({ month: args.month, limit: args.limit, offset: args.offset }))
readTool("get_week", "Discovery and planning", "Get the editorial overview and workflow state for the week containing a date.", z.object({ date: dateSchema }), async (args, _ctx, rt) => rt.app.getWeek(args.date))
readTool("list_month", "Discovery and planning", "List all editorial posts for an ISO month with status and channel summary.", z.object({ month: monthSchema }), async (args, _ctx, rt) => rt.app.listMonth(args.month))
readTool("search_posts", "Discovery and planning", "Search and filter posts by full text, rubric, channel, and date range.", z.object({ query: z.string().optional(), rubric: z.string().optional(), channel: z.enum(["blog", "social"]).optional(), dateFrom: dateSchema.optional(), dateTo: dateSchema.optional(), ...paginationShape }), async (args, _ctx, rt) => rt.app.searchPosts(args))
readTool("list_topics", "Discovery and planning", "List planned editorial topics and rubrics with occurrence counts.", emptyInput, async (_args, _ctx, rt) => ({ topics: await rt.app.listTopics() }))
readTool("list_calendar_events", "Discovery and planning", "List upcoming calendar posts between two dates (inclusive).", z.object({ dateFrom: dateSchema.optional(), dateTo: dateSchema.optional(), ...paginationShape }), async (args, _ctx, rt) => rt.app.searchPosts({ dateFrom: args.dateFrom, dateTo: args.dateTo, limit: args.limit, offset: args.offset }))
readTool("get_post", "Discovery and planning", "Get one post's calendar metadata plus, when scaffolded, its content package, blog payload, assets, QA summary, approval state and jobs. Planned but unscaffolded posts return contentExists=false with content=null.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.getPost(args.postId))
readTool("get_post_status", "Discovery and planning", "Get content, QA, approval revision and publication status for a post.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.getPostStatus(args.postId))
readTool("get_content_json", "Content", "Read the raw validated content package JSON and its revision hash.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.getContentJson(args.postId))
readTool("get_plan", "Discovery and planning", "Read the validated editorial calendar document and its revision hash.", emptyInput, async (_args, _ctx, rt) => rt.app.getPlan())
readTool("validate_plan", "Discovery and planning", "Validate an editorial calendar document without writing anything. Reports structured domain validation errors (for example wrong array types) in the result.", z.object({ document: jsonObjectSchema.optional(), plan: jsonObjectSchema.optional().describe("Legacy alias for document.") }), async (args, _ctx, rt) => rt.app.validatePlanDocument(args.document ?? args.plan ?? {}))
writeTool("save_plan", "Discovery and planning", "Validate and save the editorial calendar using an expected revision to prevent lost updates.", ["influence.content.write"], z.object({ document: calendarSchema, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Calendar revision returned by get_plan; rejects stale edits when provided.") }), async (args, _ctx, rt) => rt.app.savePlanDocument(args.document, args.expectedRevision))
const weekPlanPatchSchema = z.object({
  postId: postIdSchema,
  date: dateSchema.optional().describe("Move the planned date within the same week (only for unscaffolded posts)."),
  publicationTime: publicationTimeSchema.optional().describe("Planned publication time HH:MM or empty to clear."),
  rubric: z.string().min(1).optional(),
  theme: z.string().min(1).optional(),
  concreteIdea: z.string().min(1).optional(),
  goal: z.string().min(1).optional(),
  channels: z.object({ social: z.boolean().optional(), blog: z.boolean().optional() }).optional()
})
const weekPlanNewIdeaSchema = z.object({
  date: dateSchema,
  rubric: z.string().min(1),
  title: z.string().min(1).describe("Editorial theme/title of the new idea."),
  concreteIdea: z.string().min(1).optional(),
  publicationTime: publicationTimeSchema.optional(),
  blog: z.boolean().optional(),
  social: z.boolean().optional(),
  blogExcerpt: z.string().optional(),
  author: z.string().optional(),
  slug: z.string().optional()
})
writeTool("update_week_plan", "Discovery and planning", "Atomically patch one calendar week: focus, existing post metadata and planned publication times, plus new idea entries. Requires the current revision, preserves unrelated weeks and never scaffolds or generates content unless scaffoldNewIdeas=true.", ["influence.content.write"], z.object({
  date: dateSchema.describe("Any ISO date inside the week to update."),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).describe("Calendar revision returned by get_plan; stale revisions are rejected."),
  focus: z.string().min(1).optional().describe("New redaktioneller_fokus for the week."),
  postPatches: z.array(weekPlanPatchSchema).optional(),
  newIdeas: z.array(weekPlanNewIdeaSchema).optional(),
  scaffoldNewIdeas: z.boolean().optional().describe("Create content scaffolds for new ideas (default false). Never generates content or publishes.")
}), async (args, _ctx, rt) => rt.app.updateWeekPlan(args))
writeTool("create_post_idea", "Discovery and planning", "Create a new editorial idea, including blog-only or combined blog/social items, and scaffold its content package.", ["influence.content.write"], z.object({ weekDate: dateSchema, date: dateSchema, rubric: z.string().min(1), title: z.string().min(1), blog: z.boolean().optional(), social: z.boolean().optional(), blogExcerpt: z.string().optional(), author: z.string().optional(), slug: z.string().optional() }), async (args, _ctx, rt) => rt.app.createIdea(args))
writeTool("move_post", "Discovery and planning", "Move or reschedule a post to another date/week with optional position.", ["influence.content.write"], z.object({ postId: postIdSchema, date: dateSchema, position: z.number().int().min(0).optional() }), async (args, _ctx, rt) => rt.app.movePost(args.postId, { date: args.date, position: args.position }))
writeTool("delete_post", "Discovery and planning", "Permanently delete a post and its content directory. Requires explicit confirmation and destructive scope.", ["influence.destructive"], z.object({ postId: postIdSchema, confirm: z.boolean().describe("Must be true to confirm irreversible deletion.") }), async (args, _ctx, rt) => rt.app.deletePost(args.postId, args.confirm), { destructiveHint: true })

// ---------------------------------------------------------------------------
// Content authoring and editing
// ---------------------------------------------------------------------------

writeTool("scaffold_post", "Content", "Create a local content scaffold for one calendar post.", ["influence.content.write"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.scaffoldPost(args.postId))
writeTool("scaffold_week", "Content", "Create local content scaffolds for all posts in a week.", ["influence.content.write"], z.object({ date: dateSchema }), async (args, _ctx, rt) => rt.app.scaffoldWeek(args.date))
writeTool("generate_post", "Content", "Generate a structured content package for one post using configured OpenAI (optional; ChatGPT can author directly instead). Returns an operation by default.", ["influence.content.write"], z.object({ postId: postIdSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), language: z.string().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_post", args.async, (progress) => rt.app.generatePost(args.postId, args).then(async (result) => { await progress({ step: "generated", message: `Generated ${args.postId}` }); return result })), { openWorldHint: true, idempotentHint: false })
writeTool("generate_week", "Content", "Generate structured content packages for a week of posts.", ["influence.content.write"], z.object({ date: dateSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), language: z.string().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_week", args.async, () => rt.app.generateWeek(args.date, args)), { openWorldHint: true })
writeTool("generate_month", "Content", "Generate structured content packages for all posts in a month.", ["influence.content.write"], z.object({ month: monthSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), language: z.string().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_month", args.async, () => rt.app.generateMonth(args.month, args)), { openWorldHint: true })
writeTool("mark_post_generated", "Content", "Mark manually authored content as complete/generated without changing the editorial payload.", ["influence.content.write"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.markGenerated(args.postId))

const structuredPatchShape = {
  title: z.string().optional(),
  mainMessage: z.string().optional(),
  audience: z.string().optional(),
  tone: z.array(z.string().min(1)).optional(),
  sourceNotes: z.array(z.string()).optional(),
  facebookHeadline: z.string().optional(),
  facebookText: z.string().optional(),
  instagramCaption: z.string().optional(),
  instagramCarousel: z.array(z.object({ type: z.string(), text: z.string() })).optional(),
  mastodonText: z.string().optional(),
  blueskyText: z.string().optional(),
  storySlides: z.array(z.string()).optional(),
  reelHook: z.string().optional(),
  reelScript: z.string().optional(),
  reelShots: z.array(z.string()).optional(),
  reelDurationSeconds: z.number().int().min(0).optional(),
  visualConcept: z.string().optional(),
  fluxPrompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  visualFormats: z.array(z.string().min(1)).optional(),
  altText: z.string().optional(),
  blog: blogSchema.optional(),
  channels: z.object({ social: z.boolean().optional(), blog: z.boolean().optional() }).optional()
}
writeTool("update_post", "Content", "Directly edit structured content fields (or blog/channel fields) without an AI call. Resets QA/publication approval and requires expectedRevision when provided.", ["influence.content.write"], z.object({ postId: postIdSchema, patch: z.object(structuredPatchShape), expectedRevision: expectedRevisionSchema }), async (args, _ctx, rt) => rt.app.updatePost(args.postId, args.patch, args.expectedRevision))
writeTool("update_blog", "Blog", "Update long-form blog frontmatter, Markdown body, media metadata, sources, SEO, and channels. Resets approval; never publishes.", ["influence.content.write"], z.object({ postId: postIdSchema, blog: blogSchema.optional(), channels: z.object({ social: z.boolean().optional(), blog: z.boolean().optional() }).optional(), expectedRevision: expectedRevisionSchema }), async (args, _ctx, rt) => rt.app.updateBlog(args.postId, args.blog, args.channels, args.expectedRevision))
writeTool("save_content_json", "Content", "Save a validated complete content package JSON directly, preserving scalar root fields and nested arrays/blog metadata. Status, QA and publication approval flags cannot be bypassed this way.", ["influence.content.write"], z.object({ postId: postIdSchema, document: contentPackageSchema, expectedRevision: expectedRevisionSchema }), async (args, _ctx, rt) => rt.app.saveContentJson(args.postId, args.document, args.expectedRevision))
readTool("export_post", "Content", "Export one reviewed post package and return a download reference.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.exportPost(args.postId))
writeTool("transition_post_status", "Content", "Move a post through allowed editorial workflow states (in Arbeit, zur Prüfung, verworfen); approval states require approval tools.", ["influence.content.write"], z.object({ postId: postIdSchema, status: z.enum(["in Arbeit", "zur Prüfung", "verworfen"]), reason: z.string().optional() }), async (args, _ctx, rt) => rt.app.transitionPostStatus(args.postId, args.status, args.reason))

// ---------------------------------------------------------------------------
// Specialized generators
// ---------------------------------------------------------------------------

writeTool("generate_prayer", "Specialized sources", "Generate a morning or evening prayer from the universal prayer scaffold and add it to the calendar. Does not publish.", ["influence.content.write"], z.object({ kind: z.enum(["morning", "evening"]), date: dateSchema.optional(), dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), language: z.string().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_prayer", args.async, () => rt.app.generatePrayer(args)), { openWorldHint: true })
writeTool("schedule_tageslosungen", "Specialized sources", "Create, approve, render and schedule all upcoming daily Losungen for a year. This is a bulk consequential operation.", ["influence.content.write", "influence.approve", "influence.publish"], z.object({ year: z.number().int().min(1900).max(2200), force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "schedule_tageslosungen", args.async, (progress) => rt.app.scheduleTageslosungen({ year: args.year, force: args.force, progress: (message) => { void progress({ message }) } })), { destructiveHint: true, openWorldHint: true })
writeTool("schedule_kirchenjahr", "Specialized sources", "Create, approve, render and schedule all upcoming Kirchenjahr posts for a year.", ["influence.content.write", "influence.approve", "influence.publish"], z.object({ year: z.number().int().min(1900).max(2200), force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "schedule_kirchenjahr", args.async, (progress) => rt.app.scheduleKirchenjahr({ year: args.year, force: args.force, progress: (message) => { void progress({ message }) } })), { destructiveHint: true, openWorldHint: true })
writeTool("schedule_grundrechte", "Specialized sources", "Create, approve, render and schedule upcoming Grundrechte posts starting from a date.", ["influence.content.write", "influence.approve", "influence.publish"], z.object({ year: z.number().int().min(1900).max(2200), startDate: dateSchema, force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "schedule_grundrechte", args.async, (progress) => rt.app.scheduleGrundrechte({ year: args.year, startDate: args.startDate, force: args.force, progress: (message) => { void progress({ message }) } })), { destructiveHint: true, openWorldHint: true })

// ---------------------------------------------------------------------------
// Chat and revisions
// ---------------------------------------------------------------------------

writeTool("start_chat_session", "Chat and revisions", "Start a persistent discussion session for a post, week, or plan.", ["influence.content.write"], z.object({ contextType: z.enum(["post", "week", "plan"]), postId: z.string().optional(), weekDate: dateSchema.optional(), planPath: z.string().optional(), prompt: z.string().optional(), model: z.string().optional() }), async (args, _ctx, rt) => rt.app.startChat(args))
readTool("list_chat_sessions", "Chat and revisions", "List persistent content chat/revision sessions.", z.object(paginationShape), async (args, _ctx, rt) => rt.app.listChatSessions(args))
readTool("get_chat_session", "Chat and revisions", "Get one persistent chat session with messages and revision status.", z.object({ sessionId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.getChat(args.sessionId))
writeTool("send_chat_message", "Chat and revisions", "Send a discussion message to an existing chat session.", ["influence.content.write"], z.object({ sessionId: z.string().min(1), text: z.string().min(1), model: z.string().optional() }), async (args, _ctx, rt) => rt.app.sendChatMessage(args.sessionId, args.text, args.model), { openWorldHint: true })
writeTool("request_chat_revision", "Chat and revisions", "Request a schema-validated JSON patch revision for a chat session.", ["influence.content.write"], z.object({ sessionId: z.string().min(1), instruction: z.string().optional(), model: z.string().optional() }), async (args, _ctx, rt) => rt.app.requestChatRevision(args.sessionId, args.instruction, args.model), { openWorldHint: true })
writeTool("apply_chat_revision", "Chat and revisions", "Apply the latest valid chat revision to its source document; invalidates approval.", ["influence.content.write"], z.object({ sessionId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.applyChatRevision(args.sessionId), { destructiveHint: true })

// ---------------------------------------------------------------------------
// QA and approval
// ---------------------------------------------------------------------------

writeTool("run_qa_post", "QA and approval", "Run rule-based QA for one post, including blog frontmatter/media/link/accessibility checks.", ["influence.content.write"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.runQaPost(args.postId))
writeTool("run_qa_week", "QA and approval", "Run rule-based QA for every post in a week.", ["influence.content.write"], z.object({ date: dateSchema }), async (args, _ctx, rt) => rt.app.runQaWeek(args.date))
readTool("get_qa", "QA and approval", "Read the persisted QA report for a post.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.getQa(args.postId))
writeTool("approve_post", "QA and approval", "Approve a post for editorial release only when current QA is ready and bound to the same content/assets.", ["influence.approve"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.approvePost(args.postId))
writeTool("override_approve_post", "QA and approval", "Explicit, audited QA override approval with mandatory reason. Requires approval and destructive scopes.", ["influence.approve", "influence.destructive"], z.object({ postId: postIdSchema, reason: z.string().min(3) }), async (args, _ctx, rt) => rt.app.overrideApprovePost(args.postId, args.reason), { destructiveHint: true })
writeTool("revoke_qa_approval", "QA and approval", "Revoke editorial QA approval and return the post to work in progress. Requires reason.", ["influence.approve"], z.object({ postId: postIdSchema, reason: z.string().min(3) }), async (args, _ctx, rt) => rt.app.revokeQaApproval(args.postId, args.reason), { destructiveHint: true })
writeTool("approve_publication", "QA and approval", "Grant explicit permission to publish the current approved revision and schedule configured channels.", ["influence.approve", "influence.publish"], z.object({ postId: postIdSchema, platforms: z.array(platformSchema).optional(), force: z.boolean().optional(), allowUpdate: z.boolean().optional() }), async (args, _ctx, rt) => rt.app.approvePublication(args.postId, { platforms: args.platforms, force: args.force, allowUpdate: args.allowUpdate }), { destructiveHint: true })
writeTool("revoke_publication", "QA and approval", "Revoke publication permission and remove queued non-published jobs for the post. Requires reason.", ["influence.approve"], z.object({ postId: postIdSchema, reason: z.string().min(3) }), async (args, _ctx, rt) => rt.app.revokePublication(args.postId, args.reason), { destructiveHint: true })

// ---------------------------------------------------------------------------
// Assets and media
// ---------------------------------------------------------------------------

readTool("list_assets", "Assets and media", "List uploaded/generated assets with preview references for a post.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => {
  const post = await rt.app.getPost(args.postId)
  return { postId: args.postId, contentExists: post.contentExists, assets: post.assets, contentRevision: post.contentRevision, filesDigest: post.filesDigest }
})
writeTool("upload_asset", "Assets and media", "Upload or replace a background, reel shot, or voiceover audio asset (base64, bounded size, validated media type). ChatGPT can attach a file; it does not access a microphone.", ["influence.media.write"], z.object({ postId: postIdSchema, assetKind: z.enum(["background-1.91x1", "background-4x5", "background-9x16", "reel-audio", "reel-shot"]), fileName: z.string().min(1), mimeType: z.string().min(1), base64: z.string().min(1), imageCredits: z.string().optional(), isAi: z.boolean().optional(), reelShotIndex: z.number().int().min(1).optional(), expectedRevision: expectedRevisionSchema }), async (args, _ctx, rt) => rt.app.uploadAsset(args.postId, args, args.expectedRevision))
writeTool("delete_asset", "Assets and media", "Delete one asset from a post; invalidates approval and queued jobs. Requires confirmation and destructive scope.", ["influence.media.write", "influence.destructive"], z.object({ postId: postIdSchema, assetPath: z.string().min(1), expectedRevision: expectedRevisionSchema, confirm: z.boolean().optional() }), async (args, _ctx, rt) => { if (!args.confirm) throw invalidInput("Asset deletion requires confirm=true."); return rt.app.deleteAsset(args.postId, args.assetPath, args.expectedRevision) }, { destructiveHint: true })
writeTool("generate_images", "Assets and media", "Generate text-free image assets for one approved post through configured Flux/BFL (optional paid provider).", ["influence.media.write"], z.object({ postId: postIdSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), seed: z.number().int().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_images", args.async, () => rt.app.generateImagesPost(args.postId, args)), { openWorldHint: true })
writeTool("generate_images_week", "Assets and media", "Generate image assets for every post in a week.", ["influence.media.write"], z.object({ date: dateSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), seed: z.number().int().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_images_week", args.async, () => rt.app.generateImagesWeek(args.date, args)), { openWorldHint: true })
writeTool("generate_reel_images", "Assets and media", "Generate 9:16 stills for reel shots of one approved post.", ["influence.media.write"], z.object({ postId: postIdSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), seed: z.number().int().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_reel_images", args.async, () => rt.app.generateReelImagesPost(args.postId, args)), { openWorldHint: true })
writeTool("generate_reel_images_week", "Assets and media", "Generate reel shot stills for every post in a week.", ["influence.media.write"], z.object({ date: dateSchema, dryRun: z.boolean().optional(), force: z.boolean().optional(), model: z.string().optional(), seed: z.number().int().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "generate_reel_images_week", args.async, () => rt.app.generateReelImagesWeek(args.date, args)), { openWorldHint: true })
writeTool("render_post", "Assets and media", "Render HTML/CSS social graphics and previews for one post.", ["influence.media.write"], z.object({ postId: postIdSchema, force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "render_post", args.async, () => rt.app.renderPost(args.postId, args)), { openWorldHint: true })
writeTool("render_week", "Assets and media", "Render social graphics and previews for every post in a week.", ["influence.media.write"], z.object({ date: dateSchema, force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "render_week", args.async, () => rt.app.renderWeek(args.date, args)), { openWorldHint: true })
writeTool("render_reel", "Assets and media", "Render the 1080x1920 reel video for one post using existing reel shots and uploaded audio.", ["influence.media.write"], z.object({ postId: postIdSchema, force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "render_reel", args.async, () => rt.app.renderReel(args.postId, args)), { openWorldHint: true })
writeTool("render_reel_week", "Assets and media", "Render reels for every post in a week.", ["influence.media.write"], z.object({ date: dateSchema, force: z.boolean().optional(), async: asyncOption }), async (args, ctx, rt) => runSlow(ctx, rt, "render_reel_week", args.async, () => rt.app.renderReelWeek(args.date, args)), { openWorldHint: true })

// ---------------------------------------------------------------------------
// Publishing and deployment
// ---------------------------------------------------------------------------

readTool("list_publication_channels", "Publishing", "List enabled publication channels, formats, restrictions, default times, and blog configuration summary.", emptyInput, async (_args, _ctx, rt) => ({ channels: await rt.app.listChannels() }))
readTool("list_publication_jobs", "Publishing", "List publication jobs and optional archived history with deployment states.", z.object({ status: z.string().optional(), postId: z.string().optional(), includeArchived: z.boolean().optional(), ...paginationShape }), async (args, _ctx, rt) => rt.app.listJobs(args))
readTool("get_publication_job", "Publishing", "Get one publication job with attempts, revision binding, and deployment details.", z.object({ jobId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.getJob(args.jobId))
readTool("preview_publication", "Publishing", "Dry-run preview of the text, assets, restrictions, and blog target mapping without API calls, commits, or side effects.", z.object({ postId: postIdSchema, platform: platformSchema, format: z.string().optional() }), async (args, _ctx, rt) => rt.app.previewPublication(args.postId, args.platform, args.format))
writeTool("schedule_publication", "Publishing", "Schedule an approved and publication-approved post for one channel at a specific date/time; blog updates require allowUpdate=true. Optional dependsOnBlogDeployment waits for a deployed blog article and substitutes {{article_url}}.", ["influence.publish"], z.object({ postId: postIdSchema, platform: platformSchema, at: isoDateTimeSchema, format: z.string().optional(), timezone: z.string().optional(), allowUpdate: z.boolean().optional(), dependsOnBlogDeployment: z.boolean().optional() }), async (args, _ctx, rt) => rt.app.schedulePublication({ postId: args.postId, platform: args.platform, at: args.at, format: args.format, timezone: args.timezone, allowUpdate: args.allowUpdate, dependsOnBlogDeployment: args.dependsOnBlogDeployment }), { idempotentHint: true })
writeTool("reschedule_publication_job", "Publishing", "Reschedule a pending publication job to a new ISO timestamp.", ["influence.publish"], z.object({ jobId: z.string().min(1), scheduledAt: isoDateTimeSchema }), async (args, _ctx, rt) => rt.app.rescheduleJob(args.jobId, args.scheduledAt))
writeTool("cancel_publication_job", "Publishing", "Cancel/remove a queued publication job before execution. Requires confirm=true.", ["influence.publish"], z.object({ jobId: z.string().min(1), confirm: z.boolean() }), async (args, _ctx, rt) => rt.app.cancelJob(args.jobId, args.confirm), { destructiveHint: true })
writeTool("duplicate_publication_job", "Publishing", "Duplicate an eligible queued publication job.", ["influence.publish"], z.object({ jobId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.duplicateJob(args.jobId))
writeTool("retry_publication_job", "Publishing", "Retry a failed social publication or reconcile/retry a failed deployment stage without rewriting source.", ["influence.publish"], z.object({ jobId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.retryJob(args.jobId), { openWorldHint: true })
writeTool("publish_now", "Publishing", "Immediately execute an already approved and scheduled publication job. Requires confirm=true and publish scope.", ["influence.publish"], z.object({ postId: postIdSchema, platform: platformSchema, confirm: z.boolean() }), async (args, _ctx, rt) => rt.app.publishNow(args.postId, args.platform, args.confirm), { destructiveHint: true, openWorldHint: true })
writeTool("publish_run_due", "Publishing", "Run all due publication jobs and pending blog deployment reconciliations, including configured post-publication webhook.", ["influence.publish"], z.object({ now: isoDateTimeSchema.optional(), notifyWebhook: z.boolean().optional() }), async (args, _ctx, rt) => ({ jobs: await rt.app.runDueJobs({ now: args.now, notifyWebhook: args.notifyWebhook }) }), { destructiveHint: true, openWorldHint: true })
writeTool("reconcile_deployments", "Publishing", "Poll deployment status for pushed blog jobs without creating commits or rewriting source.", ["influence.publish"], z.object({}), async (_args, _ctx, rt) => ({ jobs: await rt.app.reconcileDeployments() }), { openWorldHint: true })
writeTool("retry_deployment", "Publishing", "Retry a failed deployment stage (build-only; never creates a duplicate Git commit).", ["influence.publish"], z.object({ jobId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.retryDeployment(args.jobId), { openWorldHint: true })
readTool("get_deployment_status", "Publishing", "Inspect detailed publication/deployment phase, commit SHA, permalink, build status and sanitized errors for a job.", z.object({ jobId: z.string().min(1) }), async (args, _ctx, rt) => rt.app.getDeploymentStatus(args.jobId))
writeTool("mark_deployed_manual", "Publishing", "Manually confirm publication after verifying the live target; requires a recorded reason.", ["influence.publish"], z.object({ jobId: z.string().min(1), reason: z.string().min(3) }), async (args, _ctx, rt) => rt.app.markPublishedManual(args.jobId, args.reason), { destructiveHint: true })
writeTool("shorten_social_text", "Publishing", "Shorten scheduled Threads/Bluesky queue job texts to 300 graphemes.", ["influence.publish"], z.object({}), async (_args, _ctx, rt) => rt.app.shortenSocialText())
readTool("get_published_feed", "Publishing", "Read the aggregated published-content feed (without duplicate blog entries or secrets).", emptyInput, async (_args, _ctx, rt) => rt.app.getPublishedFeed())

// ---------------------------------------------------------------------------
// Blog-specific convenience tools
// ---------------------------------------------------------------------------

readTool("get_blog_article", "Blog", "Read long-form blog fields, media, channels, QA and approval state for a post.", z.object({ postId: postIdSchema }), async (args, _ctx, rt) => {
  const post = await rt.app.getPost(args.postId)
  if (!post.content) {
    return {
      postId: args.postId,
      contentExists: false,
      contentRevision: null,
      filesDigest: null,
      blog: post.post.blog ?? null,
      channels: post.post.channels ?? null,
      assets: [],
      qaSummary: null,
      publicationApproved: post.publicationApproved,
      publicationJobs: post.publicationJobs
    }
  }
  return {
    postId: args.postId,
    contentExists: true,
    status: post.content.status,
    contentRevision: post.contentRevision,
    filesDigest: post.filesDigest,
    blog: post.content.blog ?? null,
    channels: post.content.channels ?? null,
    assets: post.assets.filter((asset) => post.content.blog?.media.some((media) => media.path === asset.path)),
    qaSummary: post.qaSummary ?? null,
    publicationApproved: post.publicationApproved,
    publicationJobs: post.publicationJobs
  }
})
writeTool("run_blog_qa", "Blog", "Run QA including blog-specific frontmatter, media accessibility, links/sources, and privacy/rights checks.", ["influence.content.write"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.runQaPost(args.postId))
writeTool("preview_blog_article", "Blog", "Preview target mapping, frontmatter, deterministically mapped files, and Markdown without writing Git or publishing.", ["influence.read"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.previewPublication(args.postId, "blog"))
readTool("get_blog_deployment_status", "Blog", "Get blog jobs and deployment status for a post or job.", z.object({ postId: z.string().optional(), jobId: z.string().optional() }), async (args, _ctx, rt) => {
  if (args.jobId) return rt.app.getDeploymentStatus(args.jobId)
  if (args.postId) {
    const jobs = await rt.app.listJobs({ postId: args.postId, includeArchived: true, limit: 100 })
    return { postId: args.postId, blogJobs: jobs.items.filter((job) => job.platform === "blog") }
  }
  throw invalidInput("Provide either jobId or postId.")
})
writeTool("schedule_blog_publication", "Blog", "Schedule an approved blog article at a specific date/time. Edits to published articles require allowUpdate=true.", ["influence.publish"], z.object({ postId: postIdSchema, at: isoDateTimeSchema, allowUpdate: z.boolean().optional() }), async (args, _ctx, rt) => rt.app.schedulePublication({ postId: args.postId, platform: "blog", at: args.at, allowUpdate: args.allowUpdate }), { idempotentHint: true })
writeTool("approve_blog_publication", "Blog", "Approve publication for the current blog revision and schedule the blog channel only.", ["influence.approve", "influence.publish"], z.object({ postId: postIdSchema }), async (args, _ctx, rt) => rt.app.approvePublication(args.postId, { platforms: ["blog"], allowUpdate: true }), { destructiveHint: true })
writeTool("update_blog_article", "Blog", "Update long-form blog fields and frontmatter for a post. Aliases update_blog for clarity.", ["influence.content.write"], z.object({ postId: postIdSchema, blog: blogSchema, channels: z.object({ social: z.boolean().optional(), blog: z.boolean().optional() }).optional(), expectedRevision: expectedRevisionSchema }), async (args, _ctx, rt) => rt.app.updateBlog(args.postId, args.blog, args.channels, args.expectedRevision))

// ---------------------------------------------------------------------------
// Operations and audit
// ---------------------------------------------------------------------------

readTool("list_operations", "Operations", "List recent background operations with status and progress.", z.object({ status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() }), async (args, _ctx, rt) => ({ operations: await rt.operations.list(args) }))
writeTool("cancel_operation", "Operations", "Request cancellation of a running background operation.", ["influence.content.write"], z.object({ operationId: z.string().min(1) }), async (args, _ctx, rt) => rt.operations.cancel(args.operationId))
writeTool("retry_operation", "Operations", "Start a retry of a failed or cancelled in-process operation.", ["influence.content.write"], z.object({ operationId: z.string().min(1) }), async (args, _ctx, rt) => rt.operations.retry(args.operationId))
readTool("list_audit_events", "Operations", "Read recent redacted audit events for OAuth-authenticated MCP operations.", z.object({ limit: z.number().int().min(1).max(200).optional() }), async (args, _ctx, rt) => ({ events: await rt.audit.tail(args.limit ?? 50) }))

// ---------------------------------------------------------------------------
// Exports and execution helpers
// ---------------------------------------------------------------------------

export const mcpToolByName = new Map(mcpTools.map((tool) => [tool.name, tool]))

export function describeMcpTools(oauth: OAuthService) {
  return mcpTools.map((tool) => {
    const jsonSchema = toJsonSchema(tool.inputSchema)
    const standardSecurityScheme = {
      type: "oauth2",
      scopes: [...tool.scopes]
    }
    const securityDescriptor = {
      type: "oauth2",
      name: "InfluenceOAuth",
      resource: oauth.resourceUrl,
      authorizationServer: oauth.issuer,
      scopes: Object.fromEntries(tool.scopes.map((scope) => [scope, scopeDescriptions[scope]]))
    }
    return {
      name: tool.name,
      title: tool.title,
      description: `[${tool.family}] ${tool.description} OAuth required; scopes: ${tool.scopes.join(", ")}.`,
      inputSchema: jsonSchema,
      outputSchema: { type: "object", additionalProperties: true },
      annotations: {
        title: tool.title,
        readOnlyHint: tool.annotations.readOnlyHint,
        destructiveHint: tool.annotations.destructiveHint,
        idempotentHint: tool.annotations.idempotentHint,
        openWorldHint: tool.annotations.openWorldHint
      },
      securitySchemes: [standardSecurityScheme],
      _meta: {
        "influence/family": tool.family,
        "influence/requiredScopes": tool.scopes,
        "influence/securityDescriptor": securityDescriptor,
        securitySchemes: [standardSecurityScheme]
      }
    }
  })
}

export function assertToolScopes(tool: McpToolDefinition, context: McpToolContext): void {
  const missing = tool.scopes.filter((scope) => !context.scopes.includes(scope))
  if (missing.length > 0) {
    throw new InsufficientScopeError(missing, tool.name)
  }
}

export class InsufficientScopeError extends Error {
  constructor(public readonly requiredScopes: InfluenceScope[], public readonly toolName: string) {
    super(`Insufficient scope for ${toolName}; required: ${requiredScopes.join(", ")}`)
    this.name = "InsufficientScopeError"
  }
}

export async function executeMcpTool(
  name: string,
  rawArgs: unknown,
  context: McpToolContext,
  runtime: McpRuntime
): Promise<unknown> {
  const tool = mcpToolByName.get(name)
  if (!tool) throw new DomainError("not_found", `Unknown tool "${name}".`)
  const target = extractAuditTarget(rawArgs)
  try {
    assertToolScopes(tool, context)
    const parsed = tool.inputSchema.parse(rawArgs ?? {})
    const result = await tool.handler(parsed, context, runtime)
    await runtime.audit.append({
      principal: context.subject,
      clientId: context.clientId,
      scope: context.scopes.join(" "),
      operation: name,
      outcome: "success",
      target,
      details: { family: tool.family, requiredScopes: tool.scopes.join(" ") }
    })
    return result
  } catch (error) {
    const domain = error instanceof InsufficientScopeError
      ? new DomainError("permission_denied", error.message, { requiredScopes: error.requiredScopes, tool: error.toolName }, 403)
      : toDomainError(error)
    await runtime.audit.append({
      principal: context.subject,
      clientId: context.clientId,
      scope: context.scopes.join(" "),
      operation: name,
      outcome: domain.code === "permission_denied" ? "denied" : "failure",
      target,
      error: domain.message,
      details: { code: domain.code, requiredScopes: tool.scopes.join(" ") }
    }).catch(() => undefined)
    throw domain
  }
}

function extractAuditTarget(rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== "object") return undefined
  const args = rawArgs as Record<string, unknown>
  for (const key of ["postId", "jobId", "sessionId", "operationId", "date", "month", "platform"]) {
    if (typeof args[key] === "string") return `${key}:${args[key]}`
  }
  return undefined
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // MCP input schemas describe accepted inputs, so defaulted fields remain optional.
  const jsonSchema = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>
  delete jsonSchema.$schema
  return jsonSchema
}
