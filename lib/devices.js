'use strict';

/*
 * Device detection and the register offer per device family (0.7.0).
 *
 * The device type code (Sungrow document register 5000 = protocol address 4999, FC4) names the model; the
 * model belongs to one family. The family decides which registers the Sungrow protocols list for it:
 *   - "Communication Protocol of Residential Hybrid Inverter" V1.1.11 (2025-11-17): SH-T, SH-RT, SH-RS, MG-RL,
 *     with the model table of appendix 1 and the remarks "not supported" per register,
 *   - "户用及工商业光伏并网逆变器通信协议" (string inverters SG) V1.1.85 (2026-03-27): SG-RS/RT, SG-CX, SG-KTL ...,
 *     model table of appendix 1 (type code, number of MPPT); registers a model does not support answer
 *     0xFFFF (U16), 0xFFFFFFFF (U32), 0x7FFF (S16), 0x7FFFFFFF (S32) - "no value" (lib/registers.js isNoValue).
 * Older hybrids (SH3K6, SH5K ...) and further SG codes come from SunGather (registers-sungrow.yaml) and
 * mkaiser (modbus_sungrow.yaml); they are in lib/typeCodes.json with their source.
 *
 * Accessories: battery (at the inverter: voltage/level 13020 ff.; Sungrow SBH/SBR at unit 2 of the WiNet), smart
 * meter (meter power 5601 hybrid / 5083 SG gives a value), wallbox (unit 3 rows configured), EMS mode (13050).
 *
 * Detection proposes, the user decides: the instance settings deviceFamily / deviceBattery / deviceMeter /
 * deviceWallbox ("auto" = detection) are never changed by the adapter. Writing (register tables, battery
 * control, wallbox EMS) is allowed only for families the hybrid protocol describes, and only for registers that
 * family supports; for SG and unknown devices it is locked.
 *
 * Pure functions (no adapter), also bundled into the admin components.
 */

const { extract } = require('./registers');
const TYPE_CODES = require('./typeCodes.json');

/** Device families and what the adapter may do with them */
const FAMILIES = {
    'sh-t': { hybrid: true, write: true, forcedCharge: true, wallboxEms: true },
    'sh-rt': { hybrid: true, write: true, forcedCharge: true, wallboxEms: true },
    'sh-rs': { hybrid: true, write: true, forcedCharge: true, wallboxEms: true },
    'mg-rl': { hybrid: true, write: true, forcedCharge: false, wallboxEms: false },
    // older hybrids: not in the protocol V1.1.11 - read like the hybrids, never written
    'sh-k': { hybrid: true, write: false, forcedCharge: false, wallboxEms: false },
    'sg-rs-rt': { hybrid: false, write: false, forcedCharge: false, wallboxEms: false },
    'sg-cx-ktl': { hybrid: false, write: false, forcedCharge: false, wallboxEms: false },
    unknown: { hybrid: undefined, write: false, forcedCharge: false, wallboxEms: false },
};

const FAMILY_IDS = /** @type {(keyof typeof FAMILIES)[]} */ (Object.keys(FAMILIES));

/** Product names of the families (the same in every language) */
const FAMILY_LABELS = {
    'sh-t': 'SH-T (SH5T … SH25T)',
    'sh-rt': 'SH-RT (SH5.0RT … SH10RT)',
    'sh-rs': 'SH-RS (SH3.0RS … SH10RS)',
    'mg-rl': 'MG-RL (MG5RL … MG10RL)',
    'sh-k': 'SH…K (SH3K6, SH4K6, SH5K)',
    'sg-rs-rt': 'SG-RS / SG-RT',
    'sg-cx-ktl': 'SG-CX / SG-KTL / SG-HX',
    unknown: '?',
};

