// Query deployment instances and service info for failure details.
const token = process.env.RAILWAY_TOKEN
const deploymentId = process.argv[2]
const query = `
query {
  deployment(id: "${deploymentId}") {
    id status
    instances { edges { node { id status createdAt updatedAt } } }
    service { id name }
  }
}
`
const res = await fetch('https://backboard.railway.com/graphql/v2', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ query }),
})
const json = await res.json()
if (json.errors) { console.error(JSON.stringify(json.errors, null, 2)); process.exit(1) }
console.log(JSON.stringify(json.data.deployment, null, 2))
