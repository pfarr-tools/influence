# Blog-Artikel und Git-basierte Veröffentlichung

Influence unterstützt Blog-Artikel als eigenständiges Inhaltsobjekt mit
langem Markdown-Text, Metadaten, Medien, Quellen, SEO-Feldern und eigener
Terminierung – unabhängig von Social-Media-Kanälen. Ein Artikel kann nur im
Blog, nur in Social-Kanälen oder kombiniert erscheinen.

Die Veröffentlichung erfolgt über einen konfigurierbaren Adapter in ein
**separates** statisches Website-Repository, nicht in Influence's Quellcode
oder das `content/`-Repository. Ein Git-Push in den konfigurierten Branch löst
den vorhandenen serverseitigen Builder/Webhook der Website aus. Ein
erfolgreicher Push allein gilt nicht als Nachweis für eine veröffentlichte
Seite: Influence verfolgt Deployment-Status, Build-Fehler und eine optionale
Live-Verifikation getrennt.

## Konfiguration

Alle Zielangaben sind Umgebungsvariablen (siehe `config/.env.example`):

| Variable | Bedeutung |
| --- | --- |
| `BLOG_ENABLED` | Adapter aktivieren (Standard `false`) |
| `BLOG_BASE_URL` | Öffentliche Basis-URL der Website |
| `BLOG_GIT_REMOTE` | Git-Remote des separaten Website-Repositories |
| `BLOG_GIT_BRANCH` | Zielbranch (nie Force-Push) |
| `BLOG_CONTENT_DIR` | Repo-relativer Artikelordner, z. B. `src/posts` |
| `BLOG_ASSETS_DIR` | Repo-relativer Medienordner, z. B. `src/assets/blog` |
| `BLOG_PROFILE` | Mapping-Profil, z. B. `eleventy` |
| `BLOG_POST_PATH_TEMPLATE` | Pfad-Template, z. B. `{{year}}/{{slug}}.md` |
| `BLOG_URL_TEMPLATE` | Permalink-Template, z. B. `{{baseUrl}}/artikel/{{slug}}/` |
| `BLOG_ASSET_URL_TEMPLATE` | URL/Pfad für eingebettete Medien |
| `BLOG_GIT_CREDENTIAL_REF` | Optionaler Git-Credential-Helper-Verweis (nie in Jobs/Logs) |
| `BLOG_TRIGGER_MODE` | `git-webhook` (normaler Push) oder `git-webhook+webhook` (optionaler deduplizierter Build-Trigger) |
| `BLOG_BUILD_WEBHOOK_URL` / `_SECRET` | Optionaler expliziter Build-Trigger nur für `git-webhook+webhook` |
| `BLOG_BUILD_STATUS_URL` / `_SECRET` | Optionaler authentifizierter Build-Status (GET; Platzhalter `{{commitSha}}`, `{{branch}}`, `{{articleId}}`) |
| `BLOG_VERIFY_MODE` | `auto`, `status`, `live` oder `manual` |
| `BLOG_VERIFY_TIMEOUT_SECONDS` | Zeitlimit bis zur manuellen Reconciliation |
| `BLOG_DEPLOY_MARKER_TEMPLATE` | Erwarteter Marker im Live-HTML, z. B. `data-influence-article="{{articleId}}" data-influence-revision="{{revision}}"` |
| `BLOG_WORKTREE_ROOT` | Temporärer isolierter Checkout-Bereich (außerhalb des Website-Repos) |
| `BLOG_MAPPING_PATH` | Persistente Mapping-Datei im Zustandsordner |
| `BLOG_AUTHOR_NAME` / `BLOG_AUTHOR_EMAIL` | Git-Commit-Identität |
| `BLOG_DEFAULT_AUTHOR` | Fallback-Autor, wenn ein Artikel keinen Autor enthält |
| `BLOG_FRONTMATTER_LAYOUT` | Optionaler Layout-Wert im Frontmatter |
| `BLOG_PUSH_RETRIES` | Anzahl sicherer Push-Wiederholungen bei Non-Fast-Forward |
| `PUBLICATION_DEFAULT_TIME_BLOG` | Standard-Veröffentlichungszeit für Blog-Jobs |