/** English texts of the reasons (log); the admin translates the same keys (sgl_reason_<key>) */
const REASONS = {
    sgOnly: 'only SG string inverters (register of the SG protocol)',
    hybridOnly: 'not in the SG protocol (hybrid inverters only)',
    mppt: 'the model has %s MPPT only',
    notMg: 'not supported by MG5-10RL (hybrid protocol V1.1.11)',
    notRsMg: 'not supported by SH3.0-10RS and MG5-10RL (hybrid protocol V1.1.11)',
    notRs: 'not supported by SH3.0-10RS (hybrid protocol V1.1.11)',
    onlyT: 'only SH-T (SH5T … SH25T) according to the hybrid protocol V1.1.11',
    sgTotal: 'SG: total yield 5004 counts in 1 kWh - "Total yield (SG)" 5144 with 0.1 kWh is used instead',
    sgFreq: 'SG: grid frequency 5036 has 0.1 Hz - "Grid frequency (SG)" 5148 with 0.01 Hz is used instead',
    sgMeter: 'SG: meter values only at SG-RS/SG-RT with the smart meter at the inverter',
    noBattery: 'no battery detected',
    noUnit2: 'no Sungrow battery (SBH/SBR) detected at unit 2',
    noMeter: 'no smart meter detected',
    noWallbox: 'no wallbox configured',
    writeFamily:
        'writing is locked for this device family (%s) - the adapter only writes to hybrid inverters of the protocol V1.1.11',
    writeUnknown:
        'writing is locked: the device is not detected (yet) - choose the family on the tab "Overview" when the detection fails',
    writeSg: 'writing is locked: the device answers as SG string inverter (type code %s)',
    wallboxEms: 'wallbox EMS registers only for SH-T, SH-RT and SH-RS',
    noForcedCharge: 'forced charging (33208 ff.) is not supported by MG5-10RL',
};

/** Registers of the SG protocol that the hybrid protocol does not have (document numbers, input, unit 1) */
const SG_ONLY = new Set([
    5006, 5022, 5023, 5024, 5031, 5038, 5071, 5081, 5083, 5085, 5087, 5089, 5091, 5093, 5095, 5097, 5099, 5113, 5144,
    5147, 5148,
]);

/** Input registers of the template the SG protocol knows as well (document numbers) */
const SG_COMMON = new Set([
    4952, 4954, 4969, 4990, 5000, 5001, 5002, 5003, 5008, 5011, 5012, 5013, 5014, 5015, 5016, 5017, 5019, 5020, 5021,
    5033, 5035, 5115, 5116,
]);

/** SG meter registers (only with the meter at the inverter, SG-RS/RT) */
const SG_METER = [5083, 5100];

/** MPPT number of an MPPT voltage/current register (document number) */
const MPPT_REGS = {
    5011: 1,
    5012: 1,
    5013: 2,
    5014: 2,
    5015: 3,
    5016: 3,
    5115: 4,
    5116: 4,
    5117: 5,
    5118: 5,
    5119: 6,
    5120: 6,
    5121: 7,
    5122: 7,
    5123: 8,
    5124: 8,
    5130: 9,
    5131: 9,
    5132: 10,
    5133: 10,
    5134: 11,
    5135: 11,
    5136: 12,
    5137: 12,
};

/** Holding registers (document numbers) that belong to the battery */
const BATTERY_HOLDING = new Set([
    13050, 13051, 13052, 13058, 13059, 13100, 33031, 33032, 33042, 33047, 33048, 33049, 33148, 33149, 33150,
]);

/** Input registers (unit 1, document numbers) that need a smart meter */
const METER_INPUT = [
    [5601, 5608],
    [5741, 5750],
    [13008, 13011],
    [13036, 13037],
    [13045, 13046],
    [13200, 13207],
    [5083, 5100],
];

/**
 * @param {'inputRegs'|'holdingRegs'} regType Register type
 * @param {number} alias Column address (30001/40001 + protocol address)
 * @returns {number} Sungrow document number (counts from 1)
 */
