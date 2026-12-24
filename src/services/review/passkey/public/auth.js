const status = document.querySelector('#status');
const button = document.querySelector('#passkey');

function decodeBase64url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (char) => char.charCodeAt(0));
  return bytes.buffer;
}

function encodeBase64url(value) {
  const bytes = new Uint8Array(value);
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function prepareOptions(options) {
  options.challenge = decodeBase64url(options.challenge);
  if (options.user) options.user.id = decodeBase64url(options.user.id);
  for (const item of [...(options.allowCredentials || []), ...(options.excludeCredentials || [])]) item.id = decodeBase64url(item.id);
  return options;
}

function credentialPayload(credential, registration) {
  const response = credential.response;
  const result = {
    id: credential.id,
    rawId: encodeBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: encodeBase64url(response.clientDataJSON),
    },
    clientExtensionResults: credential.getClientExtensionResults(),
  };
  if (registration) {
    result.response.attestationObject = encodeBase64url(response.attestationObject);
    result.response.transports = response.getTransports?.() || [];
  } else {
    result.response.authenticatorData = encodeBase64url(response.authenticatorData);
    result.response.signature = encodeBase64url(response.signature);
    result.response.userHandle = response.userHandle ? encodeBase64url(response.userHandle) : null;
  }
  return result;
}

async function post(url, body = {}) {
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Die Anfrage ist fehlgeschlagen.');
  return result;
}

button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = 'Bitte folge den Anweisungen deines Geräts.';
  try {
    const registration = document.body.dataset.mode === 'register';
    const next = new URLSearchParams(window.location.search).get('next');
    const options = prepareOptions(await post(`/auth/${registration ? 'register' : 'login'}/options`));
    const credential = registration
      ? await navigator.credentials.create({ publicKey: options })
      : await navigator.credentials.get({ publicKey: options });
    const result = await post(`/auth/${registration ? 'register' : 'login'}/verify`, {
      ...credentialPayload(credential, registration),
      ...(next ? { next } : {}),
    });
    window.location.assign(result.redirect || '/');
  } catch (error) {
    status.textContent = error.name === 'NotAllowedError' ? 'Der Vorgang wurde abgebrochen. Du kannst es erneut versuchen.' : error.message;
    button.disabled = false;
  }
});

if (!window.PublicKeyCredential || !navigator.credentials) {
  button.disabled = true;
  status.textContent = 'Dieser Browser unterstützt keine Passkeys.';
}
