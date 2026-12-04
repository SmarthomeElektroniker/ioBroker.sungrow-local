'use strict';

/*
 * Device detection and register offer per family (0.7.0): model table, register support per family (hybrid
 * protocol V1.1.11, SG protocol V1.1.85), the profile proposal with accessories, the overrule by the user and the
 * write locks. Detection only against simulated answers - never against a real inverter.
 */

const assert = require('node:assert');
const ModbusRTU = require('modbus-serial');
const D = require('../../lib/devices');
const R = require('../../lib/registers');
const { Poller } = require('../../lib/poller');
const { buildCards } = require('../../lib/deviceManager');
const { energyFlow } = require('../../lib/flow');
const { createFakeWinet } = require('../fakeWinet');
const { loadMain, settle, NS } = require('../fakeAdapter');
const META = require('../../lib/catalog-meta.json');
const ioPackage = require('../../io-package.json');

const createAdapter = loadMain();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const metaOf = (regType, row) =>
    META.registers[`${regType}:${parseInt(row.deviceId, 10) || 1}:${parseInt(row._address, 10)}`];

/**
 * Simulated device: protocol address -> word per unit and function code; listed addresses answer with a Modbus
 * exception 2 (like a register the model does not know); every read is recorded.
 *
 * @param {{input?: Record<number, number>, holding?: Record<number, number>, unit2?: Record<number, number>, exceptions?: number[], unit2Missing?: boolean}} dev Device
 */
function fakeRead(dev) {
    const reads = [];
    const read = async (fc, unit, address, count) => {
        reads.push({ fc, unit, address, count });
        const table = unit === 2 ? dev.unit2 : fc === 4 ? dev.input : dev.holding;
        if ((unit === 2 && (dev.unit2Missing || !dev.unit2)) || !table) {
            throw Object.assign(new Error('Timed out'), { name: 'TransactionTimedOutError' });
        }
        for (let i = 0; i < count; i++) {
            if ((dev.exceptions || []).includes(address + i) && unit !== 2) {
                throw Object.assign(new Error('Illegal data address'), { modbusCode: 2 });
            }
        }
        const buf = Buffer.alloc(count * 2);
        for (let i = 0; i < count; i++) {
            buf.writeUInt16BE((table[address + i] || 0) & 0xffff, i * 2);
        }
        return buf;
    };
    return { read, reads };
}

/** @param {number} v S32 @returns {Record<number, number>} two words, low word first, at offset 0 / 1 */
function s32(v) {
    const u = v >>> 0;
    return [u & 0xffff, u >>> 16];
}

/** SH20T + SBH400 at unit 2 + meter (reference installation, values of 24.10.2026) */
const SH20T = {
    input: {
        4999: 0x0e26,
        5000: 200,
        5001: 1,
        13019: 5123,
        13020: -46 & 0xffff,
        13021: 2150,
        13022: 848,
        13023: 1000,
        13038: 405,
        5600: s32(-3810)[0],
        5601: s32(-3810)[1],
        5740: 2312,
    },
    holding: { 13049: 0 },
    unit2: (() => {
        const t = { 10743: 856 };
        const sw = Buffer.from('SBHBCU-S_22011.04.02'.padEnd(20, '\0'));
        for (let i = 0; i < 10; i++) {
            t[10720 + i] = sw.readUInt16BE(i * 2);
        }
        return t;
    })(),
};

describe('devices: model table (device type code 5000)', () => {
    it('knows the hybrids of the protocol V1.1.11 with their MPPT and family', () => {
        const expect = {
            0x0e26: ['SH20T', 'sh-t', 3],
            0x0e28: ['SH25T', 'sh-t', 3],
            0x0e20: ['SH5T', 'sh-t', 2],
            0x0e03: ['SH10RT', 'sh-rt', 2],
            0x0e13: ['SH10RT-20', 'sh-rt', 2],
            0x0d1b: ['SH10RS', 'sh-rs', 4],
            0x0d17: ['SH3.0RS', 'sh-rs', 2],
            0x0d27: ['MG5RL', 'mg-rl', 2],
            0x0d28: ['MG6RL', 'mg-rl', 2],
            0x0d29: ['MG8RL', 'mg-rl', 3],
            0x0d2a: ['MG10RL', 'mg-rl', 3],
        };
        for (const [code, [model, family, mppt]] of Object.entries(expect)) {
            const t = D.typeInfo(Number(code));
            assert.strictEqual(t.model, model, `0x${Number(code).toString(16)}`);
            assert.strictEqual(t.family, family, model);
            assert.strictEqual(t.mppt, mppt, model);
        }
    });

    it('knows older hybrids and the SG string inverters (SG protocol V1.1.85)', () => {
        assert.strictEqual(D.typeInfo(0x0d06).family, 'sh-k');
        assert.strictEqual(D.typeInfo(0x0d03).model, 'SH5K-V13');
        assert.strictEqual(D.typeInfo(0x2433).family, 'sg-rs-rt');
        assert.strictEqual(D.typeInfo(0x2609).family, 'sg-rs-rt');
        assert.match(D.typeInfo(0x2609).model, /SG10RS/);
        assert.strictEqual(D.typeInfo(0x2c06).family, 'sg-cx-ktl');
        assert.strictEqual(D.typeInfo(0x2c06).mppt, 9);
        assert.strictEqual(D.typeInfo(0x0141).model, 'SG30KTL-M');
        assert.strictEqual(D.typeInfo(0x1234).family, 'unknown');
        assert.strictEqual(D.typeInfo(0x1234).hex, '0x1234');
        assert.strictEqual(D.typeInfo(undefined).family, 'unknown');
    });

    it('every entry has a valid family and a source', () => {
        for (const [hex, e] of Object.entries(D.TYPE_CODES)) {
            assert.match(hex, /^0x[0-9A-F]{4}$/);
            assert.ok(D.FAMILY_IDS.includes(e.family), `${hex} ${e.family}`);
            assert.ok(e.model && e.source, hex);
            if (e.family.startsWith('sg-')) {
                assert.match(e.model, /^(SG|LP_)/, hex);
            }
        }
    });
});