function docOf(regType, alias) {
    return alias - (regType === 'inputRegs' ? 30000 : 40000);
}

/**
 * @param {number} d Document number
 * @param {number} from First
 * @param {number} to Last
 * @returns {boolean} In the range
 */
function within(d, from, to) {
    return d >= from && d <= to;
}

/**
 * Model data of a device type code.
 *
 * @param {number|undefined|null} code Device type code
 * @returns {{code?: number, hex: string, model: string, family: keyof typeof FAMILIES, mppt?: number, source?: string}} Model
 */
function typeInfo(code) {
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 0xffff) {
        return { hex: '', model: '', family: 'unknown' };
    }
    const hex = `0x${code.toString(16).toUpperCase().padStart(4, '0')}`;
    const e = /** @type {Record<string, any>} */ (TYPE_CODES)[hex];
    if (!e) {
        return { code, hex, model: '', family: 'unknown' };
    }
    return {
        code,
        hex,
        model: e.model,
        family: FAMILY_IDS.includes(e.family) ? e.family : 'unknown',
        mppt: e.mppt,
        source: e.source,
    };
}

/**
 * Does the protocol of the family list this register?
 *
 * @param {string} family Family
 * @param {'inputRegs'|'holdingRegs'} regType Register type
 * @param {number} unit Modbus unit
 * @param {number} alias Column address
 * @param {{mppt?: number}} [ctx] Model data (number of MPPT)
 * @returns {{ok: boolean, reason?: string, args?: (string|number)[]}} ok, or the reason (key of REASONS)
 */
function support(family, regType, unit, alias, ctx = {}) {
    const no = (/** @type {string} */ reason, /** @type {(string|number)[]} */ ...args) => ({
        ok: false,
        reason,
        args,
    });
    if (!FAMILIES[/** @type {keyof typeof FAMILIES} */ (family)] || family === 'unknown') {
        return { ok: true };
    }
    const d = docOf(regType, alias);
    const mppt = /** @type {Record<number, number>} */ (MPPT_REGS)[d];
    const mpptLimit = regType === 'inputRegs' && unit === 1 && mppt && ctx.mppt && mppt > ctx.mppt;
    if (family.startsWith('sg-')) {
        if (unit !== 1 || regType !== 'inputRegs') {
            return no('hybridOnly');
        }
        if (d === 5004) {
            return no('sgTotal');
        }
        if (d === 5036) {
            return no('sgFreq');
        }
        if (within(d, SG_METER[0], SG_METER[1]) && family !== 'sg-rs-rt') {
            return no('sgMeter');
        }
        if (mpptLimit) {
            return no('mppt', /** @type {number} */ (ctx.mppt));
        }
        return SG_ONLY.has(d) || SG_COMMON.has(d) ? { ok: true } : no('hybridOnly');
    }
    // hybrid families
    if (regType === 'inputRegs' && unit === 1 && SG_ONLY.has(d)) {
        return no('sgOnly');
    }
    if (mpptLimit) {
        return no('mppt', /** @type {number} */ (ctx.mppt));
    }
    const rsLike = family === 'sh-rs' || family === 'sh-k';
    if (regType === 'inputRegs' && unit === 1 && (within(d, 13200, 13207) || within(d, 13250, 13294))) {
        if (family === 'mg-rl' || rsLike) {
            return no('notRsMg');
        }
    }
    if (regType === 'holdingRegs' && unit === 1) {
        if (family === 'mg-rl' && (within(d, 13088, 13090) || within(d, 33208, 33219))) {
            return no('notMg');
        }
        if (rsLike && d === 13001) {
            return no('notRs');
        }
        if (d === 13018 && family !== 'sh-t') {
            return no('onlyT');
        }
    }
    return { ok: true };
}

/**
 * Accessory a register belongs to (only for the profile proposal - registers stay readable).
 *
 * @param {'inputRegs'|'holdingRegs'} regType Register type
 * @param {number} unit Modbus unit
 * @param {number} alias Column address
 * @param {string} [theme] Topic of the template (battery, grid ...)
 * @returns {'battery'|'unit2'|'meter'|'wallbox'|''} Accessory or ''
 */
