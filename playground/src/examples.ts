/** What people can pick to start from. All but the first are files of test/corpus/schemas */
export const EXAMPLES: {id: string; label: string; file: string}[] = [
  {id: 'order', label: 'Order', file: 'src/starter.json'},
  {id: 'github-action', label: 'GitHub Action', file: '../test/corpus/schemas/schemastore-github-action.json'},
  {id: 'compose', label: 'Docker Compose', file: '../test/corpus/schemas/compose-spec.json'},
  {id: 'prettier', label: 'Prettier config', file: '../test/corpus/schemas/schemastore-prettierrc.json'},
  {id: 'openapi', label: 'OpenAPI 3.0', file: '../test/corpus/schemas/openapi-3.0-meta.json'},
  {
    id: 'kubernetes',
    label: 'Kubernetes Deployment (600 KB)',
    file: '../test/corpus/schemas/kubernetes-deployment-v1.30.json',
  },
]
