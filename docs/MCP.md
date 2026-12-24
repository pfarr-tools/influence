# Remote MCP server, OAuth 2.1 und ChatGPT-Anbindung

Influence stellt seine redaktionellen und Veröffentlichungsfunktionen als
entfernten **Model Context Protocol (MCP)**-Server unter der kanonischen URL
`https://<deine-instanz>/mcp` bereit. Der Server ist standardmäßig deaktiviert
(`MCP_ENABLED=false`) und verwendet Streamable HTTP mit JSON- und SSE-Antworten
über das offizielle `@modelcontextprotocol/sdk`.

Die MCP-Oberfläche ist keine REST-API und kein Ersatz für die bestehende
Review-UI oder CLI. Alle drei Oberflächen arbeiten auf denselben Dateien,
Sperren, Revisionen und Freigaberegeln. Der MCP-Server ruft niemals CLI-Befehle,
Git-Hooks, Shell oder beliebige HTTP-Endpunkte auf; er stellt auch keine
allgemeinen Dateisystem-, Git- oder Shell-Werkzeuge bereit.

## Schnellstart (selbst gehostet)

1. `config/.env` ergänzen:

   ```dotenv
   MCP_ENABLED=true
   MCP_BASE_URL=https://influence.example.org
   MCP_OWNER_SUBJECT=meine-redaktion
   # In Produktion wird das Passkey-Runtime-Verzeichnis read-only nach
   # /run/influence-passkey gemountet (PASSKEY_DATA_DIR).
   # Optional:
   # MCP_ALLOWED_REDIRECT_ORIGINS=https://chatgpt.com,https://chat.openai.com
   # REVIEW_BASIC_AUTH_USER=review
   # REVIEW_BASIC_AUTH_PASSWORD=<review-passwort>
   # ASSET_URL_SECRET=<hmac-secret-für-signierte-vorschau-urls>
   ```

   `MCP_BASE_URL` muss eine HTTPS-Origin ohne Pfadpräfix sein (nur lokale
   Entwicklung darf `http://localhost` verwenden). Der Zustandsordner liegt
   außerhalb von `content/` und des deployten Quellbaums, standardmäßig im
   Verzeichnis von `TOKEN_STORE_PATH` (`/var/lib/influence` im Container) bzw.
   unter `INFLUENCE_STATE_DIR`. Die Besitzerauthentifizierung nutzt
   ausschließlich den bestehenden **Passkey-Gateway** (`/auth/*`,
   `influence_session`-Cookie); es gibt kein Passwort für den MCP-OAuth-
   Consent. Der Container liest dafür `PASSKEY_DATA_DIR/session-secret`
   (read-only gemountet) und verifiziert die HMAC-signierte Passkey-Sitzung.

2. Reverse Proxy einrichten. `/mcp`, `/.well-known/*` (RFC 9728/8414),
   `/oauth/*` und bestehende `/publish/*`-Rückrufe müssen ohne vorgeschaltete
   Basic-Auth-Seite erreichbar sein; Review-UI/API/Admin bleiben eigenständig
   geschützt. Eine vollständige Beispielkonfiguration steht in
   [deploy/nginx-influence.conf.example](../deploy/nginx-influence.conf.example)
   und [ReverseProxy.md](ReverseProxy.md).

3. MCP im laufenden Review-Server aktivieren oder dediziert starten:

   ```bash
   # zusammen mit der Review-Oberfläche auf demselben Port (hinter dem Proxy)
   ./influence review serve

   # oder als eigener Prozess
   ./influence mcp serve --host 127.0.0.1 --port 3050
   ```

   Im Produktions-Compose stehen `app` und der dauerhafte Veröffentlichungs-
   Worker bereit; `./influence prod up -d` startet beide.

4. MCP-Status und OAuth-Verwaltung prüfen:

   ```bash
   ./influence mcp status
   ./influence mcp revoke-all
   ./influence mcp revoke-client --client-id <client-id>
   ```

## ChatGPT als privater Connector verbinden

Es ist keine Veröffentlichung im Marketplace erforderlich. In der
ChatGPT-Oberfläche den Entwicklermodus aktivieren und unter **Einstellungen →
Connectors / Apps → Erstellen / Benutzerdefinierter Connector** die URL

```text
https://influence.example.org/mcp
```

eintragen und als Authentifizierung **OAuth** wählen. ChatGPT ermittelt dann
automatisch:

- `/.well-known/oauth-protected-resource/mcp` (RFC 9728, pfadbewusst) mit
  `resource = https://influence.example.org/mcp`,
  `authorization_servers = ["https://influence.example.org"]` und den
  unterstützten Scopes;
- `/.well-known/oauth-authorization-server` (RFC 8414) bzw.
  `/.well-known/openid-configuration` mit Authorization-, Token-, Revocation-
  und Registration-Endpunkt;
- bei Bedarf **Dynamic Client Registration** (RFC 7591) über `/oauth/register`
  oder **Client ID Metadata Documents (CIMD)**, sofern ChatGPT eine
  HTTPS-Metadaten-URL als `client_id` verwendet.

Ein fester ChatGPT-Callback wird nicht vorausgesetzt: registrierte bzw. im
CIMD-Dokument genannte Redirect-URIs werden exakt geprüft. Für die
CIMD-Übergangsphase (SEP-3149) wertet Influence sowohl
`token_endpoint_auth_methods_supported` als auch die alte singuläre Präferenz
`token_endpoint_auth_method` aus und akzeptiert die Schnittmenge mit den
unterstützten Methoden (für CIMD `none`). Wenn du die
erlaubten Redirect-Origins einschränken willst, setze
`MCP_ALLOWED_REDIRECT_ORIGINS`; Test-Clients mit `http://localhost` werden
nur akzeptiert, wenn `MCP_ALLOW_PRIVATE_METADATA_URLS=true` ausschließlich in
lokalen Testumgebungen gesetzt ist.

Beim Autorisieren leitet Influence den Browser auf den vorhandenen
Passkey-Gateway (`/auth/login?next=…`) um. Nach der Passkey-Anmeldung kehrt der
Browser zur Consent-Seite zurück, die die signierte Passkey-Sitzung prüft und
die angefragten Scopes anzeigt. Die Freigabe ist nur mit gültiger
Passkey-Sitzung möglich; eine Registrierung bei ChatGPT oder einem
Drittanbieter gewährt allein keinen Zugriff auf Influence-Inhalte. Zum Schutz
gegen CSRF sind ein an die exakte Authorization-Anfrage gebundenes
HMAC-Consent-Token, die Passkey-Sitzung, exakte Redirect-URI, PKCE (S256),
`state` und `iss` sowie Audience/Resource (RFC 8707) verpflichtend. Der
`WWW-Authenticate`-Challenge auf `/mcp` fordert standardmäßig alle
unterstützten Scopes an.

### Scope-Modell

| Scope | Erlaubt |
| --- | --- |
| `influence.read` | Kalender, Beiträge, Blog-Artikel, QA-Berichte, Vorschauen, Jobs, Feed und Audit lesen |
| `influence.content.write` | Ideen/Beiträge/Blog-Artikel anlegen und bearbeiten, generieren, Chat-Revisionen, QA ausführen, Operationen abbrechen |
| `influence.media.write` | Assets hochladen/löschen, Bilder generieren, Vorschauen und Reels rendern |
| `influence.approve` | QA-Freigabe, Widerruf der Freigabe, Veröffentlichungsfreigabe |
| `influence.publish` | Planen, Umplanen, Abbrechen, sofort Veröffentlichen, fällige Jobs ausführen, Deployment prüfen/retry/manuell bestätigen |
| `influence.destructive` | Löschen von Beiträgen/Assets sowie explizite, begründete Overrides |

Ohne `scope`-Parameter werden bei einer neuen Autorisierung **alle**
unterstützten Scopes angefragt und nach Bestätigung erteilt; explizit
angeforderte Teilmengen bleiben möglich (z. B. Step-up mit `influence.read`).
`tools/list` liefert unabhängig vom Token-Scope **alle** Werkzeuge mit ihren
tatsächlichen Scopes in `_meta["influence/requiredScopes"]`, in
`_meta.securitySchemes` (`{ type: "oauth2", scopes: [...] }`) und im
detaillierten `_meta["influence/securityDescriptor"]`. Ruft ein Client ein Werkzeug ohne
ausreichenden Scope auf, antwortet der Server mit HTTP **403**,
`WWW-Authenticate: Bearer error="insufficient_scope", scope="…",
resource_metadata="…"` und einem JSON-RPC-Fehler, sodass ChatGPT einen
Step-up-Consent durchführen kann. Jedes Werkzeug prüft seine Scopes erneut
innerhalb der Ausführung.