function accessoryOf(regType, unit, alias, theme) {
    const d = docOf(regType, alias);
    if (unit === 2) {
        return 'unit2';
    }
    if (unit === 3 || (regType === 'holdingRegs' && within(d, 33539, 33549))) {
        return 'wallbox';
    }
    if (regType === 'holdingRegs') {
        return BATTERY_HOLDING.has(d) || within(d, 33208, 33219) ? 'battery' : '';
    }
    if (theme === 'battery') {
        return 'battery';
    }
    if (unit === 1 && METER_INPUT.some(([a, b]) => within(d, a, b))) {
        return 'meter';
    }
    return '';
}

/**
 * Effective device: the detection, overruled by the settings of the user (never changed by the adapter).
 *
 * @param {Record<string, any>} config Instance configuration (deviceFamily, deviceBattery, deviceMeter, deviceWallbox)
 * @param {Detection|null|undefined} det Last detection (or null)
 * @returns {Resolved} Effective device
 */
function resolve(config, det) {
    const c = config || {};
    const manual =
        typeof c.deviceFamily === 'string' && c.deviceFamily !== 'auto' && c.deviceFamily !== 'unknown'
            ? FAMILY_IDS.includes(/** @type {any} */ (c.deviceFamily))
                ? c.deviceFamily
                : ''
            : '';
    const detectedFamily = det && det.family ? det.family : 'unknown';
    const family = /** @type {keyof typeof FAMILIES} */ (manual || (det ? detectedFamily : 'unknown'));
    const pick = (/** @type {any} */ v, /** @type {string[]} */ allowed, /** @type {string} */ fallback) =>
        typeof v === 'string' && allowed.includes(v) ? { value: v, manual: true } : { value: fallback, manual: false };
    const battery = pick(c.deviceBattery, ['none', 'inverter', 'unit2'], (det && det.battery) || 'unknown');
    const meter = pick(c.deviceMeter, ['yes', 'no'], (det && det.meter) || 'unknown');
    const wallbox = pick(c.deviceWallbox, ['yes', 'no'], (det && det.wallbox) || 'no');
    /** @type {{what: string, detected: string, chosen: string}[]} */
    const mismatch = [];
    if (det) {
        if (manual && det.typeCode !== undefined && manual !== detectedFamily) {
            mismatch.push({ what: 'family', detected: detectedFamily, chosen: manual });
        }
        if (battery.manual && det.battery && det.battery !== 'unknown' && battery.value !== det.battery) {
            mismatch.push({ what: 'battery', detected: det.battery, chosen: battery.value });
        }
        if (meter.manual && det.meter && det.meter !== 'unknown' && meter.value !== det.meter) {
            mismatch.push({ what: 'meter', detected: det.meter, chosen: meter.value });
        }
    }
    let writeLock = '';
    /** @type {(string|number)[]} */
    let writeLockArgs = [];
    if (!FAMILIES[family].write) {
        writeLock = family === 'unknown' ? 'writeUnknown' : 'writeFamily';
        writeLockArgs = family === 'unknown' ? [] : [FAMILY_LABELS[family]];
    } else if (det && detectedFamily.startsWith('sg-')) {
        // a device that answers as SG string inverter is never written, whatever the user chose
        writeLock = 'writeSg';
        writeLockArgs = [det.typeHex || ''];
    }
    const info = det && det.family === family ? det : null;
    return {
        family,
        familySource: manual ? 'manual' : det ? 'detected' : 'none',
        detectedFamily,
        model: info ? info.model || '' : '',
        mppt: info ? info.mppt : undefined,
        battery: /** @type {any} */ (battery.value),
        meter: /** @type {any} */ (meter.value),
        wallbox: /** @type {any} */ (wallbox.value),
        mismatch,
        writeLock,
        writeLockArgs,
        forcedCharge: FAMILIES[family].forcedCharge && !writeLock,
        wallboxEms: FAMILIES[family].wallboxEms && !writeLock,
    };
}

