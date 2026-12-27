// Genera la tarjeta de actividad del perfil con repositorios públicos y privados.
// Los nombres de los privados no deben aparecer en el SVG, los logs ni los errores.
// Uso: GH_TOKEN=... node scripts/generar-actividad.mjs <usuario> <salida.svg>
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const [login, output] = process.argv.slice(2)
if (!login || !output) throw new Error('Uso: node scripts/generar-actividad.mjs <usuario> <salida.svg>')
if (!process.env.GH_TOKEN) throw new Error('Falta GH_TOKEN con acceso a los repositorios privados')

const DAY = 86_400_000
const today = Date.parse(new Date().toISOString().slice(0, 10))
const start = today - 364 * DAY
const iso = time => new Date(time).toISOString().slice(0, 10)

async function get(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) })
    if (response.ok) return response
    const retryable = [403, 429].includes(response.status) || response.status >= 500
    if (!retryable || attempt === 4) {
      throw Object.assign(new Error(`GitHub devolvió ${response.status}`), { status: response.status })
    }
    await new Promise(resolve => setTimeout(resolve, response.status >= 500 ? 2_000 : 60_000))
  }
}

async function api(path, params = {}) {
  const url = `https://api.github.com${path}?${new URLSearchParams(params)}`
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GH_TOKEN}` }
  return (await get(url, headers)).json()
}

// La página pública muestra lo mismo que ve cualquier visitante del perfil.
async function fetchDailyCounts() {
  const page = await get(`https://github.com/users/${login}/contributions`, { 'Accept-Language': 'en-US' })
  const html = await page.text()
  const dateById = new Map()
  for (const [cell] of html.matchAll(/<td\b[^>]*data-date=[^>]*>/g)) {
    dateById.set(cell.match(/\bid="([^"]+)"/)[1], cell.match(/data-date="([^"]+)"/)[1])
  }
  const counts = new Map()
  for (const [, id, value] of html.matchAll(/<tool-tip\b[^>]*\bfor="([^"]+)"[^>]*>\s*(No|[\d,]+) contribution/g)) {
    if (dateById.has(id)) counts.set(dateById.get(id), value === 'No' ? 0 : Number(value.replaceAll(',', '')))
  }
  return Array.from({ length: 365 }, (_, i) => {
    const key = iso(start + i * DAY)
    if (!counts.has(key)) throw new Error(`Falta la actividad del ${key}`)
    return counts.get(key)
  })
}

// Se leen de cada repositorio porque la búsqueda global de commits agota su límite enseguida.
async function fetchCommits(repos) {
  const found = new Map()
  const queue = repos.filter(r => !r.fork && Date.parse(r.pushed_at) >= start)
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let repo; (repo = queue.shift());) {
      for (let page = 1; ; page++) {
        const batch = await api(`/repos/${repo.full_name}/commits`, {
          author: login, since: iso(start) + 'T00:00:00Z', per_page: 100, page,
        }).catch(error => {
          if (error.status === 409) return [] // repositorio vacío
          throw error
        })
        for (const { sha, commit } of batch) {
          if (Date.parse(commit.author.date) >= start) found.set(sha, { repository: repo, commit })
        }
        if (batch.length < 100) break
      }
    }
  }))
  return [...found.values()]
}

async function fetchPullRequestCount() {
  const q = `author:${login} is:pr created:${iso(start)}..${iso(today)}`
  const result = await api('/search/issues', { q, per_page: 1 })
  if (result.incomplete_results) throw new Error('La búsqueda de pull requests está incompleta')
  return result.total_count
}

async function fetchRepos() {
  const repos = []
  for (let page = 1; ; page++) {
    const batch = await api('/user/repos', {
      affiliation: 'owner,collaborator,organization_member', per_page: 100, page,
    })
    repos.push(...batch)
    if (batch.length < 100) return repos
  }
}

