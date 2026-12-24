# Betrieb hinter einem Reverse Proxy

Influence ist für den Betrieb hinter einem TLS-terminierenden Reverse Proxy
(z. B. nginx oder Caddy) vorgesehen. Der MCP-Server und die OAuth-Endpunkte
müssen öffentlich erreichbar sein, die Review-Oberfläche/API/Admin-Routen
bleiben separat geschützt.

## Pflichtregeln

| Pfad | Zugriff |
| --- | --- |
| `POST/GET/DELETE /mcp` | öffentlich erreichbar (OAuth Bearer im Endpunkt); kein vorgeschaltetes Basic Auth |
| `/.well-known/oauth-protected-resource*` | öffentlich erreichbar |
| `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` | öffentlich erreichbar |
| `/oauth/*` (authorize, token, register, revoke) | öffentlich erreichbar |
| `/publish/*` | öffentlich für bestehende Provider-OAuth-Rückrufe |
| `/api/*`, `/posts/*`, `/weeks/*`, `/publication-queue`, `/admin/*`, `/` | durch Basic Auth/SSO/Netzwerkregeln geschützt |

Setze zusätzlich `REVIEW_BASIC_AUTH_USER` und `REVIEW_BASIC_AUTH_PASSWORD`, wenn
die Review-Oberfläche auch ohne vorgeschalteten Proxy geschützt sein soll.
Wenn Basic Auth aktiv ist und externe Social-Plattformen gerenderte Bilder
unter `/files/...` abrufen müssen, setze `ASSET_URL_SECRET`, damit Influence
signierte öffentliche Asset-URLs erzeugt und unsignierte Fremdzugriffe
ablehnt. `/files/...` akzeptiert ausschließlich Medienpfade unter
`content/<datum>/<post-id>/...` und niemals beliebige Dateien, JSON-Dokumente
oder Traversal-Pfade.

## Beispiel nginx

Eine vollständige Vorlage mit TLS-Platzhaltern und Websocket/SSE-freundlichen
Einstellungen liegt unter
[deploy/nginx-influence.conf.example](../deploy/nginx-influence.conf.example).
Wichtige Ausschnitte:

```nginx
client_max_body_size 30m;

location = /mcp {
  proxy_pass http://127.0.0.1:3040;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto https;
  proxy_buffering off;
  proxy_read_timeout 300s;
}

location ^~ /.well-known/ { proxy_pass http://127.0.0.1:3040; proxy_set_header Host $host; }
location ^~ /oauth/       { proxy_pass http://127.0.0.1:3040; proxy_set_header Host $host; }
location ^~ /publish/     { proxy_pass http://127.0.0.1:3040; proxy_set_header Host $host; }

location / {
  auth_basic "Influence Review";
  auth_basic_user_file /etc/nginx/influence.htpasswd;
  proxy_pass http://127.0.0.1:3040;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto https;
  proxy_buffering off;
}
```

Passe Port, Domain und Zertifikatspfade an deine Umgebung an. Influence prüft
die tatsächlichen Bearer-Tokens, Scopes, Redirect-URIs und Owner-Zustimmung
selbst; die Proxy-Regeln sind eine zusätzliche Schicht und ersetzen keine
OAuth-Autorisierung.

## Reihenfolge der Inbetriebnahme

1. `MCP_ENABLED=true`, `MCP_BASE_URL=https://<domain>`,
   `MCP_OWNER_PASSWORD` und ggf. `ASSET_URL_SECRET` in `config/.env` setzen.
2. Review/MCP-Prozess hinter dem Proxy starten (`./influence review serve`
   oder dediziert `./influence mcp serve ...`).
3. `curl -i https://<domain>/.well-known/oauth-protected-resource/mcp` und
   `curl -i https://<domain>/.well-known/oauth-authorization-server` prüfen.
4. `curl -i -X POST https://<domain>/mcp -H 'Accept: application/json,
   text/event-stream' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'`
   muss eine `401` mit `WWW-Authenticate` liefern (nicht eine HTML-Basic-Auth-
   Seite des Proxys).
5. ChatGPT-Connector mit `https://<domain>/mcp` verbinden, Consent-Seite mit
   Owner-Passwort abschließen, Werkzeuge testen.
6. Nur wenn der Connector sauber funktioniert, optional Blog-Konfiguration und
   Veröffentlichungen aktivieren; Live-Veröffentlichungen nur nach ausdrücklicher
   Freigabe.