Ungültige Konfigurationen werden validiert (HTTPS/HTTP-URLs, saubere relative
Pfade ohne `..`, sichere Branch-Namen, Template-Platzhalter, verpflichtende
Werte). Die Social-Veröffentlichung bleibt auch bei fehlender/deaktivierter
Blog-Konfiguration funktionsfähig; ein aktivierter, aber ungültiger Blog-
Adapter meldet beim Blog-Publish einen klaren Fehler und wird nie still als
veröffentlicht behandelt.

## Inhaltliche Modellierung

Blog-Felder sind optional im Content-Paket (`blog`), damit bestehende
Social-Beiträge unverändert gültig bleiben:

- `title`, `slug`, `excerpt`, `body` (Markdown)
- `author`, `publication_date`, `last_modified_date`, `language`
- `categories`, `tags`
- `media[]` mit `path` (nur `assets/...`), `alt_text`, `credit`, `caption`,
  `role` (`lead`, `inline`, `gallery`)
- `sources[]` mit `title`, `url`, `note`
- `seo` (`meta_title`, `meta_description`, `canonical_url`, `no_index`,
  `og_image`)
- `site_metadata` für sichere, zielsystemspezifische Frontmatter-Felder
  (String, Zahl, Boolean oder String-Liste; Layout kann hier gesetzt werden)

Kanäle werden optional über `channels: { social, blog }` gesteuert. Bei
`channels.social=false` ist ein Beitrag ein reiner Blog-Artikel; Social-
Pflichtfelder, Zeichenlängen und Bild-Prompts werden dann nicht geprüft.
Blog-QA prüft Frontmatter, Slug, Titel, Markdown-Body, SEO-Längen, Medienpfade
und Alt-Texte, sichere Links, Quellenangaben sowie Datenschutz-/Rechtehinweise.

Artikel können über Review-UI (Blog-Abschnitt im Beitragseditor), CLI und MCP
erstellt und bearbeitet werden. Direkte Änderungen setzen die QA- und
Veröffentlichungsfreigabe zurück und entfernen geplante, nicht ausgeführte
Jobs. Ein bereits veröffentlichter Artikel wird nur als ausdrücklich
freigegebenes Update (`allowUpdate` bzw. erneute Freigabe über die UI/CLI)
aktualisiert.

### Eleventy-Profil

Für das Profil `BLOG_PROFILE=eleventy` schreibt Influence Artikel im
Eleventy-üblichen `index.md`-Layout mit den für ein bestehendes Blog
erwarteten Frontmatter-Feldern (`title`, `summary`, `date`, `tags`,
`source_id`, `source`, `cover`, `cover_alt`, `sources`, `submodule_skip`)
und legt das Lead-/Cover-Medium neben der `index.md` im selben Artikelordner
ab. `BLOG_CONTENT_DIR` und `BLOG_ASSETS_DIR` dürfen dabei identisch sein.
Der Body-Markdown verweist mit relativem Dateinamen auf das Medium
(`BLOG_ASSET_URL_TEMPLATE={{fileName}}`).

Beispiel für eine solche Konfiguration (alle Werte bleiben Umgebungsvariablen):

```dotenv
BLOG_ENABLED=true
BLOG_BASE_URL=https://example.org
BLOG_GIT_REMOTE=git@github.com:owner/site.git
BLOG_GIT_BRANCH=main
BLOG_CONTENT_DIR=src/content/posts
BLOG_ASSETS_DIR=src/content/posts
BLOG_PROFILE=eleventy
BLOG_POST_PATH_TEMPLATE={{slug}}/index.md
BLOG_URL_TEMPLATE={{baseUrl}}/blog/{{slug}}/
BLOG_ASSET_URL_TEMPLATE={{fileName}}
BLOG_TRIGGER_MODE=git-webhook
BLOG_VERIFY_MODE=manual
BLOG_DEFAULT_AUTHOR=Redaktion
PUBLICATION_DEFAULT_TIME_BLOG=08:00
```

