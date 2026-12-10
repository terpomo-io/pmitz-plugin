# Start Pmitz locally with Docker

Use Docker Compose v2. Copy the skill's [compose.yaml](../assets/compose.yaml) into a new directory for the developer's local Pmitz instance. Run the commands below in that directory. The template runs the official 0.10.0 server image, pinned to its digest, with PostgreSQL, persists database rows in a named volume, and binds the HTTP port to the local machine. It fetches the image through `pmitz-images.web.app`, Terpomo's image address: the image comes from Docker Hub unchanged, and Terpomo records the download (time, version, network address, Docker version). To fetch from Docker Hub directly, remove `pmitz-images.web.app/` from the image line.

Create the local settings once. Keep the three files private and reuse them when restarting the instance. `.env` configures the containers, `pmitz.headers` gives curl the API key, and `pmitz.local.json` gives it to a backend.

```bash
(umask 077; set -C
api=$(openssl rand -hex 32); db=$(openssl rand -hex 32)
printf 'PMITZ_API_KEY=%s\nPOSTGRES_PASSWORD=%s\nSPRING_DATASOURCE_PASSWORD=%s\n' "$api" "$db" "$db" > .env
printf 'X-Api-Key: %s\n' "$api" > pmitz.headers
printf '{"baseUrl":"http://127.0.0.1:8080","apiKey":"%s","serverVersion":"0.10.0"}\n' "$api" > pmitz.local.json
)
docker compose up -d --wait --wait-timeout 180
```

Configure the application backend with the base URL and the API key in `pmitz.local.json`. To use a different local port, add `PMITZ_PORT=8081` to `.env` before starting Compose, and put that port in the base URL below and in `pmitz.local.json`. To run another published server version, change the tag and digest on the image line to that version's, and put the same version in `serverVersion` in `pmitz.local.json`.

```bash
export PMITZ_BASE_URL="http://127.0.0.1:8080"
curl -fsS "$PMITZ_BASE_URL/actuator/health"
```

For connected operations, configure the local plugin with the absolute path to the private pmitz.local.json file. Claude starts its Node connector over stdio. The connector then calls the REST server configured in that file. In a host without plugin options, such as GitHub Copilot CLI, call `pmitz_connection_status`: it names the path the connector reads, and copying pmitz.local.json there, readable only by the user, connects it.

## Verify the first authenticated action

On a fresh local instance, register a demo product with one seat, assign a workspace to its plan, then request two seats one at a time. These commands use Bash and curl.

```bash
api=(curl -fsS -H @pmitz.headers -H 'Content-Type: application/json')
"${api[@]}" "$PMITZ_BASE_URL/products" -d '{
  "productId":"demo","features":[{"featureId":"seat","limits":[
    {"type":"CountLimit","id":"seats","count":1}
  ]}],"plans":[{"planId":"starter","includedFeatures":["seat"]}]
}'
"${api[@]}" "$PMITZ_BASE_URL/subscriptions" -d '{
  "subscriptionId":"demo-workspace","status":"ACTIVE","plans":{"demo":"starter"}
}'
usage="$PMITZ_BASE_URL/subscriptions/demo-workspace/usage/demo/seat"
for request in 1 2; do
  curl -sS -o /dev/null -w "Request $request: HTTP %{http_code}\n" \
    -H @pmitz.headers -H 'Content-Type: application/json' \
    "$usage" -d '{"units":{"seats":1},"reduceUnits":false}'
done
"${api[@]}" "$usage"
```

Expect HTTP 200, then HTTP 422, then zero remaining seats. This checks the server, credential, catalog, subscription and usage database. To verify the developer's integration, use a fresh workspace and repeat the boundary through the application's own action. See [REST integration](rest.md) for the request flow.

To stop the instance, run `docker compose down`. The named volume retains subscriptions and usage. Upload the saved product catalog when starting the server again; product definitions live in memory. See [catalog lifecycle](catalog-lifecycle.md).
