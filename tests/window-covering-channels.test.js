'use strict';

// Exercise the shipped accessory and deduplication patch with mocked HomeKit
// services and Tuya status data. No cloud account, device or Homebridge is needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

function loadCurtainClass() {
    const timers = new Set();
    const setTimer = (fn, delay) => {
        const timer = { fn, delay };
        timers.add(timer);
        return timer;
    };
    const clearTimer = timer => timers.delete(timer);
    const Service = { WindowCovering: { UUID: 'covering' }, Switch: { UUID: 'switch' } };
    const Characteristic = {
        CurrentPosition: 'current', TargetPosition: 'target',
        PositionState: { DECREASING: 0, INCREASING: 1, STOPPED: 2 },
        Name: 'name'
    };

    class MockCharacteristic {
        onGet(fn) { this.getHandler = fn; return this; }
        onSet(fn) { this.setHandler = fn; return this; }
        setProps() { return this; }
    }
    class MockService {
        constructor(type, name, subtype) {
            this.UUID = type.UUID;
            this.displayName = name;
            this.subtype = subtype;
            this.values = new Map();
        }
        getCharacteristic(type) {
            if (!this.values.has(type)) this.values.set(type, new MockCharacteristic());
            return this.values.get(type);
        }
        updateCharacteristic(type, value) {
            this.getCharacteristic(type).value = value;
            return this;
        }
    }
    class MockBase {
        constructor(schema, status = {}) {
            this.Service = Service;
            this.Characteristic = Characteristic;
            this.device = {
                name: 'Gardin', id: 'test',
                schema: schema.map(code => ({ code })),
                status: Object.entries(status).map(([code, value]) => ({ code, value })),
            };
            this.platform = {
                getDeviceConfig: () => ({ windowCovering: { channels: {
                    control: { invertPosition: true },
                    control_2: { invertPosition: false }
                } } }),
                api: { updatePlatformAccessories() {} }
            };
            this.log = { warn() {}, debug() {} };
            this.sentCommands = [];
            this.accessory = {
                services: [],
                getServiceById(type, subtype) {
                    return this.services.find(s => s.UUID === type.UUID && s.subtype === subtype);
                },
                addService(type, name, subtype) {
                    const service = new MockService(type, name, subtype);
                    this.services.push(service);
                    return service;
                },
                removeService(service) {
                    this.services = this.services.filter(s => s !== service);
                },
            };
        }
        getSchema(...codes) {
            return codes.map(code => this.device.schema.find(s => s.code === code)).find(Boolean);
        }
        getStatus(code) {
            return this.device.status.find(s => s.code === code);
        }
        async updateAllValues() {
            for (const service of this.accessory.services) {
                for (const characteristic of service.values.values()) {
                    if (characteristic.getHandler) characteristic.value = await characteristic.getHandler();
                }
            }
        }
        async sendCommands(commands) {
            this.sentCommands.push(commands);
        }
        async onDeviceStatusUpdate(status) {
            // In production the device manager merges status before notifying
            // the accessory. Model that and the base characteristic refresh.
            for (const item of status) this.setStatusValue(item.code, item.value);
            await this.updateAllValues();
        }
    }

    const names = { configureName(_accessory, service, name) { service.displayName = name; } };
    const limit = (value, min, max) => Math.min(Math.max(value, min), max);
    function load(file, lookup) {
        const mod = { exports: {} };
        const content = fs.readFileSync(path.join(root, file), 'utf8');
        const evaluate = new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', content);
        evaluate(request => {
            if (!Object.hasOwn(lookup, request)) throw new Error('Unmocked import: ' + request);
            return lookup[request];
        }, mod, mod.exports, setTimer, clearTimer);
        return mod.exports;
    }
    const original = load('dist/shared/accessories/WindowCoveringAccessory.js', {
        '../util/util': { limit },
        './BaseAccessory': MockBase,
        './characteristic/Name': names,
    });
    const Accessory = load('dist/patches/WindowCoveringDeduplicate.js', {
        '../shared/accessories/WindowCoveringAccessory': original,
        '../shared/accessories/characteristic/Name': names,
    });
    return { Accessory, Characteristic, Service, timers };
}

