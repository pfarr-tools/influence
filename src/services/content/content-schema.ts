import { z } from "zod"

const nonEmptyStringSchema = z.string().min(1)
const statusSchema = z.enum([
  "Idee",
  "in Arbeit",
  "zur Prüfung",
  "freigegeben",
  "terminiert",
  "veröffentlicht",
  "verworfen"
])

const storySlideSchema = z.object({
  text: z.string()
})

const carouselCardSchema = z.object({
  type: z.string(),
  text: z.string()
})

/** One local media attachment with accessibility metadata for a blog article. */
export const blogMediaSchema = z.object({
  path: nonEmptyStringSchema,
  alt_text: z.string(),
  credit: z.string().optional(),
  caption: z.string().optional(),
  role: z.enum(["lead", "inline", "gallery"]).optional()
})

/** Source reference attached to a blog article. */
export const blogSourceSchema = z.object({
  title: z.string(),
  url: z.url(),
  note: z.string().optional()
})

/** Target-aware SEO metadata for a blog article. */
export const blogSeoSchema = z.object({
  meta_title: z.string().optional(),
  meta_description: z.string().optional(),
  canonical_url: z.url().optional(),
  no_index: z.boolean().optional(),
  og_image: z.string().optional()
})

/** Target-defined scalar frontmatter metadata; values are safely serialized by the adapter. */
export const blogSiteMetadataSchema = z.record(
  z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])
)

/** Backward-compatible long-form blog payload attached to a content package. */
export const blogContentSchema = z.object({
  title: z.string(),
  slug: z.string(),
  excerpt: z.string().default(""),
  body: z.string(),
  author: z.string().default(""),
  publication_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  last_modified_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  categories: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  language: z.string().optional(),
  media: z.array(blogMediaSchema).default([]),
  sources: z.array(blogSourceSchema).default([]),
  seo: blogSeoSchema.optional(),
  site_metadata: blogSiteMetadataSchema.optional()
})

/** Enabled channels for an editorial item. Omitted flags default to enabled when present. */
export const contentChannelsSchema = z.object({
  social: z.boolean().optional(),
  blog: z.boolean().optional()
})

/** Zod schema for a locally scaffolded content package. */
export const contentPackageSchema = z.object({
  id: nonEmptyStringSchema,
  status: statusSchema,
  needs_input: z.boolean(),
  source: z.object({
    calendar_post_id: nonEmptyStringSchema,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    rubric: nonEmptyStringSchema,
    liturgical_source: z.string()
  }),
  editorial_core: z.object({
    title: z.string(),
    main_message: z.string(),
    audience: z.string(),
    tone: z.array(nonEmptyStringSchema).min(1),
    source_notes: z.array(z.string())
  }),
  platforms: z.object({
    facebook: z.object({
      text: z.string(),
      headline: z.string()
    }),
    instagram: z.object({
      caption: z.string(),
      carousel: z.array(carouselCardSchema)
    }),
    mastodon: z.object({
      text: z.string()
    }),
    bluesky: z.object({
      text: z.string()
    }).default({ text: "" }),
    story: z.object({
      slides: z.array(storySlideSchema)
    }),
    reel: z.object({
      hook: z.string(),
      script: z.string(),
      shots: z.array(z.string()),
      duration_seconds: z.number().int().min(0)
    })
  }),
  visual: z.object({
    concept: z.string(),
    flux_prompt: z.string(),
    negative_prompt: nonEmptyStringSchema,
    formats: z.array(nonEmptyStringSchema).min(1),
    alt_text: z.string()
  }),
  qa: z.object({
    warnings: z.array(z.string()),
    approved: z.boolean()
  }),
  metadata: z.object({
    model: z.string(),
    generated_at: z.string(),
    prompt_version: nonEmptyStringSchema,
    assets: z.array(z.string())
  }),
  /** Optional long-form article; absent for social-only legacy packages. */
  blog: blogContentSchema.optional(),
  /** Optional enabled channel flags; omitted means legacy social-only behavior. */
  channels: contentChannelsSchema.optional()
})