Refresh-Tokens werden rotiert; die Wiederverwendung eines verbrauchten
Refresh-Tokens widerruft die gesamte Token-Familie. Zugangs- und Refresh-Tokens
werden nur als SHA-256-Hash im Zustandsordner gespeichert, niemals in Jobs,
Content-Dateien, Logs oder MCP-Antworten. `mcp revoke-all` / `revoke-client`
widerrufen sofort. Die Passage durch Neustarts ist sicher, weil der Zustand
dateibasiert und atomar gespeichert wird.

## MCP-Transport und Protokoll

- Endpunkt: `POST/GET/DELETE /mcp` (Streamable HTTP).
- Stateful Sessions mit `Mcp-Session-Id`, Protokollaushandlung durch das SDK;
  JSON-Antworten sind standardmäßig aktiviert, `GET /mcp` mit
  `Accept: text/event-stream` unterstützt SSE-Streams.
- Request-Body-Limit, Rate-Limiting und optional ein zusätzliches
  Transport-Token `MCP_CHATGPT_VERIFICATION_TOKEN` (Header
  `X-OpenAI-Verification-Token` / `X-ChatGPT-Verification-Token`) sind
  verfügbar; das Transport-Token ersetzt niemals die Nutzer-OAuth-Prüfung.
- Langlaufende Operationen (Generierung, Spezialquellen, Bilder, Rendering,
  Batch-Aktionen) werden als dauerhafte Operationen mit `operationId`
  gestartet und über `get_operation`, `list_operations`, `cancel_operation`
  und `retry_operation` verfolgt. Operationen und Ergebnisse werden im
  Zustandsordner persistiert; nach einem Neustart werden unterbrochene
  Operationen als `failed` mit klarer Fehlermeldung markiert.
- Werkzeugausgaben sind begrenzt und strukturiert; lokale absolute Pfade,
  Rohantworten der Modellanbieter, Zugangsdaten und Geheimnisse werden
  entfernt. Vorschau-URLs verweisen auf `/files/...`; bei gesetztem
  `ASSET_URL_SECRET` werden sie HMAC-signiert.

## Audit und Sicherheit

Jeder MCP-Werkzeugaufruf (auch verweigerte Scope-Versuche) wird mit Zeitpunkt,
OAuth-Prinzipal, Client-ID, Scopes, Werkzeug, Ergebnis und gekürztem Ziel im
Audit-Log `audit.log.jsonl` im Zustandsordner protokolliert. Geheimnisse,
Base64-Uploads und rohe Request-Bodies werden nicht protokolliert. Über
`list_audit_events` (Scope `influence.read`) bzw. `mcp status` sind die
letzten Einträge einsehbar.

Weitere Schutzmaßnahmen:

- Review-Routen unterstützen optionale HTTP-Basic-Auth
  (`REVIEW_BASIC_AUTH_USER`/`REVIEW_BASIC_AUTH_PASSWORD`) unabhängig vom
  MCP-OAuth.
- `/files/...` akzeptiert nur sichere Medienpfade unter
  `content/<datum>/<post-id>/...` mit erlaubten Media-Endungen; Traversal,
  `content.json`, Konfigurationsdateien und beliebige Pfade werden abgelehnt.
  Bei gesetztem `ASSET_URL_SECRET` sind öffentliche Provider-URLs signiert.
- Uploads werden auf Größe (`UPLOAD_MAX_BYTES`), MIME-Typ und bei Bildern
  zusätzlich per Sharp auf Dekodierbarkeit und Dimensionen geprüft. Formulare
  und JSON-Bodies haben harte Größenlimits.
- Rate-Limiting (`RATE_LIMIT_MAX_REQUESTS` pro `RATE_LIMIT_WINDOW_MS`) schützt
  vor Überlastung.
- `MCP_ALLOW_PRIVATE_METADATA_URLS` ist ausschließlich für lokale Tests
  gedacht; CIMD-Abrufe blockieren private/loopback/link-local Ziele und
  Redirects mit SSRF-Schutz.

## Kalender- und Content-JSON-Roundtrip

`get_plan` liefert den validierten Kalender als `{ document, revision }`.
`validate_plan({ document })` prüft denselben Dokumenttyp ohne Schreibzugriff
und meldet Domänenfehler strukturiert als `{ valid: false, errors: [...] }`
(auch bei falschen Array-Typen); der Legacy-Alias `plan` bleibt für
`validate_plan` erhalten. `save_plan({ document, expectedRevision })` validiert
mit demselben kanonischen Schema, prüft die Revision unter der Schreibsperre
atomar und liefert das gespeicherte Dokument samt neuer Revision. Eine stale
Revision oder ein ungültiges Dokument führt zu einem Fehler ohne Zustands-
änderung. Die MCP-Eingabeschemas in `tools/list` bilden die kanonischen
Kalender- und Content-Paket-Schemas ab (inklusive Arrays, verschachtelter
Objekte, Booleans und Strings) statt fehlerhafter verschachtelter Records.

