/** What people can pick to start from. Those that aren't in this folder are in test/corpus/schemas */
export const EXAMPLES: {id: string; label: string; file: string}[] = [
  {id: 'order', label: 'Order', file: 'src/starter.json'},
  {id: 'petstore', label: 'API (OpenAPI)', file: 'src/petstore.yaml'},
  {id: 'github-action', label: 'GitHub Action', file: '../test/corpus/schemas/schemastore-github-action.json'},
  {id: 'compose', label: 'Docker Compose', file: '../test/corpus/schemas/compose-spec.json'},
  {id: 'prettier', label: 'Prettier config', file: '../test/corpus/schemas/schemastore-prettierrc.json'},
  {id: 'openapi', label: 'Schema of OpenAPI 3.0 itself', file: '../test/corpus/schemas/openapi-3.0-meta.json'},
  {
    id: 'kubernetes',
    label: 'Kubernetes Deployment (600 KB)',
    file: '../test/corpus/schemas/kubernetes-deployment-v1.30.json',
  },
]
