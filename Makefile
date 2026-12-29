.PHONY: up down logs ps smoke

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f

ps:
	docker compose ps

smoke:
	curl -fsS http://127.0.0.1:$${AKHO_PORT:-8090}/healthz
	curl -fsS http://127.0.0.1:$${AKHO_PORT:-8090}/ > /dev/null
	curl -fsS http://127.0.0.1:$${AKHO_FRONTEND_PORT:-8091}/ > /dev/null
	@echo smoke-ok
