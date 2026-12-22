import crypto from 'node:crypto';

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts = null;
let certsExpiresAt = 0;

function decodeBase64UrlJson(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function decodeBase64UrlBuffer(segment) {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function parseMaxAge(cacheControl) {
  const match = /max-age=(\d+)/i.exec(cacheControl || '');
  return match ? Number(match[1]) * 1000 : 3600 * 1000;
}

async function getFirebaseCerts(fetchImpl = fetch, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedCerts && now < certsExpiresAt) {
    return cachedCerts;
  }

  const res = await fetchImpl(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (${res.status}).`);
  }
  const certs = await res.json();
  const maxAgeMs = parseMaxAge(res.headers.get('cache-control'));
  cachedCerts = certs;
  certsExpiresAt = now + maxAgeMs;
  return certs;
}

/**
 * Verify a Firebase Auth ID token (RS256 JWT) against Google's official X.509 certificates.
 */
export async function verifyFirebaseIdToken(
  token,
  { projectId, fetchImpl = fetch, certsOverride = null } = {}
) {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing authentication token.');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed authentication token.');
  }

  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(parts[0]);
    payload = decodeBase64UrlJson(parts[1]);
  } catch {
    throw new Error('Invalid token encoding.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token signature algorithm.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Session expired. Please sign in again.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Invalid token issue time.');
  }
  if (projectId) {
    if (payload.aud !== projectId) {
      throw new Error('Invalid token audience.');
    }
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
      throw new Error('Invalid token issuer.');
    }
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }

  let certs = certsOverride || (await getFirebaseCerts(fetchImpl, false));
  let certPem = certs?.[header.kid];
  if (!certPem && !certsOverride) {
    certs = await getFirebaseCerts(fetchImpl, true);
    certPem = certs?.[header.kid];
  }
  if (!certPem) {
    throw new Error('Unknown token signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();

  const signature = decodeBase64UrlBuffer(parts[2]);
  if (!verifier.verify(certPem, signature)) {
    throw new Error('Invalid token signature.');
  }

  return {
    uid: payload.sub,
    email: payload.email || '',
    name: payload.name || '',
    picture: payload.picture || '',
    emailVerified: Boolean(payload.email_verified)
  };
}