Hinweise für das Eleventy-Profil:

- `source_id` wird als `influence-blog-<content-id>` geschrieben, damit ein
  bestehender Feed-Import sozialer Beiträge denselben Blog-Artikel nicht
  überschreibt.
- Cover/Bilder werden nur dann von einer bestehenden Eleventy-Pipeline
  mitkopiert, wenn deren Template/Copy-Skript das vorgesehene `cover`-Feld
  verarbeitet; zusätzliche Inline-Medien müssen vom Zielprojekt unterstützt
  oder als Cover/Galerie abgebildet werden.
- Ohne Status-API genügt zunächst `BLOG_VERIFY_MODE=manual`; für automatische
  Verifikation kann das Ziel-Template einen Marker aus `influence_id` und
  `influence_revision` ausgeben und `BLOG_VERIFY_MODE=live` mit
  `BLOG_DEPLOY_MARKER_TEMPLATE` konfiguriert werden.

## Deterministisches Mapping

`mapBlogArticle` erzeugt deterministische, repo-relative Dateien:

- Artikeldatei unter `BLOG_CONTENT_DIR` gemäß `BLOG_POST_PATH_TEMPLATE`;
- referenzierte Medien unter `BLOG_ASSETS_DIR/<slug>/...` mit sicheren,
  bereinigten Dateinamen;
- YAML-Frontmatter mit Titel, Beschreibung, Datum, Autor, Slug, Permalink,
  `influence_id` (stabile Influence-ID), `influence_revision`, Kategorien,
  Tags, Bild/Medien, Quellen, SEO und `site_metadata`;
- Markdown-Body mit umgeschriebenen lokalen Asset-Referenzen auf
  `BLOG_ASSET_URL_TEMPLATE`.

Sicherheitsregeln: nur konfigurierte Wurzelverzeichnisse, keine `..`-/absolute
Pfade, keine Symlink-Ausbrüche, nur unterstützte Medienendungen, keine
Überschreibung fremder Artikel oder Assets. Frontmatterwerte werden sicher als
YAML serialisiert. Ein Zielprofil kann später ergänzt werden, ohne das
redaktionelle Modell zu ändern.

## Git-Veröffentlichung

1. Der Job wird erst nach **QA-Freigabe**, **Veröffentlichungsfreigabe** und
   zum geplanten Zeitpunkt ausgeführt. Entwürfe und zukünftige Jobs erzeugen
   keine Commits im Website-Repository.
2. Der Adapter erstellt einen isolierten Checkout im Worktree-Bereich, holt den
   aktuellen Branch-Stand und prüft Kollisionen sowie bestehende Commits mit
   passenden `Influence-Article-ID`/`Influence-Revision`-Trailern.
3. Artikel und Medien werden zusammen in **einem atomaren Commit** mit
   Kommit-Identität und Trailern angelegt/aktualisiert.
4. Der Push erfolgt ohne Force. Bei Non-Fast-Forward wird frisch geholt und
   sicher wiederholt; fremde Commits bleiben erhalten. Ein bereits
   vorhandener Commit für dieselbe Revision wird erkannt und nicht doppelt
   erzeugt (Crash-Recovery/Idempotenz).
5. Im Modus `git-webhook` löst der normale Push den vorhandenen Builder aus.
   Im Modus `git-webhook+webhook` wird zusätzlich einmalig pro Commit ein
   authentifizierter Build-Webhook aufgerufen (dedupliziert).
6. Die Post-Publication-Benachrichtigung (`WEBHOOK_URL`) wird für Blog-Jobs
   nicht erneut aufgerufen, um doppelte Builds/Rückkopplung zu vermeiden.

## Statusmodell und Deployment-Wahrheit

Ein Blog-Job durchläuft getrennte Phasen:

`queued`/`scheduled` → `pushing` → `commit_pushed` → `build_pending` →
`deployed` (`published`) oder `build_failed`.

- Ein erfolgreicher Git-Push setzt den Job auf `build_pending` mit
  `commitSha` und Permalink.
