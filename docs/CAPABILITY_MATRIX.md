# Capability Matrix: CLI, Review-UI, MCP

Diese Matrix dokumentiert alle redaktionellen Operationen und ihre Zuordnung zu
CLI, Review-Oberfläche, MCP-Werkzeugen, benötigten OAuth-Scopes und Tests. Neue
Content-Operationen müssen hier, in `ApplicationService`/MCP-Tools und in
`tests/mcp-tool-coverage.test.ts` ergänzt werden; die Parity-Tests schlagen
fehl, wenn ein MCP-Werkzeug Scopes oder Abdeckung verliert.

Alle Oberflächen nutzen dieselben Dateisperren, atomaren Schreibvorgänge,
Revisionen und Freigaberegeln. Der MCP-Server ruft niemals CLI/UI/Shell/Git
auf, sondern dieselbe Service-Schicht (`ApplicationService` und die
bestehenden Content-/Publishing-Services).

## 1. Discovery und Planung

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Kalender laden/Revision | `influence plan validate` / `get_plan` | Wochen-/Plan-Ansicht | `get_plan`, `validate_plan` | `influence.read` | `calendar-service`, `oauth-mcp`, `mcp-tool-coverage` |
| Wochen/Monate auflisten | `calendar list-week`, `calendar list-month` | Wochenübersicht | `list_weeks`, `get_week`, `list_month`, `list_calendar_events` | `influence.read` | `calendar-service`, `review-api-routes` |
| Suche/Themen | `search_posts`, `list_topics` | Filter (UI) | `search_posts`, `list_topics` | `influence.read` | `mcp-tool-coverage` |
| Beitragsdetails/Status | `influence content scaffold ...` | Beitragsansicht | `get_post`, `get_post_status` (auch ungescaffoldet mit `contentExists: false`) | `influence.read` | `review-service`, `oauth-mcp` |
| Plan bearbeiten | JSON-Datei/`save_plan` | JSON-Editor `/api/plan/json` | `save_plan` (mit `expectedRevision`) | `influence.content.write` | `review-api-routes`, `storage-revision-blog`, `oauth-mcp` |
| Woche gezielt planen | – | – | `update_week_plan` (mit `expectedRevision`, atomar) | `influence.content.write` | `oauth-mcp`, `mcp-tool-coverage` |
| Idee anlegen | `blog create` | „Neue Idee“ | `create_post_idea` | `influence.content.write` | `oauth-mcp`, `review-api-routes` |
| Verschieben/Termin | `move_post` | Drag & Drop / Termin ändern | `move_post` | `influence.content.write` | `review-service` |
| Löschen | `delete_post` (MCP/CLI-Methode) | Beitrag löschen | `delete_post` (`confirm=true`) | `influence.destructive` | `mcp-tool-coverage` |

## 2. Content und strukturierte Bearbeitung

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Gerüst post/week | `content scaffold`, `scaffold-week` | Workflow-Aktion | `scaffold_post`, `scaffold_week` | `influence.content.write` | `content-scaffolder` |
| Generieren post/week/month | `content generate`, `generate-week`, `generate-month` | Workflow-Aktionen | `generate_post`, `generate_week`, `generate_month` (async) | `influence.content.write` | `content-generator` |
| Manuell als generiert markieren | `content mark-generated` | Workflow-Aktion | `mark_post_generated` | `influence.content.write` | `content-manual` |
| Strukturierte Felder direkt bearbeiten | `blog update` / `content save-json` / Chat | Beitragseditor inkl. Blog-Abschnitt | `update_post` (Patch, `expectedRevision`), `update_blog`, `update_blog_article` | `influence.content.write` | `review-service`, `oauth-mcp` |
| Komplettes JSON lesen/speichern | `get_content_json`/`save-json` | JSON-Editor | `get_content_json`, `save_content_json` (kanonisches Schema, `expectedRevision`) | lesen `influence.read`; schreiben `influence.content.write` | `review-api-routes`, `oauth-mcp`, `mcp-tool-coverage` |
| Statusübergänge | `transition_post_status` | Workflow/Freigabe | `transition_post_status` (nur Arbeit/Prüfung/verworfen) | `influence.content.write` | `storage-revision-blog` |
| Export/Vorschau | `export_post` | Export-Button | `export_post`, `preview_publication` | `influence.read` | `review-service` |

