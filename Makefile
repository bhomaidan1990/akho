.PHONY: up install down logs ps smoke validate-inference

up:
	./scripts/up.sh $(COMPOSE_ARGS)

install: up smoke

down:
	./scripts/down.sh $(COMPOSE_ARGS)

logs:
	docker compose $(COMPOSE_ARGS) logs -f

ps:
	docker compose $(COMPOSE_ARGS) ps

smoke:
	curl -fsS http://127.0.0.1:$${AKHO_PORT:-8090}/healthz
	curl -fsS http://127.0.0.1:$${AKHO_PORT:-8090}/ > /dev/null
	curl -fsS http://127.0.0.1:$${AKHO_FRONTEND_PORT:-8091}/ > /dev/null
	curl -fsS -H 'Origin: http://127.0.0.1:8090' 'http://127.0.0.1:$${AKHO_PORT:-8090}/api/folders?path=/etc' | grep -q '"name":"passwd"'
	@echo smoke-ok

validate-inference:
	python3 scripts/validate-inference-compose.py
