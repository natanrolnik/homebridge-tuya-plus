'use strict';

const ValveAccessory = require('../lib/ValveAccessory');
const { HAP } = require('./support/mocks');

const { Service, Characteristic } = HAP;

// Distinct characteristics per type (support/mocks.js shares one), so the
// Active / InUse / SetDuration / RemainingDuration interplay can be asserted.
function makeChar(uuid) {
    return {
        UUID: uuid,
        value: null,
        props: { perms: [] },
        _handlers: {},
        updateValue(v) { this.value = v; return this; },
        setValue(v) { this.value = v; return this; },
        setProps(p) { Object.assign(this.props, p); return this; },
        onGet(fn) { this._handlers.get = fn; return this; },
        onSet(fn) { this._handlers.set = fn; return this; },
        on(ev, fn) { this._handlers[ev] = fn; return this; },
        triggerSet(v) { return this._handlers.set(v); },
        triggerGet() { return this._handlers.get(); },
    };
}

function makeService(uuid, displayName, subtype) {
    const chars = {};
    return {
        UUID: uuid,
        displayName,
        subtype: subtype || null,
        characteristics: [],
        getCharacteristic(type) {
            if (!chars[type.UUID]) {
                chars[type.UUID] = makeChar(type.UUID);
                this.characteristics.push(chars[type.UUID]);
            }
            return chars[type.UUID];
        },
        setCharacteristic() { return this; },
        optionalCharacteristics: [],
        testCharacteristic(type) { return this.optionalCharacteristics.includes(type.UUID) || !!chars[type.UUID]; },
        addOptionalCharacteristic(type) { this.optionalCharacteristics.push(type.UUID); },
    };
}

function makeHarness(state = {}, context = {}, accessoryContext = {}, existingServices = []) {
    const valve = makeService(Service.Valve.UUID, 'Boiler');
    const services = [valve, ...existingServices];
    const accessory = {
        context: accessoryContext,
        services,
        on() {},
        getService: type => services.find(s => s.UUID === type.UUID && !s.subtype) || services.find(s => s.UUID === type.UUID),
        getServiceById: (type, subtype) => services.find(s => s.UUID === type.UUID && s.subtype === subtype),
        addService(type, name, subtype) {
            const service = makeService(type.UUID, name, subtype);
            services.push(service);
            return service;
        },
        removeService(service) { services.splice(services.indexOf(service), 1); },
    };
    const log = Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() });
    const platform = { log, api: { hap: HAP, versionGreaterOrEqual: () => false }, registerPlatformAccessories: jest.fn() };
    const changeHandlers = [];
    const device = {
        connected: true,
        state: { ...state },
        context: { name: 'Boiler', id: '12345678abcdef', type: 'watervalve', version: '3.5', ...context },
        update: jest.fn(function (dps) { return true; }),
        on: jest.fn((ev, fn) => { if (ev === 'change') changeHandlers.push(fn); }),
        once: jest.fn(),
        _connect: jest.fn(),
        emitChange(changes) {
            Object.assign(this.state, changes);
            changeHandlers.forEach(h => h(changes, this.state));
        },
    };
    const instance = new ValveAccessory(platform, accessory, device, false);
    instance._registerCharacteristics(device.state);
    const char = type => valve.getCharacteristic(type);
    const runSwitch = seconds => accessory.getServiceById(Service.Switch, 'run ' + seconds);
    return { instance, device, accessory, char, runSwitch };
}

const NATIVE = { dpCountdown: 7, defaultDuration: 3000, maxDuration: 7200 };