## 3. Spezialisierte Quellen

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Morgen-/Abendgebet | `prayer generate --kind` | – (CLI/Cron) | `generate_prayer` (async) | `influence.content.write` | `prayer-generator`, `prayer-cycle-source` |
| Tageslosungen | `losungen schedule --year` | – | `schedule_tageslosungen` (async) | `influence.content.write`, `influence.approve`, `influence.publish` | `grundrechte`/Spezial-Service-Tests |
| Kirchenjahr | `kirchenjahr schedule --year` | – | `schedule_kirchenjahr` (async) | wie oben | `kirchenjahr-service` |
| Grundrechte | `grundrechte schedule --year --start-date` | – | `schedule_grundrechte` (async) | wie oben | `grundrechte` |

Die Spezialquellen behalten ihre bestehenden Optionen (Jahr, Datum, Force,
Model, Sprache) und veröffentlichen dieselben datierten Beiträge wie bisher.
Automatische Freigabe/Planung ist als eigene, mächtige Operation mit allen drei
Scopes markiert.

## 4. Chat und Revisionen

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Sitzung starten | `chat start` | Chat-Modal | `start_chat_session` | `influence.content.write` | `content-chat-service` |
| Sitzungen lesen | `chat show` | Chat-Modal | `list_chat_sessions`, `get_chat_session` | `influence.read` | `content-chat-service` |
| Nachricht senden | `chat message` | Chat-Modal | `send_chat_message` | `influence.content.write` | `content-chat-service` |
| Revision anfordern | `chat revise` | Chat-Modal | `request_chat_revision` | `influence.content.write` | `content-chat-service` |
| Revision anwenden | `chat apply` | Chat-Modal | `apply_chat_revision` | `influence.content.write` | `content-chat-service` |

Ein externer KI-Client muss keine zweite KI-Schleife auslösen: direktes
Bearbeiten ist über `update_post`, `update_blog`, `save_content_json` mit
`expectedRevision` möglich; Chat-Revisionen bleiben optional.

## 5. QA und Freigabe

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| QA post/week | `qa post`, `qa week` | QA-Aktion | `run_qa_post`, `run_qa_week`, `run_blog_qa` | `influence.content.write` | `content-qa`, `storage-revision-blog` |
| QA-Bericht lesen | – | QA-Panel | `get_qa` | `influence.read` | `review-service` |
| Redaktionell freigeben | `qa approve` | „Freigeben“ | `approve_post` | `influence.approve` | `review-service` |
| Freigabe widerrufen | `revoke_qa_approval` | – | `revoke_qa_approval` (mit Grund) | `influence.approve` | `oauth-mcp`, `storage-revision-blog` |
| QA-Override | `blog approve --force --reason` / `qa approve --force` | Force-Button | `override_approve_post` (mit Grund) | `influence.approve`, `influence.destructive` | `review-service`, `mcp-tool-coverage` |
| Veröffentlichung freigeben | `publish approve`, `blog approve-publication` | „Veröffentlichung freigeben“ | `approve_publication`, `approve_blog_publication` | `influence.approve`, `influence.publish` | `review-service`, `oauth-mcp`, `blog-publishing` |
| Veröffentlichungsfreigabe widerrufen | `revoke_publication` | – | `revoke_publication` (mit Grund) | `influence.approve` | `blog-publishing` |

QA-Freigabe ist an semantische Content-Revision und Datei-Digests gebunden;
Änderungen an Inhalt oder Assets setzen QA-/Veröffentlichungsfreigaben zurück
und entfernen geplante Jobs. `save_content_json` kann `status`/`qa.approved`
nicht direkt setzen.

