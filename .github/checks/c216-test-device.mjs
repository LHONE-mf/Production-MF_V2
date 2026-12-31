import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { request } from 'node:https'

export function testDevice(origin, tls) {
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(process.env.APP_ENV, 'test')
  const headersWithKey = headers => ({ ...headers, 'Idempotency-Key': randomUUID() })

  function rest(method, path, status, headers = {}, payload) {
    return new Promise((resolve, reject) => {
      const req = request(origin + '/api/v1' + path, {
        method, ...tls, headers: { Origin: process.env.WEB_ORIGIN, ...(payload && { 'Content-Type': 'application/json' }), ...headers },
      }, res => {
        res.setEncoding('utf8')
        let raw = ''
        res.on('data', text => { raw += text })
        res.on('error', reject)
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, status, method + ' ' + path + ' returned ' + res.statusCode)
            resolve({ body: raw && JSON.parse(raw), raw, headers: res.headers })
          } catch (error) {
            reject(error)
          }
        })
      })
      req.setTimeout(5000, () => req.destroy(new Error('HTTPS request timed out')))
      req.on('error', reject)
      req.end(payload && JSON.stringify(payload))
    })
  }

  async function chiefLogin({ organizationId, password }) {
    const result = await rest('POST', '/auth/login', 200, {}, { organizationId, login: 'queue-chief', password })
    return { cookie: result.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': result.body.csrfToken }
  }

  async function enroll({ organizationId, password }, chief) {
    const deviceId = randomUUID()
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await rest('POST', '/devices', 201, headersWithKey({}),
      { organizationId, deviceId, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
    await rest('POST', '/devices/' + deviceId + '/decision', 200, headersWithKey(chief),
      { status: 'approved', reason: 'Synthetic recovery test' })
    async function login(account) {
      const { body: { challengeId, nonce } } = await rest('POST', '/devices/' + deviceId + '/challenge', 200, {}, {})
      const { body: { sessionToken } } = await rest('POST', '/auth/login', 200, {}, {
        organizationId, deviceId, challengeId, login: account, password,
        deviceSignature: sign('sha256', Buffer.from(nonce, 'base64url'), privateKey).toString('base64'),
      })
      return { authorization: 'Bearer ' + sessionToken }
    }
    return login
  }
  return { rest, chiefLogin, enroll, headersWithKey }
}
