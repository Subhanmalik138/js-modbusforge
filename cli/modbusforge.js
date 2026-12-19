#!/usr/bin/env node
'use strict';

/**
 * modbusforge CLI: run a simulator from a config file, read/write
 * values on a live device, scan unit ids, inspect raw frames, or run
 * the self-contained demo. Exit codes: 0 ok, 1 device/runtime error,
 * 2 usage or config error.
 */

const {
  FC,
  ModbusClient,
  ModbusException,
  createModbusServer,
  loadConfigFile,
  parseConfig,
  readTag,
  buildReadRequest,
  encodeTcpFrame,
  encodeRtuFrame,
  decodeRtuFrame,
  parseRequestPdu,
  parseResponsePdu,
  toHex,
  fromHex,
} = require('../src/index');

const USAGE = `modbusforge — Modbus TCP simulator & client

Usage:
  modbusforge serve --config <file> [--port N] [--host H]
  modbusforge check --config <file> [--json]
  modbusforge read --table coils|discrete|holding|input --address N --count N
                   [--host H] [--port N] [--unit N] [--type T] [--order O]
                   [--scale S] [--offset O] [--json]
  modbusforge write-coil --address N --value true|false [connection flags]
  modbusforge write-register --address N --value N [connection flags]
  modbusforge write-typed --address N --type T --value V [--order O] [--scale S]
  modbusforge scan [--from N] [--to N] [--host H] [--port N] [--timeout MS] [--json]
  modbusforge frame read --address N --count N [--unit N] [--table T]
  modbusforge frame decode --rtu|--tcp "<hex bytes>"
  modbusforge demo [--json]

Connection flags: --host (127.0.0.1) --port (502) --unit (1)
                  --timeout MS (2000) --retries N (0)
Types: int16 uint16 int32 uint32 float32   Orders: ABCD BADC CDAB DCBA`;

const BOOLEAN_FLAGS = new Set(['json', 'rtu', 'tcp', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(arg.slice(2))) {
        flags[arg.slice(2)] = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function usageError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

function intFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (!Number.isInteger(value)) throw usageError(`--${name} must be an integer, got ${flags[name]}`);
  return value;
}

function numFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (Number.isNaN(value)) throw usageError(`--${name} must be a number, got ${flags[name]}`);
  return value;
}

function clientFromFlags(flags) {
  return new ModbusClient({
    host: flags.host || '127.0.0.1',
    port: intFlag(flags, 'port', 502),
    unitId: intFlag(flags, 'unit', 1),
    timeoutMs: intFlag(flags, 'timeout', 2000),
    retries: intFlag(flags, 'retries', 0),
  });
}

function emit(flags, human, data) {
  if (flags.json) console.log(JSON.stringify(data, null, 2));
  else console.log(human);
}

const TABLE_FC = {
  coils: FC.READ_COILS,
  discrete: FC.READ_DISCRETE_INPUTS,
  holding: FC.READ_HOLDING_REGISTERS,
  input: FC.READ_INPUT_REGISTERS,
};

async function cmdServe(flags) {
  if (!flags.config) throw usageError('serve needs --config <file>');
  const config = loadConfigFile(flags.config);
  const server = createModbusServer({
    units: config.units,
    unknownUnit: config.unknownUnit,
    delayMs: config.delayMs,
  });
  const address = await server.listen(
    intFlag(flags, 'port', config.port),
    flags.host || config.host,
  );
  console.log(
    `modbusforge simulator listening on ${address.address}:${address.port} ` +
      `(units: ${[...config.units.keys()].join(', ')}, tags: ${config.tags.length})`,
  );
  console.log('Ctrl+C to stop.');
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  console.log(
    `stopped: ${server.stats.requests} requests, ${server.stats.exceptions} exceptions, ` +
      `${server.stats.dropped} dropped`,
  );
}

function cmdCheck(flags) {
  if (!flags.config) throw usageError('check needs --config <file>');
  const config = loadConfigFile(flags.config);
  const tags = config.tags.map((tag) => ({ ...tag, value: readTag(config, tag) }));
  const lines = [
    `config OK: ${config.units.size} unit(s) [${[...config.units.keys()].join(', ')}], ` +
      `${tags.length} tag(s), port ${config.port}, unknownUnit=${config.unknownUnit}`,
    ...tags.map(
      (t) => `  ${t.name} = ${t.value}  (unit ${t.unitId}, ${t.table}@${t.address}, ${t.type}/${t.order})`,
    ),
  ];
  emit(flags, lines.join('\n'), {
    ok: true,
    units: [...config.units.keys()],
    port: config.port,
    unknownUnit: config.unknownUnit,
    tags,
  });
}

