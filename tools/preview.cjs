const http = require('node:http')
const path = require('node:path')
const fs = require('node:fs')
const root = path.resolve(__dirname, '..')
const types = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript',
  css: 'text/css',
  xml: 'application/xml',
  json: 'application/json',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  gif: 'image/gif',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
}
const serve = (port, output) =>
  http
    .createServer((req, res) => {
      try {
        let url = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
        const dir = path.resolve(
          root,
          url.startsWith('/studies/') || url.startsWith('/review/') ? '.' : output,
        )
        let file = path.resolve(dir, '.' + url)
        if (!file.startsWith(dir + '/') && file !== dir) throw Error()
        if (fs.statSync(file).isDirectory()) {
          if (!url.endsWith('/')) {
            res.writeHead(301, { location: encodeURI(url) + '/' })
            res.end()
            return
          }
          file = path.join(file, 'index.html')
        }
        const size = fs.statSync(file).size
        res.writeHead(200, {
          'Content-Type': types[path.extname(file).slice(1)] || 'application/octet-stream',
          'Content-Length': size,
        })
        fs.createReadStream(file).pipe(res)
      } catch {
        res.writeHead(404)
        res.end('Not found')
      }
    })
    .listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:' + port + '/'))
serve(Number(process.env.PORT) || 4177, 'public')
if (process.argv.includes('--baseline')) serve(4178, '../before')