function single() {
    const { Accessory, Characteristic, Service, timers } = loadCurtainClass();
    const curtain = new Accessory(
        ['mach_operate', 'position', 'percent_state'],
        { mach_operate: 'stop', position: 20, percent_state: 20 }
    );
    curtain.configureServices();
    return { curtain, Characteristic, Service, timers };
}
const keys = map => [...(map?.keys() || [])];

test('ordinary status messages process only the configured channel with generic DPs', async () => {
    const { curtain, Characteristic } = single();
    const service = curtain.getServiceForIndex(0);
    await curtain.onDeviceStatusUpdate([{ code: 'mach_operate', value: 'open' }]);
    assert.deepEqual(keys(curtain.externalMovementTimers), [0]);
    assert.deepEqual(keys(curtain.externalMovementTargets), [0]);
    await curtain.onDeviceStatusUpdate([
        { code: 'mach_operate', value: 'stop' },
        { code: 'percent_state', value: 20 },
    ]);
    assert.deepEqual(keys(curtain.externalMovementTimers), []);
    assert.deepEqual(Object.keys(curtain.targetPosition), ['0']);
    assert.equal(service.getCharacteristic(Characteristic.CurrentPosition).value, 80);
    assert.equal(service.getCharacteristic(Characteristic.TargetPosition).value, 80);
    assert.equal(curtain.getStatus('percent_state').value, 20);
    assert.equal(curtain.accessory.services.length, 1);
    assert.equal(curtain.getServiceForIndex(0), service);
});

test('unconfigured channel lookup and delayed settlements cannot write channel 0', async () => {
    const { curtain } = single();
    assert.throws(() => curtain.getServiceForIndex(1), /not configured/);
    const before = JSON.stringify(curtain.device.status);
    curtain.scheduleExternalMovementSettle(1, 'phantom');
    curtain.scheduleHomeKitMovementSettle(1, 100);
    await curtain.settleExternalMovement(1, 'phantom');
    await curtain.settleHomeKitMovement(1, 100);
    assert.equal(JSON.stringify(curtain.device.status), before);
    assert.equal(curtain.accessory.services.length, 1);
    assert.deepEqual(keys(curtain.externalMovementTimers), []);
    assert.deepEqual(keys(curtain.homeKitMovementTimers), []);
});

test('position-only notification cannot start a phantom timer', async () => {
    const { curtain } = single();
    await curtain.onDeviceStatusUpdate([{ code: 'position', value: 65 }]);
    assert.deepEqual(keys(curtain.externalMovementTimers), [0]);
    assert.equal(curtain.accessory.services.length, 1);
});

test('a late schema update cannot create an unmanaged second HomeKit service', async () => {
    const { curtain } = single();
    curtain.device.schema.push({ code: 'control_2' }, { code: 'percent_control_2' });
    await curtain.onDeviceStatusUpdate([{ code: 'control_2', value: 'open' }]);
    assert.equal(curtain.accessory.services.length, 1);
    assert.deepEqual(keys(curtain.externalMovementTimers), []);
    assert.throws(() => curtain.getServiceForIndex(1), /not configured/);
    curtain.configureServices();
    assert.equal(curtain.accessory.services.length, 2);
    assert.notEqual(curtain.getServiceForIndex(1), curtain.getServiceForIndex(0));
});