/**
 * May this register be written to the device?
 *
 * @param {Resolved} res Effective device
 * @param {{regType: 'inputRegs'|'holdingRegs', deviceId: number, alias: number}} reg Register
 * @param {boolean} [wallboxEms] Register belongs to the wallbox EMS (33539-33549)
 * @returns {{ok: boolean, reason?: string, args?: (string|number)[]}} ok or reason
 */
function writeCheck(res, reg, wallboxEms = false) {
    if (res.writeLock) {
        return { ok: false, reason: res.writeLock, args: res.writeLockArgs };
    }
    const s = support(res.family, reg.regType, reg.deviceId, reg.alias, { mppt: res.mppt });
    if (!s.ok) {
        return s;
    }
    if (wallboxEms && !res.wallboxEms) {
        return { ok: false, reason: 'wallboxEms', args: [] };
    }
    return { ok: true };
}

/**
 * May this register be polled from the resolved device? Combines the protocol support of the family (an SG
 * string inverter such as the SG8.0RT does not have the hybrid registers 43000 ff. / 13028-13046 and answers
 * them with "illegal data address", exception 2) with the presence of the accessory (battery / smart meter /
 * wallbox). A register that does not fit is skipped in the poll - the stored register tables of the user are
 * not changed. While nothing is detected yet (family "unknown") everything is polled.
 *
 * @param {Resolved|{family: string, mppt?: number, battery?: string, meter?: string, wallbox?: string}} res Effective device
 * @param {{regType: 'inputRegs'|'holdingRegs', deviceId: number, alias: number, theme?: string}} reg Register
 * @returns {{ok: boolean, reason?: string, args?: (string|number)[]}} ok, or the reason (key of REASONS)
 */
function registerFits(res, reg) {
    const family = (res && res.family) || 'unknown';
    // no detection and no family chosen: poll everything the user ticked (current behaviour until detected)
    if (!FAMILIES[/** @type {keyof typeof FAMILIES} */ (family)] || family === 'unknown') {
        return { ok: true };
    }
    const unit = parseInt(String(reg.deviceId), 10) || 1;
    const alias = parseInt(String(reg.alias), 10);
    const s = support(family, reg.regType, unit, alias, { mppt: res.mppt });
    if (!s.ok) {
        return s;
    }
    const acc = accessoryOf(reg.regType, unit, alias, reg.theme);
    if (acc === 'battery' && res.battery === 'none') {
        return { ok: false, reason: 'noBattery', args: [] };
    }
    if (acc === 'unit2' && res.battery !== 'unit2') {
        return { ok: false, reason: 'noUnit2', args: [] };
    }
    if (acc === 'meter' && res.meter === 'no') {
        return { ok: false, reason: 'noMeter', args: [] };
    }
    if (acc === 'wallbox' && res.wallbox !== 'yes') {
        return { ok: false, reason: 'noWallbox', args: [] };
    }
    return { ok: true };
}

/**
 * English text of a reason (log, sendTo answers).
 *
 * @param {{reason?: string, args?: (string|number)[]}} r Result of support/writeCheck
 * @returns {string} Text
 */
function reasonText(r) {
    let s = /** @type {Record<string, string>} */ (REASONS)[String(r.reason)] || String(r.reason || '');
    for (const a of r.args || []) {
        s = s.replace('%s', String(a));
    }
    return s;
}

