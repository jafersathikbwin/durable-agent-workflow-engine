install:
	npm install
up:
	docker compose up -d --build
down:
	docker compose down
check:
	npm run lint && npm run format:check && npm run typecheck && npm test
example:
	npm run ticket
chaos:
	DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres npm run chaos
load:
	DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres npm run load