Ein vollständiger Roundtrip über den OAuth-MCP-Endpunkt:

```ts
const { document, revision } = await callTool("get_plan", {})
const checked = await callTool("validate_plan", { document })
if (!checked.valid) throw new Error(JSON.stringify(checked.errors))

const week = document.wochen.find((entry) => entry.id === "2026-2027-W21")
week.redaktioneller_fokus = "Gott macht Neues möglich"
// Vorhandene IDs, übrige Wochen, optionale Blog-/Kanal-Metadaten und Arrays
// unverändert übernehmen; nur die gewünschten Felder bearbeiten.

const saved = await callTool("save_plan", {
  document,
  expectedRevision: revision
})
const reread = await callTool("get_plan", {})
// reread.revision === saved.revision und alle nicht geänderten Wochen sind gleich.
```

Für kleine Änderungen muss nicht der gesamte Jahreskalender (ca. 1,4 MB)
zurückgesandt werden. `update_week_plan` ändert atomar genau eine Woche,
geprüft gegen `expectedRevision`:

```ts
await callTool("update_week_plan", {
  date: "2026-12-28",              // beliebiges Datum innerhalb der Zielwoche
  expectedRevision: revision,
  focus: "Gott macht Neues möglich",
  postPatches: [{
    postId: "post-0141",
    theme: "Mit dem Wochenspruch in die Woche — Weihnachten ist noch nicht vorbei.",
    publicationTime: "09:00"
  }],
  newIdeas: [{
    date: "2026-12-31",
    rubric: "Abendgebet",
    title: "Abendgebet — Was ich zurücklasse. Was ich Gott anvertraue.",
    publicationTime: "18:00"
  }]
})
```

`update_week_plan` unterstützt vorhandene IDs (inklusive geplanter
Veröffentlichungszeit, Rubrik, Thema, konkreter Idee und Kanälen), neue
Ideen-Einträge mit fortlaufender ID und den Wochenfokus. Nicht betroffene
Wochen bleiben erhalten. Neue Einträge bleiben Status `Idee` und werden ohne
`scaffoldNewIdeas: true` weder als Content-Gerüst noch als generierter Inhalt
angelegt; QA-Freigabe, Veröffentlichungsfreigabe und Publishing werden nie
automatisch ausgelöst. Eine veraltete Revision oder ungültige Eingabe wird vor
dem Schreiben abgewiesen.

Das Content-Äquivalent ist `get_content_json({ postId })` →
`save_content_json({ postId, document, expectedRevision })`. Das Content-Schema
enthält skalare Root-Felder wie `id`, `status` und `needs_input` sowie
verschachtelte Arrays und optionale `blog`-/`channels`-Metadaten. Beim Speichern
werden `status` und `qa.approved` weiterhin auf sichere Arbeitsstände
zurückgesetzt; Freigabe und Veröffentlichung bleiben separaten Scopes und
Werkzeugen vorbehalten.

`get_post` liefert auch für geplante, noch nicht gescaffoldete Beiträge die
Kalendermetadaten mit `contentExists: false`, `content: null` und
`contentRevision: null`; `get_post_status` meldet denselben Zustand und
`get_qa` liefert `available: false`. Sobald ein Content-Paket existiert, sind
`content`, Revision und QA-/Freigabedetails wie bisher enthalten.

## Werkzeugreferenz

Die vollständige Abdeckungsmatrix für CLI, UI, MCP, Scopes und Tests steht in
[CAPABILITY_MATRIX.md](CAPABILITY_MATRIX.md). Kurzübersicht der Familien:

- **Discovery und Planung:** `list_weeks`, `get_week`, `list_month`,
  `search_posts`, `list_topics`, `list_calendar_events`, `get_post`,
  `get_post_status`, `get_plan`, `validate_plan`, `save_plan`,
  `update_week_plan`, `create_post_idea`, `move_post`, `delete_post`