/**
 * Proposal for the register tables: ticks the template rows of the profile that the family supports and whose
 * accessory is there; all other template rows are unticked. Own rows (without template data) stay as they are.
 * Holding rows that become ticked are polled; their write release (allowWrite) is not changed.
 *
 * @param {Record<string, any>} native Configuration (not modified)
 * @param {Resolved|{family: string, mppt?: number, battery?: string, meter?: string, wallbox?: string}} res Effective device
 * @param {'basis'|'akku'|'erweitert'} profile Profile
 * @param {(regType: string, row: any) => ({profile?: string, theme?: string}|undefined)} metaOf Template data of a row
 * @returns {{native: Record<string, any>, ticked: number, skipped: {key: string, reason: string, args?: (string|number)[]}[]}} New configuration
 */
function applyProfile(native, res, profile, metaOf) {
    const PROFILES = ['basis', 'akku', 'erweitert'];
    const rank = PROFILES.indexOf(profile);
    const out = JSON.parse(JSON.stringify(native || {}));
    let ticked = 0;
    const skipped = [];
    for (const regType of /** @type {('inputRegs'|'holdingRegs')[]} */ (['inputRegs', 'holdingRegs'])) {
        (Array.isArray(out[regType]) ? out[regType] : []).forEach((/** @type {any} */ row) => {
            if (!row) {
                return;
            }
            const m = metaOf(regType, row);
            if (!m || !m.profile) {
                return;
            }
            const unit = parseInt(row.deviceId, 10) || 1;
            const alias = parseInt(row._address, 10);
            const r = PROFILES.indexOf(m.profile);
            let on = r >= 0 && r <= rank;
            if (on) {
                const s = support(res.family, regType, unit, alias, { mppt: res.mppt });
                const acc = accessoryOf(regType, unit, alias, m.theme);
                let reason = s.ok ? '' : String(s.reason);
                if (!reason && acc === 'battery' && res.battery === 'none') {
                    reason = 'noBattery';
                } else if (!reason && acc === 'unit2' && res.battery !== 'unit2') {
                    reason = 'noUnit2';
                } else if (!reason && acc === 'meter' && res.meter === 'no') {
                    reason = 'noMeter';
                } else if (!reason && acc === 'wallbox' && res.wallbox !== 'yes') {
                    reason = 'noWallbox';
                }
                if (reason) {
                    on = false;
                    skipped.push({ key: `${regType}:${unit}:${alias}`, reason, args: s.args });
                }
            }
            row.enabled = on;
            if (on) {
                ticked++;
                if (regType === 'holdingRegs') {
                    row.poll = true;
                }
            }
        });
    }
    return { native: out, ticked, skipped };
}

/** Values the SG protocol (and the hybrids) send for "no value" */
const NO_U16 = 0xffff;
const NO_S16 = 0x7fff;
const NO_S32 = 0x7fffffff;

/**
 * @param {Buffer} buf Answer
 * @returns {number|null} U16 at word 0, null for "no value"
 */
function u16(buf) {
    const v = buf.readUInt16BE(0);
    return v === NO_U16 ? null : v;
}

/**
 * @param {Buffer} buf Answer
 * @param {number} word Word
 * @returns {number|null} S16, null for "no value"
 */
function s16(buf, word) {
    const v = buf.readInt16BE(word * 2);
    return v === NO_S16 ? null : v;
}

/**
 * @param {Buffer} buf Answer (two words, low word first)
 * @returns {number|null} S32, null for "no value"
 */
function s32sw(buf) {
    const v = /** @type {number} */ (extract('int32sw', 2, buf, 0));
    return v === NO_S32 ? null : v;
}

/**
 * @param {unknown} e Error
 * @returns {boolean} A Modbus exception answer (the device answered: register not there)
 */
function isException(e) {
    return !!e && /** @type {any} */ (e).modbusCode !== undefined;
}

/**
 * @param {unknown} e Error
 * @returns {string} Short text
 */
function errText(e) {
    const err = /** @type {any} */ (e);
    if (err && err.modbusCode !== undefined) {
        return `Modbus exception ${err.modbusCode}`;
    }
    return (err && err.message) || String(err);
}

