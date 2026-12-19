'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { execFile } = require('node:child_process');
const path = require('node:path');
const {
  DataStore,
  ModbusClient,
  ModbusException,
  createModbusServer,
  parseConfig,
  readTag,
  writeTag,
  ConfigError,
  encodeTcpFrame,
  buildWriteSingleCoil,
} = require('../src/index');

async function withServer(options, fn) {
  const server = createModbusServer(options);
  const address = await server.listen(0, '127.0.0.1');
  const client = new ModbusClient({ host: '127.0.0.1', port: address.port, timeoutMs: 1000 });
  try {
    return await fn({ server, client, port: address.port });
  } finally {
    client.close();
    await server.close();
  }
}

test('client reads and writes every table against the simulator', async () => {
  const store = new DataStore();
  store.setBit('discreteInputs', 3, true);
  store.setRegister('inputRegisters', 0, 230);
  await withServer({ units: { 1: store } }, async ({ client }) => {
    await client.writeSingleCoil(0, true);
    await client.writeMultipleCoils(8, [true, true, false]);
    assert.deepEqual(await client.readCoils(0, 1), [true]);
    assert.deepEqual(await client.readCoils(8, 3), [true, true, false]);
    assert.deepEqual(await client.readDiscreteInputs(0, 4), [false, false, false, true]);
    await client.writeSingleRegister(10, 0xbeef);
    await client.writeMultipleRegisters(20, [1, 2, 3]);
    assert.deepEqual(await client.readHoldingRegisters(10, 1), [0xbeef]);
    assert.deepEqual(await client.readHoldingRegisters(20, 3), [1, 2, 3]);
    assert.deepEqual(await client.readInputRegisters(0, 1), [230]);
    assert.equal(await client.diagnostics(0xabcd), 0xabcd);
  });
});

test('typed reads/writes over the wire with order and scale', async () => {
  await withServer({}, async ({ client }) => {
    await client.writeTyped(100, 'float32', 87.5, { order: 'CDAB' });
    assert.equal(await client.readTyped('holding', 100, 'float32', { order: 'CDAB' }), 87.5);
    // Wrong order reads garbage, which is exactly the field bug this prevents.
    assert.notEqual(await client.readTyped('holding', 100, 'float32', { order: 'ABCD' }), 87.5);
    await client.writeTyped(110, 'uint16', 23.5, { scale: 0.01 });
    assert.deepEqual(await client.readHoldingRegisters(110, 1), [2350]);
    assert.equal(await client.readTyped('holding', 110, 'uint16', { scale: 0.01 }), 23.5);
    await client.writeTyped(120, 'int32', -123456);
    assert.equal(await client.readTyped('holding', 120, 'int32'), -123456);
  });
});

test('multiple units share one listener with isolated stores', async () => {
  const a = new DataStore();
  const b = new DataStore();
  a.setRegister('holdingRegisters', 0, 111);
  b.setRegister('holdingRegisters', 0, 222);
  await withServer({ units: { 1: a, 7: b } }, async ({ client }) => {
    assert.deepEqual(await client.readHoldingRegisters(0, 1, { unitId: 1 }), [111]);
    assert.deepEqual(await client.readHoldingRegisters(0, 1, { unitId: 7 }), [222]);
    await client.writeSingleRegister(0, 999, { unitId: 7 });
    assert.deepEqual(await client.readHoldingRegisters(0, 1, { unitId: 1 }), [111]);
  });
});

test('unknown unit: gateway exception by default, silence on request', async () => {
  await withServer({}, async ({ client }) => {
    await assert.rejects(
      client.readHoldingRegisters(0, 1, { unitId: 42 }),
      (e) => e instanceof ModbusException && e.code === 0x0b,
    );
  });
  const store = new DataStore();
  await withServer({ units: { 1: store }, unknownUnit: 'silent' }, async ({ port }) => {
    const impatient = new ModbusClient({ host: '127.0.0.1', port, timeoutMs: 120 });
    await assert.rejects(
      impatient.readHoldingRegisters(0, 1, { unitId: 42 }),
      (e) => e.name === 'TimeoutError',
    );
    impatient.close();
  });
});

test('exception responses are not retried; dropped replies are', async () => {
  const store = new DataStore({ holdingRegisters: 10 });
  await withServer({ units: { 1: store } }, async ({ server, port }) => {
    const client = new ModbusClient({ host: '127.0.0.1', port, timeoutMs: 150, retries: 3 });
    const before = server.stats.requests;
    await assert.rejects(client.readHoldingRegisters(50, 1), (e) => e.code === 0x02);
    assert.equal(server.stats.requests - before, 1, 'exception must not be retried');

    server.injectFault({ dropNext: 2 });
    store.setRegister('holdingRegisters', 0, 77);
    assert.deepEqual(await client.readHoldingRegisters(0, 1), [77]);
    assert.equal(server.stats.dropped, 2);
    client.close();
  });
});

test('injected exception surfaces with its code', async () => {
  await withServer({}, async ({ server, client }) => {
    server.injectFault({ exceptionNext: 1, exceptionCode: 0x04 });
    await assert.rejects(client.readCoils(0, 1), (e) => e.code === 0x04);
    assert.deepEqual(await client.readCoils(0, 1), [false]); // next request is clean
  });
});

test('read-only unit rejects writes over the wire', async () => {
  const store = new DataStore();
  await withServer({ units: { 9: { store, readOnly: true } } }, async ({ client }) => {
    await assert.rejects(
      client.writeSingleRegister(0, 1, { unitId: 9 }),
      (e) => e instanceof ModbusException && e.code === 0x01,
    );
    assert.deepEqual(await client.readHoldingRegisters(0, 1, { unitId: 9 }), [0]);
  });
});

