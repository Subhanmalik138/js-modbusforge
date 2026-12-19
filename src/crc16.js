'use strict';

/**
 * CRC-16/MODBUS: polynomial 0xA001 (reflected 0x8005), init 0xFFFF,
 * no final XOR. Used by RTU framing; the low byte goes on the wire first.
 */

const TABLE = (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
    table[i] = crc;
  }
  return table;
})();

function crc16(buffer) {
  let crc = 0xffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = (crc >>> 8) ^ TABLE[(crc ^ buffer[i]) & 0xff];
  }
  return crc & 0xffff;
}

/** Return a new buffer with the CRC appended low-byte-first (RTU order). */
function appendCrc(buffer) {
  const crc = crc16(buffer);
  const out = Buffer.alloc(buffer.length + 2);
  buffer.copy(out, 0);
  out[buffer.length] = crc & 0xff;
  out[buffer.length + 1] = (crc >>> 8) & 0xff;
  return out;
}

/** True when the last two bytes are a valid CRC of everything before them. */
function verifyCrc(buffer) {
  if (buffer.length < 3) return false;
  const expected = crc16(buffer.subarray(0, buffer.length - 2));
  const actual = buffer[buffer.length - 2] | (buffer[buffer.length - 1] << 8);
  return expected === actual;
}

module.exports = { crc16, appendCrc, verifyCrc };
