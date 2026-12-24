![Influence](docs/assets/logo-wordmark.svg)

# Influence

Influence ist ein lokales, dateibasiertes Werkzeug für Redaktionsplanung,
KI-gestützte Inhaltserstellung, Bildgenerierung, Social-Media-Rendering,
Qualitätssicherung und menschliche Freigabe. Es richtet sich an kleine
Redaktionen, Gemeinden, Organisationen und Einzelpersonen, die ihre Inhalte
transparent im eigenen Projektverzeichnis verwalten möchten.

Influence veröffentlicht nichts automatisch ohne einen expliziten Freigabe-
und Veröffentlichungsworkflow. Kalender, Contentpakete, QA-Ergebnisse,
Assets, Renderings und Veröffentlichungsjobs bleiben als nachvollziehbare
Dateien unter `content/` erhalten.

## Funktionen

- Jahres- oder Themenkalender als validiertes JSON
- Gerüste und strukturierte Contentpakete für einzelne Beiträge, Wochen oder Monate
- optionale OpenAI-Generierung mit validierten JSON-Ausgaben
- Blog-Artikel als eigenständiger Content-Typ mit Markdown, Frontmatter, Medien und Quellen
- Git-basierte Veröffentlichung auf konfigurierte statische Websites (z. B. Eleventy) mit getrenntem Deployment-Status
- entfernter, OAuth-2.1-geschützter MCP-Server für ChatGPT und andere MCP-Clients
- optionale Flux/BFL-Bildgenerierung für textfreie Motive
- HTML/CSS-Rendering für Feed-, Story-, Reel- und Querformate
- QA für Pflichtfelder, Quellen, Alt-Texte, Datenschutz und Plattformlängen
- lokale Review-Oberfläche zum Bearbeiten, Prüfen, Freigeben und Exportieren
- Chat-gestützte Revisionen strukturierter Beiträge
- optionale Reels mit ffmpeg und Voiceover
- Veröffentlichungsqueue mit Plattformadaptern und Retry-Historie

## Voraussetzungen

- Docker mit Docker Compose v2
- optional API-Zugänge für OpenAI, Flux/BFL und die gewünschten Plattformen

## Installation

```bash
cp config/.env.example config/.env
```

Die Anwendung läuft über den Docker-Wrapper `./influence`. Das Image enthält
Node 24, Chromium, ffmpeg und die npm-Abhängigkeiten.

Anschließend `config/.env` ausfüllen. Die vollständige, kommentierte
Variablenliste steht in [config/.env.example](config/.env.example). Geheimnisse
gehören ausschließlich in diese lokale Datei oder in die Prozessumgebung; sie
dürfen nicht committed oder in Logs/Payloads gespeichert werden.

Für den ersten eigenen Kalender kann
[examples/content-plan.empty.json](examples/content-plan.empty.json) kopiert
und anschließend mit Wochen und Beiträgen befüllt werden:

```bash
cp examples/content-plan.empty.json content/content-plan.json
./influence calendar validate content/content-plan.json
```

## Schnellstart

```bash
./influence up -d
./influence calendar validate content/content-plan.json
./influence content scaffold --post-id post-0001
./influence review serve --port 3040
```

Die Oberfläche ist danach unter `http://127.0.0.1:3040/` erreichbar.
Im eigenen Betrieb sollte der Review-Server zusätzlich durch HTTP Basic Auth
oder eine gleichwertige Reverse-Proxy-Regel geschützt werden. Er ist damit
nicht als frei öffentlich zugängliche Oberfläche gedacht.

## Konfiguration und Branding

Persönliche oder organisationsbezogene Angaben werden nicht im Quellcode
vorausgesetzt. Verwende insbesondere `BRAND_NAME`, `BRAND_WEBSITE`,
`SOURCE_MARK` und `IMAGE_CREDITS`. `PUBLIC_BASE_URL` muss gesetzt werden, wenn
externe Plattformen auf gerenderte Assets zugreifen sollen. Plattformen werden
nur aktiviert, wenn ihre Zugangsdaten vollständig und rechtlich zulässig
konfiguriert sind.

### Instagram- und Threads-Tokens

Für Instagram und Threads wird die erste Verbindung einmalig über den
jeweiligen OAuth-Dialog hergestellt. Die Start-URLs sind:

- `https://<PUBLIC_BASE_URL>/admin/instagram/oauth/start`
- `https://<PUBLIC_BASE_URL>/admin/threads/oauth/start`

Nach erfolgreicher Verbindung speichert Influence die Zugangsdaten mit ihrer
Gültigkeitszeit außerhalb von `content/` und des deployten Quellbaums in
`TOKEN_STORE_PATH` (standardmäßig `../influence-runtime/tokens.json`). Gültige
Long-Lived-Tokens werden während des normalen
Publishings automatisch vor Ablauf erneuert und atomar gespeichert. Tokens,
die bereits abgelaufen oder widerrufen sind, können vom Anbieter nicht
automatisch wiederhergestellt werden; dann muss der jeweilige OAuth-Dialog
einmal erneut gestartet werden. Zugangstokens werden weder auf der
Erfolgsseite noch in Logs ausgegeben.

## Typischer Workflow

