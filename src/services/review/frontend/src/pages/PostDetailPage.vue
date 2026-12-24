<template>
  <section v-if="post">
    <div
      class="d-flex justify-content-between align-items-start flex-wrap gap-3 mb-4"
    >
      <div>
        <RouterLink class="small text-decoration-none" :to="post.viewBackHref"
          >Zur Wochenübersicht</RouterLink
        >
        <h2 class="h3 mt-2 mb-1">{{ post.content.title }}</h2>
        <div class="text-secondary">
          {{ formatGermanLongDate(post.post.date) }} · {{ post.post.rubric }}
        </div>
      </div>
      <div class="d-flex align-items-center gap-2">
        <a
          :class="[
            'btn btn-sm btn-outline-secondary',
            { disabled: !post.previousPostHref }
          ]"
          :href="post.previousPostHref ?? undefined"
          aria-label="Vorheriger Beitrag"
          >← Vorheriger</a
        >
        <a
          :class="[
            'btn btn-sm btn-outline-secondary',
            { disabled: !post.nextPostHref }
          ]"
          :href="post.nextPostHref ?? undefined"
          aria-label="Nächster Beitrag"
          >Nächster →</a
        >
        <button
          class="btn btn-sm btn-outline-danger"
          type="button"
          @click="deleteCurrentPost"
        >
          Löschen
        </button>
        <button
          class="btn btn-sm btn-outline-secondary"
          type="button"
          @click="jsonEditorOpen = true"
        >
          JSON bearbeiten
        </button>
        <span
          :class="[
            'badge fs-6',
            post.publicationApproved ? 'text-bg-success' : 'text-bg-light'
          ]"
        >
          {{ post.post.status }}
        </span>
      </div>
    </div>

    <div v-if="reviewStore.error" class="alert alert-danger">
      {{ reviewStore.error }}
    </div>
    <div
      v-for="notice in post.notices"
      :key="notice.text"
      :class="
        notice.kind === 'error' ? 'alert alert-danger' : 'alert alert-success'
      "
    >
      {{ notice.text }}
    </div>

    <div class="row g-4">
      <div class="col-xl-7">
        <PostActionsCard
          :actions="post.workflowActions"
          :busy="reviewStore.loading"
          :busy-action="reviewStore.activeAction"
          :download-href="post.exportDownloadHref"
          :workflow="post.workflow"
          @trigger="handleAction"
        />

        <section v-if="post.publicationApproved" class="card shadow-sm mt-4">
          <div class="card-body">
            <h2 class="h5">Veröffentlichung</h2>
            <p class="small text-secondary mb-3">
              Veröffentlichungen erfolgen erst nach Freigabe. Facebook-Profile
              werden weiterhin bewusst manuell geteilt; Facebook-Seiten können
              automatisch veröffentlicht werden.
            </p>
            <div v-if="post.publicationChannels.length > 0" class="row g-2">
              <div
                v-for="channel in post.publicationChannels"
                :key="`${channel.platform}-${channel.format}`"
                class="col-sm-6"
              >
                <div
                  class="border rounded p-2 d-flex justify-content-between align-items-center"
                >
                  <div>
                    <div>
                      {{ publicationLabel(channel.platform, channel.format) }}
                    </div>
                    <small class="text-secondary">{{
                      publicationDate(channel.scheduledAt, channel.timezone)
                    }}</small>
                    <div v-if="channel.deployment?.detail || channel.lastError" class="small text-danger">
                      {{ channel.deployment?.detail || channel.lastError }}
                    </div>
                    <a v-if="channel.permalink" class="small" :href="channel.permalink" target="_blank" rel="noreferrer">{{ channel.permalink }}</a>
                  </div>
                  <div class="d-flex align-items-center gap-2">
                    <span class="badge text-bg-light">{{
                      publicationStatusLabel(channel.status)
                    }}</span>
                    <button
                      class="btn btn-sm btn-outline-secondary"
                      type="button"
                      :aria-label="`Jetzt auf ${publicationLabel(channel.platform, channel.format)} veröffentlichen`"
                      :title="`Jetzt auf ${publicationLabel(channel.platform, channel.format)} veröffentlichen`"
                      :disabled="
                        reviewStore.loading || channel.status === 'published'
                      "
                      @click="publishChannel(channel.platform)"
                    >
                      ↗
                    </button>
                    <button
                      v-if="channel.status === 'scheduled'"
                      class="btn btn-sm btn-outline-danger"
                      type="button"
                      :aria-label="`${publicationLabel(channel.platform, channel.format)}-Planung aufheben`"
                      :title="`${publicationLabel(channel.platform, channel.format)}-Planung aufheben`"
                      :disabled="reviewStore.loading"
                      @click="cancelChannel(channel.platform, channel.format)"
                    >
                      ×
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <p v-else class="small text-secondary">
              Noch keine Kanäle geplant.
            </p>
            <div class="d-flex flex-wrap align-items-center gap-2 mt-3">
              <button
                class="btn btn-primary btn-sm"
                type="button"
                :disabled="!post.workflow.qaReadyForApproval"
                @click="shareFacebook"
              >
                Auf Facebook teilen
              </button>
              <span
                v-if="facebookNotice"
                class="small text-secondary"
                role="status"
                >{{ facebookNotice }}</span
              >
            </div>
          </div>
        </section>

        <BaseModal
          :open="facebookShareModalOpen"
          title="Auf Facebook teilen"
          @close="facebookShareModalOpen = false"
        >
          <p class="mb-3">
            Der Facebook-Share-Dialog ist geöffnet. Kopiere dort den
            vorbereiteten Beitragstext und füge optional das Bild hinzu.
          </p>
          <div class="d-flex flex-wrap gap-2">
            <button
              class="btn btn-outline-primary"
              type="button"
              :disabled="facebookCopyBusy"
              @click="copyFacebookText"
            >
              Text kopieren
            </button>
            <button
              class="btn btn-outline-primary"
              type="button"
              :disabled="facebookCopyBusy || !post.facebookImageHref"
              @click="copyFacebookImage"
            >
              Bild kopieren
            </button>
          </div>
          <p
            v-if="facebookCopyNotice"
            class="small text-secondary mt-3 mb-0"
            role="status"
          >
            {{ facebookCopyNotice }}
          </p>
          <template #footer>
            <button
              class="btn btn-secondary"
              type="button"
              @click="facebookShareModalOpen = false"
            >
              Schließen
            </button>
          </template>
        </BaseModal>

        <section class="card shadow-sm mt-4">
          <div class="card-body">
            <h2 class="h5">{{ germanCopy.edit }}</h2>
            <form class="row g-3" @submit.prevent="savePost">
              <div class="col-12 form-section-heading">Allgemein</div>
              <div class="col-md-6">
                <label class="form-label">Titel</label>
                <input v-model="form.title" class="form-control" />
              </div>
              <div class="col-md-6">
                <label class="form-label">Zielgruppe</label>
                <input v-model="form.audience" class="form-control" />
              </div>
              <div class="col-md-6">
                <label class="form-label">Termin</label>
                <input
                  v-model="scheduledDate"
                  class="form-control"
                  lang="de-DE"
                  type="date"
                />
              </div>
              <div class="col-md-6 align-self-end">
                <button
                  class="btn btn-outline-secondary"
                  :disabled="
                    reviewStore.loading ||
                    scheduledDate.length === 0 ||
                    scheduledDate === post.post.date
                  "
                  type="button"
                  @click="updateSchedule"
                >
                  Termin ändern
                </button>
              </div>
              <div class="col-md-6">
                <label class="form-label">Veröffentlichungszeit</label>
                <input
                  v-model="form.publicationTime"
                  class="form-control"
                  type="time"
                />
                <div class="form-text">
                  Leer lassen, um die Standardzeit ({{
                    post.publicationDefaultTime
                  }}) zu verwenden.
                </div>
              </div>
              <div class="col-12">
                <label class="form-label">Kernbotschaft</label>
                <textarea
                  v-auto-resize
                  v-model="form.mainMessage"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">
                  {{ form.mainMessage.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Bild und Flux</div>
              <div class="col-12">
                <label class="form-label">Konzept</label>
                <textarea
                  v-auto-resize
                  v-model="form.concept"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">{{ form.concept.length }}</div>
              </div>
              <div class="col-12">
                <label class="form-label">Flux-Prompt</label>
                <textarea
                  v-auto-resize
                  v-model="form.fluxPrompt"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">
                  {{ form.fluxPrompt.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Facebook</div>
              <div class="col-md-6">
                <label class="form-label">Facebook-Headline</label>
                <input v-model="form.facebookHeadline" class="form-control" />
              </div>
              <div class="col-md-6">
                <label class="form-label">Alt-Text</label>
                <input v-model="form.altText" class="form-control" />
              </div>
              <div class="col-12">
                <label class="form-label">Facebook-Text</label>
                <textarea
                  v-auto-resize
                  v-model="form.facebookText"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">
                  {{ form.facebookText.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Instagram</div>
              <div class="col-12">
                <div
                  class="d-flex justify-content-between align-items-center mb-2"
                >
                  <label class="form-label mb-0">Instagram-Karussell</label>
                  <button
                    class="btn btn-sm btn-outline-primary"
                    type="button"
                    @click="addInstagramSlide"
                  >
                    Slide hinzufügen
                  </button>
                </div>
                <div class="d-grid gap-2">
                  <div
                    v-for="(slide, index) in instagramSlides"
                    :key="slide.id"
                    class="story-slide-row"
                    draggable="true"
                    @dragover.prevent
                    @drop="dropInstagramSlide(index)"
                    @dragstart="draggedInstagramSlideIndex = index"
                  >
                    <span
                      class="story-slide-handle"
                      title="Zum Sortieren ziehen"
                      >☷</span
                    >
                    <span class="small text-secondary">{{ index + 1 }}</span>
                    <div class="input-group flex-grow-1">
                      <textarea
                        v-auto-resize
                        v-model="slide.text"
                        class="form-control"
                        rows="2"
                        :aria-label="`Instagram-Slide ${index + 1}`"
                      />
                      <div class="input-group-text p-0">
                        <div
                          class="btn-group"
                          role="group"
                          :aria-label="`Instagram-Slide-Typ ${index + 1}`"
                        >
                          <input
                            :id="`instagram-slide-${slide.id}-title`"
                            v-model="slide.type"
                            class="btn-check"
                            type="radio"
                            value="title"
                          />
                          <label
                            class="btn btn-outline-secondary border-0 rounded-0"
                            :for="`instagram-slide-${slide.id}-title`"
                            title="Titel"
                            aria-label="Titel"
                            >T</label
                          >
                          <input
                            :id="`instagram-slide-${slide.id}-content`"
                            v-model="slide.type"
                            class="btn-check"
                            type="radio"
                            value="content"
                          />
                          <label
                            class="btn btn-outline-secondary border-0 rounded-0"
                            :for="`instagram-slide-${slide.id}-content`"
                            title="Inhalt"
                            aria-label="Inhalt"
                            >¶</label
                          >
                        </div>
                      </div>
                    </div>
                    <div class="form-text text-end">
                      {{ slide.text.length }}
                    </div>
                    <button
                      class="btn btn-sm btn-outline-danger"
                      type="button"
                      :disabled="instagramSlides.length <= 1"
                      @click="deleteInstagramSlide(index)"
                    >
                      Löschen
                    </button>
                  </div>
                </div>
              </div>
              <div class="col-12">
                <label class="form-label">Instagram-Caption</label>
                <textarea
                  v-auto-resize
                  v-model="form.instagramCaption"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">
                  {{ form.instagramCaption.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Mastodon</div>
              <div class="col-12">
                <label class="form-label">Mastodon-Text</label>
                <textarea
                  v-auto-resize
                  v-model="form.mastodonText"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">
                  {{ form.mastodonText.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Bluesky</div>
              <div class="col-12">
                <label class="form-label"
                  >Bluesky-Text
                  <span class="text-secondary">(max. 300 Zeichen)</span></label
                >
                <textarea
                  v-auto-resize
                  v-model="form.blueskyText"
                  class="form-control"
                  rows="3"
                  maxlength="300"
                />
                <div class="form-text text-end">
                  {{ form.blueskyText.length }}/300
                </div>
              </div>
              <div class="col-12 form-section-heading">Reel</div>
              <div class="col-12">
                <label class="form-label">Reel-Hook</label>
                <textarea
                  v-auto-resize
                  v-model="form.reelHook"
                  class="form-control"
                  rows="3"
                />
                <div class="form-text text-end">{{ form.reelHook.length }}</div>
              </div>
              <div class="col-12">
                <div
                  class="d-flex justify-content-between align-items-center mb-2"
                >
                  <label class="form-label mb-0">Story-Slides</label>
                  <button
                    class="btn btn-sm btn-outline-primary"
                    type="button"
                    @click="addStorySlide"
                  >
                    Slide hinzufügen
                  </button>
                </div>
                <div class="d-grid gap-2">
                  <div
                    v-for="(slide, index) in storySlides"
                    :key="slide.id"
                    class="story-slide-row"
                    draggable="true"
                    @dragover.prevent
                    @drop="dropStorySlide(index)"
                    @dragstart="draggedSlideIndex = index"
                  >
                    <span
                      class="story-slide-handle"
                      title="Zum Sortieren ziehen"
                      >☷</span
                    >
                    <span class="small text-secondary">{{ index + 1 }}</span>
                    <textarea
                      v-auto-resize
                      v-model="slide.text"
                      class="form-control"
                      rows="2"
                      :aria-label="`Story-Slide ${index + 1}`"
                    />
                    <div class="form-text text-end">
                      {{ slide.text.length }}
                    </div>
                    <button
                      class="btn btn-sm btn-outline-danger"
                      type="button"
                      :disabled="storySlides.length <= 1"
                      @click="deleteStorySlide(index)"
                    >
                      Löschen
                    </button>
                  </div>
                </div>
              </div>
              <div class="col-12">
                <label class="form-label">Reel-Skript</label>
                <textarea
                  v-auto-resize
                  v-model="form.reelScript"
                  class="form-control"
                  rows="4"
                />
                <div class="form-text text-end">
                  {{ form.reelScript.length }}
                </div>
              </div>
              <div class="col-12 form-section-heading">Blog (statische Website)</div>
              <div class="col-md-6 form-check">
                <input id="blog-channel-enabled" v-model="form.channelsBlog" class="form-check-input" type="checkbox" />
                <label class="form-check-label" for="blog-channel-enabled">Blog-Kanal aktivieren</label>
              </div>
              <div class="col-md-6 form-check">
                <input id="social-channel-enabled" v-model="form.channelsSocial" class="form-check-input" type="checkbox" />
                <label class="form-check-label" for="social-channel-enabled">Social-Kanäle aktivieren</label>
              </div>
              <template v-if="form.channelsBlog || post.content.blog">
                <div class="col-md-6">
                  <label class="form-label">Blog-Titel</label>
                  <input v-model="form.blogTitle" class="form-control" />
                </div>
                <div class="col-md-6">
                  <label class="form-label">Slug</label>
                  <input v-model="form.blogSlug" class="form-control" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" />
                </div>
                <div class="col-md-4">
                  <label class="form-label">Autor</label>
                  <input v-model="form.blogAuthor" class="form-control" />
                </div>
                <div class="col-md-4">
                  <label class="form-label">Sprache</label>
                  <input v-model="form.blogLanguage" class="form-control" />
                </div>
                <div class="col-md-4">
                  <label class="form-label">Veröffentlichungsdatum</label>
                  <input v-model="form.blogPublicationDate" class="form-control" type="date" />
                </div>
                <div class="col-md-6">
                  <label class="form-label">Kategorien (kommagetrennt)</label>
                  <input v-model="form.blogCategories" class="form-control" />
                </div>
                <div class="col-md-6">
                  <label class="form-label">Tags (kommagetrennt)</label>
                  <input v-model="form.blogTags" class="form-control" />
                </div>
                <div class="col-12">
                  <label class="form-label">Auszug / Excerpt</label>
                  <textarea v-auto-resize v-model="form.blogExcerpt" class="form-control" rows="2" />
                </div>
                <div class="col-12">
                  <label class="form-label">Markdown-Artikeltext</label>
                  <textarea v-model="form.blogBody" class="form-control font-monospace" rows="10" />
                  <div class="form-text text-end">{{ form.blogBody.length }} Zeichen</div>
                </div>
                <div class="col-md-6">
                  <label class="form-label">SEO-Titel</label>
                  <input v-model="form.blogSeoTitle" class="form-control" />
                </div>
                <div class="col-md-6">
                  <label class="form-label">SEO-Beschreibung</label>
                  <input v-model="form.blogSeoDescription" class="form-control" />
                </div>
                <div class="col-12">
                  <div class="d-flex justify-content-between align-items-center mb-2">
                    <label class="form-label mb-0">Blog-Medien</label>
                    <button class="btn btn-sm btn-outline-primary" type="button" @click="addBlogMedia">Medium hinzufügen</button>
                  </div>
                  <div v-for="(media, index) in blogMedia" :key="`${media.path}-${index}`" class="row g-2 mb-2 align-items-end">
                    <div class="col-md-4">
                      <label class="form-label small">Pfad (assets/…)</label>
                      <select v-model="media.path" class="form-select form-select-sm">
                        <option value="">Bitte wählen</option>
                        <option v-for="asset in post.assets" :key="asset.href" :value="mediaPathFromHref(asset.href)">{{ mediaPathFromHref(asset.href) }}</option>
                        <option v-if="media.path && !post.assets.some((asset) => mediaPathFromHref(asset.href) === media.path)" :value="media.path">{{ media.path }}</option>
                      </select>
                    </div>
                    <div class="col-md-3">
                      <label class="form-label small">Alt-Text</label>
                      <input v-model="media.alt_text" class="form-control form-control-sm" />
                    </div>
                    <div class="col-md-2">
                      <label class="form-label small">Credit</label>
                      <input v-model="media.credit" class="form-control form-control-sm" />
                    </div>
                    <div class="col-md-2">
                      <label class="form-label small">Rolle</label>
                      <select v-model="media.role" class="form-select form-select-sm">
                        <option value="lead">Lead</option>
                        <option value="inline">Inline</option>
                        <option value="gallery">Galerie</option>
                      </select>
                    </div>
                    <div class="col-md-1">
                      <button class="btn btn-sm btn-outline-danger" type="button" @click="blogMedia.splice(index, 1)">×</button>
                    </div>
                  </div>
                </div>
                <div class="col-12">
                  <div class="d-flex justify-content-between align-items-center mb-2">
                    <label class="form-label mb-0">Quellen</label>
                    <button class="btn btn-sm btn-outline-primary" type="button" @click="addBlogSource">Quelle hinzufügen</button>
                  </div>
                  <div v-for="(source, index) in blogSources" :key="index" class="row g-2 mb-2">
                    <div class="col-md-4"><input v-model="source.title" class="form-control form-control-sm" placeholder="Titel" aria-label="Quelltitel" /></div>
                    <div class="col-md-6"><input v-model="source.url" class="form-control form-control-sm" placeholder="https://…" aria-label="Quell-URL" /></div>
                    <div class="col-md-2"><button class="btn btn-sm btn-outline-danger" type="button" @click="blogSources.splice(index, 1)">Löschen</button></div>
                  </div>
                </div>
              </template>
              <div class="col-12">
                <button
                  class="btn btn-primary"
                  :disabled="reviewStore.loading"
                  type="submit"
                >
                  Speichern
                </button>
              </div>
            </form>
          </div>
        </section>
      </div>

      <div class="col-xl-5">
        <div class="card shadow-sm mb-4">
          <div class="card-body d-flex flex-wrap gap-2">
            <button
              class="btn btn-outline-secondary btn-sm"
              type="button"
              @click="chatOpen = true"
            >
              Mit ChatGPT besprechen
            </button>
          </div>
        </div>

        <section class="card shadow-sm mb-4">
          <div class="card-body">
            <h2 class="h5">{{ germanCopy.qa }}</h2>
            <div class="mb-2">
              <span
                :class="
                  post.qaSummary.readyForApproval
                    ? 'badge text-bg-success'
                    : 'badge text-bg-secondary'
                "
              >
                {{
                  post.qaSummary.readyForApproval
                    ? "freigabereif"
                    : "noch nicht freigabereif"
                }}
              </span>
            </div>
            <div v-if="post.qaSummary.warnings.length > 0">
              <div class="fw-semibold">Warnungen</div>
              <ul>
                <li v-for="warning in post.qaSummary.warnings" :key="warning">
                  {{ warning }}
                </li>
              </ul>
            </div>
            <div v-if="post.qaSummary.errors.length > 0">
              <div class="fw-semibold">Fehler</div>
              <ul>
                <li v-for="error in post.qaSummary.errors" :key="error">
                  {{ error }}
                </li>
              </ul>
              <button
                v-if="!post.qaSummary.readyForApproval"
                class="btn btn-outline-danger btn-sm"
                type="button"
                :disabled="reviewStore.loading"
                @click="forceApprove"
              >
                Trotz Fehlern freigeben (Force)
              </button>
              <button
                v-if="
                  !post.publicationApproved && post.workflow.contentGenerated
                "
                class="btn btn-outline-danger btn-sm ms-2"
                type="button"
                :disabled="reviewStore.loading"
                @click="forceApprovePublication"
              >
                Veröffentlichung trotz Fehlern freigeben (Force)
              </button>
            </div>
          </div>
        </section>

        <AssetPanel
          class="mb-4"
          :assets="post.assets"
          :image-credits="post.imageCredits"
          :on-refresh="refreshPost"
          :post-id="post.post.postId"
        />

        <PreviewGallery
          v-for="(group, groupIndex) in post.previewGroups"
          :key="group.title"
          class="mb-4"
          :items="group.items"
          :title="group.title"
          @preview="openPreview(groupIndex, $event)"
        />

        <VoiceoverModal
          class="mb-4"
          :audio-asset-href="post.reel.audioAssetHref"
          :audio-label="post.reel.audioLabel"
          :duration-seconds="post.reel.durationSeconds"
          :on-refresh="refreshPost"
          :post-id="post.post.postId"
          :subtitle-font-name="post.reel.subtitleFontName"
          :voiceover-segments="post.reel.voiceoverSegments"
        />

        <ReelModal class="mb-4" :preview-href="post.reel.previewHref" />
      </div>
    </div>

    <ChatModal
      :assistant-draft="chatStore.assistantDraft"
      :busy="chatStore.loading"
      :error="chatStore.error"
      :loading-message="chatStore.loadingMessage"
      :revision-draft="chatStore.revisionDraft"
      :open="chatOpen"
      :session="chatStore.session"
      @apply="applyPostRevision"
      @close="chatOpen = false"
      @revise="reviseCurrentSession"
      @send="sendMessage"
      @send-and-revise="sendMessageAndRevise"
    />
    <JsonEditorModal
      :open="jsonEditorOpen"
      :scope="{ postId: postId }"
      @close="jsonEditorOpen = false"
      @saved="handleJsonSaved"
    />

    <PreviewModal
      :current-index="previewIndex"
      :items="activePreviewItems"
      :open="previewOpen"
      @close="previewOpen = false"
      @next="showNextPreview"
      @previous="showPreviousPreview"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue"
import { RouterLink, useRoute, useRouter } from "vue-router"
import type { ReviewActionApi } from "../../../server/contracts/review-contracts.js"
import AssetPanel from "../components/AssetPanel.vue"
import BaseModal from "../components/BaseModal.vue"
import ChatModal from "../components/ChatModal.vue"
import JsonEditorModal from "../components/JsonEditorModal.vue"
import PostActionsCard from "../components/PostActionsCard.vue"
import PreviewGallery from "../components/PreviewGallery.vue"
import PreviewModal from "../components/PreviewModal.vue"
import ReelModal from "../components/ReelModal.vue"
import VoiceoverModal from "../components/VoiceoverModal.vue"
import { useChatSession } from "../composables/useChatSession.js"
import {
  loadPost,
  removePost,
  reschedulePost,
  publishPostNow,
  cancelScheduledPublication,
  reviewStore,
  triggerPostAction
} from "../stores/review-store.js"
import { formatGermanLongDate } from "../utils/date-format.js"
import { germanCopy } from "../utils/german-copy.js"

const route = useRoute()
const router = useRouter()
const post = computed(() => reviewStore.post)

const vAutoResize = {
  mounted: resizeTextarea,
  updated: resizeTextarea
}

function resizeTextarea(element: HTMLTextAreaElement) {
  element.style.height = "auto"
  element.style.height = `${element.scrollHeight}px`
}

const facebookNotice = ref("")
const facebookShareModalOpen = ref(false)
const facebookCopyNotice = ref("")
const facebookCopyBusy = ref(false)
const form = reactive({
  altText: "",
  audience: "",
  concept: "",
  facebookHeadline: "",
  facebookText: "",
  fluxPrompt: "",
  instagramCaption: "",
  mainMessage: "",
  mastodonText: "",
  publicationTime: "",
  blueskyText: "",
  reelHook: "",
  reelScript: "",
  title: "",
  channelsSocial: true,
  channelsBlog: false,
  blogTitle: "",
  blogSlug: "",
  blogExcerpt: "",
  blogBody: "",
  blogAuthor: "",
  blogPublicationDate: "",
  blogLastModifiedDate: "",
  blogCategories: "",
  blogTags: "",
  blogLanguage: "de",
  blogSeoTitle: "",
  blogSeoDescription: ""
})
const blogMedia = ref<Array<{ path: string; alt_text: string; credit?: string; caption?: string; role?: "lead" | "inline" | "gallery" }>>([])
const blogSources = ref<Array<{ title: string; url: string; note?: string }>>([])
const storySlides = ref<Array<{ id: number; text: string }>>([])
const draggedSlideIndex = ref<number | null>(null)
const instagramSlides = ref<Array<{ id: number; text: string; type: string }>>(
  []
)
const draggedInstagramSlideIndex = ref<number | null>(null)
const chatOpen = ref(false)
const jsonEditorOpen = ref(false)
const previewOpen = ref(false)
const previewGroupIndex = ref(0)
const previewIndex = ref(0)
const scheduledDate = ref("")

const postId = computed(() => String(route.params.postId ?? ""))
const activePreviewItems = computed(
  () => post.value?.previewGroups[previewGroupIndex.value]?.items ?? []
)
const {
  applyCurrentRevision,
  chatStore,
  reviseCurrentSession,
  sendMessage,
  sendMessageAndRevise
} = useChatSession(() => postId.value)

async function applyPostRevision() {
  await applyCurrentRevision()
  if (!chatStore.error) {
    await refreshPost()
  }
}

async function handleJsonSaved() {
  jsonEditorOpen.value = false
  await refreshPost()
}

watch(
  () => route.params.postId,
  async () => {
    await refreshPost()
  },
  { immediate: true }
)

watch(post, (value) => {
  if (!value) {
    return
  }

  form.altText = value.content.altText
  form.audience = value.content.audience
  form.concept = value.content.concept
  form.facebookHeadline = value.content.facebookHeadline
  form.facebookText = value.content.facebookText
  form.fluxPrompt = value.content.fluxPrompt
  form.instagramCaption = value.content.instagramCaption
  form.mainMessage = value.content.mainMessage
  form.mastodonText = value.content.mastodonText
  form.blueskyText =
    value.content.platforms?.bluesky?.text ?? value.content.blueskyText
  form.reelHook = value.content.reelHook
  form.reelScript = value.content.reelScript
  form.title = value.content.title
  scheduledDate.value = value.post.date
  form.publicationTime = value.post.publicationTime
  storySlides.value =
    value.content.storySlides.length > 0
      ? value.content.storySlides.map((text, index) => ({
          id: index + 1,
          text
        }))
      : [{ id: 1, text: "" }]
  instagramSlides.value =
    value.content.instagramCarousel.length > 0
      ? value.content.instagramCarousel.map((slide, index) => ({
          id: index + 1,
          ...slide
        }))
      : [{ id: 1, text: "", type: "content" }]
  const blog = value.content.blog
  form.channelsSocial = value.content.channels?.social ?? true
  form.channelsBlog = value.content.channels?.blog ?? Boolean(blog)
  form.blogTitle = blog?.title ?? value.content.title
  form.blogSlug = blog?.slug ?? ""
  form.blogExcerpt = blog?.excerpt ?? ""
  form.blogBody = blog?.body ?? ""
  form.blogAuthor = blog?.author ?? ""
  form.blogPublicationDate = blog?.publication_date ?? ""
  form.blogLastModifiedDate = blog?.last_modified_date ?? ""
  form.blogCategories = (blog?.categories ?? []).join(", ")
  form.blogTags = (blog?.tags ?? []).join(", ")
  form.blogLanguage = blog?.language ?? "de"
  form.blogSeoTitle = blog?.seo?.meta_title ?? ""
  form.blogSeoDescription = blog?.seo?.meta_description ?? ""
  blogMedia.value = (blog?.media ?? []).map((media) => ({ ...media }))
  blogSources.value = (blog?.sources ?? []).map((source) => ({ ...source }))
})

async function refreshPost() {
  if (!postId.value) {
    return
  }

  await loadPost(postId.value)
}

async function handleAction(payload: { action: string; force: boolean }) {
  const { action, force } = payload
  if (action === "edit") {
    await savePost()
    return
  }

  if (action === "export") {
    return
  }

  if (action === "qa") {
    await savePost(false)
    if (reviewStore.error) return
  }

  if (action === "approve") {
    await triggerPostAction(postId.value, "approve", undefined, { force })
    if (reviewStore.error) return

    const socialEnabled = post.value?.content.channels?.social !== false
    if (socialEnabled) {
      if (!post.value?.workflow.imagesGenerated) {
        await triggerPostAction(postId.value, "images")
        if (reviewStore.error) return
      }
      await triggerPostAction(postId.value, "render", undefined, { force: true })
      if (reviewStore.error) return
    } else {
      await refreshPost()
    }
    return
  }

  await triggerPostAction(
    postId.value,
    action as Exclude<ReviewActionApi, "export">,
    undefined,
    { force }
  )
}

async function forceApprove() {
  if (!window.confirm("Beitrag trotz der QA-Fehler freigeben?")) {
    return
  }

  await triggerPostAction(postId.value, "approve", undefined, { force: true })
}

async function forceApprovePublication() {
  if (!window.confirm("Veröffentlichung trotz der QA-Fehler freigeben?")) {
    return
  }

  await triggerPostAction(postId.value, "approve-publication", undefined, {
    force: true
  })
}

async function savePost(runQa = true) {
  const savedBlueskyText = form.blueskyText
  await triggerPostAction(postId.value, "edit", {
    altText: form.altText,
    audience: form.audience,
    concept: form.concept,
    facebookHeadline: form.facebookHeadline,
    facebookText: form.facebookText,
    fluxPrompt: form.fluxPrompt,
    instagramCaption: form.instagramCaption,
    instagramCarousel: instagramSlides.value.map(({ text, type }) => ({
      text,
      type
    })),
    mainMessage: form.mainMessage,
    mastodonText: form.mastodonText,
    publicationTime: form.publicationTime,
    blueskyText: form.blueskyText,
    reelHook: form.reelHook,
    reelScript: form.reelScript,
    storySlides: storySlides.value.map((slide) => slide.text),
    title: form.title,
    channels: {
      social: form.channelsSocial,
      blog: form.channelsBlog
    },
    ...(form.channelsBlog || post.value?.content.blog
      ? {
          blog: {
            title: form.blogTitle,
            slug: form.blogSlug,
            excerpt: form.blogExcerpt,
            body: form.blogBody,
            author: form.blogAuthor,
            ...(form.blogPublicationDate ? { publication_date: form.blogPublicationDate } : {}),
            ...(form.blogLastModifiedDate ? { last_modified_date: form.blogLastModifiedDate } : {}),
            categories: parseCommaList(form.blogCategories),
            tags: parseCommaList(form.blogTags),
            language: form.blogLanguage,
            media: blogMedia.value.filter((media) => media.path.trim().length > 0),
            sources: blogSources.value.filter((source) => source.url.trim().length > 0),
            ...(form.blogSeoTitle || form.blogSeoDescription
              ? {
                  seo: {
                    ...(form.blogSeoTitle ? { meta_title: form.blogSeoTitle } : {}),
                    ...(form.blogSeoDescription ? { meta_description: form.blogSeoDescription } : {})
                  }
                }
              : {})
          }
        }
      : {})
  })

  if (!reviewStore.error) {
    await refreshPost()
    form.blueskyText = savedBlueskyText
    if (runQa) {
      await triggerPostAction(postId.value, "qa")
    }
  }
}

async function updateSchedule() {
  await reschedulePost(postId.value, { date: scheduledDate.value })
}

async function shareFacebook() {
  if (!post.value) return
  facebookCopyNotice.value = ""
  try {
    await copyFacebookText()
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Kopieren fehlgeschlagen."
    facebookNotice.value = message
    facebookCopyNotice.value = message
  }

  window.open(
    "https://www.facebook.com/sharer/sharer.php",
    "facebook-share",
    "width=700,height=700,noopener,noreferrer"
  )
  facebookShareModalOpen.value = true
}

async function copyFacebookText() {
  if (!navigator.clipboard) {
    throw new Error("Die Zwischenablage ist nicht verfügbar.")
  }

  facebookCopyBusy.value = true
  try {
    await navigator.clipboard.writeText(form.facebookText)
    facebookCopyNotice.value = "Facebook-Text kopiert."
    facebookNotice.value = "Text kopiert. Facebook wurde geöffnet."
  } finally {
    facebookCopyBusy.value = false
  }
}

async function copyFacebookImage() {
  if (!post.value?.facebookImageHref) {
    facebookCopyNotice.value =
      "Kein Facebook-Bild gefunden. Rendere zuerst die Social-Bilder für diesen Beitrag."
    return
  }
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    facebookCopyNotice.value =
      "Das Kopieren von Bildern wird von diesem Browser nicht unterstützt."
    return
  }

  facebookCopyBusy.value = true
  try {
    const response = await fetch(post.value.facebookImageHref)
    if (!response.ok) {
      throw new Error("Das Facebook-Bild konnte nicht geladen werden.")
    }
    const imageBlob = await response.blob()
    await navigator.clipboard.write([
      new ClipboardItem({ [imageBlob.type || "image/png"]: imageBlob })
    ])
    facebookCopyNotice.value = "Facebook-Bild kopiert."
  } catch (error) {
    facebookCopyNotice.value =
      error instanceof Error
        ? error.message
        : "Bild konnte nicht kopiert werden."
  } finally {
    facebookCopyBusy.value = false
  }
}

async function publishChannel(platform: string) {
  if (platform === "facebook") {
    await shareFacebook()
    return
  }
  await publishPostNow(postId.value, platform)
}

async function cancelChannel(platform: string, format: string) {
  if (
    !window.confirm(
      `${publicationLabel(platform, format)}-Planung wirklich aufheben?`
    )
  )
    return
  await cancelScheduledPublication(postId.value, platform, format)
}

function parseCommaList(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter((item) => item.length > 0)
}

function mediaPathFromHref(href: string): string {
  const path = href.split("?")[0] ?? ""
  const marker = `/assets/`
  const index = path.indexOf(marker)
  return index >= 0 ? `assets/${path.slice(index + marker.length)}` : path.split("/").slice(-2).join("/")
}

function addBlogMedia() {
  blogMedia.value.push({ path: "", alt_text: "", credit: "", role: "inline" })
}

function addBlogSource() {
  blogSources.value.push({ title: "", url: "" })
}

function publicationLabel(platform: string, format = ""): string {
  if (platform === "instagram") {
    return `Instagram (${format === "story" ? "Story" : "Post"})`
  }
  return (
    {
      mastodon: "Mastodon",
      threads: "Threads",
      bluesky: "Bluesky",
      linkedin: "LinkedIn",
      facebook: "Facebook (Page)",
      blog: "Blog"
    }[platform] ?? platform
  )
}

function publicationDate(scheduledAt: string | null, timezone: string): string {
  if (!scheduledAt) return "sofort"
  return `${new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone
  }).format(new Date(scheduledAt))} Uhr`
}

function publicationStatusLabel(status: string): string {
  return (
    {
      approved: "bereit",
      scheduled: "geplant",
      processing: "läuft",
      pushing: "wird gepusht",
      build_pending: "Build ausstehend",
      build_failed: "Build fehlgeschlagen",
      published: "veröffentlicht",
      failed: "Fehler"
    }[status] ?? status
  )
}

function addStorySlide() {
  storySlides.value.push({ id: Date.now(), text: "" })
}

function deleteStorySlide(index: number) {
  if (
    storySlides.value.length <= 1 ||
    !window.confirm(`Story-Slide ${index + 1} wirklich löschen?`)
  )
    return
  storySlides.value.splice(index, 1)
}

function dropStorySlide(targetIndex: number) {
  const sourceIndex = draggedSlideIndex.value
  draggedSlideIndex.value = null
  if (sourceIndex === null || sourceIndex === targetIndex) return
  const [slide] = storySlides.value.splice(sourceIndex, 1)
  storySlides.value.splice(targetIndex, 0, slide)
}

function addInstagramSlide() {
  instagramSlides.value.push({ id: Date.now(), text: "", type: "content" })
}

function deleteInstagramSlide(index: number) {
  if (
    instagramSlides.value.length <= 1 ||
    !window.confirm(`Instagram-Slide ${index + 1} wirklich löschen?`)
  )
    return
  instagramSlides.value.splice(index, 1)
}

function dropInstagramSlide(targetIndex: number) {
  const sourceIndex = draggedInstagramSlideIndex.value
  draggedInstagramSlideIndex.value = null
  if (sourceIndex === null || sourceIndex === targetIndex) return
  const [slide] = instagramSlides.value.splice(sourceIndex, 1)
  instagramSlides.value.splice(targetIndex, 0, slide)
}

async function deleteCurrentPost() {
  if (!window.confirm(`Beitrag „${post.value?.post.postId}" wirklich löschen?`))
    return
  await removePost(postId.value)
  if (!reviewStore.error) await router.push(post.value?.viewBackHref ?? "/")
}

function openPreview(groupIndex: number, index: number) {
  previewGroupIndex.value = groupIndex
  previewIndex.value = index
  previewOpen.value = true
}

function showPreviousPreview() {
  const total = activePreviewItems.value.length
  if (total === 0) {
    return
  }
  previewIndex.value = (previewIndex.value - 1 + total) % total
}

function showNextPreview() {
  const total = activePreviewItems.value.length
  if (total === 0) {
    return
  }
  previewIndex.value = (previewIndex.value + 1) % total
}
</script>

<style scoped>
textarea {
  overflow-y: hidden;
  resize: none;
}

.story-slide-row {
  align-items: center;
  display: grid;
  gap: 0.5rem;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
}

.story-slide-handle {
  cursor: grab;
  font-size: 1.25rem;
  user-select: none;
}

.form-section-heading {
  border-top: 1px solid rgba(31, 50, 58, 0.16);
  color: var(--pm-teal-deep);
  font-size: 0.9rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  margin-top: 1rem;
  padding-top: 1rem;
  text-transform: uppercase;
}
</style>
