.PHONY: up down check test typecheck demo dev install db-ui psql

## Run the whole stack in Docker: web on :8080, API on :3000.
up:
	docker compose up --build -d --wait
	@echo "\n  Patient app:   http://localhost:8080\n  Reception:     http://localhost:8080/#/reception\n  API:           http://localhost:3000/healthz\n"

down:
	docker compose down

install:
	npm ci

## Install, typecheck and run all tests (needs Docker for Postgres).
check: install
	docker compose up -d --wait postgres redis
	npm run typecheck
	npm test
	npm run build

test:
	docker compose up -d --wait postgres
	npm test

typecheck:
	npm run typecheck

## 200 concurrent bookings on one freed slot. Needs the API running (make up).
demo:
	npm run demo

## Local dev with hot reload (API on :3000, web on :5173).
dev:
	docker compose up -d --wait postgres redis
	npx --yes concurrently -n api,web "npm run dev:api" "npm run dev:web"

## Database viewer (Adminer) at http://localhost:8081
db-ui:
	docker compose --profile tools up -d adminer
	@echo "\n  Adminer: http://localhost:8081/?pgsql=postgres&username=clinic&db=clinic\n  System: PostgreSQL   Server: postgres   User: clinic   Password: clinic   Database: clinic\n"

## psql shell inside the Postgres container
psql:
	docker compose exec postgres psql -U clinic clinic