## 6. Assets und Medien

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Assets auflisten | `list_assets` | Asset-Panel | `list_assets` | `influence.read` | `review-service` |
| Bild-Asset hochladen/ersetzen | `content upload-asset --kind background-*` | Asset-Panel | `upload_asset` | `influence.media.write` | `review-security`, `blog-publishing` |
| Voiceover hochladen | `content upload-asset --kind reel-audio` | Voiceover-Modal | `upload_asset` (`reel-audio`) | `influence.media.write` | `review-service` |
| Reel-Shot hochladen/ersetzen | `content upload-asset --kind reel-shot --reel-index` | Asset-Panel | `upload_asset` (`reel-shot`) | `influence.media.write` | `review-service` |
| Asset löschen | `content delete-asset` | Asset-Panel | `delete_asset` (`confirm=true`) | `influence.media.write`, `influence.destructive` | `review-security` |
| Bilder generieren | `image generate`, `generate-week` | Workflow-Aktion | `generate_images`, `generate_images_week` (async) | `influence.media.write` | `image-generator` |
| Reel-Bilder generieren | `image generate-reel`, `generate-reel-week` | Workflow-Aktion | `generate_reel_images`, `generate_reel_images_week` (async) | `influence.media.write` | `image-generator` |
| Social-Grafiken rendern | `render post`, `render week` | Workflow-Aktion | `render_post`, `render_week` (async) | `influence.media.write` | `post-renderer`, `review-api-routes` |
| Reels rendern | `render reel`, `render reel-week` | Reel-Modal | `render_reel`, `render_reel_week` (async) | `influence.media.write` | `reel-renderer` |

**Bewusste UI-only-Interaktion:** Die Aufnahme über das Mikrofon des Browsers
im Voiceover-Dialog ist eine Client-Funktion. Die äquivalente Content-Operation
ist der Upload einer vorhandenen Audiodatei (`upload_asset` mit
`assetKind=reel-audio` bzw. CLI `content upload-asset --kind reel-audio`); MCP
erhält niemals Mikrofonzugriff und akzeptiert nur begrenzte Base64-Uploads mit
validiertem Audio-MIME-Typ.

## 7. Veröffentlichung, Queue und Deployment

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Kanäle/Fähigkeiten lesen | – | Queue/Detail | `list_publication_channels` | `influence.read` | `mcp-tool-coverage` |
| Jobs/Historie lesen | `publish ...` | Queue-Seite | `list_publication_jobs`, `get_publication_job`, `get_deployment_status` | `influence.read` | `publication-job-store`, `blog-publishing` |
| Vorschau ohne Nebenwirkung | `publish preview` | Vorschau-Modal | `preview_publication`, `preview_blog_article` | `influence.read` | `review-service`, `blog-publishing` |
| Planen | `publish schedule`, `blog schedule` | Veröffentlichung freigeben / Queue | `schedule_publication`, `schedule_blog_publication` | `influence.publish` | `publishing-service`, `blog-publishing` |
| Umplanen | – | Queue-Dialog | `reschedule_publication_job` | `influence.publish` | `publication-job-store` |
| Abbrechen/Entfernen | `publish cancel` (Service) | Queue „Entfernen“ | `cancel_publication_job` (`confirm=true`) | `influence.publish` | `review-api-routes` |
| Duplizieren | – | Queue-Button | `duplicate_publication_job` | `influence.publish` | `publication-job-store` |
| Retry fehlgeschlagen | `publish retry` | Queue-Button | `retry_publication_job`, `retry_deployment` | `influence.publish` | `blog-publishing` |
| Sofort veröffentlichen | Service | „↗“-Button | `publish_now` (`confirm=true`) | `influence.publish` | `review-api-routes` |
| Fällige Jobs/Worker | `publish run`, `publish worker` | – | `publish_run_due` | `influence.publish` | `blog-publishing`, `worker` |
| Manuell als veröffentlicht markieren | `publish mark-published` | – | `mark_deployed_manual` (mit Grund) | `influence.publish` | `blog-publishing` |
| Deployment reconcile/Status | `publish reconcile`, `blog status` | Queue-Status | `reconcile_deployments`, `get_deployment_status` | `influence.publish` / lesen `influence.read` | `blog-git-publisher`, `blog-publishing` |
| Social-Text kürzen | `publish shorten-social-text` | – | `shorten_social_text` | `influence.publish` | `shorten-social-text` |
| Veröffentlichungsfeed | `/api/feed/published.json` | – | `get_published_feed` | `influence.read` | `review-api-routes` |
| Manueller Facebook-Hand-off | `publish facebook` | „Auf Facebook teilen“ | kein separater MCP-Marker nötig; `preview_publication`/`publish_now` decken Planung/Freigabe ab | `influence.publish` (bei Aktion) | `facebook-adapter` |

