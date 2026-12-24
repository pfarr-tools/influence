import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { influenceScopes } from "../src/services/oauth/oauth-service.js"
import { mcpTools } from "../src/services/mcp/tool-registry.js"

describe("MCP tool capability coverage and descriptors", () => {
  const names = new Set(mcpTools.map((tool) => tool.name))

  it("covers every editorial, media, approval, publishing, blog, chat and operations family", () => {
    const required = [
      // Discovery and planning
      "list_weeks", "get_week", "list_month", "search_posts", "list_topics", "get_post", "get_post_status",
      "get_plan", "validate_plan", "save_plan", "update_week_plan", "create_post_idea", "move_post", "delete_post",
      // Content
      "scaffold_post", "scaffold_week", "generate_post", "generate_week", "generate_month",
      "mark_post_generated", "update_post", "update_blog", "save_content_json", "export_post", "get_content_json",
      // Specialized
      "generate_prayer", "schedule_tageslosungen", "schedule_kirchenjahr", "schedule_grundrechte",
      // Chat
      "start_chat_session", "list_chat_sessions", "get_chat_session", "send_chat_message",
      "request_chat_revision", "apply_chat_revision",
      // QA/approval
      "run_qa_post", "run_qa_week", "get_qa", "approve_post", "override_approve_post",
      "revoke_qa_approval", "approve_publication", "revoke_publication",
      // Assets/media
      "list_assets", "upload_asset", "delete_asset", "generate_images", "generate_images_week",
      "generate_reel_images", "generate_reel_images_week", "render_post", "render_week", "render_reel", "render_reel_week",
      // Publishing
      "list_publication_channels", "list_publication_jobs", "get_publication_job", "preview_publication",
      "schedule_publication", "reschedule_publication_job", "cancel_publication_job", "duplicate_publication_job",
      "retry_publication_job", "publish_now", "publish_run_due", "reconcile_deployments", "retry_deployment",
      "get_deployment_status", "mark_deployed_manual", "shorten_social_text", "get_published_feed",
      // Blog
      "get_blog_article", "run_blog_qa", "preview_blog_article", "get_blog_deployment_status",
      "schedule_blog_publication", "approve_blog_publication", "update_blog_article",
      // Operations
      "get_operation", "list_operations", "cancel_operation", "retry_operation", "list_audit_events"
    ]
    for (const name of required) expect(names.has(name), `missing tool ${name}`).toBe(true)
  })

  it("declares valid least-privilege scopes and accurate annotations for every tool", () => {
    for (const tool of mcpTools) {
      expect(tool.scopes.length).toBeGreaterThan(0)
      for (const scope of tool.scopes) expect(influenceScopes as readonly string[]).toContain(scope)
      if (tool.annotations.readOnlyHint) expect(tool.scopes).toEqual(["influence.read"])
      if (tool.scopes.includes("influence.destructive")) expect(tool.annotations.destructiveHint).toBe(true)
      if (["delete_post", "delete_asset", "publish_now", "publish_run_due", "override_approve_post", "revoke_qa_approval"].includes(tool.name)) {
        expect(tool.annotations.destructiveHint).toBe(true)
      }
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.description.toLowerCase()).not.toMatch(/shell command|git push --force|absolute path/)
    }
  })

  it("never exposes general shell, filesystem, git or raw HTTP tools", () => {
    for (const name of names) {
      expect(name).not.toMatch(/^(shell|exec|bash|filesystem|read_file|write_file|git|http)/)
    }
  })

  it("declares canonical, client-validatable schemas for plan and content JSON documents", () => {
    const toolByName = new Map(mcpTools.map((tool) => [tool.name, tool]))
    const jsonSchema = (name: string) => z.toJSONSchema(toolByName.get(name)!.inputSchema, { io: "input" }) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
    const fixture = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/content-plan.json"), "utf8"))

    const savePlanSchema = jsonSchema("save_plan")
    const planDocument = savePlanSchema.properties.document
    expect(planDocument.properties.quellen.type).toBe("array")
    expect(planDocument.properties.statuswerte.type).toBe("array")
    expect(planDocument.properties.wochen.type).toBe("array")
    expect(planDocument.properties.wochen.items.properties.beitraege.type).toBe("array")
    expect(planDocument.properties.wochen.items.properties.beitraege.items.properties.redaktionsfelder.properties.bluesky_text.type).toBe("string")
    expect(planDocument.properties.wochen.items.properties.beitraege.items.properties.blog.properties.seo.properties.no_index.type).toBe("boolean")
    expect(toolByName.get("save_plan")!.inputSchema.safeParse({ document: fixture }).success).toBe(true)
    const malformed = structuredClone(fixture)
    malformed.quellen = {}
    expect(toolByName.get("save_plan")!.inputSchema.safeParse({ document: malformed }).success).toBe(false)

    const validatePlanDocument = jsonSchema("validate_plan").properties.document
    expect(validatePlanDocument.type).toBe("object")
    expect(validatePlanDocument.additionalProperties).toEqual({})
    expect(toolByName.get("validate_plan")!.inputSchema.safeParse({ document: malformed }).success).toBe(true)

    const saveContentDocument = jsonSchema("save_content_json").properties.document
    expect(saveContentDocument.properties.id.type).toBe("string")
    expect(saveContentDocument.properties.needs_input.type).toBe("boolean")
    expect(saveContentDocument.properties.editorial_core.properties.tone.type).toBe("array")
    expect(saveContentDocument.properties.platforms.properties.instagram.properties.carousel.type).toBe("array")
    expect(saveContentDocument.properties.blog.properties.media.items.type).toBe("object")
    expect(saveContentDocument.properties.blog.properties.sources.items.type).toBe("object")
    expect(saveContentDocument.properties.blog.properties.tags.type).toBe("array")
    expect(saveContentDocument.properties.channels.properties.social.type).toBe("boolean")

    const updateWeek = toolByName.get("update_week_plan")!
    expect(updateWeek.scopes).toEqual(["influence.content.write"])
    expect(updateWeek.annotations.readOnlyHint).toBe(false)
    expect(jsonSchema("update_week_plan").required).toEqual(expect.arrayContaining(["date", "expectedRevision"]))
  })
})
