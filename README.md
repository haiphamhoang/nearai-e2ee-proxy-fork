

Docker
```yaml
services:
  nearai-e2ee-proxy:
    image: ghcr.io/overgodofchaos/nearai-e2ee-proxy:v0.4.0
    ports:
      - "8000:8000"
    environment:
      NEARAI_API_KEY: ${NEARAI_API_KEY:?set NEARAI_API_KEY in .env}
      PROXY_API_KEY: ${PROXY_API_KEY:-}
      STRICT_TCB: ${STRICT_TCB:-false}
      VERIFY_STREAM_MODE: ${VERIFY_STREAM_MODE:-receipt-after}
      MODEL_ALLOWLIST: ${MODEL_ALLOWLIST:-}
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```