1. Redaktionsplan anlegen und validieren.
2. Beiträge scaffolden oder aus Kalenderdaten erzeugen.
3. Texte, Quellen, Bildkonzepte und Alt-Texte in der Review-Oberfläche prüfen.
4. QA ausführen und kritische Befunde klären.
5. Bilder und Social-Grafiken erzeugen oder eigene Assets hochladen.
6. Ergebnis redaktionell freigeben.
7. Optional Veröffentlichungsjobs planen, Vorschauen prüfen und `publish run`
   ausdrücklich ausführen.

## Dokumentation

- [Admin.md](docs/Admin.md) – Installation, Konfiguration, Sicherheit, Betrieb und Plattformzugänge
- [MCP.md](docs/MCP.md) – Remote-MCP-Server, OAuth 2.1, Scopes und ChatGPT-Connector
- [Blog.md](docs/Blog.md) – Blog-Contentmodell, Git-Adapter, Mapping und Deployment-Status
- [CAPABILITY_MATRIX.md](docs/CAPABILITY_MATRIX.md) – Paritätsmatrix CLI / Review-UI / MCP / Scopes / Tests
- [ReverseProxy.md](docs/ReverseProxy.md) – Betrieb hinter nginx/Caddy mit getrenntem Schutz für Review-UI und MCP/OAuth
- [Benutzer.md](docs/Benutzer.md) – Arbeit in der Review-Oberfläche
- [CLI.md](docs/CLI.md) – vollständige Kommandoübersicht und Beispiele
- [ARCHITECTURE.md](build/ARCHITECTURE.md) – Datenfluss und technische Grenzen
- [PROMPTS.md](build/PROMPTS.md) – redaktionelle und bildbezogene Promptregeln
- [CODEX_PLAN.md](build/CODEX_PLAN.md) – historischer Implementierungsplan und bekannte Ausbauideen

## Entwicklung

```bash
./influence typecheck
./influence test
./influence lint
```

`content/` und der Token-Speicher bleiben auf dem Host persistent. `./influence
prod ...` verwendet eine getrennte Produktions-Compose-Datei ohne
Quellcode-Bind-Mounts.

## Releases

Commits sollten Conventional-Commit-Präfixe wie `feat:`, `fix:`, `docs:` oder
`chore:` verwenden. Ein lokaler Release-Lauf aktualisiert `package.json`,
`package-lock.json` und [CHANGELOG.md](CHANGELOG.md), erzeugt einen Git-Tag und
einen Release-Commit:

```bash
npm run release
# oder beim ersten Release:
npm run release:first
```

Der Befehl pusht weder Commits/Tags noch veröffentlicht er automatisch bei npm.
Nach Prüfung können Commit, Tag und gegebenenfalls ein GitHub-/npm-Release
separat veröffentlicht werden. `standard-version` ist bewusst nur ein lokales
Release-Werkzeug.

Die Tests verwenden Mocks für externe Dienste. Für echte API-Aufrufe und
öffentliche Veröffentlichungen sind eigene Konten, aktuelle Providerregeln,
Datenschutzprüfung und manuelle Tests erforderlich.

## MCP, Blog und Hintergrundbetrieb

Der MCP-Server ist standardmäßig deaktiviert und wird mit `MCP_ENABLED=true`,
`MCP_BASE_URL` (HTTPS-Origin) und dem vorhandenen Passkey-Gateway
(`PASSKEY_DATA_DIR` für das signierte Passkey-Sitzungsgeheimnis) aktiviert. Er läuft auf
Wunsch im Review-Server (`/mcp`, `/oauth/*`, `/.well-known/*`) oder dediziert
über `./influence mcp serve`. Eine vollständige Anleitung inklusive
ChatGPT-Connector, OAuth-Scopes und Reverse-Proxy-Regeln steht in
[docs/MCP.md](docs/MCP.md).

Der Git-basierte Blog-Adapter ist standardmäßig deaktiviert (`BLOG_ENABLED=false`).
Alle Pfade, Branches, Templates, Credential-Verweise und optionalen Build-
oder Status-Endpunkte sind konfigurierbar; es sind keine Domain, kein Repository
und keine Zugangsdaten fest verdrahtet. Details stehen in [docs/Blog.md](docs/Blog.md).

Der dauerhafte Veröffentlichungs-Worker läuft im Produktions-Compose als
eigener Service (`worker`) oder manuell über:

```bash
./influence publish worker --interval 60
```

Er führt fällige Social- und Blog-Jobs mit Dateisperren/Leases idempotent aus
und gleicht ausstehende Blog-Deployments ab. Ein erfolgreicher Git-Push wird
erst nach bestätigtem Build/Deployment bzw. expliziter manueller Bestätigung
als veröffentlicht geführt.

## Daten, Rechte und Verantwortung

Die mitgelieferten Fonts, Bilder, Losungen und sonstigen Beispieldaten können
eigenen Lizenzbedingungen unterliegen. Vor einer Weitergabe müssen ihre Rechte
und die Rechte aller zusätzlich verwendeten Quellen geprüft werden. Besonders
Bibelübersetzungen, Liedtexte, Personenfotos, Gemeindemeldungen und
personenbezogene Daten dürfen nicht ungeprüft veröffentlicht werden.

Influence ist freie Software unter der [GNU General Public License, Version 3
oder höher](LICENSE).