/**
 * Detection over a read function - reads only (FC4 input, one FC3 read of the EMS mode), a few requests:
 * type code (+ nominal power, output type), for hybrids battery block, capacity, meter power and voltage, EMS
 * mode; for SG the meter power. Unit 2 (SBH/SBR, slow bus device) only when asked for (opts.unit2).
 *
 * @param {(fc: 3|4, unit: number, address: number, count: number, timeout?: number) => Promise<Buffer>} read Read function
 * @param {{unit?: number, unit2?: boolean, unit2Timeout?: number, wallbox?: boolean, now?: () => number}} [opts] Options
 * @returns {Promise<Detection>} Detection (throws when the type code cannot be read)
 */
async function detect(read, opts = {}) {
    const unit = opts.unit || 1;
    const now = opts.now || Date.now;
    const head = await read(4, unit, 4999, 3);
    const typeCode = head.readUInt16BE(0);
    const t = typeInfo(typeCode);
    /** @type {Detection} */
    const det = {
        at: now(),
        typeCode,
        typeHex: t.hex,
        model: t.model,
        family: t.family,
        mppt: t.mppt,
        nominalPower: head.length >= 4 && head.readUInt16BE(2) !== NO_U16 ? head.readUInt16BE(2) / 10 : undefined,
        outputType: head.length >= 6 && head.readUInt16BE(4) !== NO_U16 ? head.readUInt16BE(4) : undefined,
        battery: 'unknown',
        meter: 'unknown',
        wallbox: opts.wallbox ? 'yes' : 'no',
        errors: [],
    };
    const hybrid = FAMILIES[t.family].hybrid;
    const step = async (/** @type {string} */ what, /** @type {() => Promise<void>} */ fn) => {
        try {
            await fn();
        } catch (e) {
            det.errors.push(`${what}: ${errText(e)}`);
        }
    };
    if (hybrid !== false) {
        // battery at the inverter: voltage 13020 (0.1 V) ... level 13023 (0.1 %), protocol 13019 ff.
        await step('battery', async () => {
            const b = await read(4, unit, 13019, 5);
            const v = u16(b);
            const level = b.readUInt16BE(6) === NO_U16 ? null : b.readUInt16BE(6);
            det.batteryVoltage = v === null ? undefined : v / 10;
            det.batteryLevel = level === null ? undefined : level / 10;
            det.battery = (v || 0) > 0 || (level || 0) > 0 ? 'inverter' : 'none';
        });
        await step('capacity', async () => {
            const c = u16(await read(4, unit, 13038, 1));
            if (c !== null && c > 0) {
                det.batteryCapacity = c / 10;
            }
        });
        // smart meter at the inverter: meter power 5601 (S32), phase A voltage 5741 (0.1 V)
        await step('meter', async () => {
            let p = null;
            let v = null;
            /** reads without an answer (timeout ...) - a Modbus exception is an answer: register not there */
            let unanswered = 0;
            try {
                p = s32sw(await read(4, unit, 5600, 2));
            } catch (e) {
                unanswered += isException(e) ? 0 : 1;
                det.errors.push(`meter power: ${errText(e)}`);
            }
            try {
                v = s16(await read(4, unit, 5740, 1), 0);
            } catch (e) {
                unanswered += isException(e) ? 0 : 1;
                det.errors.push(`meter voltage: ${errText(e)}`);
            }
            det.meterPower = p === null ? undefined : p;
            det.meterVoltage = v === null ? undefined : v / 10;
            if ((v || 0) > 0 || (p !== null && p !== 0)) {
                det.meter = 'yes';
            } else if (unanswered || (p === 0 && v === null)) {
                // exactly 0 W without a voltage register (SH20T answers 5741 with exception 2): cannot tell
                det.meter = 'unknown';
            } else {
                det.meter = 'no';
            }
        });
        await step('ems', async () => {
            const m = u16(await read(3, unit, 13049, 1));
            if (m !== null) {
                det.emsMode = m;
            }
        });
        if (opts.unit2 && det.battery !== 'none') {
            await step('unit 2', async () => {
                const b2 = await read(4, 2, 10743, 1, opts.unit2Timeout || 15000);
                const level = u16(b2);
                det.unit2Level = level === null ? undefined : level / 10;
                det.battery = 'unit2';
                try {
                    const sw = await read(4, 2, 10720, 10, opts.unit2Timeout || 15000);
                    det.batterySoftware = String(extract('string', 10, sw, 0)).trim();
                } catch (e) {
                    det.errors.push(`battery software: ${errText(e)}`);
                }
            });
        }
    } else {
        det.battery = 'none';
        await step('meter', async () => {
            try {
                const p = s32sw(await read(4, unit, 5082, 2));
                det.meterPower = p === null ? undefined : p;
                det.meter = p === null ? 'no' : p !== 0 ? 'yes' : 'unknown';
            } catch (e) {
                // Modbus exception: the model has no meter registers
                det.meter = isException(e) ? 'no' : 'unknown';
                throw e;
            }
        });
    }
    return det;
}

