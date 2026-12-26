# Benchmark fixtures

Real-world schemas for the [benchmark](../README.md), kept here so that it always compiles the same bytes and never needs the network. They are exact copies, so don't reformat them.

All were fetched on 2026-08-28 and are licensed Apache-2.0.

| file | what it is | source |
|---|---|---|
| `tsconfig.json` | schema for `tsconfig.json` files | [SchemaStore](https://github.com/SchemaStore/schemastore/blob/master/src/schemas/json/tsconfig.json) |
| `github-workflow.json` | schema for GitHub Actions workflows | [SchemaStore](https://github.com/SchemaStore/schemastore/blob/master/src/schemas/json/github-workflow.json) |
| `kubernetes-definitions-v1.30.0.json` | every Kubernetes v1.30.0 API object | [kubernetes-json-schema](https://github.com/yannh/kubernetes-json-schema/blob/master/v1.30.0-standalone/_definitions.json), generated from the Kubernetes OpenAPI spec |