- **Status-Modus:** `BLOG_BUILD_STATUS_URL` liefert JSON mit
  `status`/`state`/`conclusion` sowie optional `commitSha`/`commit`/`sha` und
  `url`. Ein abweichender Commit wird nie als Erfolg gewertet; Erfolg markiert
  `published`, Fehler `build_failed`, sonst bleibt der Job `build_pending`.
- **Live-Modus:** Die erwartete Permalink-Seite muss den konfigurierten
  Deployment-Marker mit Artikel-ID und Revision enthalten. HTTP 200 allein
  reicht nie aus.
- **Auto:** nutzt Status-URL, sonst Live-Marker, sonst manuell.
- **Manuell:** Der Job bleibt `build_pending` mit Hinweis; nach Prüfung kann
  `mark_deployed_manual` (MCP/CLI) mit Begründung `published` bestätigen.
- **Timeout:** Nach `BLOG_VERIFY_TIMEOUT_SECONDS` wird `timedOut` gesetzt und
  eine manuelle Reconciliation verlangt.
- **Build-Fehler/Retry:** `retry_deployment` bzw. `publish reconcile` startet
  nur den Deployment-/Build-Schritt neu; es wird kein neuer Quell-Commit
  erzeugt und kein Force-Push durchgeführt.

Geplante Blog-Jobs werden über den dauerhaften Worker (`publish worker`,
Compose-Service `worker`) oder `publish run`/`publish reconcile` ausgeführt.
Die Jobdaten enthalten erwartete Content-Revision, Leases, Versuche,
Commit-SHA, Zielpfade, Permalink, Deployment-Status und gekürzte
Fehlermeldungen ohne Geheimnisse.

## CLI und MCP

```bash
# Artikel anlegen/aktualisieren
./influence blog create --date 2026-09-15 --title "Herbstbericht" --author "Redaktion"
./influence blog update --post-id post-0008 --body-file artikel.md --expected-revision <hash>
./influence blog qa --post-id post-0008
./influence blog approve --post-id post-0008
./influence blog preview --post-id post-0008 --json
./influence blog approve-publication --post-id post-0008
./influence blog schedule --post-id post-0008 --at 2026-09-15T08:00:00+02:00
./influence publish worker --interval 60
./influence blog status --job-id <job-id>
./influence publish reconcile
```

MCP-Werkzeuge: `get_blog_article`, `update_blog`/`update_blog_article`,
`run_blog_qa`, `preview_blog_article`, `approve_publication` bzw.
`approve_blog_publication`, `schedule_publication` bzw.
`schedule_blog_publication` (mit `allowUpdate`), `get_deployment_status` bzw.
`get_blog_deployment_status`, `reconcile_deployments`, `retry_deployment`,
`mark_deployed_manual`.

## Integration mit der Ziel-Website

Die Ziel-Website bleibt für ihren eigenen Build, ihre Templates, Suche, Feed
und Assets verantwortlich. Influence schreibt ausschließlich Artikel- und
Mediendateien in die konfigurierten Verzeichnisse. Falls der Live-Nachweis
gewünscht ist, kann das Website-Template z. B. im `<head>` oder `<article>`
folgenden Marker ausgeben:

```html
<article data-influence-article="{{ influence_id }}" data-influence-revision="{{ influence_revision }}">
```

und `BLOG_DEPLOY_MARKER_TEMPLATE` entsprechend auf
`data-influence-article="{{articleId}}" data-influence-revision="{{revision}}"`
setzen. Der tatsächliche Repository-Pfad, Branch, Frontmatter-Vertrag und die
Build-Status-API müssen vor einem Live-Betrieb gegen die echte Website
bestätigt werden; im Repository sind bewusst keine Domain, kein Repository und
kein Geheimnis fest verdrahtet.

Der bestehende veröffentlichte Feed (`/api/feed/published.json`) bleibt
erhalten und schließt reine Blog-Artikel aus, damit es bei einem Website-Import
zu keinem doppelten Blog-Eintrag kommt.