test('genuine two-control curtain retains distinct services and status handling', async () => {
    const { Accessory, Characteristic } = loadCurtainClass();
    const curtain = new Accessory(
        ['control', 'control_2', 'percent_control', 'percent_control_2', 'percent_state'],
        { control: 'stop', control_2: 'stop', percent_control: 20, percent_control_2: 20, percent_state: 20 }
    );
    curtain.configureServices();
    const primary = curtain.getServiceForIndex(0);
    const secondary = curtain.getServiceForIndex(1);
    assert.notEqual(primary, secondary);
    assert.equal(primary.subtype, 'control');
    assert.equal(secondary.subtype, 'control_2');
    assert.equal(typeof secondary.getCharacteristic(Characteristic.TargetPosition).setHandler, 'function');
    await curtain.onDeviceStatusUpdate([{ code: 'control_2', value: 'open' }]);
    assert.deepEqual(keys(curtain.externalMovementTargets), [1]);
    assert.deepEqual(keys(curtain.externalMovementTimers), [1]);
    assert.equal(curtain.accessory.services.length, 2);
});

test('second channel with explicit percent_control_2 but no control_2 is configured', async () => {
    const { Accessory, Characteristic } = loadCurtainClass();
    const curtain = new Accessory(
        ['control', 'percent_control', 'percent_control_2', 'percent_state'],
        { control: 'stop', percent_control: 20, percent_control_2: 20, percent_state: 20 }
    );
    curtain.configureServices();
    assert.equal(curtain.accessory.services.length, 2);
    assert.equal(typeof curtain.getServiceForIndex(1).getCharacteristic(Characteristic.TargetPosition).setHandler, 'function');
    await curtain.onDeviceStatusUpdate([{ code: 'percent_control_2', value: 90 }]);
    assert.deepEqual(keys(curtain.externalMovementTimers), [1]);
});

test('reconfiguration to one channel removes its old service and timers only', async () => {
    const { Accessory } = loadCurtainClass();
    const curtain = new Accessory(
        ['mach_operate', 'position', 'percent_state', 'control_2', 'percent_control_2'],
        { mach_operate: 'stop', position: 20, percent_state: 20, control_2: 'stop', percent_control_2: 20 }
    );
    curtain.configureServices();
    const primary = curtain.getServiceForIndex(0);
    await curtain.onDeviceStatusUpdate([{ code: 'control_2', value: 'open' }]);
    assert.deepEqual(keys(curtain.externalMovementTimers), [1]);
    curtain.device.schema = curtain.device.schema.filter(s => !s.code.endsWith('_2'));
    const before = JSON.stringify(curtain.device.status);
    // A timer already in flight must not use a generic fallback after loss
    // of the second channel's explicit schema.
    await curtain.settleExternalMovement(1, 'schema lost');
    assert.equal(JSON.stringify(curtain.device.status), before);
    curtain.configureServices();
    assert.deepEqual(keys(curtain.externalMovementTimers), []);
    assert.equal(curtain.accessory.services.length, 1);
    assert.equal(curtain.getServiceForIndex(0), primary);
    assert.throws(() => curtain.getServiceForIndex(1), /not configured/);
});

test('HomeKit command after a Tuya stop uses only the inverted real channel', async () => {
    const { curtain, Characteristic } = single();
    await curtain.onDeviceStatusUpdate([{ code: 'mach_operate', value: 'stop' }]);
    await curtain.getServiceForIndex(0).getCharacteristic(Characteristic.TargetPosition).setHandler(25);
    assert.deepEqual(curtain.sentCommands, [[{ code: 'position', value: 75 }]]);
    assert.deepEqual(keys(curtain.homeKitMovementTimers), [0]);
    assert.equal(curtain.accessory.services.length, 1);
});

test('second real channel sends commands to its own percentage DP', async () => {
    const { Accessory, Characteristic } = loadCurtainClass();
    const curtain = new Accessory(
        ['control', 'control_2', 'percent_control', 'percent_control_2', 'percent_state'],
        { control: 'stop', control_2: 'stop', percent_control: 20, percent_control_2: 20, percent_state: 20 }
    );
    curtain.configureServices();
    await curtain.getServiceForIndex(1).getCharacteristic(Characteristic.TargetPosition).setHandler(25);
    assert.deepEqual(curtain.sentCommands, [[{ code: 'percent_control_2', value: 25 }]]);
    assert.deepEqual(keys(curtain.homeKitMovementTimers), [1]);
});