describe('devices: registers per family', () => {
    const sup = (family, regType, unit, alias, mppt) => D.support(family, regType, unit, alias, { mppt });
    it('MG5-10RL: no export limitation 13088-13090, no forced charging 33208 ff., no meter channel 2 / firmware 13200 ff.', () => {
        assert.strictEqual(sup('mg-rl', 'holdingRegs', 1, 53088).reason, 'notMg');
        assert.strictEqual(sup('mg-rl', 'holdingRegs', 1, 53090).reason, 'notMg');
        assert.strictEqual(sup('mg-rl', 'holdingRegs', 1, 73208).reason, 'notMg');
        assert.strictEqual(sup('mg-rl', 'holdingRegs', 1, 73219).reason, 'notMg');
        assert.strictEqual(sup('mg-rl', 'inputRegs', 1, 43200).reason, 'notRsMg');
        assert.strictEqual(sup('mg-rl', 'inputRegs', 1, 43250).reason, 'notRsMg');
        assert.ok(sup('mg-rl', 'holdingRegs', 1, 53050).ok, 'EMS mode');
        assert.ok(sup('mg-rl', 'inputRegs', 1, 43023).ok, 'battery level');
    });

    it('SH-RS: no DO configuration 13001, PV limitation 13018 only SH-T, no 13200 ff.; SH-RT: no 13018', () => {
        assert.strictEqual(sup('sh-rs', 'holdingRegs', 1, 53001).reason, 'notRs');
        assert.strictEqual(sup('sh-rs', 'holdingRegs', 1, 53018).reason, 'onlyT');
        assert.strictEqual(sup('sh-rs', 'inputRegs', 1, 43265).reason, 'notRsMg');
        assert.strictEqual(sup('sh-rt', 'holdingRegs', 1, 53018).reason, 'onlyT');
        assert.ok(sup('sh-t', 'holdingRegs', 1, 53018).ok);
        assert.ok(sup('sh-rt', 'holdingRegs', 1, 73208).ok);
    });

    it('MPPT registers beyond the number of the model (SH-RT: MPPT 3 answers 0xFFFF)', () => {
        assert.strictEqual(sup('sh-rt', 'inputRegs', 1, 35015, 2).reason, 'mppt');
        assert.deepStrictEqual(sup('sh-rt', 'inputRegs', 1, 35016, 2).args, [2]);
        assert.ok(sup('sh-t', 'inputRegs', 1, 35015, 3).ok);
        assert.strictEqual(sup('sh-t', 'inputRegs', 1, 35115, 3).reason, 'mppt');
        assert.ok(sup('sh-rs', 'inputRegs', 1, 35115, 4).ok);
    });

    it('SG: only the registers of the SG protocol; total yield 5144 instead of 5004; meter only SG-RS/RT', () => {
        assert.strictEqual(sup('sg-rs-rt', 'inputRegs', 1, 43023).reason, 'hybridOnly');
        assert.strictEqual(sup('sg-rs-rt', 'inputRegs', 2, 40744).reason, 'hybridOnly');
        assert.strictEqual(sup('sg-rs-rt', 'holdingRegs', 1, 73031).reason, 'hybridOnly');
        assert.strictEqual(sup('sg-rs-rt', 'inputRegs', 1, 35004).reason, 'sgTotal');
        assert.strictEqual(sup('sg-rs-rt', 'inputRegs', 1, 35036).reason, 'sgFreq');
        assert.ok(sup('sg-rs-rt', 'inputRegs', 1, 35144).ok);
        assert.ok(sup('sg-rs-rt', 'inputRegs', 1, 35017).ok);
        assert.ok(sup('sg-rs-rt', 'inputRegs', 1, 35083).ok);
        assert.ok(sup('sg-rs-rt', 'inputRegs', 1, 35091).ok);
        assert.strictEqual(sup('sg-cx-ktl', 'inputRegs', 1, 35083).reason, 'sgMeter');
        assert.strictEqual(sup('sg-rs-rt', 'inputRegs', 1, 35601).reason, 'hybridOnly');
        // hybrids do not get the SG registers
        assert.strictEqual(sup('sh-t', 'inputRegs', 1, 35144).reason, 'sgOnly');
        assert.strictEqual(sup('sh-t', 'inputRegs', 1, 35083).reason, 'sgOnly');
        // unknown device: nothing is hidden
        assert.ok(sup('unknown', 'inputRegs', 1, 35144).ok);
        assert.ok(sup('unknown', 'holdingRegs', 1, 73208).ok);
    });

    it('every reason has an English text; texts with arguments', () => {
        for (const k of Object.keys(D.REASONS)) {
            assert.ok(D.reasonText({ reason: k }).length > 5, k);
        }
        assert.strictEqual(D.reasonText({ reason: 'mppt', args: [2] }), 'the model has 2 MPPT only');
    });

    it('registerFits: an SG string inverter does not poll hybrid registers (43000 ff. / 13028-13046)', () => {
        const reg = (regType, deviceId, alias) => ({ regType, deviceId, alias });
        // forum 85867: SG8.0RT polled the hybrid FC4 registers 13028-13046 (alias 43029-43047) - illegal data address
        const sg = { family: 'sg-rs-rt', mppt: 2, battery: 'none', meter: 'yes', wallbox: 'no' };
        assert.strictEqual(D.registerFits(sg, reg('inputRegs', 1, 43034)).reason, 'hybridOnly'); // FC4 13033
        assert.strictEqual(D.registerFits(sg, reg('inputRegs', 1, 43029)).reason, 'hybridOnly'); // FC4 13028
        assert.strictEqual(D.registerFits(sg, reg('holdingRegs', 1, 53050)).reason, 'hybridOnly'); // EMS hold reg
        assert.strictEqual(D.registerFits(sg, reg('inputRegs', 2, 40744)).reason, 'hybridOnly'); // battery at unit 2
        // the registers an SG-RT really has stay polled (incl. the four added in 0.7.1)
        for (const a of [35003, 35017, 35031, 35083, 35091, 35144, 35006, 35081, 35113, 35147]) {
            assert.ok(D.registerFits(sg, reg('inputRegs', 1, a)).ok, String(a));
        }
        // a hybrid (SH-T) keeps its hybrid registers
        const sh = { family: 'sh-t', mppt: 3, battery: 'unit2', meter: 'yes', wallbox: 'no' };
        assert.ok(D.registerFits(sh, reg('inputRegs', 1, 43034)).ok);
        assert.ok(D.registerFits(sh, reg('holdingRegs', 1, 53050)).ok);
        // SG-CX without a meter channel: no meter registers
        assert.strictEqual(
            D.registerFits({ family: 'sg-cx-ktl', battery: 'none', meter: 'no' }, reg('inputRegs', 1, 35083)).reason,
            'sgMeter',
        );
        // nothing detected yet (family unknown): everything the user ticked is polled
        assert.ok(D.registerFits({ family: 'unknown' }, reg('inputRegs', 1, 43034)).ok);
        assert.ok(D.registerFits(D.resolve({}, null), reg('holdingRegs', 1, 53050)).ok);
    });
});

