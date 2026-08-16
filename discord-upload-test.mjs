// Upload multiple produced files to a Discord channel (mirrors bridge logic).
const token = process.env.DISCORD_BOT_TOKEN
const channelId = process.argv[2]
const dir = process.argv[3]
const { readFileSync, readdirSync, statSync } = await import('node:fs')
const { basename, join } = await import('node:path')

function snapshot(root) {
  const map = new Map()
  const walk = (d) => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(d, e.name)
      try {
        if (e.isDirectory()) walk(full)
        else if (e.isFile()) map.set(full, statSync(full).mtimeMs)
      } catch {}
    }
  }
  walk(root)
  return map
}
const before = snapshot(dir)
// simulate: agent creates one more file
const { writeFileSync } = await import('node:fs')
writeFileSync(join(dir, 'extra.txt'), 'extra file')
const after = snapshot(dir)
const changed = []
for (const [p, m] of after) if (before.get(p) !== m) changed.push(p)

const form = new FormData()
for (let i = 0; i < changed.length; i++) {
  form.append(`files[${i}]`, new Blob([readFileSync(changed[i])]), basename(changed[i]))
}
form.append('payload_json', JSON.stringify({ content: `📎 產出的檔案（${changed.length}）` }))
const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
  method: 'POST',
  headers: { Authorization: `Bot ${token}` },
  body: form,
})
const json = await res.json()
if (!res.ok) { console.error('FAIL', res.status, JSON.stringify(json)); process.exit(1) }
console.log('OK files:', changed.length, 'attachments:', json.attachments.length)
