const crypto = require('crypto');
const config = require('../config');

const PUBLIC_KEY_URL = 'https://api.kick.com/public/v1/public-key';
const PUBLIC_KEY_CACHE_MS = 5 * 60 * 1000;

let cachedPublicKey = null;
let cacheExpiresAt = 0;
let keyFetchPromise = null;

function parsePublicKeyResponse(rawText) {
  let key = rawText;
  try {
    const json = JSON.parse(rawText);
    key = json?.data?.public_key || json?.public_key || rawText;
  } catch {
    // Endpoint may return the PEM value as plain text.
  }

  if (typeof key !== 'string' || !key.includes('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('Kick public-key endpoint returned an invalid key');
  }
  return key.trim();
}

async function fetchKickPublicKey() {
  const response = await fetch(PUBLIC_KEY_URL, {
    headers: { Accept: 'application/json, text/plain' },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    throw new Error(`Kick public-key request failed with HTTP ${response.status}`);
  }

  const publicKey = parsePublicKeyResponse(await response.text());
  cachedPublicKey = publicKey;
  cacheExpiresAt = Date.now() + PUBLIC_KEY_CACHE_MS;
  return publicKey;
}

async function getKickPublicKey({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedPublicKey && Date.now() < cacheExpiresAt) {
    return cachedPublicKey;
  }
  if (keyFetchPromise) return keyFetchPromise;

  keyFetchPromise = fetchKickPublicKey()
    .catch((error) => {
      // A cached key may still be valid during a brief API outage. Signature
      // verification remains mandatory, so a stale key cannot bypass security.
      if (cachedPublicKey) return cachedPublicKey;
      throw error;
    })
    .finally(() => {
      keyFetchPromise = null;
    });

  return keyFetchPromise;
}

function verifySignature(publicKey, signedPayload, signature) {
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(signedPayload);
  verifier.end();
  try {
    return verifier.verify(publicKey, signature, 'base64');
  } catch {
    return false;
  }
}

async function verifyKickRequest(headers, rawBodyBuffer) {
  if (!config.kickVerifySignature) return true;

  const messageId = headers['kick-event-message-id'];
  const timestamp = headers['kick-event-message-timestamp'];
  const signature = headers['kick-event-signature'];
  if (!messageId || !timestamp || !signature || !Buffer.isBuffer(rawBodyBuffer)) return false;

  const rawBody = rawBodyBuffer.toString('utf8');
  const signedPayload = `${messageId}.${timestamp}.${rawBody}`;

  let publicKey;
  try {
    publicKey = await getKickPublicKey();
  } catch (error) {
    console.error('[KICK_PUBLIC_KEY_ERROR]', error.message);
    return false;
  }

  if (verifySignature(publicKey, signedPayload, signature)) return true;

  // If the key rotated while cached, fetch the current key once and retry.
  try {
    const refreshedKey = await getKickPublicKey({ forceRefresh: true });
    if (refreshedKey !== publicKey && verifySignature(refreshedKey, signedPayload, signature)) {
      return true;
    }
  } catch (error) {
    console.error('[KICK_PUBLIC_KEY_REFRESH_ERROR]', error.message);
  }

  return false;
}

module.exports = { verifyKickRequest };