describe('devices: overrule by the user and write locks', () => {
    const det = family => ({
        at: 1,
        typeCode: 1,
        typeHex: '0x0001',
        model: 'X',
        family,
        battery: 'unit2',
        meter: 'yes',
        wallbox: 'no',
        errors: [],
    });

    it('auto: the detection is used; the settings are never changed', () => {
        const cfg = { deviceFamily: 'auto' };
        const r = D.resolve(cfg, det('sh-t'));
        assert.strictEqual(r.family, 'sh-t');
        assert.strictEqual(r.familySource, 'detected');
        assert.strictEqual(r.writeLock, '');
        assert.strictEqual(r.battery, 'unit2');
        assert.deepStrictEqual(r.mismatch, []);
        assert.deepStrictEqual(cfg, { deviceFamily: 'auto' });
    });

    it('the choice of the user wins and is reported when it differs from the detection', () => {
        const r = D.resolve({ deviceFamily: 'sh-rt', deviceBattery: 'none', deviceMeter: 'no' }, det('sh-t'));
        assert.strictEqual(r.family, 'sh-rt');
        assert.strictEqual(r.familySource, 'manual');
        assert.strictEqual(r.battery, 'none');
        assert.strictEqual(r.meter, 'no');
        assert.deepStrictEqual(
            r.mismatch.map(m => m.what),
            ['family', 'battery', 'meter'],
        );
        // without a detection there is nothing to differ from
        assert.deepStrictEqual(D.resolve({ deviceFamily: 'sh-rt' }, null).mismatch, []);
        assert.strictEqual(D.resolve({ deviceFamily: 'sh-rt' }, null).writeLock, '');
    });

    it('SG and unknown devices are never written; a device detected as SG not even when the user chose a hybrid', () => {
        assert.strictEqual(D.resolve({}, null).writeLock, 'writeUnknown');
        assert.strictEqual(D.resolve({}, det('unknown')).writeLock, 'writeUnknown');
        assert.strictEqual(D.resolve({}, det('sg-rs-rt')).writeLock, 'writeFamily');
        assert.strictEqual(D.resolve({}, det('sg-cx-ktl')).writeLock, 'writeFamily');
        assert.strictEqual(D.resolve({}, det('sh-k')).writeLock, 'writeFamily');
        const r = D.resolve({ deviceFamily: 'sh-t' }, det('sg-rs-rt'));
        assert.strictEqual(r.family, 'sh-t');
        assert.strictEqual(r.writeLock, 'writeSg');
        // an unknown code confirmed by the user as hybrid may be written (with a hint)
        const u = D.resolve({ deviceFamily: 'sh-t' }, det('unknown'));
        assert.strictEqual(u.writeLock, '');
        assert.strictEqual(u.mismatch[0].what, 'family');
    });

    it('writeCheck: family support, MG without forced charging, wallbox EMS only SH-T/RT/RS', () => {
        const reg = alias => ({ regType: 'holdingRegs', deviceId: 1, alias });
        assert.ok(D.writeCheck(D.resolve({}, det('sh-t')), reg(73208)).ok);
        assert.strictEqual(D.writeCheck(D.resolve({}, det('mg-rl')), reg(73208)).reason, 'notMg');
        assert.ok(D.writeCheck(D.resolve({}, det('mg-rl')), reg(53050)).ok);
        assert.strictEqual(D.resolve({}, det('mg-rl')).forcedCharge, false);
        assert.strictEqual(D.writeCheck(D.resolve({}, det('mg-rl')), reg(73541), true).reason, 'wallboxEms');
        assert.ok(D.writeCheck(D.resolve({}, det('sh-rs')), reg(73541), true).ok);
        assert.strictEqual(D.writeCheck(D.resolve({}, det('sg-rs-rt')), reg(73031)).reason, 'writeFamily');
        assert.strictEqual(D.writeCheck(D.resolve({}, null), reg(73031)).reason, 'writeUnknown');
    });
});