async function cmdRead(flags) {
  const table = flags.table || 'holding';
  if (!TABLE_FC[table]) throw usageError(`--table must be coils|discrete|holding|input, got ${table}`);
  const address = intFlag(flags, 'address', undefined);
  if (address === undefined) throw usageError('read needs --address N');
  const client = clientFromFlags(flags);
  try {
    if (flags.type) {
      if (table !== 'holding' && table !== 'input') {
        throw usageError('--type only applies to holding/input registers');
      }
      const value = await client.readTyped(table, address, flags.type, {
        order: flags.order || 'ABCD',
        scale: numFlag(flags, 'scale', 1),
        offset: numFlag(flags, 'offset', 0),
      });
      emit(flags, `${table}[${address}] (${flags.type}) = ${value}`, {
        table, address, type: flags.type, value,
      });
      return;
    }
    const count = intFlag(flags, 'count', 1);
    const values =
      table === 'coils' ? await client.readCoils(address, count)
      : table === 'discrete' ? await client.readDiscreteInputs(address, count)
      : table === 'holding' ? await client.readHoldingRegisters(address, count)
      : await client.readInputRegisters(address, count);
    emit(
      flags,
      values.map((v, i) => `${table}[${address + i}] = ${v}`).join('\n'),
      { table, address, values },
    );
  } finally {
    client.close();
  }
}

async function cmdWriteCoil(flags) {
  const address = intFlag(flags, 'address', undefined);
  if (address === undefined || flags.value === undefined) {
    throw usageError('write-coil needs --address N --value true|false');
  }
  if (!['true', 'false', '1', '0'].includes(String(flags.value))) {
    throw usageError('--value must be true or false');
  }
  const value = flags.value === 'true' || flags.value === '1';
  const client = clientFromFlags(flags);
  try {
    await client.writeSingleCoil(address, value);
    emit(flags, `coils[${address}] = ${value}`, { address, value });
  } finally {
    client.close();
  }
}

async function cmdWriteRegister(flags) {
  const address = intFlag(flags, 'address', undefined);
  const value = intFlag(flags, 'value', undefined);
  if (address === undefined || value === undefined) {
    throw usageError('write-register needs --address N --value N');
  }
  const client = clientFromFlags(flags);
  try {
    await client.writeSingleRegister(address, value);
    emit(flags, `holdingRegisters[${address}] = ${value}`, { address, value });
  } finally {
    client.close();
  }
}

async function cmdWriteTyped(flags) {
  const address = intFlag(flags, 'address', undefined);
  const value = numFlag(flags, 'value', undefined);
  if (address === undefined || value === undefined || !flags.type) {
    throw usageError('write-typed needs --address N --type T --value V');
  }
  const client = clientFromFlags(flags);
  try {
    await client.writeTyped(address, flags.type, value, {
      order: flags.order || 'ABCD',
      scale: numFlag(flags, 'scale', 1),
      offset: numFlag(flags, 'offset', 0),
    });
    emit(flags, `holdingRegisters[${address}] (${flags.type}) = ${value}`, {
      address, type: flags.type, value,
    });
  } finally {
    client.close();
  }
}

/**
 * Probe unit ids with a 1-register read. A normal reply or a device
 * exception (illegal address etc.) means a device is there; a gateway
 * 0x0B or a timeout means it is not.
 */
async function cmdScan(flags) {
  const from = intFlag(flags, 'from', 1);
  const to = intFlag(flags, 'to', 247);
  if (from < 1 || to > 247 || from > to) throw usageError('scan range must satisfy 1 <= from <= to <= 247');
  const client = clientFromFlags(flags);
  if (flags.timeout === undefined) client.timeoutMs = 300;
  const found = [];
  try {
    for (let unitId = from; unitId <= to; unitId++) {
      try {
        await client.readHoldingRegisters(0, 1, { unitId });
        found.push({ unitId, status: 'responding' });
      } catch (err) {
        if (err instanceof ModbusException && err.code !== 0x0b) {
          found.push({ unitId, status: 'responding', exception: err.code });
        } else if (!(err instanceof ModbusException) && err.name !== 'TimeoutError') {
          throw err; // connection-level failure: scanning further is pointless
        }
      }
    }
  } finally {
    client.close();
  }
  emit(
    flags,
    found.length
      ? found.map((f) => `unit ${f.unitId}: responding`).join('\n')
      : `no units responded in ${from}..${to}`,
    { from, to, found },
  );
}