Plattformrestriktionen (Zeichenlimits, Bildanzahl, Formate, Threads/Bluesky-
Kürzung, Facebook-Manuell-Fallback) werden von derselben Service-Schicht
durchgesetzt und in `list_publication_channels`/`preview_publication`
beschrieben. KI-generierte Beiträge werden niemals automatisch ohne
ausdrückliche Freigabe veröffentlicht.

## 8. Blog

| Operation | CLI | UI | MCP-Werkzeug | Scope | Tests |
| --- | --- | --- | --- | --- | --- |
| Blog-Artikel lesen | `blog preview` | Blog-Abschnitt | `get_blog_article` | `influence.read` | `oauth-mcp` |
| Blog verfassen/bearbeiten | `blog create`, `blog update` | Blog-Abschnitt im Beitragseditor + JSON-Editor | `update_blog`, `update_blog_article`, `create_post_idea` (`blog=true`) | `influence.content.write` | `storage-revision-blog`, `oauth-mcp` |
| Frontmatter/SEO/Medien/Quellen | `--blog-file`, JSON-Editor | Blog-Abschnitt (Felder, Medien, Quellen) | `update_blog` | `influence.content.write` | `storage-revision-blog` |
| Blog-QA | `blog qa` | QA-Aktion | `run_blog_qa` | `influence.content.write` | `storage-revision-blog` |
| Blog-Vorschau/Mapping | `blog preview` | Vorschau-URLs / JSON-Editor | `preview_blog_article` | `influence.read` | `storage-revision-blog`, `blog-publishing` |
| Blog-Freigabe | `blog approve`, `blog approve-publication` | Freigabe-/Veröffentlichungsbutton | `approve_post`, `approve_blog_publication` | `influence.approve` (+`influence.publish`) | `blog-publishing` |
| Blog eigenständig planen | `blog schedule` | Veröffentlichung freigeben | `schedule_blog_publication` (`allowUpdate`) | `influence.publish` | `blog-publishing` |
| Git-Veröffentlichung | `publish worker`/`publish run` | Worker | `publish_run_due` | `influence.publish` | `blog-git-publisher`, `blog-publishing` |
| Deployment-Status/Reconcile | `blog status`, `publish reconcile` | Queue-Status | `get_blog_deployment_status`, `reconcile_deployments`, `retry_deployment`, `mark_deployed_manual` | `influence.read` / `influence.publish` | `blog-git-publisher`, `blog-publishing` |

## 9. Asynchrone Operationen und Audit

| Operation | CLI | MCP | Scope | Tests |
| --- | --- | --- | --- | --- |
| Operation lesen | – | `get_operation`, `list_operations` | `influence.read` | `operation-manager`, `oauth-mcp` |
| Operation abbrechen/wiederholen | – | `cancel_operation`, `retry_operation` | `influence.content.write` | `operation-manager` |
| Audit-Ereignisse lesen | – | `list_audit_events` | `influence.read` | `oauth-mcp` |

## Bewusste Ausnahmen und Grenzen

- **Mikrofonaufnahme** ist UI-only; Äquivalent ist Audio-Upload (siehe oben).
- **`--force`-Übersteuerungen** sind in CLI/UI aus Bestandskompatibilität
  weiterhin vorhanden; über MCP gibt es nur den expliziten, begründeten und
  zusätzlich mit `influence.destructive` abgesicherten
  `override_approve_post`-Pfad. `approve_publication`/`schedule_publication`
  akzeptieren kein unbegrenztes Force-Feld; `force` ist nicht Teil der
  MCP-Verträge.
- **Beliebige Dateipfade, Shell-, Git- oder HTTP-Aufrufe** sind weder in MCP
  noch in der Application-Service-Schicht Werkzeuge. Git wird ausschließlich
  über den konfigurierten Blog-Adapter in isolierten Checkouts bedient.
- **Lokale absolute Pfade, Zugangsdaten, Provider-Rohantworten** werden aus
  MCP-Ergebnissen und Audit-Details entfernt; Vorschauen liefern relative
  `/files/...`-Referenzen (optional signiert).