// Cuentan los repositorios propios y aquellos con commits míos en el periodo; los forks no.
async function fetchLanguages(repos, commits) {
  const worked = new Set(commits.map(c => c.repository.full_name))
  const bytes = {}
  for (const repo of repos) {
    if (repo.fork || (repo.owner.login !== login && !worked.has(repo.full_name))) continue
    for (const [name, size] of Object.entries(await api(`/repos/${repo.full_name}/languages`))) {
      bytes[name] = (bytes[name] ?? 0) + size
    }
  }
  return Object.entries(bytes).sort((a, b) => b[1] - a[1])
}

const viewer = await api('/user')
if (viewer.login !== login) throw new Error('El token no pertenece al usuario de la tarjeta')
const repos = await fetchRepos()
if (!repos.some(r => r.private)) throw new Error('El token no tiene acceso a repositorios privados')
const [daily, commits, pullRequests] = await Promise.all([
  fetchDailyCounts(), fetchCommits(repos), fetchPullRequestCount(),
])
const languages = await fetchLanguages(repos, commits)

// Cálculos
const runs = daily.reduce((acc, n) => [...acc, n ? (acc.at(-1) ?? 0) + 1 : 0], [])
const longest = Math.max(...runs)
const current = runs.at(-1) || runs.at(-2) // el día en curso todavía no rompe la racha
const total = daily.reduce((a, b) => a + b, 0)
const mondayIndex = time => (new Date(time).getUTCDay() + 6) % 7
const weekOf = i => Math.floor((i + mondayIndex(start)) / 7)
const weeks = Array(weekOf(364) + 1).fill(0)
daily.forEach((n, i) => { weeks[weekOf(i)] += n })

const repoCounts = {}
const grid = Array.from({ length: 7 }, () => Array(24).fill(0))
for (const { repository, commit } of commits) {
  // Solo se nombra un repositorio si GitHub confirma que es público.
  const name = repository.private === false ? repository.full_name : 'Repositorios privados'
  repoCounts[name] = (repoCounts[name] ?? 0) + 1
  const when = new Date(commit.author.date)
  grid[mondayIndex(when)][when.getUTCHours()]++
}
const topRepos = Object.entries(repoCounts).sort((a, b) => b[1] - a[1]).slice(0, 5)
const perHour = Array.from({ length: 24 }, (_, h) => grid.reduce((sum, row) => sum + row[h], 0))
const peak = perHour.indexOf(Math.max(...perHour))

// Dibujo
const C = { page: '#0b1017', card: '#111821', edge: '#303a47', track: '#26313d', green: '#3fb950', muted: '#a3afbf' }
const LANGUAGE_COLORS = {
  Rust: '#dea584', JavaScript: '#e9d450', TypeScript: '#428ce8', Python: '#4e96c7', Java: '#d68e4a',
  HTML: '#e4705a', CSS: '#9974c8', Kotlin: '#a788f8', HCL: '#7c6be0', Otros: '#8490a0',
}
const fmt = n => new Intl.NumberFormat('es-ES', { useGrouping: 'always' }).format(n)
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const r2 = n => Number(n.toFixed(2))
const out = []
const box = (x, y, w, h, rx, fill, extra = '') =>
  out.push(`<rect x="${r2(x)}" y="${r2(y)}" width="${r2(w)}" height="${r2(h)}" rx="${rx}" fill="${fill}" ${extra}/>`)
const label = (x, y, s, extra = '') => out.push(`<text x="${r2(x)}" y="${y}" ${extra}>${esc(s)}</text>`)
const small = (x, y, s, anchor = 'start') =>
  label(x, y, s, `fill="${C.muted}" font-size="12" text-anchor="${anchor}"`)
const title = (x, y, s) => label(x, y, s, 'font-size="17" font-weight="650"')
const circle = (x, y, r, fill) => out.push(`<circle cx="${r2(x)}" cy="${y}" r="${r2(r)}" fill="${fill}"/>`)

box(0, 0, 960, 549, 16, C.page)
for (const [x, y, w, h] of [[14, 14, 932, 262], [14, 288, 460, 246], [486, 288, 460, 246]]) {
  box(x, y, w, h, 13, C.card, `stroke="${C.edge}"`)
}

