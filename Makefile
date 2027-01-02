AKHO_PORT ?= 8090
AKHO_FRONTEND_PORT ?= 8091
.PHONY: up install down logs ps smoke validate-inference validate-inference-auth check-pins bump-pins verify-slug check-parents

up:
	./scripts/up.sh $(COMPOSE_ARGS)

install: up smoke

down:
	./scripts/down.sh $(COMPOSE_ARGS)

logs:
	docker compose $(COMPOSE_ARGS) --profile legacy-ollama --profile bundled-llamarack --profile bundled-llamarack-gpu logs -f

ps:
	docker compose $(COMPOSE_ARGS) --profile legacy-ollama --profile bundled-llamarack --profile bundled-llamarack-gpu ps

smoke:
	curl -fsS http://127.0.0.1:$(AKHO_PORT)/healthz
	curl -fsS http://127.0.0.1:$(AKHO_PORT)/ > /dev/null
	curl -fsS http://127.0.0.1:$(AKHO_FRONTEND_PORT)/ > /dev/null
	curl -fsS -H 'Origin: http://127.0.0.1:$(AKHO_PORT)' 'http://127.0.0.1:$(AKHO_PORT)/api/folders?path=/etc' | grep -q '"name":"passwd"'
	@echo smoke-ok

validate-inference:
	python3 scripts/validate-inference-compose.py

# Requires the inference deployment and its credentials in the caller's environment.
# The check runs in a short-lived container on the private network; it makes no
# inference or delegation requests and never prints credentials.
validate-inference-auth:
	sh scripts/validate-inference-auth.sh

check-pins:
	python3 scripts/check-component-pins.py --verify-remote

# Usage: make bump-pins PINS="backend=<sha> frontend=<sha>"
bump-pins:
	python3 scripts/bump-component-pins.py $(PINS)

# Usage: make verify-slug NEW=<slug> OLD=<slug> [DISCOVERY=models.json] [DISCOVERY_URL=url] [UUID=uuid] [ENDPOINT=url]
verify-slug:
	python3 scripts/verify-instance-slug.py --new-slug $(NEW) --old-slug $(OLD) $(if $(DISCOVERY),--discovery-json $(DISCOVERY),) $(if $(DISCOVERY_URL),--discovery-url $(DISCOVERY_URL),) $(if $(UUID),--expected-uuid $(UUID),) $(if $(ENDPOINT),--expected-endpoint $(ENDPOINT),)

check-parents:
	python3 scripts/check-parent-programmes.py $(ARGS)