test('broadcast write (unit 0) applies everywhere and is never answered', async () => {
  const a = new DataStore();
  const b = new DataStore();
  await withServer({ units: { 1: a, 2: b } }, async ({ server, port }) => {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(port, '127.0.0.1', () => {
        socket.write(encodeTcpFrame(1, 0, buildWriteSingleCoil(4, true)));
        setTimeout(() => { socket.destroy(); resolve(); }, 100);
      });
      socket.on('data', () => reject(new Error('broadcast must not be answered')));
      socket.on('error', reject);
    });
    assert.deepEqual(a.readBits('coils', 4, 1), [true]);
    assert.deepEqual(b.readBits('coils', 4, 1), [true]);
    assert.equal(server.stats.broadcasts, 1);
  });
});

test('concurrent client calls are serialized and all answered', async () => {
  const store = new DataStore();
  for (let i = 0; i < 20; i++) store.setRegister('holdingRegisters', i, i * 10);
  await withServer({ units: { 1: store }, delayMs: 5 }, async ({ client }) => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => client.readHoldingRegisters(i, 1)),
    );
    results.forEach((r, i) => assert.deepEqual(r, [i * 10]));
  });
});

test('poll delivers values, reports errors, and stops', async () => {
  const store = new DataStore();
  store.setRegister('holdingRegisters', 0, 5);
  await withServer({ units: { 1: store } }, async ({ client }) => {
    const values = [];
    const handle = client.poll(
      (c) => c.readHoldingRegisters(0, 1),
      { intervalMs: 10, onValue: (v) => values.push(v[0]) },
    );
    await new Promise((r) => setTimeout(r, 65));
    handle.stop();
    await handle.done;
    assert.ok(values.length >= 2, `expected several polls, got ${values.length}`);
    assert.ok(values.every((v) => v === 5));

    const errors = [];
    const failing = client.poll(
      (c) => c.readHoldingRegisters(0, 1, { unitId: 42 }),
      { intervalMs: 10, onError: (e) => errors.push(e) },
    );
    await new Promise((r) => setTimeout(r, 45));
    failing.stop();
    await failing.done;
    assert.ok(errors.length >= 1 && errors[0].code === 0x0b);
  });
});

test('config parsing seeds tables and tags, and validates hard', () => {
  const config = parseConfig({
    units: [{
      id: 1,
      coils: { 0: true },
      holdingRegisters: { 100: 2350 },
      tags: [
        { name: 'pressure', table: 'holding', address: 100, type: 'uint16', scale: 0.01 },
        { name: 'temp', table: 'input', address: 200, type: 'float32', order: 'CDAB', value: 87.5 },
      ],
    }],
  });
  assert.equal(readTag(config, config.tags[0]), 23.5);
  assert.equal(readTag(config, config.tags[1]), 87.5);
  writeTag(config, config.tags[0], 10);
  assert.equal(readTag(config, config.tags[0]), 10);
  assert.throws(() => writeTag(config, config.tags[1], 1), ConfigError);

  assert.throws(() => parseConfig({ units: [] }), ConfigError);
  assert.throws(() => parseConfig({ units: [{ id: 0 }] }), ConfigError);
  assert.throws(() => parseConfig({ units: [{ id: 1 }, { id: 1 }] }), /duplicate unit/);
  assert.throws(
    () => parseConfig({ units: [{ id: 1, holdingRegisters: { 0: 70000 } }] }),
    ConfigError,
  );
  assert.throws(
    () => parseConfig({
      units: [{ id: 1, tags: [{ name: 'x', table: 'holding', address: 0, type: 'float64' }] }],
    }),
    /type must be one of/,
  );
  assert.throws(() => parseConfig('{not json'), ConfigError);
});

test('example plant config loads and its tags read sensibly', () => {
  const { loadConfigFile } = require('../src/index');
  const config = loadConfigFile(path.join(__dirname, '..', 'examples', 'plant.json'));
  const byName = Object.fromEntries(config.tags.map((t) => [t.name, readTag(config, t)]));
  assert.equal(byName.steamPressure, 23.5);
  assert.equal(byName.feedwaterTemp, 87.5);
  assert.equal(byName.totalSteamKg, 1234567);
  assert.equal(byName.pumpSpeedRpm, 1450);
  assert.equal(byName.gridVoltage, 230);
});

function runCli(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(__dirname, '..', 'cli', 'modbusforge.js'), ...args],
      { timeout: 15000 },
      (error, stdout, stderr) => resolve({
        code: error ? error.code : 0,
        stdout,
        stderr,
      }),
    );
  });
}

test('CLI demo, check and frame commands work end to end', async () => {
  const demo = await runCli(['demo']);
  assert.equal(demo.code, 0, demo.stderr);
  assert.match(demo.stdout, /steamPressure\s+= 23\.5 bar/);
  assert.match(demo.stdout, /retry read = 2350/);

  const check = await runCli(['check', '--config', path.join(__dirname, '..', 'examples', 'plant.json')]);
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, /config OK: 3 unit\(s\)/);
  assert.match(check.stdout, /steamPressure = 23\.5/);

  const frame = await runCli(['frame', 'read', '--address', '0', '--count', '10', '--unit', '1']);
  assert.equal(frame.code, 0, frame.stderr);
  assert.match(frame.stdout, /RTU : 01 03 00 00 00 0a c5 cd/);

  const decode = await runCli(['frame', 'decode', '--rtu', '01 03 00 00 00 0a c5 cd']);
  assert.equal(decode.code, 0, decode.stderr);
  assert.match(decode.stdout, /"count":10/);

  const bad = await runCli(['check', '--config', '/nonexistent/plant.json']);
  assert.equal(bad.code, 2);
});
