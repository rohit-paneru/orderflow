.PHONY: test run docker-build docker-run kustomize-dev kustomize-prod tf-validate

test:
	cd app && npm test

run:
	cd app && ENABLE_CHAOS=true node src/server.js

docker-build:
	docker build -t orderflow-service:local ./app

docker-run:
	docker run --rm -p 8080:8080 -e ENABLE_CHAOS=true orderflow-service:local

kustomize-dev:
	kubectl kustomize gitops/k8s/overlays/dev

kustomize-prod:
	kubectl kustomize gitops/k8s/overlays/prod

tf-validate:
	cd infra/terraform && terraform fmt -check -recursive && terraform init -backend=false && terraform validate
