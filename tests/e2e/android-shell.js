import tls from 'node:tls';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const appVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// All endpoints in this test are ephemeral loopback listeners under host.js.
// Check the host-supplied certificate before sending even synthetic credentials.
async function checkedOrigin(url, fingerprint) {
  const target = new URL(url);
  if (target.hostname !== '127.0.0.1' || target.protocol !== 'https:') throw Error('Expected local-only test pairing.');
  const socket = tls.connect({ host: target.hostname, port: Number(target.port), rejectUnauthorized: false });
  try {
    await once(socket, 'secureConnect');
    const actual = createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex');
    if (actual !== fingerprint) throw Error('The test host certificate does not match the pairing pin.');
    return target.origin;
  } finally {
    socket.destroy();
  }
}

// Browser adapter for the mobile UI. WebView and Keystore still need native coverage.
export async function attachAndroidShell(context, { beforeSend, afterReceive, updateRequest } = {}) {
  let device;
  let origin;
  let online = true;
  let pairIntent = null;
  const exports = [];
  await context.exposeBinding('daymarkTestNative', async (_frame, method, path, raw) => {
    if (path === '/native/updates' || path.startsWith('/native/updates/')) {
      if (updateRequest) return updateRequest(method,path,raw ? JSON.parse(raw) : undefined);
      if (method === 'GET' && path === '/native/updates') return [200,{currentVersion:appVersion,state:'idle'}];
      return [503,{error:'This test phone has no update service.'}];
    }
    if (path === '/native/status') return [200, device?.status ?? { paired: false }];
    if (path === '/native/pair-intent') return [200, pairIntent || {}];
    if (path === '/native/pair-intent/consume') {
      const pending = pairIntent;
      pairIntent = null;
      return [200, pending || {}];
    }
    if (path === '/native/export') {
      exports.push(JSON.parse(raw));
      return [200, { saved:true }];
    }
    if (path === '/native/unpair') {
      device = undefined;
      return [200, { paired: false }];
    }
    const data = raw ? JSON.parse(raw) : undefined;
    if (path === '/native/pair') {
      origin = await checkedOrigin(data.url, data.fingerprint);
      const result = await context.request.post(origin + '/api/pair/redeem', {
        ignoreHTTPSErrors: true, data: { code: data.code, name: 'QA phone' }
      });
      const response = await result.json();
      if (!result.ok()) return [result.status(), response];
      const status = { url: data.url, paired: true, fingerprint: data.fingerprint, hostId: response.hostId };
      device = { token: response.token, status };
      return [200, status];
    }
    if (!device) return [401, { error: 'Phone is unpaired' }];
    if (path === '/native/reconnect') {
      if (data.fingerprint !== device.status.fingerprint) return [400, { error: 'This is a different computer.' }];
      const nextOrigin = await checkedOrigin(data.url, data.fingerprint);
      const probe = await context.request.get(nextOrigin + '/api/device-info', {
        ignoreHTTPSErrors: true, headers: { Authorization: 'Bearer ' + device.token }
      });
      if (!probe.ok()) return [probe.status(), await probe.json()];
      origin = nextOrigin;
      device.status = { ...device.status, url: nextOrigin };
      return [200, device.status];
    }
    if (!path.startsWith('/api/')) throw Error('Unexpected native test route');
    if (!online) return [0, { error:'The test phone is offline.' }];
    await beforeSend?.({method,path,data});
    const result = await context.request.fetch(origin + path, {
      method, ignoreHTTPSErrors: true,
      headers: { Authorization: 'Bearer ' + device.token },
      ...(data == null ? {} : { data })
    });
    const response=await result.json();
    afterReceive?.({method,path,status:result.status(),response});
    return [result.status(), response];
  });
  await context.addInitScript(() => {
    window.PocketAndroid = {
      request(id, method, path, body) {
        void window.daymarkTestNative(method, path, body)
          .then(([status, data]) => window.pocketNativeResult(id, status, JSON.stringify(data)))
          .catch(() => window.pocketNativeResult(id, 503, '{"error":"Test transport failed"}'));
      }
    };
  });
  return {
    exports, setOnline(value) { online = value; },
    deliverPairIntent(details) { pairIntent = {...details}; }
  };
}
