import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { mock } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { afterEach, beforeEach, describe, it } from 'mocha';
import ModbusRTU from 'modbus-serial';
import modbusSource from '../../../src/infrastructure/streams/modbusSource.js';
import fakeClock from './fakeClock.js';

describe('Modbus TCP offline lifecycle', () => {
    const sockets = [];
    const failures = [];
    let source;
    let reads;

    beforeEach(() => {
        mock.timers.enable({ apis: ['setTimeout'] });
        // Keep the real driver, socket abort and open callback. No network I/O.
        mock.method(Socket.prototype, 'connect', function () {
            sockets.push(this);
            return this;
        });
        reads = mock.method(ModbusRTU.prototype, 'readHoldingRegisters', () => {
            throw new Error('unexpected read');
        });
        source = modbusSource('offline.invalid', 502, 0, 1, 1, { accept: assert.fail },
            fakeClock(), { error(message) { failures.push(message); } });
    });

    afterEach(() => {
        for (const socket of sockets) { socket.destroy(); }
        sockets.length = 0;
        failures.length = 0;
        mock.restoreAll();
        mock.timers.reset();
    });

    it('retries a cancelled dial and stops during the next dial without reading', async () => {
        await source.start();
        await settle();
        assert.equal(sockets.length, 1);
        mock.timers.tick(4000);
        await settle();
        assert.equal(sockets[0].destroyed, true);
        assert.equal(failures.length, 1);
        mock.timers.tick(1000);
        await settle();
        assert.equal(sockets.length, 2);
        await source.stop();
        assert.equal(sockets[1].destroyed, true);
        mock.timers.tick(30000);
        await settle();
        assert.equal(sockets.length, 2);
        assert.equal(reads.mock.callCount(), 0);
    });

    it('cancels backoff on hold after the original deadline has passed', async () => {
        await source.start();
        await settle();
        mock.timers.tick(4000);
        await settle();
        mock.timers.tick(1000);
        await settle();
        mock.timers.tick(4000);
        await settle();
        assert.equal(failures.length, 2);
        await source.stop();
        mock.timers.tick(30000);
        await settle();
        assert.equal(sockets.length, 2);
        assert.ok(sockets.every((socket) => { return socket.destroyed; }));
        assert.equal(reads.mock.callCount(), 0);
    });

    it('does not certify a clean stop when the driver ignores cancellation', async () => {
        mock.method(ModbusRTU.prototype, 'connectTCP', () => { return new Promise(() => {}); });
        await source.start();
        mock.timers.tick(5000);
        await settle();
        await assert.rejects(source.stop(), { code: 'OPERATION_TIMEOUT' });
        await assert.rejects(source.start(), { code: 'OPERATION_TIMEOUT' });
        assert.equal(reads.mock.callCount(), 0);
    });
});