/**
 * @typedef {object} Detection
 * @property {number} at Time of the detection
 * @property {number} [typeCode] Device type code (5000)
 * @property {string} [typeHex] Type code as 0x0E26
 * @property {string} [model] Model name ('' when the code is unknown)
 * @property {keyof typeof FAMILIES} family Family
 * @property {number} [mppt] Number of MPPT (model table)
 * @property {number} [nominalPower] Nominal power in kW (5001)
 * @property {number} [outputType] 0 single phase, 1 three phase 4 wire, 2 three phase 3 wire (5002)
 * @property {'none'|'inverter'|'unit2'|'unknown'} battery Battery
 * @property {number} [batteryVoltage] Battery voltage at the inverter (V)
 * @property {number} [batteryLevel] Battery level at the inverter (%)
 * @property {number} [batteryCapacity] Battery capacity (kWh, 13039)
 * @property {number} [unit2Level] Level reported by unit 2 (%)
 * @property {string} [batterySoftware] BMS software of unit 2 (SBH/SBR)
 * @property {'yes'|'no'|'unknown'} meter Smart meter
 * @property {number} [meterPower] Meter power (W)
 * @property {number} [meterVoltage] Meter phase A voltage (V)
 * @property {'yes'|'no'} wallbox Wallbox (unit 3 rows configured)
 * @property {number} [emsMode] EMS mode (13050)
 * @property {string[]} errors Reads that failed (the detection goes on)
 */

/**
 * @typedef {object} Resolved
 * @property {keyof typeof FAMILIES} family Effective family
 * @property {'manual'|'detected'|'none'} familySource Where it comes from
 * @property {string} detectedFamily Detected family ('unknown' without detection)
 * @property {string} model Model of the detection ('' when the user chose another family)
 * @property {number} [mppt] Number of MPPT
 * @property {'none'|'inverter'|'unit2'|'unknown'} battery Battery
 * @property {'yes'|'no'|'unknown'} meter Smart meter
 * @property {'yes'|'no'} wallbox Wallbox
 * @property {{what: string, detected: string, chosen: string}[]} mismatch Choices of the user that differ from the detection
 * @property {string} writeLock '' or the reason key why nothing is written
 * @property {(string|number)[]} writeLockArgs Arguments of the reason
 * @property {boolean} forcedCharge Forced charging (33208 ff.) available
 * @property {boolean} wallboxEms Wallbox EMS available
 */

module.exports = {
    FAMILIES,
    FAMILY_IDS,
    FAMILY_LABELS,
    REASONS,
    SG_ONLY,
    TYPE_CODES,
    typeInfo,
    support,
    accessoryOf,
    resolve,
    writeCheck,
    registerFits,
    reasonText,
    applyProfile,
    detect,
    docOf,
};