describe('devices: register proposal (profile per family and accessories)', () => {
    const ticked = native =>
        new Set(
            ['inputRegs', 'holdingRegs'].flatMap(t =>
                native[t].filter(r => r.enabled).map(r => `${t}:${r.deviceId}:${r._address}`),
            ),
        );

    it('SH-T with SBH at unit 2 and meter, "extended": hybrid registers, no SG rows, no MPPT 4', () => {
        const { native, skipped } = D.applyProfile(
            ioPackage.native,
            { family: 'sh-t', mppt: 3, battery: 'unit2', meter: 'yes', wallbox: 'no' },
            'erweitert',
            metaOf,
        );
        const t = ticked(native);
        for (const k of ['inputRegs:1:43023', 'inputRegs:2:40744', 'inputRegs:1:35601', 'holdingRegs:1:73208']) {
            assert.ok(t.has(k), k);
        }
        for (const k of ['inputRegs:1:35144', 'inputRegs:1:35083', 'inputRegs:1:35115', 'inputRegs:3:51308']) {
            assert.ok(!t.has(k), k);
        }
        const why = Object.fromEntries(skipped.map(s => [s.key, s.reason]));
        assert.strictEqual(why['inputRegs:1:35144'], 'sgOnly');
        assert.strictEqual(why['inputRegs:1:35115'], 'mppt');
        assert.strictEqual(why['inputRegs:3:51308'], 'noWallbox');
        // input not modified
        assert.strictEqual(ioPackage.native.inputRegs.find(r => r._address === 35144).enabled, false);
    });

    it('SG-RT with meter, "basic": only registers of the SG protocol, total yield 5144, read only', () => {
        const { native, skipped } = D.applyProfile(
            ioPackage.native,
            { family: 'sg-rs-rt', mppt: 2, battery: 'none', meter: 'yes', wallbox: 'no' },
            'basis',
            metaOf,
        );
        const t = ticked(native);
        for (const k of [
            'inputRegs:1:35017',
            'inputRegs:1:35031',
            'inputRegs:1:35083',
            'inputRegs:1:35091',
            'inputRegs:1:35144',
            'inputRegs:1:35003',
        ]) {
            assert.ok(t.has(k), k);
        }
        for (const t2 of t) {
            assert.ok(t2.startsWith('inputRegs:1:3'), `${t2}: SG registers are 5000 ff.`);
            const alias = Number(t2.split(':')[2]);
            assert.ok(D.support('sg-rs-rt', 'inputRegs', 1, alias).ok, t2);
        }
        assert.ok(!t.has('inputRegs:1:35004'));
        assert.strictEqual(skipped.find(s => s.key === 'inputRegs:1:35004').reason, 'sgTotal');
        assert.ok(![...t].some(k => k.startsWith('holdingRegs')), 'no holding register for SG');
    });

    it('SG-CX: no meter registers; without battery no battery rows; without meter no meter rows', () => {
        const sg = D.applyProfile(
            ioPackage.native,
            { family: 'sg-cx-ktl', battery: 'none', meter: 'unknown' },
            'basis',
            metaOf,
        );
        assert.strictEqual(sg.skipped.find(s => s.key === 'inputRegs:1:35083').reason, 'sgMeter');
        const noBat = D.applyProfile(
            ioPackage.native,
            { family: 'sh-rt', mppt: 2, battery: 'none', meter: 'no' },
            'akku',
            metaOf,
        );
        const t = ticked(noBat.native);
        assert.ok(!t.has('inputRegs:1:43023'));
        assert.ok(!t.has('inputRegs:1:35601'));
        assert.ok(t.has('inputRegs:1:35017'));
        const why = Object.fromEntries(noBat.skipped.map(s => [s.key, s.reason]));
        assert.strictEqual(why['inputRegs:1:43023'], 'noBattery');
        assert.strictEqual(why['inputRegs:1:35601'], 'noMeter');
    });
});

