'use strict';

/*
 * ioBroker adapter for a Sungrow hybrid inverter (and battery) behind a WiNet-S2 gateway.
 *
 * Replaces a generic modbus instance: same state IDs (inputRegisters.<unit>.<address>_<name>,
 * holdingRegisters.<unit>.<address>_<name>), but exactly one coordinated connection, an own poll
 * interval per register group, writes before reads with confirmation, and diagnostics per group.
 */

const utils = require('@iobroker/adapter-core');
const ModbusRTU = require('modbus-serial');
const {
    normalise,
    buildBlocks,
    REG_NAMES,
    TYPE_LEN,
    STRING_TYPES,
    num,
    flag,
    checkWriteValue,
    extract,
    sameRaw,
} = require('./lib/registers');
const { mergeCatalog, GROUP_RENAMES, templateStates, statesIn, withHexCodes } = require('./lib/catalog');
const { explain, resolve, implausible } = require('./lib/convert');
const { Poller } = require('./lib/poller');
const { BatteryController, STATES: BATTERY_STATES } = require('./lib/batteryControl');
const { analyse } = require('./lib/load');
const { SungrowDeviceManagement, batteryModel } = require('./lib/deviceManager');
const D = require('./lib/devices');
const { CHANNEL: DEVICE_CHANNEL, DEVICE_STATES } = require('./lib/deviceStates');
const {
    T,
    DIAG,
    WRITE_DIAG,
    REGISTER_WRITE_DIAG,
    registerWriteKey,
    LAST_VALUE_UPDATE,
    groupChannelName,
    timingWarnings,
    timeOfDay,
    groupKey,
    dayKey,
} = require('./lib/diagnostics');

/** Translated register names of the template (key regType:unit:_address); optional file */
let META = { registers: {} };
try {
    META = require('./lib/catalog-meta.json');
} catch {
    // no translations - names come from the description column
}

/**
 * Instances with custom settings at an object (history, influxdb, sql ...).
 *
 * @param {ioBroker.Object | null | undefined} obj Object
 * @returns {string[]} Instance names, empty when there are none
 */
function customInstances(obj) {
    const c = obj && obj.common && obj.common.custom;
    if (!c || typeof c !== 'object') {
        return [];
    }
    return Object.keys(c).filter(k => c[k] && typeof c[k] === 'object');
}

/**
 * EMS registers of a Sungrow wallbox at the inverter (protocol 33539-33549, alias 73540-73550, unit 1):
 * writing needs the switch "wallbox EMS" (experimental, off by default) in addition to the register release.
 *
 * @param {import('./lib/registers').Reg} reg Register
 * @returns {boolean} Wallbox EMS register
 */
function isWallboxEms(reg) {
    return reg.regType === 'holdingRegs' && reg.deviceId === 1 && reg.alias >= 73540 && reg.alias <= 73550;
}

/** Entries kept in info.write.log */
const WRITE_LOG_MAX = 25;