function cmdFrame(positional, flags) {
  const sub = positional[1];
  if (sub === 'read') {
    const table = flags.table || 'holding';
    if (!TABLE_FC[table]) throw usageError(`--table must be coils|discrete|holding|input, got ${table}`);
    const address = intFlag(flags, 'address', 0);
    const count = intFlag(flags, 'count', 1);
    const unit = intFlag(flags, 'unit', 1);
    const pdu = buildReadRequest(TABLE_FC[table], address, count);
    emit(
      flags,
      [
        `PDU : ${toHex(pdu)}`,
        `TCP : ${toHex(encodeTcpFrame(1, unit, pdu))}`,
        `RTU : ${toHex(encodeRtuFrame(unit, pdu))}`,
      ].join('\n'),
      { pdu: toHex(pdu), tcp: toHex(encodeTcpFrame(1, unit, pdu)), rtu: toHex(encodeRtuFrame(unit, pdu)) },
    );
    return;
  }
  if (sub === 'decode') {
    const hex = positional[2];
    if (!hex) throw usageError('frame decode needs a hex string');
    const bytes = fromHex(hex);
    let unitId;
    let pdu;
    if (flags.rtu) {
      ({ unitId, pdu } = decodeRtuFrame(bytes));
    } else if (flags.tcp) {
      if (bytes.length < 8) throw usageError('TCP frame too short');
      unitId = bytes[6];
      pdu = bytes.subarray(7);
      console.log(`transaction ${bytes.readUInt16BE(0)}, protocol ${bytes.readUInt16BE(2)}`);
    } else {
      throw usageError('frame decode needs --rtu or --tcp');
    }
    console.log(`unit ${unitId}, PDU: ${toHex(pdu)}`);
    try {
      console.log('as request :', JSON.stringify(parseRequestPdu(pdu)));
    } catch (err) {
      console.log('as request :', err.message);
    }
    try {
      console.log('as response:', JSON.stringify(parseResponsePdu(pdu)));
    } catch (err) {
      console.log('as response:', err.message);
    }
    return;
  }
  throw usageError('frame needs a subcommand: read | decode');
}

/** Self-contained demo: simulator + client in one process. */
async function cmdDemo(flags) {
  const config = parseConfig({
    port: 0,
    units: [
      {
        id: 1,
        name: 'boiler',
        coils: { 0: true, 1: false },
        holdingRegisters: { 100: 2350 },
        tags: [
          { name: 'steamPressure', table: 'holding', address: 100, type: 'uint16', scale: 0.01 },
          { name: 'feedwaterTemp', table: 'input', address: 200, type: 'float32', order: 'CDAB', value: 87.5 },
        ],
      },
      { id: 7, name: 'pump-skid', holdingRegisters: { 0: 1450 } },
    ],
  });
  const server = createModbusServer({ units: config.units, unknownUnit: config.unknownUnit });
  const address = await server.listen(0, '127.0.0.1');
  const client = new ModbusClient({ host: '127.0.0.1', port: address.port, unitId: 1, timeoutMs: 2000 });
  const log = [];
  try {
    log.push(`simulator on 127.0.0.1:${address.port} (units 1, 7)`);
    log.push(`coils[0..1]        = ${(await client.readCoils(0, 2)).join(', ')}`);
    log.push(`steamPressure      = ${await client.readTyped('holding', 100, 'uint16', { scale: 0.01 })} bar`);
    log.push(`feedwaterTemp      = ${await client.readTyped('input', 200, 'float32', { order: 'CDAB' })} C`);
    await client.writeSingleCoil(1, true);
    log.push(`coils[1] after write = ${(await client.readCoils(1, 1))[0]}`);
    await client.writeTyped(110, 'float32', 3.25, { order: 'CDAB' });
    log.push(`setpoint readback  = ${await client.readTyped('holding', 110, 'float32', { order: 'CDAB' })}`);
    log.push(`pump speed (unit7) = ${(await client.readHoldingRegisters(0, 1, { unitId: 7 }))[0]} rpm`);
    try {
      await client.readHoldingRegisters(0, 1, { unitId: 42 });
    } catch (err) {
      log.push(`unit 42            -> ${err.message}`);
    }
    server.injectFault({ dropNext: 1 });
    const retrying = new ModbusClient({
      host: '127.0.0.1', port: address.port, unitId: 1, timeoutMs: 150, retries: 2,
    });
    log.push(`after dropped reply, retry read = ${(await retrying.readHoldingRegisters(100, 1))[0]}`);
    retrying.close();
    log.push(
      `server stats: ${server.stats.requests} requests, ${server.stats.exceptions} exceptions, ` +
        `${server.stats.dropped} dropped`,
    );
  } finally {
    client.close();
    await server.close();
  }
  emit(flags, log.join('\n'), { ok: true, log });
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  switch (command) {
    case 'serve': return cmdServe(flags);
    case 'check': return cmdCheck(flags);
    case 'read': return cmdRead(flags);
    case 'write-coil': return cmdWriteCoil(flags);
    case 'write-register': return cmdWriteRegister(flags);
    case 'write-typed': return cmdWriteTyped(flags);
    case 'scan': return cmdScan(flags);
    case 'frame': return cmdFrame(positional, flags);
    case 'demo': return cmdDemo(flags);
    case undefined:
    case 'help':
      console.log(USAGE);
      return undefined;
    default:
      throw usageError(`unknown command "${command}"\n\n${USAGE}`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err.message}`);
    process.exitCode = err.exitCode || (err.name === 'ConfigError' ? 2 : 1);
  });
}

module.exports = { main, parseArgs };