describe('devices: detection against simulated answers', () => {
    it('SH20T + SBH400 at unit 2 + smart meter', async () => {
        const { read, reads } = fakeRead(SH20T);
        const det = await D.detect(read, { unit2: true });
        assert.strictEqual(det.typeHex, '0x0E26');
        assert.strictEqual(det.model, 'SH20T');
        assert.strictEqual(det.family, 'sh-t');
        assert.strictEqual(det.mppt, 3);
        assert.strictEqual(det.nominalPower, 20);
        assert.strictEqual(det.battery, 'unit2');
        assert.strictEqual(det.batteryVoltage, 512.3);
        assert.strictEqual(det.batteryCapacity, 40.5);
        assert.strictEqual(det.batterySoftware, 'SBHBCU-S_22011.04.02');
        assert.strictEqual(det.meter, 'yes');
        assert.strictEqual(det.meterPower, -3810);
        assert.strictEqual(det.emsMode, 0);
        assert.deepStrictEqual(det.errors, []);
        // few reads, only FC3/FC4
        assert.ok(reads.length <= 8, `${reads.length} reads`);
        assert.ok(reads.every(r => r.fc === 3 || r.fc === 4));
    });

    it('MG8RL without battery and meter: "no value" answers count as missing', async () => {
        const { read } = fakeRead({
            input: { 4999: 0x0d29, 5000: 80, 13019: 0, 13022: 0, 5600: 0xffff, 5601: 0x7fff, 5740: 0 },
            holding: { 13049: 0 },
        });
        const det = await D.detect(read, { unit2: true });
        assert.strictEqual(det.family, 'mg-rl');
        assert.strictEqual(det.battery, 'none');
        assert.strictEqual(det.meter, 'no');
        assert.strictEqual(det.meterPower, undefined);
    });

    it('SH20T as measured 29.11.2026: meter voltage 5741 answers exception 2, meter power -29 W -> meter yes; 0 W -> unknown', async () => {
        const input = {
            4999: 0x0e26,
            5000: 200,
            5001: 1,
            13019: 5760,
            13020: 166,
            13021: 9484,
            13022: 786,
            13023: 990,
            13038: 405,
            5600: 65507,
            5601: 65535,
        };
        const real = await D.detect(fakeRead({ input, holding: { 13049: 0 }, exceptions: [5740] }).read);
        assert.strictEqual(real.meter, 'yes');
        assert.strictEqual(real.meterPower, -29);
        assert.strictEqual(real.batteryLevel, 78.6);
        assert.strictEqual(real.outputType, 1);
        const zero = await D.detect(
            fakeRead({ input: { ...input, 5600: 0, 5601: 0 }, holding: { 13049: 0 }, exceptions: [5740] }).read,
        );
        assert.strictEqual(zero.meter, 'unknown');
    });

    it('SG10RT with meter: no hybrid reads (13000 ff.), meter from 5083', async () => {
        const { read, reads } = fakeRead({
            input: { 4999: 0x2433, 5000: 100, 5082: s32(1200)[0], 5083: s32(1200)[1] },
        });
        const det = await D.detect(read, { unit2: true });
        assert.strictEqual(det.family, 'sg-rs-rt');
        assert.match(det.model, /SG10RT/);
        assert.strictEqual(det.battery, 'none');
        assert.strictEqual(det.meter, 'yes');
        assert.ok(
            reads.every(r => r.address < 13000 && r.unit === 1 && r.fc === 4),
            JSON.stringify(reads),
        );
    });

    it('SG110CX: meter register missing (exception) -> no meter; type code unreadable -> error', async () => {
        const { read } = fakeRead({ input: { 4999: 0x2c06 }, exceptions: [5082, 5083] });
        const det = await D.detect(read);
        assert.strictEqual(det.family, 'sg-cx-ktl');
        assert.strictEqual(det.meter, 'no');
        assert.strictEqual(det.errors.length, 1);
        const bad = fakeRead({ input: {}, exceptions: [4999] });
        await assert.rejects(D.detect(bad.read), /Illegal data address/);
    });

    it('unknown type code: read like a hybrid, family unknown', async () => {
        const { read } = fakeRead({ input: { ...SH20T.input, 4999: 0x0e99 }, holding: SH20T.holding });
        const det = await D.detect(read);
        assert.strictEqual(det.family, 'unknown');
        assert.strictEqual(det.model, '');
        assert.strictEqual(det.typeHex, '0x0E99');
        assert.strictEqual(det.battery, 'inverter');
    });
});

describe('devices: "no value" answers (0xFFFF / 0x7FFF) become null', () => {
    const reg = (type, states) =>
        R.normalise('inputRegs', [{ _address: 35015, name: 'x', type, factor: 0.1, states: states || '' }]).regs[0];
    const block = r => ({ regType: 'inputRegs', deviceId: 1, start: r.address, count: r.len, regs: [r] });

    it('U16 0xFFFF, S16 0x7FFF, U32 0xFFFFFFFF, S32 0x7FFFFFFF', () => {
        for (const [type, words] of [
            ['uint16be', [0xffff]],
            ['int16be', [0x7fff]],
            ['uint32sw', [0xffff, 0xffff]],
            ['int32sw', [0xffff, 0x7fff]],
        ]) {
            const r = reg(type);
            const buf = Buffer.alloc(words.length * 2);
            words.forEach((w, i) => buf.writeUInt16BE(w, i * 2));
            const [v] = R.decodeBlock(block(r), buf, 10000);
            assert.strictEqual(v.val, null, type);
            assert.strictEqual(v.noValue, true, type);
            // switched off: the number as before
            assert.notStrictEqual(R.decodeBlock(block(r), buf, 10000, { noValue: false })[0].val, null, type);
        }
    });

    it('a raw value of the value table stays a value; normal values unchanged', () => {
        const r = reg('uint16be', '65535:not present');
        const buf = Buffer.from([0xff, 0xff]);
        assert.strictEqual(R.decodeBlock(block(r), buf, 10000)[0].val, 6553.5);
        assert.strictEqual(R.decodeBlock(block(reg('uint16be')), Buffer.from([0x13, 0x88]), 10000)[0].val, 500);
    });

    it('the adapter writes null once (instead of 6553.5 V)', async () => {
        const a = createAdapter();
        a.config = {};
        const r = reg('uint16be');
        const { EventEmitter } = require('node:events');
        const p = new EventEmitter();
        a.wirePoller(p, false);
        p.emit('values', { group: 'live', values: [{ reg: r, val: 12.3 }] });
        await settle();
        assert.strictEqual(a.states[`${NS}.${r.id}`].val, 12.3);
        p.emit('values', { group: 'live', values: [{ reg: r, val: null, noValue: true }] });
        await settle();
        assert.strictEqual(a.states[`${NS}.${r.id}`].val, null);
        assert.ok(a.logsOf('info').some(m => m.includes('no value')));
    });
});