const metrics = [
  [fmt(total), 'Contribuciones'], [fmt(daily.filter(Boolean).length), 'Días activos'],
  [`${current} d`, 'Racha actual'], [`${longest} d`, 'Mejor racha'], [fmt(pullRequests), 'Pull requests'],
]
metrics.forEach(([value, name], i) => {
  label(39 + i * 181, 67, value, 'font-size="32" font-weight="650"')
  small(39 + i * 181, 88, name)
})

const step = 882 / weeks.length
const maxWeek = Math.max(1, ...weeks)
weeks.forEach((n, i) => {
  const h = n ? Math.max(3, n / maxWeek * 69) : 2
  box(40 + i * step, 178 - h, step - 3, h, 2, n ? C.green : C.track)
})
for (let i = 0; i < 352; i++) {
  const when = new Date(start + i * DAY)
  if (when.getUTCDate() === 1) {
    small(40 + weekOf(i) * step, 198, when.toLocaleDateString('es-ES', { month: 'short', timeZone: 'UTC' }).slice(0, 3))
  }
}

small(39, 222, 'Lenguajes en los repositorios donde trabajo')
const byteTotal = languages.reduce((sum, [, n]) => sum + n, 0)
const shown = languages.slice(0, 4)
const rest = byteTotal - shown.reduce((sum, [, n]) => sum + n, 0)
if (rest) shown.push(['Otros', rest])
out.push('<clipPath id="bar"><rect x="40" y="232" width="880" height="8" rx="4"/></clipPath><g clip-path="url(#bar)">')
box(40, 232, 880, 8, 0, C.track)
let offset = 40
for (const [name, n] of shown) {
  box(offset, 232, n / byteTotal * 880, 8, 0, LANGUAGE_COLORS[name] ?? '#39caad')
  offset += n / byteTotal * 880
}
out.push('</g>')
shown.forEach(([name, n], i) => {
  circle(43 + i * 176, 256, 4, LANGUAGE_COLORS[name] ?? '#39caad')
  small(54 + i * 176, 260, `${name}  ${Math.round(n / byteTotal * 100) || '<1'} %`)
})

title(38, 322, 'Dónde hago commits')
small(450, 322, 'Públicos y privados', 'end')
topRepos.forEach(([name, n], i) => {
  const y = 352 + i * 31
  const short = name.startsWith(`${login}/`) ? name.slice(login.length + 1) : name
  label(38, y, short.length > 46 ? `${short.slice(0, 45)}…` : short)
  small(450, y, fmt(n), 'end')
  box(38, y + 6, 412, 4, 2, C.track)
  box(38, y + 6, 412 * n / topRepos[0][1], 4, 2, C.green)
})
small(38, 514, `${fmt(commits.length)} commits analizados en total`)

title(510, 322, 'Cuándo hago commits')
small(922, 322, 'UTC', 'end')
const maxCell = Math.max(1, ...grid.flat())
const hourX = h => 553 + h * 15.75
grid.forEach((row, d) => {
  small(510, 352 + d * 21, ['lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'][d])
  row.forEach((n, h) => circle(hourX(h), 348 + d * 21, n ? 1.8 + 4.8 * Math.sqrt(n / maxCell) : 1.35, n ? C.green : C.track))
})
for (const h of [0, 6, 12, 18, 23]) small(hourX(h), 497, String(h).padStart(2, '0'), 'middle')
small(510, 514, `Hora más activa · ${String(peak).padStart(2, '0')}:00`)

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="549" viewBox="0 0 960 549" role="img" aria-labelledby="title desc">
<title id="title">Actividad en GitHub de ${esc(login)}</title>
<desc id="desc">${fmt(total)} contribuciones en los últimos 365 días. ${fmt(commits.length)} commits analizados en la distribución.</desc>
<g font-family="system-ui, Segoe UI, sans-serif" font-size="14" fill="#e6edf3">
${out.join('\n')}
</g></svg>
`
await mkdir(dirname(output), { recursive: true })
await writeFile(output, svg, 'utf8')
console.log({ total, pullRequests, commits: commits.length })
