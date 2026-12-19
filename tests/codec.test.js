'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  FC,
  ModbusException,
  crc16,
  appendCrc,
  verifyCrc,
  packBits,
  unpackBits,
  buildReadRequest,
  buildWriteSingleCoil,
  buildWriteMultipleCoils,
  buildWriteMultipleRegisters,
  parseRequestPdu,
  buildExceptionPdu,
  parseResponsePdu,
  encodeTcpFrame,
  TcpFrameDecoder,
  encodeRtuFrame,
  decodeRtuFrame,
  toHex,
  fromHex,
} = require('../src/index');

test('crc16 matches the classic Modbus example frame', () => {
  // 01 03 00 00 00 0A is the textbook request; CRC bytes C5 CD on wire.
  const frame = fromHex('01 03 00 00 00 0a');
  assert.equal(crc16(frame), 0xcdc5);
  assert.equal(toHex(appendCrc(frame)), '01 03 00 00 00 0a c5 cd');
  assert.equal(verifyCrc(appendCrc(frame)), true);
  assert.equal(verifyCrc(fromHex('01 03 00 00 00 0a c5 ce')), false);
});

test('bits pack LSB-first and round-trip across byte boundaries', () => {
  const bits = [true, false, true, false, false, false, false, false, true, true];
  assert.equal(toHex(packBits(bits)), '05 03');
  assert.deepEqual(unpackBits(packBits(bits), bits.length), bits);
});

test('read request PDU layout', () => {
  assert.equal(toHex(buildReadRequest(FC.READ_HOLDING_REGISTERS, 0x006b, 3)), '03 00 6b 00 03');
  assert.deepEqual(parseRequestPdu(buildReadRequest(FC.READ_COILS, 19, 37)), {
    functionCode: 1, address: 19, count: 37,
  });
});

test('read count limits are enforced per table kind', () => {
  assert.throws(() => buildReadRequest(FC.READ_COILS, 0, 2001), ModbusException);
  assert.throws(() => buildReadRequest(FC.READ_HOLDING_REGISTERS, 0, 126), ModbusException);
  assert.throws(() => buildReadRequest(FC.READ_COILS, 0, 0), ModbusException);
  assert.equal(buildReadRequest(FC.READ_COILS, 0, 2000).length, 5);
  assert.equal(buildReadRequest(FC.READ_HOLDING_REGISTERS, 0, 125).length, 5);
});

test('write single coil uses FF00 / 0000 and rejects other values', () => {
  assert.equal(toHex(buildWriteSingleCoil(0x00ac, true)), '05 00 ac ff 00');
  assert.equal(toHex(buildWriteSingleCoil(0x00ac, false)), '05 00 ac 00 00');
  assert.throws(() => parseRequestPdu(fromHex('05 00 ac 12 34')), (e) => e.code === 0x03);
});

test('write multiple coils/registers round-trip through the parser', () => {
  const coils = buildWriteMultipleCoils(19, [true, false, true, true, false, false, true, true, true]);
  const parsedCoils = parseRequestPdu(coils);
  assert.equal(parsedCoils.address, 19);
  assert.deepEqual(parsedCoils.values, [true, false, true, true, false, false, true, true, true]);

  const regs = buildWriteMultipleRegisters(1, [0x000a, 0x0102]);
  assert.equal(toHex(regs), '10 00 01 00 02 04 00 0a 01 02');
  assert.deepEqual(parseRequestPdu(regs).values, [0x000a, 0x0102]);
});

test('structurally invalid requests raise illegal-data-value', () => {
  // Byte count disagrees with register count.
  assert.throws(() => parseRequestPdu(fromHex('10 00 01 00 02 02 00 0a')), (e) => e.code === 0x03);
  // Truncated read.
  assert.throws(() => parseRequestPdu(fromHex('03 00 01')), (e) => e.code === 0x03);
  // Unknown function.
  assert.throws(() => parseRequestPdu(fromHex('2b 0e')), (e) => e.code === 0x01);
});

test('exception PDUs parse back into ModbusException with the code', () => {
  const pdu = buildExceptionPdu(FC.READ_HOLDING_REGISTERS, 0x02);
  assert.equal(toHex(pdu), '83 02');
  assert.throws(
    () => parseResponsePdu(pdu, FC.READ_HOLDING_REGISTERS),
    (e) => e instanceof ModbusException && e.code === 0x02 && /Illegal Data Address/.test(e.message),
  );
});

test('register-read response parsing', () => {
  const res = parseResponsePdu(fromHex('03 06 02 2b 00 00 00 64'), FC.READ_HOLDING_REGISTERS);
  assert.deepEqual(res.registers, [0x022b, 0, 100]);
  assert.throws(() => parseResponsePdu(fromHex('04 02 00 01'), FC.READ_HOLDING_REGISTERS), /mismatch/);
  assert.throws(() => parseResponsePdu(fromHex('03 03 00 01 02')), /malformed/);
});

test('MBAP framing: split and coalesced chunks decode correctly', () => {
  const a = encodeTcpFrame(1, 7, buildReadRequest(FC.READ_COILS, 0, 8));
  const b = encodeTcpFrame(2, 9, buildReadRequest(FC.READ_INPUT_REGISTERS, 4, 2));
  assert.equal(toHex(a), '00 01 00 00 00 06 07 01 00 00 00 08');

  const decoder = new TcpFrameDecoder();
  assert.deepEqual(decoder.push(a.subarray(0, 3)), []);
  const frames = decoder.push(Buffer.concat([a.subarray(3), b]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].transactionId, 1);
  assert.equal(frames[0].unitId, 7);
  assert.equal(frames[1].transactionId, 2);
  assert.equal(frames[1].unitId, 9);
});

test('MBAP decoder rejects bad protocol id and absurd lengths', () => {
  const bad = Buffer.from(encodeTcpFrame(1, 1, buildReadRequest(FC.READ_COILS, 0, 1)));
  bad.writeUInt16BE(9, 2);
  assert.throws(() => new TcpFrameDecoder().push(bad), /protocol identifier/);
  const huge = Buffer.from(encodeTcpFrame(1, 1, buildReadRequest(FC.READ_COILS, 0, 1)));
  huge.writeUInt16BE(0xffff, 4);
  assert.throws(() => new TcpFrameDecoder().push(huge), /length/);
});

test('RTU framing round-trips and catches corruption', () => {
  const frame = encodeRtuFrame(1, buildReadRequest(FC.READ_HOLDING_REGISTERS, 0, 10));
  assert.equal(toHex(frame), '01 03 00 00 00 0a c5 cd');
  const decoded = decodeRtuFrame(frame);
  assert.equal(decoded.unitId, 1);
  assert.equal(toHex(decoded.pdu), '03 00 00 00 0a');
  const corrupt = Buffer.from(frame);
  corrupt[3] ^= 0xff;
  assert.throws(() => decodeRtuFrame(corrupt), /CRC/);
});

test('hex helpers accept common notations and reject junk', () => {
  assert.equal(toHex(fromHex('0x01:03-00_00')), '01 03 00 00');
  assert.throws(() => fromHex('xyz'), /invalid hex/);
  assert.throws(() => fromHex('abc'), /invalid hex/);
});