describe('devices: adapter (write locks, battery control, admin)', () => {
    const maxSoc = () =>
        R.normalise('holdingRegs', [
            {
                _address: 73031,
                name: 'Max SOC',
                type: 'uint16be',
                factor: 0.1,
                poll: true,
                allowWrite: true,
                group: 'control',
            },
        ]).regs[0];
    const forced = () =>
        R.normalise('holdingRegs', [
            {
                _address: 73208,
                name: 'Forced charging',
                type: 'uint16be',
                poll: true,
                allowWrite: true,
                group: 'control',
            },
        ]).regs[0];

    /** @param {Record<string, any>} config Config @param {any} [detection] Stored detection */
    function adapter(config, detection) {
        const a = createAdapter();
        a.config = config;
        a.device.detection = detection || null;
        const sent = [];
        a.poller = { connected: true, write: (r, v) => sent.push([r.alias, v]) };
        return { a, sent };
    }
    const det = (family, code) => ({
        at: 1,
        typeCode: code,
        typeHex: D.typeInfo(code).hex,
        model: '',
        family,
        battery: 'inverter',
        meter: 'yes',
        wallbox: 'no',
        errors: [],
    });

    it('unknown device (no detection, family "auto"): a released register is not written - clear log and write log', async () => {
        const { a, sent } = adapter({});
        a.device.attempted = true; // the detection of this run is over
        const reg = maxSoc();
        a.regsById.set(`${NS}.${reg.id}`, reg);
        a.onStateChange(`${NS}.${reg.id}`, { val: 90, ack: false });
        await settle();
        assert.deepStrictEqual(sent, []);
        assert.ok(a.logsOf('warn').some(m => m.includes('writing is locked: the device is not detected')));
        assert.strictEqual(a.writeLog[0].result, 'notSupported');
    });

    it('first start (nothing known yet): a command waits for the detection, then it is written or rejected', async () => {
        for (const [d, expected] of [
            [det('sh-t', 0x0e26), 1],
            [null, 0],
        ]) {
            const { a, sent } = adapter({});
            const reg = maxSoc();
            a.regsById.set(`${NS}.${reg.id}`, reg);
            a.onStateChange(`${NS}.${reg.id}`, { val: 80, ack: false });
            a.onStateChange(`${NS}.${reg.id}`, { val: 90, ack: false });
            await settle();
            assert.deepStrictEqual(sent, [], 'held back');
            assert.strictEqual(a.writeLog.length, 0, 'not rejected');
            assert.ok(a.logsOf('info').some(m => m.includes('waits for the device detection')));
            // detection finished (successful: SH-T / failed: still unknown)
            a.device.detection = d;
            a.device.attempted = true;
            a.flushPendingWrites();
            await settle();
            assert.deepStrictEqual(
                sent,
                expected ? [[reg.alias, 90]] : [],
                `latest command only, ${d ? d.family : 'no detection'}`,
            );
            if (!expected) {
                assert.strictEqual(a.writeLog[0].result, 'notSupported');
            }
            assert.strictEqual(a.device.pendingTimer, null);
            assert.strictEqual(a.device.pending.size, 0);
        }
    });

    it('SG detected: never written, also when the user chose SH-T; SH-T detected: written', async () => {
        for (const [cfg, d, expected] of [
            [{ deviceFamily: 'sh-t' }, det('sg-rs-rt', 0x2433), 0],
            [{}, det('sg-rs-rt', 0x2433), 0],
            [{}, det('sh-t', 0x0e26), 1],
        ]) {
            const { a, sent } = adapter(cfg, d);
            const reg = maxSoc();
            a.regsById.set(`${NS}.${reg.id}`, reg);
            a.onStateChange(`${NS}.${reg.id}`, { val: 90, ack: false });
            await settle();
            assert.strictEqual(sent.length, expected, `${JSON.stringify(cfg)} ${d.family}`);
        }
    });

    it('MG detected: forced charging register rejected, battery control "charge" rejected, "hold" without 33208', async () => {
        const { a, sent } = adapter({ batteryControl: true, batteryMinPause: 0 }, det('mg-rl', 0x0d29));
        const reg = forced();
        a.regsById.set(`${NS}.${reg.id}`, reg);
        a.onStateChange(`${NS}.${reg.id}`, { val: 170, ack: false });
        await settle();
        assert.deepStrictEqual(sent, []);
        assert.ok(a.logsOf('warn').some(m => m.includes('not supported by MG5-10RL')));
        await a.battery.run({ mode: 'charge', minutes: 30, target: 90 });
        assert.deepStrictEqual(sent, []);
        assert.ok(a.logsOf('warn').some(m => m.includes('forced charging (33208 ff.) is not supported')));
        await a.battery.run({ mode: 'hold', minutes: 30 });
        assert.deepStrictEqual(
            sent.map(s => s[0]),
            [53051, 53050],
        );
    });

    it('battery control on an SG / unknown device: rejected; the automatic return to normal only while unknown', async () => {
        const sg = adapter({ batteryControl: true }, det('sg-rs-rt', 0x2433));
        await sg.a.battery.run({ mode: 'hold', minutes: 30 });
        await sg.a.battery.run({ mode: 'normal' }, 'time limit');
        assert.deepStrictEqual(sg.sent, []);
        const unk = adapter({ batteryControl: true }, null);
        await unk.a.battery.run({ mode: 'hold', minutes: 30 });
        assert.deepStrictEqual(unk.sent, []);
        await unk.a.battery.run({ mode: 'normal' }, 'time limit');
        assert.deepStrictEqual(
            unk.sent.map(s => s[0]),
            [73208, 53051, 53050],
            'restores what the adapter wrote before',
        );
    });

    it('stored detection is loaded at the start, info.device.* written, the choice of the user reported', async () => {
        const a = createAdapter();
        a.config = { deviceFamily: 'sh-rt', deviceMeter: 'no' };
        a.states[`${NS}.info.device.detection`] = {
            val: JSON.stringify(det('sh-t', 0x0e26)),
            ack: true,
        };
        await a.setupDeviceInfo();
        assert.strictEqual(a.device.detection.model, 'SH20T', 'model from the current table');
        assert.strictEqual(a.states[`${NS}.info.device.family`].val, 'sh-rt');
        assert.strictEqual(a.states[`${NS}.info.device.detectedFamily`].val, 'sh-t');
        assert.strictEqual(a.states[`${NS}.info.device.familySource`].val, 'manual');
        assert.strictEqual(a.states[`${NS}.info.device.meter`].val, 'no');
        assert.match(a.states[`${NS}.info.device.mismatch`].val, /family: detected sh-t, chosen sh-rt/);
        assert.strictEqual(a.states[`${NS}.info.device.writeLock`].val, '');
        assert.ok(a.objects[`${NS}.info.device.typeCode`]);
        // the settings are not touched
        assert.deepStrictEqual(a.config, { deviceFamily: 'sh-rt', deviceMeter: 'no' });
    });
});

