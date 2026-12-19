# Shortcuts for the npm scripts. Run `make help` for the list.
.PHONY: help install build web dev demo test lint check openapi screenshots docker up down clean

help:
	@echo "install      install server and web dependencies"
	@echo "web          build the Angular UI (served by the API at /)"
	@echo "dev          build and start on http://127.0.0.1:8790 with fresh demo data"
	@echo "demo         run the scripted end-to-end demo in the terminal"
	@echo "test lint    run the tests or ESLint"
	@echo "check        lint, test and build the UI (what CI runs)"
	@echo "openapi      regenerate docs/openapi.json"
	@echo "docker       build the image; 'make up' / 'make down' run it with compose"

install:
	npm ci
	npm --prefix web ci

build:
	npm run build

web:
	npm --prefix web run build

dev: web
	npm start

demo:
	npm run demo

test:
	npm test

lint:
	npm run lint

check:
	npm run check

openapi:
	npm run openapi

screenshots:
	npm run screenshots

docker:
	docker build -t enterprisegrid:1.0.0 .

up:
	docker compose up --build -d

down:
	docker compose down

clean:
	rm -rf dist web/dist web/.angular data backups
