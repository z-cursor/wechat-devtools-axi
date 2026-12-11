import http from 'node:http'

const port = Number(process.env.PORT || 9477)
const host = '127.0.0.1'

const items = [
  { name: '苹果', price: '¥6' },
  { name: '香蕉', price: '¥3' },
  { name: '橙子', price: '¥5' },
]

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}:${port}`)

  if (url.pathname === '/api/search') {
    const query = url.searchParams.get('q') ?? ''
    const result = items.filter((item) => !query || query === 'all' || item.name.includes(query))
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    response.end(JSON.stringify({ q: query, items: result }))
    return
  }

  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  response.end('not found')
})

server.listen(port, host, () => {
  console.log(`fixture server on http://${host}:${port}`)
})