describe('devices: detection over the poller against the simulated WiNet-S2', function () {
    this.timeout(20000);
    let fake;
    let p;
    afterEach(async () => {
        if (p) {
            await p.stop();
            p = null;
        }
        if (fake) {
            await fake.close();
            fake = null;
        }
    });

    /** @param {Record<number, number>} input Input words (unit 1) @param {Record<number, number>} [holding] Holding */
    async function run(input, holding = {}, opts = {}) {
        fake = await createFakeWinet(opts.winet);
        for (const [addr, w] of Object.entries(opts.unit2 || {})) {
            fake.set(2, 'input', Number(addr), [w]);
        }
        for (const [addr, w] of Object.entries(input)) {
            fake.set(1, 'input', Number(addr), [w]);
        }
        for (const [addr, w] of Object.entries(holding)) {
            fake.set(1, 'holding', Number(addr), [w]);
        }
        const log = { debug() {}, info() {}, warn() {}, error() {} };
        p = new Poller({
            host: fake.host,
            port: fake.port,
            groups: [],
            requestGap: 5,
            createClient: () => new ModbusRTU(),
            timers: { setTimeout, clearTimeout },
            log,
        });
        const a = createAdapter();
        a.config = { ...(opts.config || {}) };
        a.poller = p;
        a.wirePoller(p, false);
        await a.setupDeviceInfo();
        await a.setupBatteryControl();
        p.start();
        const t0 = Date.now();
        while (!a.device.fresh && Date.now() - t0 < 8000) {
            await sleep(30);
        }
        return a;
    }

    it('SH20T: detected after the connect, family SH-T, writing possible', async () => {
        const a = await run(SH20T.input, SH20T.holding, { unit2: SH20T.unit2 });
        assert.strictEqual(a.device.detection.model, 'SH20T');
        assert.strictEqual(a.states[`${NS}.info.device.family`].val, 'sh-t');
        assert.strictEqual(a.states[`${NS}.info.device.meter`].val, 'yes');
        assert.strictEqual(a.states[`${NS}.info.device.writeLock`].val, '');
        assert.ok(a.logsOf('info').some(m => m.startsWith('Device: SH20T (type code 0x0E26')));
        // admin: detect again on request
        const res = await new Promise(resolve => {
            a.sendTo = (_from, _cmd, msg) => resolve(msg);
            a.onMessage({ command: 'detect', message: {}, from: 'admin', callback: 1 });
        });
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.resolved.family, 'sh-t');
        // only reads went over the bus
        assert.ok(fake.state.requests.every(r => r.fc === 3 || r.fc === 4));
    });

    it('SG10RT: detected as SG, writing locked with a clear message, no hybrid register read', async () => {
        const a = await run(
            { 4999: 0x2433, 5000: 100, 5082: s32(-500)[0], 5083: s32(-500)[1] },
            {},
            { winet: { units: { 1: {} } }, config: { holdingRegs: [] } },
        );
        assert.strictEqual(a.states[`${NS}.info.device.family`].val, 'sg-rs-rt');
        assert.match(
            a.states[`${NS}.info.device.writeLock`].val,
            /writing is locked for this device family \(SG-RS \/ SG-RT\)/,
        );
        assert.ok(fake.state.requests.every(r => r.addr < 13000));
    });

    it('poll set: a detected SG inverter stops polling the hybrid registers (forum 85867)', async () => {
        fake = await createFakeWinet({ units: { 1: {} } });
        fake.set(1, 'input', 4999, [0x2433, 100]); // SG8.0RT type code + nominal power
        fake.set(1, 'input', 5016, s32(70000)); // 35017 total DC power - an SG register, really there
        fake.set(1, 'input', 5082, s32(-500)); // meter power for the SG meter detection
        // the hybrid FC4 registers 13028-13046 the RT does not have answer "illegal data address" (exception 2)
        fake.except(1, [13028, 13033, 13038]);

        const rows = [
            { _address: 35017, name: 'dc', type: 'int32sw', group: 'live' }, // SG, protocol addr 5016
            { _address: 43034, name: 'hyb', type: 'int32sw', group: 'live' }, // hybrid, protocol addr 13033
            { _address: 43039, name: 'cap', type: 'uint16be', group: 'live' }, // hybrid, protocol addr 13038
        ];
        const regs = R.normalise('inputRegs', rows).regs;
        const initial = R.buildBlocks(regs, 100, 10); // an undetected device would poll all of them
        assert.ok(
            initial.some(b => b.start >= 13000),
            'before the detection the hybrid block is part of the poll set',
        );

        const log = { debug() {}, info() {}, warn() {}, error() {} };
        p = new Poller({
            host: fake.host,
            port: fake.port,
            groups: [{ name: 'live', interval: 400, timeout: 1000, pauseAfter: 0, blocks: initial }],
            requestGap: 5,
            createClient: () => new ModbusRTU(),
            timers: { setTimeout, clearTimeout },
            log,
        });
        const a = createAdapter();
        a.config = {};
        a.poller = p;
        a.pollRegs = regs;
        a.blockLimits = { maxBlock: 100, maxGap: 10 };
        a.wirePoller(p, false);
        await a.setupDeviceInfo();
        p.start();
        const t0 = Date.now();
        while (!a.device.fresh && Date.now() - t0 < 8000) {
            await sleep(30);
        }
        assert.strictEqual(a.device.detection.family, 'sg-rs-rt');
        const live = p.opts.groups[0];
        // applyDevice sets device.fresh before it rebuilds: wait for the rebuild to take effect
        const t1 = Date.now();
        while (live.blocks.some(b => b.start >= 13000) && Date.now() - t1 < 3000) {
            await sleep(20);
        }
        assert.ok(
            live.blocks.every(b => b.start < 13000),
            'the hybrid block is removed from the poll set after the detection',
        );
        assert.ok(
            live.blocks.some(b => b.regType === 'inputRegs' && b.start <= 5016 && b.start + b.count > 5016),
            'the SG register stays polled',
        );
        assert.ok(a.logsOf('info').some(m => m.startsWith('Poll set updated for the detected device')));
        // the ticked registers that are left out are named with the reason (forum suggestion, 03.12.2026)
        const named = a.logsOf('info').filter(m => m.startsWith('Ticked but not polled - '));
        assert.strictEqual(named.length, 1, named.join('\n'));
        assert.match(named[0], /not in the SG protocol \(hybrid inverters only\): 43034 hyb, 43039 cap$/);
        // once only: a rebuild with the same result does not repeat the lines
        a.rebuildPollBlocks();
        a.logSkipped([]);
        a.logSkipped([]);
        assert.strictEqual(a.logsOf('info').filter(m => m.startsWith('Ticked but not polled - ')).length, 1);
        // the hybrid registers are not polled any more: no new illegal-data-address keeps coming
        await sleep(500); // let a round that was in flight at the rebuild finish
        const before = fake.count(r => r.unit === 1 && r.addr >= 13000);
        await sleep(700); // more than one poll interval (400 ms)
        assert.strictEqual(
            fake.count(r => r.unit === 1 && r.addr >= 13000),
            before,
            'no hybrid read after the rebuild',
        );
    });
});