- **Content:** `scaffold_post`, `scaffold_week`, `generate_post`,
  `generate_week`, `generate_month`, `mark_post_generated`, `update_post`,
  `get_content_json`, `save_content_json`, `transition_post_status`,
  `export_post`
- **Spezialquellen:** `generate_prayer`, `schedule_tageslosungen`,
  `schedule_kirchenjahr`, `schedule_grundrechte`
- **Chat/Revision:** `start_chat_session`, `list_chat_sessions`,
  `get_chat_session`, `send_chat_message`, `request_chat_revision`,
  `apply_chat_revision`
- **QA/Freigabe:** `run_qa_post`, `run_qa_week`, `get_qa`, `approve_post`,
  `override_approve_post`, `revoke_qa_approval`, `approve_publication`,
  `revoke_publication`
- **Assets/Medien:** `list_assets`, `upload_asset`, `delete_asset`,
  `generate_images`, `generate_images_week`, `generate_reel_images`,
  `generate_reel_images_week`, `render_post`, `render_week`, `render_reel`,
  `render_reel_week`
- **Veröffentlichung:** `list_publication_channels`,
  `list_publication_jobs`, `get_publication_job`, `preview_publication`,
  `schedule_publication`, `reschedule_publication_job`,
  `cancel_publication_job`, `duplicate_publication_job`,
  `retry_publication_job`, `publish_now`, `publish_run_due`,
  `reconcile_deployments`, `retry_deployment`, `get_deployment_status`,
  `mark_deployed_manual`, `shorten_social_text`, `get_published_feed`
- **Blog:** `get_blog_article`, `update_blog`, `update_blog_article`,
  `run_blog_qa`, `preview_blog_article`, `schedule_blog_publication`,
  `approve_blog_publication`, `get_blog_deployment_status`
- **Operationen/Audit:** `get_operation`, `list_operations`,
  `cancel_operation`, `retry_operation`, `list_audit_events`

Ein direktes Bearbeiten von `status`, `qa.approved` oder
Veröffentlichungsfreigaben über `save_content_json`/`update_post` ist nicht
möglich; diese Felder werden auf sichere Arbeitsstände zurückgesetzt und
müssen über die expliziten Freigabe-Werkzeuge mit eigenem Scope gesetzt
werden. Explizite Overrides (`override_approve_post`) verlangen zusätzlich den
Destructive-Scope, eine Begründung und werden auditiert.

## Fehlerdiagnose

- **401/404 auf `/mcp`:** Proxy prüft Basic Auth oder blockiert
  `/.well-known/*`/`/oauth/*`; `MCP_BASE_URL` muss exakt der öffentlichen
  HTTPS-Origin entsprechen. Der OAuth-Consent leitet auf `/auth/login` des
  Passkey-Gateways um; dieser Pfad muss über den Proxy erreichbar sein.
- **`invalid_client` bei CIMD:** Client-Metadaten-URL nicht erreichbar,
  falsches `client_id` im Dokument oder private IP ohne Testfreigabe.
- **`invalid_grant` nach langer Pause:** Refresh-Token abgelaufen/widerrufen;
  Connector in ChatGPT neu verbinden.
- **Werkzeug fehlt in ChatGPT:** Connector neu verbinden bzw.
  `tools/list` prüfen; alle Werkzeuge werden unabhängig vom aktuellen Scope
  gelistet, Schreibzugriffe lösen ggf. Step-up-Consent aus.
- **ChatGPT nutzt nach einem Update noch das alte Plan-/Content-Schema:**
  Connector trennen und neu verbinden (bzw. Tool-Liste im Client aktualisieren),
  damit `tools/list` die korrigierten kanonischen Schemas lädt. Zur Kontrolle
  muss bei `save_plan`/`save_content_json` das jeweilige Dokument-Schema Arrays
  (z. B. `quellen`/`wochen`) und skalare Root-Felder ausweisen; anschließend
  `get_plan` → `validate_plan` → `save_plan` → `get_plan` erneut testen.
- **MCP deaktiviert:** `MCP_ENABLED=true`, `MCP_BASE_URL` und den
  Passkey-Gateway (`PASSKEY_DATA_DIR`) konfigurieren und Prozess neu starten.

Weiterführende Referenzen (aktuellen Stand vor Produktivbetrieb prüfen):
[OpenAI Plugin Auth](https://developers.openai.com/plugins/build/auth),
[OpenAI Tool Planning](https://developers.openai.com/plugins/plan/tools),
[MCP Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization),
[MCP Specification](https://modelcontextprotocol.io/specification).
