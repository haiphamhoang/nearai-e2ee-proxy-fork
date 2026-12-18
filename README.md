# nearai-e2ee-proxy

A local OpenAI-compatible proxy for [NEAR.AI](https://near.ai) confidential inference. It verifies the enclave's hardware attestation, encrypts every request end-to-end (E2EE v4) to the attested model key, and checks the signed receipt on each response - NEAR.AI never sees your prompts. Only Confidential TEE models are exposed.

## Quick restart
```shell
curl -fsSLO https://raw.githubusercontent.com/overgodofchaos/nearai-e2ee-proxy/latest/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/overgodofchaos/nearai-e2ee-proxy/latest/.env.example
cp .env.example .env    # set NEARAI_API_KEY and PROXY_API_KEY
docker compose up -d
```

Docker
```yaml
services:
  nearai-e2ee-proxy:
    image: ghcr.io/overgodofchaos/nearai-e2ee-proxy:latest
    ports:
      - "${OUT_HOST:-0.0.0.0}:${OUT_PORT:-8000}:${PORT:-8000}"
    environment:
      NEARAI_API_KEY: ${NEARAI_API_KEY:?set NEARAI_API_KEY in .env}
      PROXY_API_KEY: ${PROXY_API_KEY:-}
      STRICT_TCB: ${STRICT_TCB:-false}
      VERIFY_STREAM_MODE: ${VERIFY_STREAM_MODE:-receipt-after}
      MODEL_ALLOWLIST: ${MODEL_ALLOWLIST:-}
      WARM_MODELS: ${WARM_MODELS:-}
      WARM_INTERVAL_MS: ${WARM_INTERVAL_MS:-900000}
      PREFLIGHT_RETRY_BUDGET_MS: ${PREFLIGHT_RETRY_BUDGET_MS:-60000}
    restart: unless-stopped
    stop_grace_period: 10s
    init: true
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```