describe('devices: cards and energy flow of SG inverters', () => {
    it('SG: AC 5031, grid 5083, house = load 5091, totals 5144', () => {
        const rows = [35017, 35031, 35083, 35091, 35144, 35003].map(a => ({
            _address: a,
            name: `r${a}`,
            type: 'int32sw',
        }));
        const regs = R.normalise('inputRegs', rows).regs;
        const cards = buildCards(regs, NS, 'sg-rs-rt');
        const inv = cards.find(c => c.id === 'inverter');
        const house = inv.rows.find(r => r.id === 'house');
        assert.ok(house.inputs.load.endsWith('35091_r35091'));
        assert.ok(inv.rows.find(r => r.id === 'ac').stateId.endsWith('35031_r35031'));
        assert.ok(inv.rows.find(r => r.id === 'pvTotal').stateId.endsWith('35144_r35144'));
        const meter = cards.find(c => c.id === 'meter');
        assert.ok(meter.rows[0].stateId.endsWith('35083_r35083'));
        assert.strictEqual(energyFlow({ load: 1800, acPower: 2000, grid: -200 }).house, 1800);
        assert.strictEqual(energyFlow({ load: 1800 }).houseSource, 'load');
    });

    it('hybrids keep their addresses (43034 / 35601) even when SG rows are configured', () => {
        const rows = [43034, 35601, 35031, 35083].map(a => ({ _address: a, name: `r${a}`, type: 'int32sw' }));
        const cards = buildCards(R.normalise('inputRegs', rows).regs, NS, 'sh-t');
        const inv = cards.find(c => c.id === 'inverter');
        assert.ok(inv.rows.find(r => r.id === 'ac').stateId.endsWith('43034_r43034'));
        assert.ok(cards.find(c => c.id === 'meter').rows[0].stateId.endsWith('35601_r35601'));
    });
});
