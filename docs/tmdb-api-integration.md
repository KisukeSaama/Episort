# TMDB through Janus

The Electron main process uses the TMDB v3 Janus route `/gateway/tmdb-v3/` for connection checks, series and movie searches, identities, seasons and episode groups. `desktop/tmdb/client.ts` owns the HTTP requests.

## Configuration and credentials

`assets/janus-client.properties` supplies the three official caller values. The package carries it as a resource outside the renderer bundle.

- `JANUS_URL`
- `JANUS_APPLICATION_ID`
- `JANUS_API_KEY`

Process variables take precedence over a repository-local `.env`, followed by the bundled values. The caller key is intentionally bundled. The operator manages its authorized routes, monitoring, rotation and revocation in Janus. The TMDB upstream credential stays in the Janus vault.

The client sends `X-Janus-Application-Id` and `X-Janus-Api-Key` with metadata GET requests. It disables redirects and uses a 40-second HTTP timeout. The renderer receives metadata and sanitized errors. SSH authentication stays within the SFTP client.

## Matching and metadata

The TMDB connection check requests `/authentication` and requires a successful result. Searches use English responses and the index selected for the group. Unknown groups can search both series and films. An unambiguous exact title match can fill the group automatically. For ambiguous results the user selects the identity by title, numeric ID or TMDB URL.

Series details fetch the episode-group index with `append_to_response`. Aired seasons are loaded in batches of up to twenty and missing appended seasons are requested individually. Alternative groups are loaded by their exact group ID. Specials keep season zero. Absolute groups flatten regular episodes across TMDB's ordered groups. DVD and other grouped orders use the positions supplied by TMDB. Numeric episode IDs support manual row assignment.

## Quota and diagnostics

The client paces up to six in-flight requests and uses returned quota headers to space new calls. A Janus `Retry-After` response pauses further requests to that client until the interval expires. Janus owns upstream retries, caching, credentials and rate enforcement.

Errors show the HTTP status, safe correlation ID and retry delay when available. They omit response bodies and credentials. Settings shows the approved TMDB logo and attribution. The candidate picker exposes the canonical TMDB link and loads poster images from the TMDB image CDN.