describe('ValveAccessory — native countdown (dpCountdown)', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-13T20:00:00Z'));
    });
    afterEach(() => jest.useRealTimers());

    test('turning on from HomeKit sends power and the countdown in one command', async () => {
        const { device, char } = makeHarness({ '1': false, '7': 0 }, NATIVE);

        await char(Characteristic.Active).triggerSet(1);

        expect(device.update).toHaveBeenCalledTimes(1);
        expect(device.update).toHaveBeenCalledWith({ '1': true, '7': 3000 });
        expect(char(Characteristic.InUse).value).toBe(1);
        expect(char(Characteristic.RemainingDuration).value).toBe(3000);
    });

    test('a countdown set from the Tuya app or the device is mirrored into RemainingDuration', () => {
        const { char, device } = makeHarness({ '1': false, '7': 0 }, NATIVE);

        device.emitChange({ '1': true, '7': 1080 });
        expect(char(Characteristic.Active).value).toBe(1);
        expect(char(Characteristic.RemainingDuration).value).toBe(1080);

        jest.advanceTimersByTime(80 * 1000);
        expect(char(Characteristic.RemainingDuration).triggerGet()).toBe(1000);
    });

    test('a later countdown change while running replaces the remaining time', () => {
        const { char, device } = makeHarness({ '1': true, '7': 600 }, NATIVE);

        device.emitChange({ '7': 1800 });

        expect(char(Characteristic.RemainingDuration).value).toBe(1800);
    });

    test('never starts a software timer: turning off is left to the device', async () => {
        const { device, char } = makeHarness({ '1': false, '7': 0 }, NATIVE);
        await char(Characteristic.Active).triggerSet(1);
        device.update.mockClear();

        jest.advanceTimersByTime(3600 * 1000);

        expect(device.update).not.toHaveBeenCalled();
    });

    test('the device turning off clears the run', () => {
        const { char, device } = makeHarness({ '1': true, '7': 600 }, NATIVE);

        device.emitChange({ '1': false, '7': 0 });

        expect(char(Characteristic.Active).value).toBe(0);
        expect(char(Characteristic.InUse).value).toBe(0);
        expect(char(Characteristic.RemainingDuration).value).toBe(0);
    });

    test('on without a countdown (e.g. the physical button) runs indefinitely', () => {
        const { char, device } = makeHarness({ '1': false, '7': 0 }, NATIVE);

        device.emitChange({ '1': true });

        expect(char(Characteristic.InUse).value).toBe(1);
        expect(char(Characteristic.RemainingDuration).value).toBe(0);
    });

    test('picks up a run already in progress at startup', () => {
        const { char } = makeHarness({ '1': true, '7': 1080 }, NATIVE);

        expect(char(Characteristic.InUse).value).toBe(1);
        expect(char(Characteristic.RemainingDuration).value).toBe(1080);
    });

    test('changing the duration mid-run rewrites the device countdown and persists it', async () => {
        const { device, char, accessory } = makeHarness({ '1': true, '7': 600 }, NATIVE);

        await char(Characteristic.SetDuration).triggerSet(1800);

        expect(device.update).toHaveBeenCalledWith({ '7': 1800 });
        expect(accessory.context.setDuration).toBe(1800);
        expect(char(Characteristic.RemainingDuration).value).toBe(1800);
    });

    test('changing the duration while off only stores it for the next run', async () => {
        const { device, char } = makeHarness({ '1': false, '7': 0 }, NATIVE);

        await char(Characteristic.SetDuration).triggerSet(1200);
        expect(device.update).not.toHaveBeenCalled();

        await char(Characteristic.Active).triggerSet(1);
        expect(device.update).toHaveBeenCalledWith({ '1': true, '7': 1200 });
    });

    test('a duration chosen in HomeKit survives a restart', () => {
        const { char } = makeHarness({ '1': false }, NATIVE, { setDuration: 900 });

        expect(char(Characteristic.SetDuration).triggerGet()).toBe(900);
    });

    test('a zero duration turns on without a countdown', async () => {
        const { device, char } = makeHarness({ '1': false, '7': 0 }, { ...NATIVE, defaultDuration: 0 });

        await char(Characteristic.Active).triggerSet(1);

        expect(device.update).toHaveBeenCalledWith({ '1': true });
    });

    test('advertises maxDuration and clamps longer device countdowns to it', () => {
        const { char, device } = makeHarness({ '1': false }, { ...NATIVE, maxDuration: 3600 });

        expect(char(Characteristic.SetDuration).props.maxValue).toBe(3600);
        expect(char(Characteristic.RemainingDuration).props.maxValue).toBe(3600);

        device.emitChange({ '1': true, '7': 7200 });
        expect(char(Characteristic.RemainingDuration).value).toBe(3600);
    });

    test('turning off from HomeKit only writes power', async () => {
        const { device, char } = makeHarness({ '1': true, '7': 600 }, NATIVE);

        await char(Characteristic.Active).triggerSet(0);

        expect(device.update).toHaveBeenCalledWith({ '1': false });
        expect(char(Characteristic.RemainingDuration).value).toBe(0);
    });

    test('a failed write surfaces as No Response and leaves the state alone', async () => {
        const { device, char } = makeHarness({ '1': false, '7': 0 }, NATIVE);
        device.update.mockReturnValue(false);

        await expect(char(Characteristic.Active).triggerSet(1)).rejects.toBeInstanceOf(HAP.HapStatusError);
        expect(char(Characteristic.InUse).value).toBe(0);
    });
});

