# Architektur

## Runtime und Persistenz

Die unterstützte Runtime ist das Docker-Image aus `Dockerfile`, gesteuert über
den Host-Wrapper `./influence`. `compose.yaml` bindet den Quellbaum für die
Entwicklung nach `/app` ein und hält npm-Abhängigkeiten in einem benannten
Volume. `content/` und der Token-Speicher bleiben persistent außerhalb der
Image-Layer.

Produktionsbefehle werden ausdrücklich mit `./influence prod ...` ausgeführt.
Die Produktions-Compose-Datei bindet keinen Quellcode ein und verwendet eigene
benannte Volumes für Content und Runtime-Daten.

## Datenfluss

```text
Kirchenjahr-API
      │
      ▼
Redaktionskalender JSON
      │
      ▼
Kalender-Validator
      │
      ▼
OpenAI Content Generator
      │
      ▼
Content Package JSON
      ├──────────────┐
      ▼              ▼
Flux Generator   HTML/CSS Templates
      │              │
      └──────┬───────┘
             ▼
       Playwright Render
             │
             ▼
       Review und Freigabe
```

## Speicherstruktur

```text
content/
  2026-08-10/
    post-0001/
      content.json
      raw-openai-response.json
      qa.json
      assets/
        background-4x5.webp
        background-9x16.webp
      rendered/
        instagram-feed.png
        instagram-story.png
        facebook.png
```

## Trennung der Verantwortlichkeiten

### Kalenderdienst

Liest und validiert Planungsdaten. Kennt keine KI.

### Contentdienst

Erzeugt Plattformtexte und Kreativkonzept. Kennt keine Rendering-Details.

### Bilddienst

Erzeugt nur textfreie Motive.

### Renderdienst

Setzt typografische Gestaltung und Text zuverlässig um.

### QA-Dienst

Prüft Vollständigkeit, Datenschutz, Quellen und technische Plausibilität.

## Gemeinsame Anwendungsschicht, MCP und Blog

CLI, Review-UI, MCP-Server und Hintergrund-Worker greifen auf dieselben
Service-Funktionen, Dateisperren (`src/services/storage/file-lock.ts`),
atomaren Schreibvorgänge und Content-Revisionen zu. Der MCP-Server
(`src/services/mcp`) ist eine typisierte Werkzeugschicht über
`ApplicationService` und stellt keine Shell-, Dateisystem-, Git- oder
beliebigen HTTP-Werkzeuge bereit. Die Authentifizierung erfolgt über einen
eingebauten OAuth-2.1-Resource-/Authorization-Server (`src/services/oauth`)
mit RFC-9728/8414-Metadaten, PKCE-S256, DCR und CIMD; OAuth-Zustand, Audit,
Operations und Blog-Mappings liegen im Runtime-Zustandsordner außerhalb von
`content/` und des Quellbaums.

Blog-Artikel sind ein optionaler Bestandteil des Content-Pakets (`blog`) und
werden über einen konfigurierbaren Git-Adapter (`src/services/blog`) in ein
separates statisches Website-Repository geschrieben. Der Adapter erzeugt
deterministische Dateien/Frontmatter, committet Artikel und Medien atomar,
pusht non-force mit sicherer Wiederholung und verfolgt Deployment-Status
getrennt vom Git-Push. Geplante Jobs werden durch `PublishingService`/den
Worker mit Leases und Revisionseinbindung ausgeführt.

## Veröffentlichungsstatus und Deployment

Social-Plattformen behalten ihre bestehenden Status (`scheduled`,
`processing`, `published`, `failed`). Blog-Jobs unterscheiden zusätzlich
`pushing`, `build_pending` (`commit_pushed`/`build_pending`) und
`build_failed`; erst bestätigter Build bzw. Live-Marker oder eine explizite
manuelle Bestätigung führt zu `published`.

## Statusmodell

```text
Idee
in Arbeit
zur Prüfung
freigegeben
terminiert
veröffentlicht
verworfen
```

Nur `freigegeben` darf exportiert oder später veröffentlicht werden.

## Veröffentlichung und externe Rückrufe

Automatische Veröffentlichungen laufen über plattformspezifische Adapter. Der
Mastodon-Adapter lädt lokale Medien direkt beim Mastodon-Server hoch und legt
anschließend den Status über die Mastodon API an. Zugangstoken werden nicht in
Publikationsjobs gespeichert.

OAuth-Rückrufe und künftig weitere externe Veröffentlichungs-Endpunkte liegen
unter dem gemeinsamen Präfix `/publish/`. Für Mastodon ist der öffentliche
Rückruf `/publish/mastodon/oauth/callback`; der administrative Start-Endpunkt
liegt bewusst außerhalb dieses Präfixes unter `/admin/mastodon/oauth/start`.
Reverse-Proxy- und HTTP-Basic-Auth-Regeln können daher `/publish/*` vom Schutz
ausnehmen, während der OAuth-Start und alle zukünftigen Verwaltungs-Endpunkte
geschützt bleiben.
