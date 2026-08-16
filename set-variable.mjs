// Set Railway service variables via GraphQL, clean UTF-8 (no BOM).
const token = process.env.RAILWAY_TOKEN
const [projectId, serviceId, envId, key, value] = process.argv.slice(2)

const mutation = `
mutation VariableUpsert($input: VariableUpsertInput!) {
  variableUpsert(input: $input)
}
`
const res = await fetch('https://backboard.railway.com/graphql/v2', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    query: mutation,
    variables: { input: { projectId, serviceId, environmentId: envId, name: key, value } },
  }),
})
const json = await res.json()
if (json.errors) {
  console.error('ERROR:', JSON.stringify(json.errors))
  process.exit(1)
}
console.log('OK:', JSON.stringify(json.data))
