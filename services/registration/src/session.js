const AUTH_KEY_BYTES = 256;

function keyBuffer(authKey) {
  if (Buffer.isBuffer(authKey)) return authKey.length === AUTH_KEY_BYTES ? authKey : null;
  if (authKey instanceof Uint8Array) {
    const buffer = Buffer.from(authKey);
    return buffer.length === AUTH_KEY_BYTES ? buffer : null;
  }
  return null;
}

function ipv4Bytes(serverAddress) {
  const parts = String(serverAddress || '').split('.').map(Number);
  if (parts.length !== 4) return null;
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

/**
 * Telethon v1 StringSession: base64(dcId[1] + ip[4] + port[2, BE] + authKey[256]).
 * GramJS writes a different layout, and open-teleset's Python backend expects this one.
 */
export function toTelethonSession({ dcId, serverAddress, port, authKey }) {
  const key = keyBuffer(authKey);
  const ip = ipv4Bytes(serverAddress);
  const dc = Number(dcId);
  const dcPort = Number(port);
  if (!key || !ip || !Number.isInteger(dc) || dc < 1 || dc > 255) return '';
  if (!Number.isInteger(dcPort) || dcPort < 1 || dcPort > 65535) return '';

  const buffer = Buffer.alloc(263);
  buffer.writeUInt8(dc, 0);
  buffer.set(ip, 1);
  buffer.writeUInt16BE(dcPort, 5);
  key.copy(buffer, 7);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

export function toHexSession({ dcId, authKey }) {
  const key = keyBuffer(authKey);
  const dc = Number(dcId);
  if (!key || !Number.isInteger(dc) || dc < 1 || dc > 255) return null;
  return { dcId: dc, authKey: key.toString('hex') };
}