class SungrowLocal extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] Adapter options */
    constructor(options = {}) {
        super({ ...options, name: 'sungrow-local' });
        this.on('ready', () => this.onReadySafe());
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        /** Signature of the last logged set of ticked but not polled registers (see logSkipped) */
        this.skippedLogged = '';
        this.on('message', obj => this.background(() => this.onMessage(obj), 'message'));
        /** set as soon as the adapter stops: errors of background tasks are expected then (DB closed) */
        this.unloading = false;
        /** background task -> time of the last error log (at most one error per task and minute) */
        this.errorLogged = new Map();
        this.poller = null;
        /** full ID -> register */
        this.regsById = new Map();
        /** full ID -> last value written to the state */
        this.lastVal = new Map();
        /** full ID -> time the device last reported the value (poll or confirmation read) */
        this.lastValAt = new Map();
        /** group name -> poll interval in ms (age limit of a device value for "skip unchanged writes") */
        this.groupInterval = new Map();
        /** diagnostic counters per group key */
        this.diag = new Map();
        /** failures in a row per group (for the log) */
        this.failRow = new Map();
        this.today = dayKey(new Date());
        this.lastQueueLength = -1;
        /** registers whose first value was checked for plausibility */
        this.checked = new Set();
        /** registers whose "no value" answer was logged (once per start) */
        this.noValueLogged = new Set();
        /** last device read of the conversion helper (to not read on every key stroke) */
        this.lastProbe = null;
        this.probeRunning = null;
        this.lang = 'en';
        /** pause after requests per unit (from the groups, e.g. 5000 ms for the SBH400) */
        this.unitPause = new Map();
        /** last write commands (info.write.log) */
        this.writeLog = [];
        /** connection test of the setup wizard running */
        this.wizardRunning = false;
        /** device manager: read-only cards for inverter, battery and grid meter (dm:* messages) */
        this.deviceManagement = new SungrowDeviceManagement(this);
        /** safe battery control (control.battery.*, off by default) */
        this.battery = new BatteryController(this);
        /**
         * device detection (info.device.*): last detection (also from the previous run), effective device
         * (settings of the user overrule the detection), detection of this run done, running detection
         */
        this.device = {
            /** @type {import('./lib/devices').Detection|null} */
            detection: null,
            /** @type {import('./lib/devices').Resolved} */
            resolved: D.resolve({}, null),
            fresh: false,
            /** @type {Promise<any>|null} */
            running: null,
            unit2Seen: false,
            retry: null,
            /** written texts (info.device.*), to warn once */
            lastLock: undefined,
            /** the detection of this run finished (successful or not) */
            attempted: false,
            /**
             * commands that came before the first detection of this run while nothing is known about the device
             * (first start after the update, no family chosen): they wait for the detection instead of being
             * rejected; latest command per state
             *
             * @type {Map<string, ioBroker.State>}
             */
            pending: new Map(),
            /** @type {ioBroker.Timeout|undefined|null} */
            pendingTimer: null,
        };
    }

    /**
     * Runs a promise-returning task without awaiting it ("fire and forget") and never lets its rejection go
     * unhandled: js-controller would treat an unhandled rejection as a crash and restart the instance.
     * While the adapter stops (setState after the DB connection closed ...), errors are only logged on debug
     * level; otherwise as error, at most once per task and minute (no log storm when the DB is gone).
     *
     * @param {() => unknown} task Task (may return a promise or throw)
     * @param {string} what Short name of the task for the log
     */
    background(task, what) {
        let p;
        try {
            p = Promise.resolve(task());
        } catch (e) {
            p = Promise.reject(e);
        }
        p.catch(e => this.reportBackgroundError(what, e));
    }

    /**
     * @param {string} what Task
     * @param {unknown} e Error
     */
    reportBackgroundError(what, e) {
        const text = `${what}: ${(e && /** @type {any} */ (e).message) || String(e)}`;
        if (this.unloading) {
            this.log.debug(`${text} (adapter is stopping)`);
            return;
        }
        const now = Date.now();
        const last = this.errorLogged.get(what);
        if (last !== undefined && now - last < 60000) {
            this.log.debug(text);
            return;
        }
        this.errorLogged.set(what, now);
        this.log.error(text);
    }

    /** Start; a failed start is logged and the instance restarts (instead of an unhandled rejection). */
    onReadySafe() {
        this.onReady().catch(e => {
            const text = `Start failed: ${(e && e.message) || String(e)}`;
            if (this.unloading) {
                this.log.debug(`${text} (adapter is stopping)`);
                return;
            }
            this.log.error(`${text} - restarting the instance`);
            if (typeof this.restart === 'function') {
                this.restart();
            }
        });
    }

    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        // register template: add the known registers that are not configured yet (unticked) - once per
        // template version. The instance goes on with the new configuration (js-controller may restart it).
        await this.applyCatalog();
        try {
            const sys = await this.getForeignObjectAsync('system.config');
            this.lang = (sys && sys.common && sys.common.language) || 'en';
        } catch {
            // keep English
        }
        const c = this.config;
        const round = Math.pow(10, Math.max(0, Math.min(10, parseInt(String(c.round), 10) || 0)));
        const input = normalise('inputRegs', c.inputRegs);
        const holding = normalise('holdingRegs', c.holdingRegs);
        for (const p of [...input.problems, ...holding.problems]) {
            this.log.warn(p);
        }
        const regs = [...input.regs, ...holding.regs];
        for (const r of regs) {
            // translated value table of the template (system language) while the states column is unchanged
            const st = this.localStates(r);
            if (st) {
                r.states = st;
            }
            // own tables too: "170: An" -> "An (0xAA)"
            r.states = withHexCodes(r.states);
            this.regsById.set(`${this.namespace}.${r.id}`, r);
        }

        // device detection of the previous run (loaded before the groups are built): a register that does not
        // fit the known device - e.g. a hybrid register on an SG string inverter - is not polled (see _regFits)
        await this.setupDeviceInfo();

        // groups and their blocks (blocks are built per group, per register type and per unit)
        const maxBlock = parseInt(String(c.maxBlock), 10) || 100;
        const maxGap = Number.isInteger(parseInt(String(c.maxGap), 10)) ? parseInt(String(c.maxGap), 10) : 10;
        // kept for the rebuild after a fresh detection (rebuildPollBlocks)
        this.pollRegs = regs;
        this.blockLimits = { maxBlock, maxGap };
        const groups = [];
        const known = new Set();
        for (const row of Array.isArray(c.groups) ? c.groups : []) {
            const name = String(row.name || '').trim();
            if (!name || known.has(name)) {
                if (name) {
                    this.log.warn(`Group "${name}" is defined twice - only the first one is used`);
                }
                continue;
            }
            known.add(name);
            if (row.enabled === false) {
                continue;
            }
            const members = regs.filter(r => r.group === name && r.poll && this._regFits(r));
            const blocks = [];
            for (const regType of ['inputRegs', 'holdingRegs']) {
                const units = [...new Set(members.filter(r => r.regType === regType).map(r => r.deviceId))];
                for (const unit of units) {
                    blocks.push(
                        ...buildBlocks(
                            members.filter(r => r.regType === regType && r.deviceId === unit),
                            maxBlock,
                            maxGap,
                        ),
                    );
                }
            }
            const group = {
                name,
                description: String(row.description || ''),
                interval: Math.max(1, num(row.interval, 60)) * 1000,
                timeout: Math.max(500, num(row.timeout, 10000)),
                pauseAfter: Math.max(0, num(row.pauseAfter, 0)),
                blocks,
            };
            groups.push(group);
            this.groupInterval.set(name, group.interval);
            for (const b of blocks) {
                this.unitPause.set(b.deviceId, Math.max(this.unitPause.get(b.deviceId) || 0, group.pauseAfter));
            }
            // unit 2 (SBH400) has an instruction interval of 5000 ms in the WiNet: warn about too short pauses
            for (const w of timingWarnings(
                group,
                blocks.some(b => b.deviceId === 2),
            )) {
                this.log.warn(w);
            }
            this.log.info(
                `Group ${name}: every ${num(row.interval, 60)} s, ${members.length} registers in ${blocks.length} requests (${blocks
                    .map(b => `unit ${b.deviceId} ${b.regType === 'inputRegs' ? 'FC4' : 'FC3'} ${b.start}+${b.count}`)
                    .join(', ')})`,
            );
        }
        try {
            const load = analyse(c);
            this.log.info(
                `Bus load: ${load.total.requests} requests per round set, ${load.total.perSecond.toFixed(2)} requests/s, ${Math.round(load.total.load * 100)} % of the measured capacity (${load.capacity}/s)`,
            );
            if (load.total.level === 'over') {
                this.log.warn(
                    'Bus load above the measured capacity of the gateway - expect skipped rounds and timeouts (see the tab "Registers")',
                );
            }
        } catch (e) {
            this.log.debug(`Bus load: ${e}`);
        }
        for (const r of regs) {
            if (r.poll && !known.has(r.group)) {
                this.log.warn(`${r.id}: group "${r.group}" does not exist - register is not polled`);
            }
        }

        await this.createRegisterObjects(regs);
        // diagnostics only for groups that read something (a group without ticked registers has no channel)
        await this.createDiagnostics(
            groups.filter(g => g.blocks.length),
            regs.filter(r => r.write),
        );
        await this.subscribeStatesAsync('holdingRegisters.*');
        await this.subscribeStatesAsync('inputRegisters.*');
        await this.setupBatteryControl();

        const host = String(c.host || '').trim();
        if (!host) {
            this.log.error('No gateway address configured');
            return;
        }
        if (!groups.length) {
            this.log.warn('No active poll group - only writes are possible');
        }
        this.poller = new Poller({
            host,
            port: parseInt(String(c.port), 10) || 502,
            groups,
            requestGap: Math.max(0, num(c.requestGap, 100)),
            reconnectAfter: Math.max(1, parseInt(String(c.reconnectAfter), 10) || 3),
            reconnectDelay: Math.max(1, num(c.reconnectDelay, 20)) * 1000,
            connectTimeout: Math.max(1, num(c.connectTimeout, 10)) * 1000,
            writeTimeout: Math.max(500, num(c.writeTimeout, 15000)),
            writeRetries: Math.max(0, parseInt(String(c.writeRetries), 10) || 0),
            writeMaxAge: Math.max(1, num(c.writeMaxAge, 60)) * 1000,
            doNotUseWriteMultipleRegisters: c.doNotUseWriteMultipleRegisters !== false,
            round,
            plausibilityConfirm: Math.max(0, Math.round(num(c.plausibilityConfirm, 3))),
            noValueAsNull: c.noValueAsNull !== false,
            createClient: () => new ModbusRTU(),
            timers: {
                setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                clearTimeout: t => this.clearTimeout(t),
            },
            log: this.log,
        });
        this.wirePoller(this.poller, flag(c.alwaysUpdate));
        this.log.info(`Connecting to ${host}:${parseInt(String(c.port), 10) || 502} (one connection for all units)`);
        this.poller.start();
    }

    /**
     * @param {Poller} p Poller
     * @param {boolean} alwaysUpdate Write unchanged values too
     */
    wirePoller(p, alwaysUpdate) {
        p.on('connection', on => {
            this.background(() => this.setStateChangedAsync('info.connection', on, true), 'info.connection');
            this.log[on ? 'info' : 'warn'](on ? 'Connected to the gateway' : 'Connection to the gateway lost');
            if (on) {
                // detect the device first (once per start): the battery control may write after the connect
                this.background(async () => {
                    try {
                        await this.detectDevice('connect');
                    } finally {
                        this.battery.onConnected();
                    }
                }, 'device detection');
            }
        });
        p.on('connectFailed', ({ error }) => this.log.warn(`Connect failed: ${error}`));
        p.on('reconnect', ({ reason }) => this.background(() => this.onReconnect(reason), 'reconnect counter'));
        p.on('values', ({ values }) => {
            for (const { reg, val, noValue } of values) {
                if (reg.deviceId === 2 && val !== null && !this.device.unit2Seen) {
                    // a Sungrow battery answers at unit 2: accessory of the detection
                    this.device.unit2Seen = true;
                    this.background(() => this.onUnit2Seen(), 'device detection');
                }
                if (val === null) {
                    if (noValue) {
                        // "no value" of the device (0xFFFF / 0x7FFF ...): the state shows null instead of 6553.5
                        const nid = `${this.namespace}.${reg.id}`;
                        this.lastValAt.set(nid, Date.now());
                        if (this.lastVal.get(nid) !== null) {
                            if (!this.noValueLogged.has(nid)) {
                                this.noValueLogged.add(nid);
                                this.log.info(
                                    `${reg.id}: the device reports "no value" (register not supported by this model or value not available) - state null`,
                                );
                            }
                            this.lastVal.set(nid, null);
                            this.background(() => this.setState(reg.id, null, true), 'register values');
                        }
                    }
                    continue;
                }
                const id = `${this.namespace}.${reg.id}`;
                this.lastValAt.set(id, Date.now());
                if (!this.checked.has(id)) {
                    // one hint per register and start: helps with wrong type, factor or word order
                    this.checked.add(id);
                    const problem = implausible(reg, val);
                    if (problem) {
                        this.log.info(`${reg.id}: first value ${problem}`);
                    }
                }
                if (alwaysUpdate || this.lastVal.get(id) !== val) {
                    this.lastVal.set(id, val);
                    this.background(() => this.setState(reg.id, val, true), 'register values');
                }
            }
        });
        p.on('implausible', ev =>
            this.log.info(`${ev.reg ? ev.reg.id : `Group ${ev.group}: ${ev.block}`}: ${ev.text}`),
        );
        p.on('request', ev => this.background(() => this.onRequest(ev), 'request diagnostics'));
        p.on('skipped', ({ group }) =>
            this.background(() => this.count(groupKey(group), { skippedToday: 1 }), 'skip counter'),
        );
        p.on('round', ev => this.background(() => this.onRound(ev), 'round diagnostics'));
        p.on('readback', ({ reg, val, requested, written }) => {
            const id = `${this.namespace}.${reg.id}`;
            this.lastVal.set(id, val);
            this.lastValAt.set(id, Date.now());
            if (written) {
                this.background(
                    () => this.count(registerWriteKey(reg.id), { writtenToday: 1, writtenTotal: 1 }),
                    'write counter',
                );
            }
            // ack=true after the confirmation read - also when the value did not change (only for registers of
            // the tables: the battery control also writes registers that are not ticked)
            if (this.regsById.has(id)) {
                this.background(() => this.setState(reg.id, val, true), 'confirmed value');
            }
            if (written) {
                const ok = requested === undefined || Number(requested) === val || String(requested) === String(val);
                this.background(
                    () => this.battery.onConfirm(reg, ok, ok ? undefined : `device reports ${val}`),
                    'battery control',
                );
            }
            if (written && requested !== undefined && Number(requested) !== val && String(requested) !== String(val)) {
                this.log.warn(`${reg.id}: wrote ${requested}, device reports ${val}`);
                this.logWrite(reg, requested, 'mismatch', String(val));
            } else if (written) {
                this.log.debug(`${reg.id}: ${val} written and confirmed`);
                this.logWrite(reg, requested !== undefined ? requested : val, 'ok', String(val));
            }
        });
        p.on('readbackFailed', ({ reg, error, written }) => {
            this.log.warn(`${reg.id}: confirmation read failed (${error}) - value follows with the next poll`);
            this.logWrite(reg, undefined, 'unconfirmed', String(error));
            if (written) {
                this.background(() => this.battery.onConfirm(reg, false, `not confirmed: ${error}`), 'battery control');
            }
        });
        p.on('writeFailed', ({ reg, requested, error }) => {
            this.log.warn(`${reg.id}: writing ${requested} failed: ${error}`);
            this.logWrite(reg, requested, 'failed', String(error));
            this.background(() => this.count(WRITE_DIAG.key, { failedTotal: 1 }, error), 'write counter');
            this.background(() => this.battery.onConfirm(reg, false, String(error)), 'battery control');
        });
    }

    /**
     * Objects and state of the battery control (control.battery.*). Switched off: the objects are removed
     * (except states with custom settings) - unless a hold/charge mode is still stored: then the control
     * returns to normal after the connect first.
     */
    async setupBatteryControl() {
        const enabled = this.config.batteryControl === true;
        const exists = await this.getObjectAsync('control.battery');
        if (!enabled && !exists) {
            return;
        }
        if (enabled) {
            await this.extendObjectAsync('control', {
                type: 'folder',
                common: { name: { en: 'Control', de: 'Steuerung' } },
                native: {},
            });
            await this.extendObjectAsync('control.battery', {
                type: 'channel',
                common: {
                    name: {
                        en: 'Battery control (experimental)',
                        de: 'Akkusteuerung (experimentell)',
                        ru: 'Управление аккумулятором (экспериментально)',
                        pt: 'Controlo da bateria (experimental)',
                        nl: 'Batterijbesturing (experimenteel)',
                        fr: 'Pilotage de la batterie (expérimental)',
                        it: 'Controllo batteria (sperimentale)',
                        es: 'Control de batería (experimental)',
                        pl: 'Sterowanie akumulatorem (eksperymentalne)',
                        uk: 'Керування акумулятором (експериментально)',
                        'zh-cn': '电池控制（实验性）',
                    },
                },
                native: {},
            });
            for (const [k, common] of Object.entries(BATTERY_STATES)) {
                await this.extendObjectAsync(`control.battery.${k}`, { type: 'state', common, native: {} });
            }
            await this.subscribeStatesAsync('control.battery.*');
        }
        await this.battery.restore();
        if (!enabled && !this.battery.fallbackOnConnect) {
            await this.removeChannel(`${this.namespace}.control.battery`, 'battery control is switched off');
            const left = await this.getForeignObjectsAsync(`${this.namespace}.control.*`);
            if (!Object.keys(left || {}).length) {
                await this.delObjectAsync('control');
            }
        }
    }

    /**
     * Commands to control.battery.* (mode starts the command; duration and target level are only stored).
     *
     * @param {string} id Full state ID
     * @param {ioBroker.State} state Command
     */
    onBatteryCommand(id, state) {
        const key = id.substring(`${this.namespace}.control.battery.`.length);
        if (key === 'mode') {
            this.background(() => this.battery.command(String(state.val)), 'battery control');
        } else if (key === 'minutes' || key === 'targetSoc') {
            const v = Number(state.val);
            if (Number.isFinite(v)) {
                this.background(() => this.setState(id, v, true), 'battery control');
            }
        }
    }

    /**
     * Updates the diagnostics after every request.
     *
     * @param {{group: string, ok: boolean, ms?: number, timeout?: boolean, error?: string, block: string}} ev Event
     */
    async onRequest(ev) {
        const key = ev.group === '_write' ? WRITE_DIAG.key : groupKey(ev.group);
        if (this.poller && this.poller.queueLength !== this.lastQueueLength) {
            this.lastQueueLength = this.poller.queueLength;
            await this.setState('info.queueLength', this.lastQueueLength, true);
        }
        if (ev.group === '_write') {
            // a failed attempt only sets lastError; failedTotal counts writes that failed after all attempts
            await this.count(key, ev.ok ? { okTotal: 1 } : {}, ev.ok ? undefined : `${ev.error} (${ev.block})`, ev);
            return;
        }
        const row = (this.failRow.get(ev.group) || 0) + (ev.ok ? 0 : 1);
        if (ev.ok) {
            if (this.failRow.get(ev.group)) {
                this.log.info(`Group ${ev.group}: answers again (after ${this.failRow.get(ev.group)} failures)`);
            }
            this.failRow.set(ev.group, 0);
            await this.count(key, { requestsToday: 1 }, undefined, ev);
        } else {
            this.failRow.set(ev.group, row);
            const what = ev.timeout ? 'timeout' : 'error';
            const msg = `Group ${ev.group}: ${what} on ${ev.block} (${ev.error})`;
            if (row === 3) {
                this.log.warn(`${msg} - ${row} times in a row`);
                if (/exception 2|illegal data address/i.test(String(ev.error))) {
                    // the whole request fails when ONE register of the block does not exist on this model
                    this.log.warn(
                        `Group ${ev.group}: the device does not know an address of ${ev.block} - deactivate the register(s) activated last in this range (tab "Registers"); all registers of this request are missing until then`,
                    );
                }
            } else {
                this.log.info(msg);
            }
            await this.count(
                key,
                ev.timeout
                    ? { requestsToday: 1, timeoutsToday: 1, timeoutsTotal: 1 }
                    : { requestsToday: 1, errorsToday: 1, errorsTotal: 1 },
                `${what}: ${ev.error} (${ev.block})`,
            );
        }
    }

    /**
     * Increments counters of a diagnostics channel and writes them.
     *
     * @param {string} key Channel key below info (e.g. groups.live)
     * @param {Record<string, number>} inc Increments
     * @param {string} [error] Error text for lastError
     * @param {{ok: boolean, ms?: number}} [ev] Request event (response time, last success)
     */
    async count(key, inc, error, ev) {
        this.rollDay();
        const d = this.diag.get(key);
        if (!d) {
            return;
        }
        for (const [k, v] of Object.entries(inc)) {
            if (!v) {
                continue;
            }
            d[k] = (d[k] || 0) + v;
            await this.setState(`info.${key}.${k}`, d[k], true);
        }
        if (error) {
            await this.setState(`info.${key}.lastError`, `${new Date().toISOString()} ${error}`, true);
        }
        if (ev && ev.ok) {
            if (typeof ev.ms === 'number') {
                await this.setState(`info.${key}.lastResponseTime`, ev.ms, true);
            }
            await this.setState(`info.${key}.lastSuccess`, Date.now(), true);
        }
    }

    /**
     * Heartbeat of a group: written after every complete round (all requests answered), also when no
     * value changed - old timestamps at the values are then no sign of a frozen bus.
     *
     * @param {{group: string, ms: number, blocks: number, failed: number}} ev Round event
     */
    async onRound(ev) {
        const key = groupKey(ev.group);
        if (!this.diag.has(key)) {
            return;
        }
        const now = new Date();
        if (ev.failed < ev.blocks) {
            await this.setState('info.lastValueUpdate', now.getTime(), true);
        }
        if (ev.failed) {
            return;
        }
        await this.setState(`info.${key}.lastRound`, now.getTime(), true);
        await this.setStateChangedAsync(`info.${key}.roundDuration`, ev.ms, true);
        await this.setState(`info.${key}.lastRoundText`, `${timeOfDay(now)} (${ev.ms} ms)`, true);
    }

    /** @param {string} reason Reason of the reconnect */
    async onReconnect(reason) {
        const s = await this.getStateAsync('info.reconnects');
        await this.setState('info.reconnects', ((s && Number(s.val)) || 0) + 1, true);
        await this.setState('info.lastReconnect', `${new Date().toISOString()} ${reason}`, true);
        this.log.warn(`Reconnecting: ${reason}`);
    }

    /** Resets the "today" counters at midnight. */
    rollDay() {
        const now = dayKey(new Date());
        if (now === this.today) {
            return;
        }
        this.today = now;
        for (const [key, d] of this.diag) {
            for (const k of Object.keys(d)) {
                if (k.endsWith('Today')) {
                    d[k] = 0;
                    this.background(() => this.setState(`info.${key}.${k}`, 0, true), 'day counters');
                }
            }
        }
    }

    /**
     * Creates or updates the register states (extendObject keeps custom settings such as history).
     * Registers that are no longer configured are removed.
     *
     * @param {import('./lib/registers').Reg[]} regs Registers
     */
    async createRegisterObjects(regs) {
        await this.extendObjectAsync('inputRegisters', {
            type: 'folder',
            common: { name: 'Input registers' },
            native: {},
        });
        await this.extendObjectAsync('holdingRegisters', {
            type: 'folder',
            common: { name: 'Holding registers' },
            native: {},
        });
        // one device per Modbus unit (inputRegisters.1, inputRegisters.2, ...) - no state ID changes
        const unitFolders = new Map();
        for (const r of regs) {
            unitFolders.set(r.id.split('.').slice(0, 2).join('.'), r.deviceId);
        }
        for (const [id, unit] of unitFolders) {
            await this.extendObjectAsync(id, { type: 'device', common: { name: `Unit ${unit}` }, native: {} });
        }
        // objects of up to 0.4.0 carry def 0/'' - remove it (IDs, custom settings and states stay);
        // registers that are configured again lose their "orphaned" mark
        const withDef = new Set();
        for (const regName of Object.values(REG_NAMES)) {
            const view = await this.getObjectViewAsync('system', 'state', {
                startkey: `${this.namespace}.${regName}.`,
                endkey: `${this.namespace}.${regName}.香`,
            });
            for (const row of view.rows) {
                const o = row.value;
                if (o && ((o.common && 'def' in o.common) || (o.native && 'orphaned' in o.native))) {
                    withDef.add(row.id);
                }
            }
        }
        for (const r of regs) {
            /** @type {Record<string, any>} */
            const common = {
                name: this.displayName(r),
                role: r.role,
                type: ['string', 'stringle'].includes(r.type) ? 'string' : 'number',
                read: r.regType === 'inputRegs' ? true : r.poll,
                write: r.write,
                // no def: js-controller would create the state 0/ack=true before the first read
                // (scripts would react on e.g. SoC 0 % at adapter start)
                unit: r.unit,
            };
            // texts of known values and plausible limits (only when configured - display and write check)
            if (r.states) {
                common.states = r.states;
            }
            if (r.min !== undefined) {
                common.min = r.min;
            }
            if (r.max !== undefined) {
                common.max = r.max;
            }
            const native = {
                regType: r.regType,
                address: r.address,
                deviceId: r.deviceId,
                type: r.type,
                len: r.len,
                offset: r.offset,
                factor: r.factor,
                group: r.group,
            };
            if (r.regType === 'holdingRegs') {
                native.poll = r.poll;
            }
            await this.extendObjectAsync(r.id, { type: 'state', common, native });
            if (withDef.has(`${this.namespace}.${r.id}`)) {
                const obj = await this.getObjectAsync(r.id);
                if (obj && ((obj.common && 'def' in obj.common) || (obj.native && 'orphaned' in obj.native))) {
                    delete obj.common.def;
                    delete obj.native.orphaned;
                    delete obj.native.orphanedSince;
                    await this.setObjectAsync(r.id, obj);
                }
            }
            if (r.room) {
                await this.addToRoom(`${this.namespace}.${r.id}`, r.room);
            }
        }
        // IDs of up to 0.4.3 with characters outside [A-Za-z0-9_-] (e.g. "/" or ","): move settings, value and rooms
        await this.migrateLegacyIds(regs);
        // remove states of registers that are no longer configured - except those with custom settings
        // (history, InfluxDB, SQL ...): they stay, marked as orphaned, with a warning
        const wanted = new Set(regs.map(r => `${this.namespace}.${r.id}`));
        for (const regName of Object.values(REG_NAMES)) {
            const existing = await this.getObjectViewAsync('system', 'state', {
                startkey: `${this.namespace}.${regName}.`,
                endkey: `${this.namespace}.${regName}.香`,
            });
            for (const row of existing.rows) {
                if (wanted.has(row.id)) {
                    continue;
                }
                if (customInstances(row.value).length) {
                    await this.keepOrphan(row.id, row.value, 'the register is no longer configured');
                } else {
                    this.log.info(`Removing ${row.id} (no longer configured)`);
                    await this.delForeignObjectAsync(row.id);
                }
            }
        }
    }

    /**
     * An object that would be deleted keeps its custom settings (history, InfluxDB, SQL ...): it stays, gets
     * native.orphaned = true (and orphanedSince) and a warning in the log on every start.
     *
     * @param {string} id Full ID
     * @param {ioBroker.Object | null | undefined} obj The object (for the custom settings and the mark)
     * @param {string} reason Why it would be deleted
     */
    async keepOrphan(id, obj, reason) {
        this.log.warn(
            `${id} is kept although ${reason}: it has custom settings of ${customInstances(obj).join(', ')} (history/database). The object is marked as orphaned (native.orphaned) and receives no more values - remove the custom settings or delete the object by hand when the recorded data is no longer needed.`,
        );
        if (!(obj && obj.native && obj.native.orphaned)) {
            await this.extendForeignObjectAsync(id, {
                native: { orphaned: true, orphanedSince: new Date().toISOString() },
            });
        }
    }

    /**
     * Versions up to 0.4.2 kept characters such as "/" in the state IDs ("53051_Charge/discharge_command"),
     * 0.4.3 still kept the comma.
     * For every register whose ID changed and whose old object still exists: the custom settings (history,
     * sql, influxdb ...) go to the new object - history adapters with "aliasId" = old ID, so the recorded data
     * goes on under the old name -, the last value is copied, room/function enums are switched to the new ID,
     * then the old object is deleted. Scripts and visualisations must be switched by hand (log message).
     *
     * @param {import('./lib/registers').Reg[]} regs Registers (new objects already created)
     */
    async migrateLegacyIds(regs) {
        const moved = [];
        const pairs = [];
        for (const r of regs) {
            const olds = Array.isArray(r.legacyIds) ? r.legacyIds : r.legacyId ? [r.legacyId] : [];
            for (const legacy of olds) {
                if (legacy && legacy !== r.id) {
                    pairs.push({ oldId: `${this.namespace}.${legacy}`, newId: `${this.namespace}.${r.id}` });
                }
            }
        }
        /** @type {{enums: Record<string, ioBroker.Object> | null}} */
        const cache = { enums: null };
        for (const { oldId, newId } of pairs) {
            if (await this.moveStateObject(oldId, newId, cache)) {
                moved.push(`${oldId} -> ${newId}`);
            }
        }
        if (moved.length) {
            this.log.warn(
                `State IDs without special characters (ioBroker recommendation): ${moved.join(', ')}. Settings (history ...), value and rooms were moved - please switch scripts and visualisations to the new IDs.`,
            );
        }
    }

    /**
     * Moves one state object to a new ID: custom settings (history/sql/influxdb with "aliasId" = old ID, so the
     * recorded data goes on under the old name; only when the new object has no custom settings yet), the last
     * value (only when the new state has none), room/function enums; then the old object is deleted.
     * When the new object does not exist yet, it is created as a copy of the old one.
     *
     * @param {string} oldId Full old ID
     * @param {string} newId Full new ID
     * @param {{enums: Record<string, ioBroker.Object> | null}} cache Enum cache shared between calls
     * @returns {Promise<boolean>} true when the old object existed and was moved
     */
    async moveStateObject(oldId, newId, cache) {
        const old = await this.getForeignObjectAsync(oldId);
        if (!old || (old.native && old.native.orphaned)) {
            // missing, or kept as orphaned earlier (custom settings that could not move)
            return false;
        }
        let now = await this.getForeignObjectAsync(newId);
        let created = false;
        if (!now) {
            const copy = /** @type {any} */ ({ ...old, _id: newId, common: { ...old.common } });
            delete copy.common.custom;
            // no def: js-controller would create the state with the default value and the old value would
            // not be taken over (the definitions are set again right after the move)
            delete copy.common.def;
            await this.setForeignObjectAsync(newId, copy);
            now = await this.getForeignObjectAsync(newId);
            created = true;
        }
        const custom = old.common && old.common.custom;
        const nowCustom = (now && now.common && now.common.custom) || {};
        /** settings of instances the new object has already (own settings there): cannot move */
        const conflicts = [];
        if (custom && typeof custom === 'object') {
            /** @type {Record<string, any>} */
            const out = {};
            for (const [inst, c] of Object.entries(custom)) {
                if (!c || typeof c !== 'object') {
                    continue;
                }
                if (nowCustom[inst]) {
                    conflicts.push(inst);
                    continue;
                }
                const cc = { ...c };
                if (/^(history|sql|influxdb)\.\d+$/.test(inst) && !cc.aliasId) {
                    cc.aliasId = oldId;
                }
                out[inst] = cc;
            }
            if (Object.keys(out).length) {
                await this.extendForeignObjectAsync(newId, { common: { custom: out } });
            }
        }
        if (old.type === 'state') {
            const oldState = await this.getForeignStateAsync(oldId);
            const newState = await this.getForeignStateAsync(newId);
            if (oldState && oldState.val !== null && oldState.val !== undefined && (created || !newState)) {
                await this.setForeignStateAsync(newId, {
                    val: oldState.val,
                    ack: true,
                    ts: oldState.ts,
                    lc: oldState.lc,
                    q: oldState.q || 0,
                });
            }
        }
        if (!cache.enums) {
            cache.enums = (await this.getForeignObjectsAsync('enum.*', 'enum')) || {};
        }
        for (const e of Object.values(cache.enums)) {
            const members = e && e.common && Array.isArray(e.common.members) ? e.common.members : null;
            if (members && members.includes(oldId)) {
                e.common.members = [...new Set(members.map(m => (m === oldId ? newId : m)))];
                await this.setForeignObjectAsync(e._id, e);
            }
        }
        if (conflicts.length) {
            // both objects have settings of the same instance: deleting the old one would lose its settings.
            // It stays; the clean-up of no longer configured objects warns and marks it as orphaned.
            this.log.debug(`${oldId} not deleted: ${newId} has own settings of ${conflicts.join(', ')}`);
            return true;
        }
        await this.delForeignObjectAsync(oldId);
        return true;
    }

    /**
     * Object name of a register: the translated template name as long as the description column is empty or
     * still the English default of the template; an own description always wins.
     *
     * @param {import('./lib/registers').Reg} r Register
     * @returns {string|Record<string, string>} Name
     */
    displayName(r) {
        const m = META.registers && META.registers[`${r.regType}:${r.deviceId}:${r.alias}`];
        if (m && m.name && m.name.en) {
            const d = r.description;
            const defaults = [m.name.en, m.descDefault, ...(Array.isArray(m.descOld) ? m.descOld : [])];
            if (!d || defaults.includes(d)) {
                return m.name;
            }
        }
        return r.description || r.name;
    }

    /**
     * Value table in the system language for a register whose states column is still the template text (or empty).
     *
     * @param {import('./lib/registers').Reg} r Register
     * @returns {Record<string, string>|undefined} common.states or undefined (keep the configured texts)
     */
    localStates(r) {
        const multi = templateStates(r.regType, r.deviceId, r.alias, r.statesRaw);
        return multi ? statesIn(multi, this.lang) : undefined;
    }

    /**
     * Adds a state to a room enum (never removes - rooms may be maintained by hand).
     *
     * @param {string} fullId State ID
     * @param {string} room Enum ID (enum.rooms.xyz)
     */
    async addToRoom(fullId, room) {
        try {
            const e = await this.getForeignObjectAsync(room);
            if (!e || e.type !== 'enum') {
                return;
            }
            const members = Array.isArray(e.common.members) ? e.common.members : [];
            if (!members.includes(fullId)) {
                members.push(fullId);
                await this.extendForeignObjectAsync(room, { common: { members } });
            }
        } catch (err) {
            this.log.debug(`Room ${room}: ${err}`);
        }
    }

    /**
     * Creates the diagnostic states per group and loads the persisted counters.
     *
     * @param {{name: string, description?: string}[]} groups Active groups
     * @param {import('./lib/registers').Reg[]} [writable] Registers released for writing (write counters)
     */
    async createDiagnostics(groups, writable = []) {
        const today = dayKey(new Date());
        // 0.5.0: diagnostics of the renamed default groups (info.groups.akku -> info.groups.battery ...)
        await this.migrateGroupObjects(groups.map(g => g.name));
        await this.extendObjectAsync('info.lastValueUpdate', {
            type: 'state',
            common: { read: true, write: false, ...LAST_VALUE_UPDATE },
            native: {},
        });
        /** @type {{key: string, name: any, defs: Record<string, any>}[]} */
        // diagnostic states kept as orphaned earlier (custom settings) lose the mark when used again
        const orphans = new Set(
            Object.entries((await this.getForeignObjectsAsync(`${this.namespace}.info.*`, 'state')) || {})
                .filter(([, o]) => o && o.native && o.native.orphaned)
                .map(([id]) => id),
        );
        const channels = [
            ...groups.map(g => ({ key: groupKey(g.name), name: groupChannelName(g.name, g.description), defs: DIAG })),
            { key: WRITE_DIAG.key, name: T.channelWrite, defs: WRITE_DIAG.states },
            ...writable.map(r => ({
                key: registerWriteKey(r.id),
                name: this.displayName(r),
                defs: REGISTER_WRITE_DIAG,
            })),
        ];
        const wantedKeys = new Set(channels.map(c => c.key));
        if (writable.length) {
            await this.extendObjectAsync('info.write.registers', {
                type: 'folder',
                common: { name: T.channelRegisterWrites },
                native: {},
            });
        }
        for (const ch of channels) {
            await this.extendObjectAsync(`info.${ch.key}`, { type: 'channel', common: { name: ch.name }, native: {} });
            const counters = {};
            for (const [k, def] of Object.entries(ch.defs)) {
                await this.extendObjectAsync(`info.${ch.key}.${k}`, {
                    type: 'state',
                    common: { read: true, write: false, ...def },
                    native: {},
                });
                if (orphans.has(`${this.namespace}.info.${ch.key}.${k}`)) {
                    const o = await this.getObjectAsync(`info.${ch.key}.${k}`);
                    if (o && o.native) {
                        delete o.native.orphaned;
                        delete o.native.orphanedSince;
                        await this.setObjectAsync(`info.${ch.key}.${k}`, o);
                    }
                }
                if (def.type === 'number' && (k.endsWith('Total') || k.endsWith('Today'))) {
                    const s = await this.getStateAsync(`info.${ch.key}.${k}`);
                    const valid =
                        s && typeof s.val === 'number' && (k.endsWith('Total') || dayKey(new Date(s.ts)) === today);
                    counters[k] = valid ? Number(s.val) : 0;
                    if (!valid) {
                        await this.setState(`info.${ch.key}.${k}`, 0, true);
                    }
                }
            }
            this.diag.set(ch.key, counters);
        }
        try {
            const s = await this.getStateAsync('info.write.log');
            const list = s && typeof s.val === 'string' ? JSON.parse(s.val) : [];
            this.writeLog = Array.isArray(list) ? list.slice(0, WRITE_LOG_MAX) : [];
        } catch {
            this.writeLog = [];
        }
        // channels of groups that no longer exist
        const existing = await this.getObjectViewAsync('system', 'channel', {
            startkey: `${this.namespace}.info.groups.`,
            endkey: `${this.namespace}.info.groups.香`,
        });
        for (const row of existing.rows) {
            const key = row.id.substring(this.namespace.length + 'info.'.length + 1);
            if (!wantedKeys.has(key)) {
                await this.removeChannel(row.id, 'its poll group is not active');
            }
        }
        // write counters of registers that are no longer released for writing
        const counters = await this.getObjectViewAsync('system', 'channel', {
            startkey: `${this.namespace}.info.write.registers.`,
            endkey: `${this.namespace}.info.write.registers.香`,
        });
        for (const row of counters.rows) {
            const key = row.id.substring(this.namespace.length + 'info.'.length + 1);
            if (!wantedKeys.has(key)) {
                await this.removeChannel(row.id, 'the register is no longer released for writing');
            }
        }
        if (!writable.length) {
            const folder = await this.getObjectAsync('info.write.registers');
            const left = await this.getForeignObjectsAsync(`${this.namespace}.info.write.registers.*`);
            if (folder && !Object.keys(left || {}).length) {
                await this.delObjectAsync('info.write.registers');
            }
        }
    }

    /**
     * Deletes a diagnostics channel with its states - states with custom settings (history ...) and the
     * channel above them stay (marked as orphaned, warning).
     *
     * @param {string} channelId Full channel ID
     * @param {string} reason Why it is removed
     */
    async removeChannel(channelId, reason) {
        const states = (await this.getForeignObjectsAsync(`${channelId}.*`, 'state')) || {};
        const keep = Object.entries(states).filter(([, o]) => customInstances(o).length);
        if (!keep.length) {
            await this.delForeignObjectAsync(channelId, { recursive: true });
            return;
        }
        for (const [id, o] of Object.entries(states)) {
            if (customInstances(o).length) {
                await this.keepOrphan(id, o, reason);
            } else {
                await this.delForeignObjectAsync(id);
            }
        }
    }

    /**
     * 0.5.0 renamed the default poll groups (akku -> battery, energie -> energy, steuerung -> control). The
     * diagnostic objects info.groups.<old>.* move to the new name: custom settings (history with aliasId = old
     * ID), values (counters go on), rooms/functions; the old objects are deleted. Runs only while the old
     * channel exists, the new group is active and no group with the old name is configured any more.
     *
     * @param {string[]} active Names of the active groups
     */
    async migrateGroupObjects(active) {
        /** @type {{enums: Record<string, ioBroker.Object> | null}} */
        const cache = { enums: null };
        const moved = [];
        for (const [oldName, newName] of Object.entries(GROUP_RENAMES)) {
            if (!active.includes(newName) || active.includes(oldName)) {
                continue;
            }
            const oldBase = `${this.namespace}.info.${groupKey(oldName)}`;
            const newBase = `${this.namespace}.info.${groupKey(newName)}`;
            const channel = await this.getForeignObjectAsync(oldBase);
            if (!channel) {
                continue;
            }
            // the channel first (the states are created below it), then the states
            await this.moveChannelObject(oldBase, newBase);
            const states = (await this.getForeignObjectsAsync(`${oldBase}.*`, 'state')) || {};
            for (const id of Object.keys(states)) {
                await this.moveStateObject(id, newBase + id.substring(oldBase.length), cache);
            }
            // enums that name the channel itself
            await this.moveStateObject(oldBase, newBase, cache);
            moved.push(`info.${groupKey(oldName)} -> info.${groupKey(newName)}`);
        }
        if (moved.length) {
            this.log.warn(
                `Default poll groups have English names now: ${moved.join(', ')}. Values, history settings (aliasId = old ID) and rooms were moved - please switch scripts and visualisations that use the old diagnostic IDs.`,
            );
        }
    }

    /**
     * Creates the channel object under the new ID as a copy of the old one (if missing).
     *
     * @param {string} oldId Full old channel ID
     * @param {string} newId Full new channel ID
     */
    async moveChannelObject(oldId, newId) {
        const old = await this.getForeignObjectAsync(oldId);
        if (old && !(await this.getForeignObjectAsync(newId))) {
            const copy = /** @type {any} */ ({ ...old, _id: newId, common: { ...old.common } });
            delete copy.common.custom;
            await this.setForeignObjectAsync(newId, copy);
        }
    }

    /**
     * @param {string} id State ID
     * @param {ioBroker.State | null | undefined} state State
     */
    onStateChange(id, state) {
        this.handleCommand(id, state, false);
    }

    /**
     * @param {string} id State ID
     * @param {ioBroker.State | null | undefined} state State
     * @param {boolean} replay Command that waited for the device detection (counted already, not deferred again)
     */
    handleCommand(id, state, replay) {
        if (!state || state.ack) {
            return;
        }
        if (id.startsWith(`${this.namespace}.control.battery.`)) {
            this.onBatteryCommand(id, state);
            return;
        }
        const reg = this.regsById.get(id);
        this.log.debug(`command ${id} = ${state.val}${reg ? '' : ' (unknown register)'}`);
        if (!reg) {
            return;
        }
        if (reg.write && !replay) {
            this.countCommand(reg);
        }
        if (!reg.write) {
            if (reg.regType === 'holdingRegs') {
                // holding register that is not released for writing (tab "Control")
                this.log.warn(`${id}: writing is not released for this register - ${state.val} rejected`);
                this.logWrite(reg, state.val, 'notReleased');
            }
            // restore the device value
            if (this.lastVal.has(id)) {
                this.restoreValue(id);
            }
            return;
        }
        if (this.config.readOnly) {
            // read-only operation (e.g. first days after the migration): never write to the inverter
            this.log.warn(`${id}: read-only mode - write of ${state.val} rejected`);
            this.logWrite(reg, state.val, 'readOnly');
            if (this.lastVal.has(id)) {
                this.restoreValue(id);
            }
            return;
        }
        if (isWallboxEms(reg) && this.config.wallboxEms !== true) {
            // experimental: the EMS registers of the wallbox need the switch "wallbox EMS" in addition
            this.log.warn(
                `${id}: wallbox EMS control is switched off (experimental, tab "Control") - write of ${state.val} rejected`,
            );
            this.logWrite(reg, state.val, 'notReleased', 'wallbox EMS off');
            if (this.lastVal.has(id)) {
                this.restoreValue(id);
            }
            return;
        }
        // device family: only registers the protocol of the (detected or chosen) family lists; SG and unknown
        // devices are never written
        const resolved = D.resolve(this.config, this.device.detection);
        const gate = D.writeCheck(resolved, reg, isWallboxEms(reg));
        if (
            !gate.ok &&
            gate.reason === 'writeUnknown' &&
            resolved.familySource === 'none' &&
            !replay &&
            !this.device.attempted &&
            !this.unloading
        ) {
            // nothing known about the device yet (first start after the update): wait for the detection
            this.deferUntilDetected(id, state);
            return;
        }
        if (!gate.ok) {
            const why = D.reasonText(gate);
            this.log.warn(`${id}: ${why} - write of ${state.val} rejected`);
            this.logWrite(reg, state.val, 'notSupported', why);
            if (this.lastVal.has(id)) {
                this.restoreValue(id);
            }
            return;
        }
        if (!this.poller) {
            this.log.warn(`${id}: not connected - write ignored`);
            return;
        }
        // plausibility (min/max/states of the register): for now only a warning, the value is still written
        const problem = checkWriteValue(reg, state.val);
        if (problem && this.config.writeCheck === 'reject') {
            this.log.warn(`${id}: value rejected - ${problem}`);
            this.logWrite(reg, state.val, 'rejected', problem);
            if (this.lastVal.has(id)) {
                this.restoreValue(id);
            }
            return;
        }
        if (problem) {
            this.log.warn(`${id}: implausible value - ${problem} (written anyway; the check only warns)`);
        }
        if (this.isUnchangedWrite(reg, id, state.val)) {
            // the device holds this value already: nothing goes over the WiNet, the command is confirmed
            // with the device value (ack=true, scripts waiting for the confirmation go on)
            this.log.debug(`${id}: ${state.val} = device value - not sent (skip unchanged writes)`);
            this.logWrite(reg, state.val, 'unchanged', String(this.lastVal.get(id)));
            this.restoreValue(id);
            return;
        }
        // the confirmation must set ack=true even if the value does not change
        this.lastVal.delete(id);
        this.log.debug(`${id}: write ${state.val}`);
        this.poller.write(reg, state.val);
    }

    /**
     * Adds the register template to the configuration (once per template version) and uses it right away.
     *
     * @returns {Promise<boolean>} true when the configuration was extended and saved
     */
    async applyCatalog() {
        const merged = mergeCatalog(this.config);
        if (!merged.changed) {
            return false;
        }
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            return false;
        }
        obj.native = merged.native;
        this.log.info(
            `Register template version ${merged.native.templateVersion}: ${merged.added} known registers added to the tables (not ticked - nothing is read until you tick them)`,
        );
        if (merged.fixed.length) {
            this.log.info(`Corrected defaults of earlier versions: ${merged.fixed.join(', ')}`);
        }
        for (const s of merged.skippedGroups || []) {
            this.log.warn(`Default poll group not renamed: ${s}`);
        }
        await this.setForeignObjectAsync(id, obj);
        this.config = /** @type {any} */ (merged.native);
        // js-controller restarts the instance because its configuration changed: wait idle for that instead
        // of starting to poll (and being killed in the middle of it); without a restart, go on after the pause
        await this.delay(5000);
        return true;
    }

    /**
     * Messages from the admin: "convert" = conversion helper (optionally reads the register once).
     *
     * @param {ioBroker.Message} obj Message
     */
    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }
        if (obj.command.startsWith('dm:')) {
            // device manager: answered by lib/deviceManager.js (@iobroker/dm-utils)
            return;
        }
        if (obj.command === 'detect' || obj.command === 'deviceInfo') {
            let res;
            try {
                if (obj.command === 'detect') {
                    await this.detectDevice('admin', true);
                }
                res = {
                    ok: true,
                    detection: this.device.detection,
                    resolved: this.device.resolved,
                    writeLockText: this.device.resolved.writeLock
                        ? D.reasonText({
                              reason: this.device.resolved.writeLock,
                              args: this.device.resolved.writeLockArgs,
                          })
                        : '',
                    connected: !!(this.poller && this.poller.connected),
                };
            } catch (e) {
                res = { ok: false, error: (e && e.message) || String(e) };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
            return;
        }
        if (obj.command === 'probe' || obj.command === 'wizardTest' || obj.command === 'analyse') {
            let res;
            try {
                const q = typeof obj.message === 'string' ? JSON.parse(obj.message) : obj.message || {};
                if (obj.command === 'probe') {
                    res = await this.probeRegister(q);
                } else if (obj.command === 'wizardTest') {
                    res = await this.wizardTest(q);
                } else {
                    res = analyse(q.native || this.config);
                }
            } catch (e) {
                res = { error: (e && e.message) || String(e) };
            }
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
            return;
        }
        if (obj.command === 'convert') {
            let res;
            try {
                const q = typeof obj.message === 'string' ? JSON.parse(obj.message) : obj.message || {};
                const device = flag(q.live) ? await this.probeForHelper(q) : undefined;
                res = explain(q, device, this.lang === 'de' ? 'de' : 'en', this.config);
            } catch (e) {
                res = { text: `Error: ${e && e.message}` };
            }
            if (obj.callback) {
                this.sendTo(
                    obj.from,
                    obj.command,
                    {
                        text: res.text,
                        style: {
                            whiteSpace: 'pre-wrap',
                            fontFamily: 'monospace',
                            fontSize: '0.85rem',
                            lineHeight: 1.5,
                        },
                    },
                    obj.callback,
                );
            }
        }
    }

    /**
     * Test read of one register for the admin ("own register" dialog): read only, FC4 input / FC3 holding,
     * over the running connection. Returns the raw words and the value with type, factor and offset.
     *
     * @param {Record<string, any>} q {regType, deviceId, address (protocol), type, len, factor, offset}
     * @returns {Promise<Record<string, any>>} {words, raw, value, ms} or {error}
     */
    async probeRegister(q) {
        const regType = q.regType === 'holdingRegs' ? 'holdingRegs' : 'inputRegs';
        const address = parseInt(q.address, 10);
        if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
            return { error: 'invalid address' };
        }
        if (!this.poller || !this.poller.connected) {
            return { error: 'not connected' };
        }
        const unit = parseInt(q.deviceId, 10) || 1;
        const type = TYPE_LEN[q.type] || STRING_TYPES.includes(q.type) ? q.type : 'uint16be';
        const count = STRING_TYPES.includes(type)
            ? Math.min(32, Math.max(1, parseInt(q.len, 10) || 1))
            : TYPE_LEN[type] || 1;
        const r = await this.poller.probe({
            regType,
            deviceId: unit,
            address,
            count,
            timeout: Math.max(10000, (this.unitPause.get(unit) || 0) + 5000),
            pauseAfter: this.unitPause.get(unit) || 0,
        });
        const words = [];
        for (let i = 0; i < count; i++) {
            words.push(r.buffer.readUInt16BE(i * 2));
        }
        const raw = extract(type, count, r.buffer, 0);
        const factor = num(q.factor, 1) || 1;
        const offset = num(q.offset, 0);
        const value = typeof raw === 'number' ? Math.round((raw * factor + offset) * 10000) / 10000 : raw;
        return { words, raw, value, ms: r.ms };
    }

    /**
     * Connection test of the setup wizard: reads device type code, serial number and battery indicators.
     * Uses the running connection when it goes to the same gateway, otherwise ONE short own connection
     * (the WiNet-S2 accepts only one Modbus client reliably - the admin warns when another instance is
     * connected to the same address).
     *
     * @param {Record<string, any>} q {host, port, unit, battery2}
     * @returns {Promise<Record<string, any>>} Result
     */
    async wizardTest(q) {
        const host = String(q.host || '').trim();
        const port = parseInt(q.port, 10) || 502;
        const unit = parseInt(q.unit, 10) || 1;
        if (!host) {
            return { ok: false, error: 'no address' };
        }
        if (this.wizardRunning) {
            return { ok: false, error: 'test already running' };
        }
        this.wizardRunning = true;
        const t0 = Date.now();
        /** @type {(fc: 3|4, unitId: number, address: number, count: number, timeout?: number) => Promise<Buffer>} */
        let read;
        let close = async () => {};
        try {
            const own = !(this.poller && this.poller.connected && host === String(this.config.host || '').trim());
            if (!own && this.poller) {
                const p = this.poller;
                read = async (fc, unitId, address, count, timeout = 10000) =>
                    (
                        await p.probe({
                            regType: fc === 4 ? 'inputRegs' : 'holdingRegs',
                            deviceId: unitId,
                            address,
                            count,
                            timeout,
                            pauseAfter: this.unitPause.get(unitId) || 0,
                        })
                    ).buffer;
            } else {
                const client = new ModbusRTU();
                client.on('error', () => {});
                close = () =>
                    new Promise(resolve => {
                        try {
                            client.close(() => resolve(undefined));
                        } catch {
                            resolve(undefined);
                        }
                    });
                await Promise.race([
                    client.connectTCP(host, { port }),
                    new Promise((_, reject) =>
                        this.setTimeout(() => reject(new Error(`no connection to ${host}:${port}`)), 8000),
                    ),
                ]);
                read = async (fc, unitId, address, count, timeout = 8000) => {
                    client.setID(unitId);
                    client.setTimeout(timeout);
                    const res =
                        fc === 4
                            ? await client.readInputRegisters(address, count)
                            : await client.readHoldingRegisters(address, count);
                    await this.delay(150);
                    return res.buffer;
                };
            }
            const out = { ok: true, shared: !own, ms: 0, unit };
            // device type code (Sungrow document 5000 = protocol 4999, FC4), family, battery, meter, EMS mode
            const det = await D.detect(read, { unit, unit2: !!q.battery2 });
            out.deviceTypeCode = det.typeCode;
            out.detection = det;
            out.resolved = D.resolve({}, det);
            try {
                out.serial = String(extract('string', 10, await read(4, unit, 4989, 10), 0)).trim();
            } catch (e) {
                out.serialError = String((e && e.message) || e);
            }
            if (det.batteryVoltage !== undefined) {
                out.batteryVoltage = det.batteryVoltage;
            }
            if (det.batteryLevel !== undefined) {
                out.batteryLevel = det.batteryLevel;
            }
            const err = (/** @type {string} */ what) => det.errors.find(x => x.startsWith(what));
            if (err('battery:')) {
                out.batteryError = err('battery:');
            }
            if (q.battery2) {
                if (det.unit2Level !== undefined) {
                    out.unit2Level = det.unit2Level;
                } else if (det.battery === 'none') {
                    out.unit2Error = 'no battery at the inverter';
                } else {
                    out.unit2Error = err('unit 2') || 'no answer';
                }
            }
            out.ms = Date.now() - t0;
            return out;
        } catch (e) {
            const err = /** @type {any} */ (e);
            return {
                ok: false,
                error:
                    err && err.modbusCode !== undefined
                        ? `Modbus exception ${err.modbusCode}`
                        : (err && err.message) || String(err),
                ms: Date.now() - t0,
            };
        } finally {
            await close().catch(() => {});
            this.wizardRunning = false;
        }
    }

    /**
     * Reads the register of the conversion helper once from the device (read only: FC4 input / FC3 holding).
     * The same register is read at most every 5 s and never twice at the same time.
     *
     * @param {Record<string, any>} q Helper input
     * @returns {Promise<{words?: number[], ms?: number, error?: string}>} Raw words or error
     */
    async probeForHelper(q) {
        const { a, ambiguous } = resolve(q);
        if (!a) {
            const de = this.lang === 'de';
            if (ambiguous) {
                return {
                    error: de ? 'Adresse nicht eindeutig – Quelle wählen' : 'address is ambiguous - choose the source',
                };
            }
            return { error: de ? 'ungültige Adresse' : 'invalid address' };
        }
        const regType = a.regType;
        if (!this.poller || !this.poller.connected) {
            return { error: this.lang === 'de' ? 'keine Verbindung zum Gateway' : 'not connected to the gateway' };
        }
        const unit = parseInt(q.deviceId, 10) || 1;
        const type = q.type || 'uint16be';
        const count = STRING_TYPES.includes(type)
            ? Math.min(32, Math.max(1, parseInt(q.len, 10) || 1))
            : TYPE_LEN[type] || 1;
        const key = `${regType}|${unit}|${a.protocol}|${count}`;
        if (this.lastProbe && this.lastProbe.key === key && Date.now() - this.lastProbe.at < 5000) {
            return this.lastProbe.result;
        }
        if (this.probeRunning) {
            await this.probeRunning.catch(() => {});
            if (this.lastProbe && this.lastProbe.key === key) {
                return this.lastProbe.result;
            }
        }
        const run = (async () => {
            let result;
            try {
                const r = await this.poller.probe({
                    regType,
                    deviceId: unit,
                    address: a.protocol,
                    count,
                    timeout: 10000,
                    pauseAfter: this.unitPause.get(unit) || 0,
                });
                const words = [];
                for (let i = 0; i < count; i++) {
                    words.push(r.buffer.readUInt16BE(i * 2));
                }
                result = { words, ms: r.ms };
            } catch (e) {
                const m =
                    e && e.modbusCode !== undefined
                        ? `Modbus exception ${e.modbusCode}`
                        : (e && e.message) || String(e);
                result = { error: m };
            }
            this.lastProbe = { key, at: Date.now(), result };
            this.log.debug(`Conversion helper read ${key}: ${JSON.stringify(result)}`);
            return result;
        })();
        this.probeRunning = run;
        try {
            return await run;
        } finally {
            this.probeRunning = null;
        }
    }

    /**
     * Adds an entry to the write log (info.write.log, newest first) - shown in the tab "Control".
     *
     * @param {import('./lib/registers').Reg} reg Register
     * @param {unknown} value Requested value
     * @param {'ok'|'mismatch'|'failed'|'unconfirmed'|'readOnly'|'notReleased'|'notSupported'|'rejected'|'unchanged'} result Outcome
     * @param {string} [detail] Device value or error
     */
    logWrite(reg, value, result, detail) {
        const top = this.writeLog[0];
        if (result === 'unchanged' && top && top.result === 'unchanged' && top.id === reg.id) {
            // a script that repeats the device value: one entry with a counter instead of a full log
            top.ts = Date.now();
            top.value = value === undefined ? null : value;
            top.times = (top.times || 1) + 1;
            top.detail = `${detail || ''} (${top.times}×)`;
            this.background(() => this.setState('info.write.log', JSON.stringify(this.writeLog), true), 'write log');
            return;
        }
        this.writeLog.unshift({
            ts: Date.now(),
            id: reg.id,
            name: reg.description || reg.name,
            value: value === undefined ? null : value,
            result,
            detail: detail || '',
        });
        this.writeLog.length = Math.min(this.writeLog.length, WRITE_LOG_MAX);
        this.background(() => this.setState('info.write.log', JSON.stringify(this.writeLog), true), 'write log');
    }

    /**
     * A write command that would not change the device: setting "skip unchanged writes" (default on), the
     * device value is known and recent (polled register, at most two poll intervals + 10 s old), and both
     * give the same raw register words after factor/offset/rounding.
     *
     * @param {import('./lib/registers').Reg} reg Register
     * @param {string} id Full state ID
     * @param {unknown} val Requested value
     * @returns {boolean} true = do not send
     */
    isUnchangedWrite(reg, id, val) {
        if (this.config.skipUnchangedWrites === false || !reg.poll || !this.lastVal.has(id)) {
            return false;
        }
        const interval = this.groupInterval.get(reg.group);
        const at = this.lastValAt.get(id);
        if (!interval || at === undefined || Date.now() - at > 2 * interval + 10000) {
            return false;
        }
        return sameRaw(reg, val, this.lastVal.get(id));
    }

    /**
     * Counts a write command of a register released for writing (commandsToday/commandsTotal) and warns once a
     * day when it exceeds the limit (setting "writeWarnPerDay", default 50, 0 = off).
     *
     * @param {import('./lib/registers').Reg} reg Register
     */
    countCommand(reg) {
        const key = registerWriteKey(reg.id);
        this.background(async () => {
            await this.count(key, { commandsToday: 1, commandsTotal: 1 });
            const d = this.diag.get(key);
            const raw = this.config.writeWarnPerDay;
            const limit = raw === undefined || raw === null || raw === '' ? 50 : Math.max(0, num(raw, 50));
            if (d && limit && d.commandsToday === limit + 1) {
                this.log.warn(
                    `${reg.id}: more than ${limit} write commands today - a script or visualisation writes this register very often. Every write goes over the WiNet to the inverter (Sungrow advises against frequent writes)${this.config.skipUnchangedWrites === false ? '' : '; commands with the current device value are not sent'}. See info.${key}.`,
                );
            }
        }, 'write counter');
    }

    /**
     * Sets the state back to the last device value (rejected command).
     *
     * @param {string} id Full state ID
     */
    restoreValue(id) {
        const val = this.lastVal.get(id);
        this.background(() => this.setState(id, val, true), 'restore value');
    }

    // ------------------------------------------------------------------ device detection (info.device.*)

    /**
     * Creates info.device.*, loads the detection of the previous run (writing is checked against it until the
     * device answers) and writes the effective device.
     */
    async setupDeviceInfo() {
        await this.extendObjectAsync('info.device', { type: 'channel', common: { name: DEVICE_CHANNEL }, native: {} });
        for (const [k, def] of Object.entries(DEVICE_STATES)) {
            await this.extendObjectAsync(`info.device.${k}`, {
                type: 'state',
                common: { read: true, write: false, ...def },
                native: {},
            });
        }
        try {
            const s = await this.getStateAsync('info.device.detection');
            const det = s && typeof s.val === 'string' && s.val ? JSON.parse(s.val) : null;
            if (det && typeof det === 'object' && typeof det.typeCode === 'number') {
                // the model table may know the code now: family and model from the current table
                const t = D.typeInfo(det.typeCode);
                this.device.detection = { ...det, family: t.family, model: t.model, mppt: t.mppt, typeHex: t.hex };
            }
        } catch {
            this.device.detection = null;
        }
        await this.applyDevice(false);
    }

    /**
     * Resolves the effective device (detection + settings of the user) and writes info.device.*.
     *
     * @param {boolean} fresh Called after a new detection (log the result)
     */
    async applyDevice(fresh) {
        const det = this.device.detection;
        const res = D.resolve(this.config, det);
        this.device.resolved = res;
        const lockText = res.writeLock ? D.reasonText({ reason: res.writeLock, args: res.writeLockArgs }) : '';
        const mismatchText = res.mismatch.map(m => `${m.what}: detected ${m.detected}, chosen ${m.chosen}`).join('; ');
        let bmodel = '';
        if (det && det.batterySoftware) {
            const bm = batteryModel(det.batterySoftware, det.batteryCapacity);
            bmodel = bm.model || '';
        }
        /** @type {Record<string, any>} */
        const vals = {
            typeCode: det && typeof det.typeCode === 'number' ? det.typeCode : null,
            model: det ? det.model || (det.typeHex ? `unknown ${det.typeHex}` : '') : '',
            family: res.family,
            detectedFamily: res.detectedFamily,
            familySource: res.familySource,
            mppt: det && det.mppt !== undefined ? det.mppt : null,
            nominalPower: det && det.nominalPower !== undefined ? det.nominalPower : null,
            battery: res.battery,
            batteryModel: bmodel,
            batteryCapacity: det && det.batteryCapacity !== undefined ? det.batteryCapacity : null,
            meter: res.meter,
            wallbox: res.wallbox,
            emsMode: det && det.emsMode !== undefined ? det.emsMode : null,
            writeLock: lockText,
            mismatch: mismatchText,
            lastDetection: det ? det.at || null : null,
            detection: det ? JSON.stringify(det) : '',
        };
        for (const [k, v] of Object.entries(vals)) {
            await this.setStateChangedAsync(`info.device.${k}`, v, true);
        }
        if (fresh && det) {
            const battery =
                res.battery === 'unit2'
                    ? `Sungrow battery at unit 2${bmodel ? ` (${bmodel})` : ''}`
                    : res.battery === 'inverter'
                      ? 'at the inverter'
                      : res.battery;
            this.log.info(
                `Device: ${det.model || 'unknown model'} (type code ${det.typeHex}, family ${D.FAMILY_LABELS[res.detectedFamily] || res.detectedFamily}${det.mppt ? `, ${det.mppt} MPPT` : ''}${det.nominalPower ? `, ${det.nominalPower} kW` : ''}), battery: ${battery}${det.batteryCapacity ? ` ${det.batteryCapacity} kWh` : ''}, smart meter: ${res.meter}, wallbox: ${res.wallbox}`,
            );
            if (det.errors && det.errors.length) {
                this.log.debug(`Device detection: ${det.errors.join('; ')}`);
            }
        }
        if (mismatchText && fresh) {
            this.log.warn(
                `Device settings differ from the detection (${mismatchText}) - your choice is used (tab "Overview", section "Device")`,
            );
        }
        const wantsWrite =
            [...this.regsById.values()].some(r => r.write) ||
            this.config.batteryControl === true ||
            this.config.wallboxEms === true;
        if (lockText && wantsWrite && (fresh || res.familySource !== 'none') && this.device.lastLock !== lockText) {
            this.device.lastLock = lockText;
            this.log.warn(`Writing to the device: ${lockText}`);
        }
        if (!lockText) {
            this.device.lastLock = '';
        }
        // a fresh detection may rule registers out (hybrid registers on an SG string inverter ...) or back in:
        // rebuild the poll blocks of the running poller so those registers stop (or start) being polled
        this.rebuildPollBlocks();
    }

    /**
     * May this register be polled from the currently resolved device? A register that the detected device does
     * not have is skipped in the poll (the stored register tables of the user are not changed). While nothing is
     * detected yet (family "unknown") everything the user ticked is polled.
     *
     * @param {import('./lib/registers').Reg} reg Register
     * @returns {boolean} Poll this register
     */
    _regFits(reg) {
        return D.registerFits(this.device.resolved, reg).ok;
    }

    /**
     * Rebuilds the poll blocks of the running poller from the stored register tables and the resolved device.
     * Registers that do not fit the device (e.g. hybrid registers 43000 ff. on an SG8.0RT, which answer with
     * "illegal data address") are left out. Only the blocks of the existing groups are replaced - the group
     * timers, the stored configuration and the register objects stay as they are. No-op before the poller runs.
     *
     * @returns {boolean} The poll set changed
     */
    rebuildPollBlocks() {
        if (!this.poller || !Array.isArray(this.pollRegs) || !Array.isArray(this.poller.opts.groups)) {
            return false;
        }
        const { maxBlock, maxGap } = this.blockLimits || { maxBlock: 100, maxGap: 10 };
        const sig = (/** @type {any} */ b) => `${b.deviceId}:${b.regType}:${b.start}:${b.count}`;
        let changed = false;
        /** @type {{key: string, reason: string, args?: (string|number)[]}[]} */
        const skipped = [];
        for (const group of this.poller.opts.groups) {
            const members = this.pollRegs.filter(r => r.group === group.name && r.poll);
            const fitting = [];
            for (const r of members) {
                const fit = D.registerFits(this.device.resolved, r);
                if (fit.ok) {
                    fitting.push(r);
                } else {
                    skipped.push({
                        key: r.id,
                        label: `${r.deviceId !== 1 ? `unit ${r.deviceId} ` : ''}${r.alias} ${r.name || ''}`.trim(),
                        reason: String(fit.reason),
                        args: fit.args,
                    });
                }
            }
            const blocks = [];
            for (const regType of ['inputRegs', 'holdingRegs']) {
                const units = [...new Set(fitting.filter(r => r.regType === regType).map(r => r.deviceId))];
                for (const unit of units) {
                    blocks.push(
                        ...buildBlocks(
                            fitting.filter(r => r.regType === regType && r.deviceId === unit),
                            maxBlock,
                            maxGap,
                        ),
                    );
                }
            }
            if (group.blocks.map(sig).join('|') !== blocks.map(sig).join('|')) {
                group.blocks = blocks;
                changed = true;
            }
        }
        if (changed) {
            // groupsByName maps to the same group objects (blocks replaced in place) - nothing else to refresh
            this.log.info(
                `Poll set updated for the detected device (${D.FAMILY_LABELS[this.device.resolved.family] || this.device.resolved.family})${skipped.length ? `: ${skipped.length} ticked register(s) not polled` : ''}`,
            );
        }
        this.logSkipped(skipped);
        return changed;
    }

    /**
     * Names the ticked registers that are not polled, with the reason (forum suggestion of Alex1808, 03.12.2026):
     * one info line per reason with the addresses and names as in the register table, at most 15 per line. Logged
     * when the set differs from the last logged one - so once after the start and again only after a change
     * (detection, settings), never every round.
     *
     * @param {{key: string, label: string, reason: string, args?: (string|number)[]}[]} skipped Registers left out
     */
    logSkipped(skipped) {
        const sig = skipped
            .map(s => `${s.key}:${s.reason}`)
            .sort()
            .join('|');
        if (sig === this.skippedLogged) {
            return;
        }
        this.skippedLogged = sig;
        /** @type {Map<string, {text: string, labels: string[]}>} */
        const by = new Map();
        for (const s of skipped) {
            const text = D.reasonText({ reason: s.reason, args: s.args });
            const e = by.get(text) || { text, labels: [] };
            e.labels.push(s.label);
            by.set(text, e);
        }
        for (const { text, labels } of by.values()) {
            const shown = labels.slice(0, 15).join(', ');
            const more = labels.length > 15 ? ` … (+${labels.length - 15})` : '';
            this.log.info(`Ticked but not polled - ${text}: ${shown}${more}`);
        }
    }

    /**
     * Reads the device type code and the accessories (a few reads over the running connection, once per start;
     * again on request of the admin). Unit 2 (slow bus device) is only asked when no unit-2 register is read
     * anyway and nothing is known about it yet.
     *
     * @param {string} reason connect | admin | retry
     * @param {boolean} [force] Detect again although this run detected already (admin)
     * @returns {Promise<import('./lib/devices').Detection|null>} Detection
     */
    async detectDevice(reason, force = false) {
        if (this.device.running) {
            return this.device.running;
        }
        if (this.device.fresh && !force) {
            return this.device.detection;
        }
        const p = this.poller;
        if (!p || !p.connected || typeof p.probe !== 'function') {
            if (force) {
                throw new Error('not connected to the gateway');
            }
            return this.device.detection;
        }
        const regs = [...this.regsById.values()];
        const unit2Read = regs.some(r => r.deviceId === 2 && r.poll);
        const wallbox = regs.some(r => r.deviceId === 3 && r.poll);
        const stored = this.device.detection;
        const read = (
            /** @type {3|4} */ fc,
            /** @type {number} */ unit,
            /** @type {number} */ address,
            /** @type {number} */ count,
            timeout = 10000,
        ) =>
            p
                .probe({
                    regType: fc === 4 ? 'inputRegs' : 'holdingRegs',
                    deviceId: unit,
                    address,
                    count,
                    timeout,
                    // unit 2 is a slow bus device (SBH: 5000 ms instruction interval in the WiNet)
                    pauseAfter: unit === 2 ? Math.max(5000, this.unitPause.get(2) || 0) : this.unitPause.get(unit) || 0,
                })
                .then(r => r.buffer);
        const run = (async () => {
            try {
                const probeUnit2 = !unit2Read && (force || !stored);
                const det = await D.detect(read, { unit2: probeUnit2, wallbox });
                if (!probeUnit2 && det.battery === 'inverter') {
                    if (unit2Read && this.device.unit2Seen) {
                        det.battery = 'unit2';
                    } else if (!unit2Read && stored && stored.battery === 'unit2') {
                        // known from an earlier detection
                        det.battery = 'unit2';
                        det.batterySoftware = stored.batterySoftware;
                        det.unit2Level = stored.unit2Level;
                    }
                }
                if (det.battery === 'unit2' && !det.batterySoftware) {
                    const sw = regs.find(r => r.deviceId === 2 && r.alias === 40721);
                    const v = sw && this.lastVal.get(`${this.namespace}.${sw.id}`);
                    if (typeof v === 'string' && v) {
                        det.batterySoftware = v;
                    }
                }
                this.device.detection = det;
                this.device.fresh = true;
                this.device.attempted = true;
                if (this.device.retry) {
                    this.clearTimeout(this.device.retry);
                    this.device.retry = null;
                }
                await this.applyDevice(true);
                return det;
            } catch (e) {
                this.device.attempted = true;
                const text = (e && /** @type {any} */ (e).message) || String(e);
                this.log.warn(
                    `Device detection (${reason}) failed: ${text}${this.device.resolved.writeLock ? ` - ${D.reasonText({ reason: this.device.resolved.writeLock, args: this.device.resolved.writeLockArgs })}` : ''}; next try in 5 min`,
                );
                if (!this.device.retry && !this.unloading) {
                    this.device.retry = this.setTimeout(() => {
                        this.device.retry = null;
                        this.background(() => this.detectDevice('retry'), 'device detection');
                    }, 300000);
                }
                if (force) {
                    throw e;
                }
                return this.device.detection;
            }
        })();
        this.device.running = run;
        try {
            return await run;
        } finally {
            this.device.running = null;
            if (this.device.attempted) {
                this.flushPendingWrites();
            }
        }
    }

    /**
     * Holds a command back until the first device detection of this run (at most 60 s).
     *
     * @param {string} id State ID
     * @param {ioBroker.State} state Command
     */
    deferUntilDetected(id, state) {
        this.device.pending.set(id, state);
        this.log.info(`${id}: device not detected yet - write of ${state.val} waits for the device detection`);
        if (!this.device.pendingTimer) {
            this.device.pendingTimer = this.setTimeout(() => {
                this.device.pendingTimer = null;
                // no detection in time (gateway not reachable): the commands are checked as they are now
                this.device.attempted = true;
                this.flushPendingWrites();
            }, 60000);
        }
    }

    /** Checks the commands that waited for the device detection again (written or rejected now) */
    flushPendingWrites() {
        if (this.device.pendingTimer) {
            this.clearTimeout(this.device.pendingTimer);
            this.device.pendingTimer = null;
        }
        const list = [...this.device.pending];
        this.device.pending.clear();
        if (this.unloading) {
            return;
        }
        for (const [id, state] of list) {
            this.handleCommand(id, state, true);
        }
    }

    /** First value of unit 2 (Sungrow battery): battery = unit2 in the detection */
    async onUnit2Seen() {
        const det = this.device.detection;
        if (!det || det.battery === 'unit2' || !this.device.fresh) {
            return;
        }
        if (D.FAMILIES[det.family] && D.FAMILIES[det.family].hybrid === false) {
            return;
        }
        det.battery = 'unit2';
        await this.applyDevice(false);
    }

    /**
     * What the battery control may write on this device.
     *
     * @param {boolean} automatic Automatic return to normal (time limit, restart)
     * @returns {{ok: boolean, reason: string, forcedCharge: boolean}} ok, reason text, forced charging available
     */
    batteryCapabilities(automatic) {
        const res = D.resolve(this.config, this.device.detection);
        if (res.writeLock) {
            // the automatic return to normal restores what this adapter wrote before - allowed while the device is
            // not detected yet, never on a device that answers as SG string inverter or a locked family
            if (automatic && res.writeLock === 'writeUnknown') {
                return { ok: true, reason: '', forcedCharge: true };
            }
            return {
                ok: false,
                reason: D.reasonText({ reason: res.writeLock, args: res.writeLockArgs }),
                forcedCharge: false,
            };
        }
        return { ok: true, reason: '', forcedCharge: res.forcedCharge };
    }

    /** @param {() => void} callback Done */
    onUnload(callback) {
        this.unloading = true;
        this.battery.stop();
        if (this.device.retry) {
            this.clearTimeout(this.device.retry);
            this.device.retry = null;
        }
        if (this.device.pendingTimer) {
            this.clearTimeout(this.device.pendingTimer);
            this.device.pendingTimer = null;
        }
        this.device.pending.clear();
        const done = () => {
            try {
                callback();
            } catch {
                // ignore
            }
        };
        if (this.poller) {
            const p = this.poller;
            this.poller = null;
            p.stop()
                .then(() => this.setState('info.connection', false, true))
                .catch(() => {})
                .finally(done);
        } else {
            done();
        }
    }
}

if (require.main !== module) {
    /** @param {Partial<utils.AdapterOptions>} [options] Adapter options */
    module.exports = options => new SungrowLocal(options);
} else {
    new SungrowLocal();
}
