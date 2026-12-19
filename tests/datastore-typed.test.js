'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DataStore,
  executePdu,
  buildReadRequest,
  buildWriteSingleCoil,
  buildWriteSingleRegister,
  buildWriteMultipleRegisters,
  buildDiagnostics,
  parseResponsePdu,
  unpackBits,
  decodeTyped,
  encodeTyped,
  toHex,
  FC,
} = require('../src/index');

test('executePdu serves all four tables', () => {
  const store = new DataStore();
  store.setBit('coils', 0, true);
  store.setBit('discreteInputs', 1, true);
  store.setRegister('holdingRegisters', 10, 0x1234);
  store.setRegister('inputRegisters', 10, 0x5678);

  const coils = parseResponsePdu(executePdu(store, buildReadRequest(FC.READ_COILS, 0, 4)));
  assert.deepEqual(unpackBits(coils.packed, 4), [true, false, false, false]);
  const discrete = parseResponsePdu(executePdu(store, buildReadRequest(FC.READ_DISCRETE_INPUTS, 0, 4)));
  assert.deepEqual(unpackBits(discrete.packed, 4), [false, true, false, false]);
  assert.deepEqual(
    parseResponsePdu(executePdu(store, buildReadRequest(FC.READ_HOLDING_REGISTERS, 10, 1))).registers,
    [0x1234],
  );
  assert.deepEqual(
    parseResponsePdu(executePdu(store, buildReadRequest(FC.READ_INPUT_REGISTERS, 10, 1))).registers,
    [0x5678],
  );
});

test('writes land in the store and echo per spec', () => {
  const store = new DataStore();
  assert.equal(toHex(executePdu(store, buildWriteSingleCoil(5, true))), '05 00 05 ff 00');
  assert.deepEqual(store.readBits('coils', 5, 1), [true]);
  assert.equal(toHex(executePdu(store, buildWriteSingleRegister(7, 42))), '06 00 07 00 2a');
  assert.deepEqual(store.readRegisters('holdingRegisters', 7, 1), [42]);
  const multi = executePdu(store, buildWriteMultipleRegisters(20, [1, 2, 3]));
  assert.equal(toHex(multi), '10 00 14 00 03');
  assert.deepEqual(store.readRegisters('holdingRegisters', 20, 3), [1, 2, 3]);
});

test('out-of-table access is exception 0x02, including partial overrun', () => {
  const store = new DataStore({ holdingRegisters: 100 });
  assert.equal(toHex(executePdu(store, buildReadRequest(FC.READ_HOLDING_REGISTERS, 100, 1))), '83 02');
  assert.equal(toHex(executePdu(store, buildReadRequest(FC.READ_HOLDING_REGISTERS, 99, 2))), '83 02');
  assert.equal(toHex(executePdu(store, buildReadRequest(FC.READ_HOLDING_REGISTERS, 99, 1))), '03 02 00 00');
});

test('read-only execution rejects writes with illegal function', () => {
  const store = new DataStore();
  const res = executePdu(store, buildWriteSingleRegister(0, 1), { readOnly: true });
  assert.equal(toHex(res), '86 01');
  assert.deepEqual(store.readRegisters('holdingRegisters', 0, 1), [0]);
  // Reads still work.
  assert.equal(executePdu(store, buildReadRequest(FC.READ_HOLDING_REGISTERS, 0, 1))[0], 0x03);
});

test('diagnostics sub-function 0 echoes, others are illegal function', () => {
  const store = new DataStore();
  assert.equal(toHex(executePdu(store, buildDiagnostics(0, 0x1234))), '08 00 00 12 34');
  assert.equal(toHex(executePdu(store, buildDiagnostics(1, 0))), '88 01');
});

test('unknown function codes get an exception, never a throw', () => {
  const store = new DataStore();
  assert.equal(toHex(executePdu(store, Buffer.from([0x2b, 0x0e]))), 'ab 01');
  assert.equal(toHex(executePdu(store, Buffer.alloc(0))), '80 03');
});

test('seeding helpers validate table, address and value', () => {
  const store = new DataStore({ coils: 8 });
  assert.throws(() => store.setBit('coils', 8, true), RangeError);
  assert.throws(() => store.setBit('holdingRegisters', 0, true), RangeError);
  assert.throws(() => store.setRegister('holdingRegisters', 0, 65536), RangeError);
  assert.throws(() => new DataStore({ coils: 0 }), RangeError);
});

test('float32 1.0 in all four byte orders', () => {
  // 1.0f = 0x3F800000. ABCD: 3F80 0000, CDAB: 0000 3F80,
  // BADC: 803F 0000, DCBA: 0000 803F.
  assert.deepEqual(encodeTyped(1.0, 'float32', { order: 'ABCD' }), [0x3f80, 0x0000]);
  assert.deepEqual(encodeTyped(1.0, 'float32', { order: 'CDAB' }), [0x0000, 0x3f80]);
  assert.deepEqual(encodeTyped(1.0, 'float32', { order: 'BADC' }), [0x803f, 0x0000]);
  assert.deepEqual(encodeTyped(1.0, 'float32', { order: 'DCBA' }), [0x0000, 0x803f]);
  for (const order of ['ABCD', 'BADC', 'CDAB', 'DCBA']) {
    assert.equal(decodeTyped(encodeTyped(-273.15, 'float32', { order }), 'float32', { order }), Math.fround(-273.15));
  }
});

test('integer typed values round-trip incl. negatives and extremes', () => {
  assert.deepEqual(encodeTyped(-2, 'int16'), [0xfffe]);
  assert.equal(decodeTyped([0xfffe], 'int16'), -2);
  assert.deepEqual(encodeTyped(0x12345678, 'uint32'), [0x1234, 0x5678]);
  assert.deepEqual(encodeTyped(0x12345678, 'uint32', { order: 'CDAB' }), [0x5678, 0x1234]);
  assert.equal(decodeTyped(encodeTyped(-2147483648, 'int32'), 'int32'), -2147483648);
  assert.equal(decodeTyped(encodeTyped(4294967295, 'uint32'), 'uint32'), 4294967295);
  assert.throws(() => encodeTyped(65536, 'uint16'), RangeError);
  assert.throws(() => encodeTyped(-1, 'uint16'), RangeError);
  assert.throws(() => decodeTyped([1], 'uint32'), RangeError);
  assert.throws(() => encodeTyped(1, 'float64'), RangeError);
});

test('scale and offset convert engineering units', () => {
  // 2350 counts at 0.01 bar/count = 23.5 bar.
  assert.equal(decodeTyped([2350], 'uint16', { scale: 0.01 }), 23.5);
  assert.deepEqual(encodeTyped(23.5, 'uint16', { scale: 0.01 }), [2350]);
  // 4-20 mA style: raw 4000..20000 mapped with offset.
  assert.equal(decodeTyped([12000], 'uint16', { scale: 0.00625, offset: -25 }), 50);
  assert.deepEqual(encodeTyped(50, 'uint16', { scale: 0.00625, offset: -25 }), [12000]);
  assert.throws(() => encodeTyped(1, 'uint16', { scale: 0 }), RangeError);
});
