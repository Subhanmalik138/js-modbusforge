'use strict';

/**
 * Typed values over 16-bit registers. Real devices disagree about byte
 * and word order, so all four common layouts are supported:
 *   ABCD  big-endian            CDAB  word-swapped
 *   BADC  byte-swapped in word  DCBA  little-endian
 * Scale/offset convert between raw counts and engineering units
 * (engineering = raw * scale + offset), the way a 4-20 mA transmitter
 * might report 0..10000 counts for 0..100.0 bar.
 */

const TYPES = Object.freeze({
  int16: { registers: 1, min: -0x8000, max: 0x7fff },
  uint16: { registers: 1, min: 0, max: 0xffff },
  int32: { registers: 2, min: -0x80000000, max: 0x7fffffff },
  uint32: { registers: 2, min: 0, max: 0xffffffff },
  float32: { registers: 2 },
});

const ORDERS = Object.freeze(['ABCD', 'BADC', 'CDAB', 'DCBA']);

/** Permute canonical big-endian bytes into the requested layout. */
function permute(bytes, order) {
  const n = bytes.length;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    let src;
    switch (order) {
      case 'ABCD': src = i; break;
      case 'DCBA': src = n - 1 - i; break;
      case 'BADC': src = i ^ 1; break; // swap bytes inside each word
      case 'CDAB': src = i ^ (n / 2); break; // swap the two halves
      default: throw new RangeError(`unknown byte order ${order} (use ${ORDERS.join(', ')})`);
    }
    out[i] = bytes[src];
  }
  return out;
}

function registersToBytes(registers) {
  const bytes = Buffer.alloc(registers.length * 2);
  registers.forEach((r, i) => bytes.writeUInt16BE(r, i * 2));
  return bytes;
}

function bytesToRegisters(bytes) {
  const registers = [];
  for (let i = 0; i < bytes.length / 2; i++) registers.push(bytes.readUInt16BE(i * 2));
  return registers;
}

function checkType(type) {
  const spec = TYPES[type];
  if (!spec) {
    throw new RangeError(`unknown type ${type} (use ${Object.keys(TYPES).join(', ')})`);
  }
  return spec;
}

function registerCount(type) {
  return checkType(type).registers;
}

/**
 * Decode registers into a typed engineering value.
 * options: { order = 'ABCD', scale = 1, offset = 0 }
 */
function decodeTyped(registers, type, options = {}) {
  const spec = checkType(type);
  const { order = 'ABCD', scale = 1, offset = 0 } = options;
  if (registers.length !== spec.registers) {
    throw new RangeError(`${type} needs ${spec.registers} register(s), got ${registers.length}`);
  }
  // Every permutation above is its own inverse, so decode = permute back.
  const bytes = permute(registersToBytes(registers), order);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let raw;
  switch (type) {
    case 'int16': raw = view.getInt16(0); break;
    case 'uint16': raw = view.getUint16(0); break;
    case 'int32': raw = view.getInt32(0); break;
    case 'uint32': raw = view.getUint32(0); break;
    case 'float32': raw = view.getFloat32(0); break;
    default: throw new RangeError(`unknown type ${type}`);
  }
  return raw * scale + offset;
}

/**
 * Encode a typed engineering value into registers.
 * Integer types are range-checked after unscaling; float32 keeps the
 * exact IEEE-754 bit pattern of the unscaled value.
 */
function encodeTyped(value, type, options = {}) {
  const spec = checkType(type);
  const { order = 'ABCD', scale = 1, offset = 0 } = options;
  if (scale === 0) throw new RangeError('scale must not be 0');
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new RangeError(`value must be a number, got ${value}`);
  }
  const raw = (value - offset) / scale;
  const bytes = Buffer.alloc(spec.registers * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'float32') {
    view.setFloat32(0, raw);
  } else {
    const rounded = Math.round(raw);
    if (rounded < spec.min || rounded > spec.max) {
      throw new RangeError(`${value} (raw ${rounded}) is out of range for ${type}`);
    }
    switch (type) {
      case 'int16': view.setInt16(0, rounded); break;
      case 'uint16': view.setUint16(0, rounded); break;
      case 'int32': view.setInt32(0, rounded); break;
      case 'uint32': view.setUint32(0, rounded); break;
      default: throw new RangeError(`unknown type ${type}`);
    }
  }
  return bytesToRegisters(permute(bytes, order));
}

module.exports = { TYPES, ORDERS, registerCount, decodeTyped, encodeTyped };
