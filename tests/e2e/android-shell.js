// Browser adapter for exercising the bundled mobile UI against the real test host.
// Native WebView, Android Keystore and certificate pinning need native-device coverage.
export async function attachAndroidShell(context) {
  let device;
  let origin;
  await context.exposeBinding('daymarkTestNative', async (_frame, method, path, raw) => {
    if (path === '/native/status') return [200, device?.status ?? { paired: false }];
    if (path === '/native/unpair') {
      device = undefined;
      return [200, { paired: false }];
    }
    const data = raw ? JSON.parse(raw) : undefined;
    if (path === '/native/pair') {
      const target = new URL(data.url);
      if (target.hostname !== '127.0.0.1' || target.protocol !== 'https:') throw Error('Expected local-only test pairing.');
      origin = target.origin;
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
    if (!path.startsWith('/api/')) throw Error('Unexpected native test route');
    const result = await context.request.fetch(origin + path, {
      method, ignoreHTTPSErrors: true,
      headers: { Authorization: 'Bearer ' + device.token },
      ...(data == null ? {} : { data })
    });
    return [result.status(), await result.json()];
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
}
