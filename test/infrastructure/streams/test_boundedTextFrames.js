import assert from 'node:assert/strict';
import boundedTextFrames from '../../../src/infrastructure/streams/boundedTextFrames.js';
import namedSerialDevices from '../../../src/infrastructure/streams/namedSerialDevices.js';

describe('bounded serial text framing', function() {
    it('keeps incomplete input after accepted and filtered frames', function() {
        const frame = boundedTextFrames('noise<open:4>extra<skip>noise<open:', {
            start: '<', end: '>', accept(text) { return text.startsWith('<open:'); }
        });
        assert.deepEqual(frame.messages(), ['<open:4']);
        assert.equal(frame.remainder(), 'noise<open:');
        assert.throws(() => { boundedTextFrames('123456', { start: '<', end: '>', maxBytes: 5 }); }, /capacity/u);
    });

    it('keeps embedded path colons while parsing the configured serial line format', function() {
        const devices = namedSerialDevices('unit-a:/dev/example:connector:9600:8E1, unit-b:/dev/ttyS1:19200:7O2',
            { variable: 'LAB_DEVICES', label: 'Lab' });
        assert.deepEqual(devices, [
            { name: 'unit-a', path: '/dev/example:connector', baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1 },
            { name: 'unit-b', path: '/dev/ttyS1', baudRate: 19200, dataBits: 7, parity: 'odd', stopBits: 2 }
        ]);
    });
});