describe('ValveAccessory — run switches', () => {
    const SWITCHES = { ...NATIVE, runSwitches: [1800, 5400] };
    const on = (runSwitch, seconds) => runSwitch(seconds).getCharacteristic(Characteristic.On);
    const configuredName = (runSwitch, seconds) => runSwitch(seconds).getCharacteristic(Characteristic.ConfiguredName);

    afterEach(() => jest.useRealTimers());

    test('adds a switch per run length, named so the Home app shows the duration', () => {
        const { accessory, runSwitch } = makeHarness({ '1': false, '7': 0 }, SWITCHES);

        const switches = accessory.services.filter(s => s.UUID === Service.Switch.UUID);
        expect(switches.map(s => s.subtype)).toEqual(['run 1800', 'run 5400']);
        expect(runSwitch(5400).displayName).toBe('Boiler 90 min');
        expect(configuredName(runSwitch, 5400).value).toBe('Boiler 90 min');
        expect(runSwitch(5400).optionalCharacteristics).toContain(Characteristic.ConfiguredName.UUID);
    });

    test('keeps a name the user set in the Home app', () => {
        const { runSwitch, accessory } = makeHarness({ '1': false }, SWITCHES, { runSwitchNames: { 1800: 'Quick shower' } });
        expect(configuredName(runSwitch, 1800).value).toBe('Quick shower');

        configuredName(runSwitch, 5400)._handlers.set('Long bath');
        expect(accessory.context.runSwitchNames[5400]).toBe('Long bath');
    });

    test('turning a switch on starts a run of its length, then the switch flips back off', async () => {
        jest.useFakeTimers();
        const { device, char, runSwitch } = makeHarness({ '1': false, '7': 0 }, SWITCHES);

        on(runSwitch, 5400).value = true;
        await on(runSwitch, 5400).triggerSet(true);

        expect(device.update).toHaveBeenCalledWith({ '1': true, '7': 5400 });
        expect(char(Characteristic.InUse).value).toBe(1);
        expect(char(Characteristic.RemainingDuration).value).toBe(5400);

        jest.advanceTimersByTime(1000);
        expect(on(runSwitch, 5400).value).toBe(false);
        expect(on(runSwitch, 5400).triggerGet()).toBe(false);
    });

    test('a switch during a run restarts it with its own length', async () => {
        const { device, runSwitch } = makeHarness({ '1': true, '7': 600 }, SWITCHES);

        await on(runSwitch, 1800).triggerSet(true);

        expect(device.update).toHaveBeenCalledWith({ '1': true, '7': 1800 });
    });

    test('turning a switch off does nothing (it is already off)', async () => {
        const { device, char, runSwitch } = makeHarness({ '1': true, '7': 600 }, SWITCHES);

        await on(runSwitch, 1800).triggerSet(false);

        expect(device.update).not.toHaveBeenCalled();
        expect(char(Characteristic.InUse).value).toBe(1);
    });

    test('a failed write surfaces as No Response', async () => {
        const { device, runSwitch } = makeHarness({ '1': false, '7': 0 }, SWITCHES);
        device.update.mockReturnValue(false);

        await expect(on(runSwitch, 1800).triggerSet(true)).rejects.toBeInstanceOf(HAP.HapStatusError);
    });

    test('removes switches no longer configured from a cached accessory', () => {
        const stale = makeService(Service.Switch.UUID, 'Boiler 60 min', 'run 3600');
        const unrelated = makeService(Service.Switch.UUID, 'Other', 'switch 1');
        const { accessory } = makeHarness({ '1': false }, SWITCHES, {}, [stale, unrelated]);

        expect(accessory.services).not.toContain(stale);
        expect(accessory.services).toContain(unrelated);
        expect(accessory.getServiceById(Service.Switch, 'run 1800')).toBeDefined();
    });

    test('keeps the switches in ascending order, recreating the ones that would land out of order', () => {
        const first = makeService(Service.Switch.UUID, 'Boiler 30 min', 'run 1800');
        const later = makeService(Service.Switch.UUID, 'Boiler 90 min', 'run 5400');
        const longest = makeService(Service.Switch.UUID, 'Boiler 120 min', 'run 7200');
        const { accessory } = makeHarness({ '1': false }, { ...NATIVE, runSwitches: [7200, 3000, 1800, 5400] }, {}, [first, later, longest]);

        const runSwitches = accessory.services.filter(s => s.UUID === Service.Switch.UUID);
        expect(runSwitches.map(s => s.subtype)).toEqual(['run 1800', 'run 3000', 'run 5400', 'run 7200']);
        expect(runSwitches[0]).toBe(first);
        expect(runSwitches).not.toContain(later);
        expect(runSwitches).not.toContain(longest);
    });

    test('switches already in order are left alone', () => {
        const first = makeService(Service.Switch.UUID, 'Boiler 30 min', 'run 1800');
        const second = makeService(Service.Switch.UUID, 'Boiler 90 min', 'run 5400');
        const { accessory } = makeHarness({ '1': false }, SWITCHES, {}, [first, second]);
        expect(accessory.services.filter(s => s.UUID === Service.Switch.UUID)).toEqual([first, second]);
    });

    test('no switches without dpCountdown, or with noTimer', () => {
        const stale = makeService(Service.Switch.UUID, 'Boiler 30 min', 'run 1800');
        const { accessory } = makeHarness({ '1': false }, { runSwitches: [1800] }, {}, [stale]);
        expect(accessory.services.some(s => s.UUID === Service.Switch.UUID)).toBe(false);

        const noTimer = makeHarness({ '1': false }, { ...NATIVE, noTimer: true, runSwitches: [1800] });
        expect(noTimer.accessory.services.some(s => s.UUID === Service.Switch.UUID)).toBe(false);
    });
});

describe('ValveAccessory — software timer (no dpCountdown)', () => {
    afterEach(() => jest.useRealTimers());

    test('keeps the Homebridge timer and never writes a countdown', () => {
        jest.useFakeTimers();
        const { device, char } = makeHarness({ '1': false }, { defaultDuration: 60 });

        char(Characteristic.InUse)._handlers.change({ newValue: 1 });
        jest.advanceTimersByTime(60 * 1000);

        expect(device.update).toHaveBeenCalledWith({ '1': 0 });
        expect(device.update.mock.calls.some(([dps]) => '7' in dps)).toBe(false);
    });
});
