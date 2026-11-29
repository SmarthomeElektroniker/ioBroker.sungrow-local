/*
 * Device section of the tab "Overview" (0.7.0): what the adapter detected (model, family, battery, smart meter,
 * wallbox), the choice of the user that overrules the detection (never changed by the adapter), write lock and
 * the register proposal for the detected or chosen device. The SAME rules as the adapter: lib/devices.js.
 */
import React from 'react';
import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    FormControl,
    InputLabel,
    MenuItem,
    Select,
    Tooltip,
    Typography,
} from '@mui/material';
import type { ConfigGenericProps } from '@iobroker/json-config';

import devicesLib from '../../lib/devices.js';
import { type Native, ago, fmt, metaOf, sendTo, t, useStates } from './shared';

export const D = devicesLib as any;

const PROFILES = ['basis', 'akku', 'erweitert'] as const;
type Profile = (typeof PROFILES)[number];

/** Last detection of the running instance (info.device.detection) and the device effective with the settings */
export function useDevice(
    props: ConfigGenericProps,
    everyMs = 10000,
): { detection: any | null; resolved: any; ts?: number; refresh: (d: any) => void } {
    const states = useStates(props, ['info.device.detection'], everyMs);
    const [own, setOwn] = React.useState<any | null>(null);
    const st = states['info.device.detection'];
    let detection: any | null = own;
    if (!detection && st && typeof st.val === 'string' && st.val) {
        try {
            const d = JSON.parse(st.val);
            const ti = D.typeInfo(d.typeCode);
            detection = { ...d, family: ti.family, model: ti.model, mppt: ti.mppt, typeHex: ti.hex };
        } catch {
            detection = null;
        }
    }
    const resolved = D.resolve(props.data || {}, detection);
    return { detection, resolved, ts: st?.ts, refresh: setOwn };
}

/** Text of a reason key (support / write lock) */
export function reasonLabel(r: { reason?: string; args?: (string | number)[] } | undefined): string {
    if (!r || !r.reason) {
        return '';
    }
    return t(`reason_${r.reason}`, ...(r.args || []));
}

/**
 * Sungrow battery model from the BMS software of unit 2 and the capacity (same rule as the battery card,
 * lib/deviceManager.js batteryModel): SBH 5 kWh per module, SBR 3.2 kWh
 */
function batteryModel(det: any): string {
    const m = det && /^\s*(SBH|SBR)/i.exec(String(det.batterySoftware || ''));
    if (!m) {
        return '';
    }
    const family = m[1].toUpperCase();
    const step = family === 'SBH' ? 5 : 3.2;
    const modules = det.batteryCapacity > 0 ? Math.round(det.batteryCapacity / step) : 0;
    return `${family}${modules ? String(Math.round(modules * step * 10)).padStart(3, '0') : ''}`;
}

export function familyLabel(f: string): string {
    return f === 'unknown' ? t('device_unknownFamily') : D.FAMILY_LABELS[f] || f;
}

function Line(props: { label: string; value: React.ReactNode }): React.JSX.Element {
    return (
        <Box sx={{ display: 'flex', gap: 1, py: 0.25, alignItems: 'baseline' }}>
            <Typography
                variant="body2"
                color="text.secondary"
                sx={{ minWidth: 170 }}
            >
                {props.label}
            </Typography>
            <Typography
                variant="body2"
                sx={{ fontWeight: 500 }}
            >
                {props.value}
            </Typography>
        </Box>
    );
}

function ChoiceSelect(props: {
    id: string;
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onChange: (v: string) => void;
    /** in a row: grows with the free space */
    grow?: boolean;
}): React.JSX.Element {
    return (
        <FormControl
            size="small"
            sx={props.grow ? { minWidth: 230, flex: '1 1 230px' } : { minWidth: 230 }}
        >
            <InputLabel id={`${props.id}-label`}>{props.label}</InputLabel>
            <Select
                labelId={`${props.id}-label`}
                label={props.label}
                value={props.value}
                onChange={e => props.onChange(String(e.target.value))}
            >
                {props.options.map(o => (
                    <MenuItem
                        key={o.value}
                        value={o.value}
                    >
                        {o.label}
                    </MenuItem>
                ))}
            </Select>
        </FormControl>
    );
}

export function DevicePanel(props: ConfigGenericProps & { onData: (d: Native) => void }): React.JSX.Element {
    const data = props.data as Native;
    const dev = useDevice(props);
    const det = dev.detection;
    const res = dev.resolved;
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    // same suggestion as the setup wizard: SG and without battery "basic", battery at the inverter "battery",
    // Sungrow battery at unit 2 "extended"
    const [profile, setProfile] = React.useState<Profile>(
        String(res.family).startsWith('sg-')
            ? 'basis'
            : res.battery === 'unit2'
              ? 'erweitert'
              : res.battery === 'inverter'
                ? 'akku'
                : 'basis',
    );
    const [applied, setApplied] = React.useState('');

    const detect = async (): Promise<void> => {
        setBusy(true);
        setError('');
        try {
            const r = await sendTo(props, 'detect', {}, 90000);
            if (!r || r.ok === false) {
                setError((r && r.error) || t('noAnswer'));
            } else if (r.detection) {
                dev.refresh(r.detection);
            }
        } catch (e) {
            setError(String((e as Error).message || e));
        } finally {
            setBusy(false);
        }
    };

    const set = (key: string, v: string): void => {
        props.onData({ ...data, [key]: v });
        setApplied('');
    };

    const yesNo = (v: string): string => t(`device_${v}`);
    const battery = (v: string): string => t(`device_bat_${v}`);
    const detFamily = det ? familyLabel(det.family) : '';
    const preview = D.applyProfile(data, res, profile, metaOf);
    const fitting = preview.skipped.filter((s: any) => !/^no(Battery|Unit2|Meter|Wallbox)$/.test(s.reason)).length;
    const accessory = preview.skipped.length - fitting;
    const apply = (): void => {
        props.onData(preview.native);
        setApplied(t('device_applied', preview.ticked));
    };
    const bmodel = batteryModel(det);

    return (
        <Box
            sx={{
                mb: 3,
                p: 2,
                borderRadius: 3,
                border: '1px solid',
                borderColor: 'divider',
                bgcolor: 'background.paper',
            }}
        >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1, flexWrap: 'wrap' }}>
                <Typography
                    variant="h6"
                    sx={{ fontWeight: 600 }}
                >
                    {t('device_title')}
                </Typography>
                {det ? (
                    <Chip
                        size="small"
                        color={res.writeLock ? 'default' : 'success'}
                        label={det.model || t('device_unknownModel', det.typeHex || '')}
                    />
                ) : null}
                <Box sx={{ flex: 1 }} />
                <Tooltip title={props.alive ? t('device_detectHelp') : t('device_notAlive')}>
                    <span>
                        <Button
                            size="small"
                            onClick={() => void detect()}
                            disabled={busy || !props.alive}
                            startIcon={busy ? <CircularProgress size={14} /> : undefined}
                        >
                            {busy ? t('device_detecting') : t('device_detect')}
                        </Button>
                    </span>
                </Tooltip>
            </Box>
            {error ? (
                <Alert
                    severity="error"
                    sx={{ mb: 1 }}
                >
                    {t('device_detectFailed', error)}
                </Alert>
            ) : null}
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
                <Box>
                    <Typography
                        variant="subtitle2"
                        sx={{ mb: 0.5 }}
                    >
                        {t('device_detected')}
                    </Typography>
                    {det ? (
                        <>
                            <Line
                                label={t('device_model')}
                                value={`${det.model || t('device_unknownModel', det.typeHex || '')}${
                                    det.nominalPower ? ` · ${fmt(det.nominalPower, 1)} kW` : ''
                                }`}
                            />
                            <Line
                                label={t('device_typeCode')}
                                value={det.typeHex || '–'}
                            />
                            <Line
                                label={t('device_familyLabel')}
                                value={detFamily}
                            />
                            {det.mppt ? (
                                <Line
                                    label={t('device_mppt')}
                                    value={det.mppt}
                                />
                            ) : null}
                            <Line
                                label={t('device_batteryLabel')}
                                value={`${bmodel ? `${bmodel} · ` : ''}${battery(det.battery)}${
                                    det.batteryCapacity ? ` · ${fmt(det.batteryCapacity, 1)} kWh` : ''
                                }`}
                            />
                            <Line
                                label={t('device_meterLabel')}
                                value={yesNo(det.meter)}
                            />
                            <Line
                                label={t('device_wallboxLabel')}
                                value={yesNo(det.wallbox)}
                            />
                            {det.emsMode !== undefined ? (
                                <Line
                                    label={t('device_ems')}
                                    value={
                                        t(`device_ems_${det.emsMode}`) === `device_ems_${det.emsMode}`
                                            ? det.emsMode
                                            : t(`device_ems_${det.emsMode}`)
                                    }
                                />
                            ) : null}
                            <Line
                                label={t('device_last')}
                                value={ago(det.at)}
                            />
                        </>
                    ) : (
                        <Typography
                            variant="body2"
                            color="text.secondary"
                        >
                            {t('device_notDetected')}
                        </Typography>
                    )}
                </Box>
                <Box>
                    <Typography
                        variant="subtitle2"
                        sx={{ mb: 1 }}
                    >
                        {t('device_choose')}
                    </Typography>
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                        <ChoiceSelect
                            id="sgl-family"
                            label={t('device_familyLabel')}
                            value={String(data.deviceFamily || 'auto')}
                            onChange={v => set('deviceFamily', v)}
                            options={[
                                {
                                    value: 'auto',
                                    label: det ? t('device_auto', detFamily) : t('device_autoNone'),
                                },
                                ...D.FAMILY_IDS.filter((f: string) => f !== 'unknown').map((f: string) => ({
                                    value: f,
                                    label: familyLabel(f),
                                })),
                            ]}
                        />
                        <ChoiceSelect
                            id="sgl-battery"
                            label={t('device_batteryLabel')}
                            value={String(data.deviceBattery || 'auto')}
                            onChange={v => set('deviceBattery', v)}
                            options={[
                                {
                                    value: 'auto',
                                    label: det ? t('device_auto', battery(det.battery)) : t('device_autoNone'),
                                },
                                ...['none', 'inverter', 'unit2'].map(v => ({ value: v, label: battery(v) })),
                            ]}
                        />
                        <ChoiceSelect
                            id="sgl-meter"
                            label={t('device_meterLabel')}
                            value={String(data.deviceMeter || 'auto')}
                            onChange={v => set('deviceMeter', v)}
                            options={[
                                {
                                    value: 'auto',
                                    label: det ? t('device_auto', yesNo(det.meter)) : t('device_autoNone'),
                                },
                                { value: 'yes', label: yesNo('yes') },
                                { value: 'no', label: yesNo('no') },
                            ]}
                        />
                        <ChoiceSelect
                            id="sgl-wallbox"
                            label={t('device_wallboxLabel')}
                            value={String(data.deviceWallbox || 'auto')}
                            onChange={v => set('deviceWallbox', v)}
                            options={[
                                {
                                    value: 'auto',
                                    label: det ? t('device_auto', yesNo(det.wallbox)) : t('device_autoNone'),
                                },
                                { value: 'yes', label: yesNo('yes') },
                                { value: 'no', label: yesNo('no') },
                            ]}
                        />
                    </Box>
                </Box>
            </Box>
            {res.mismatch.length ? (
                <Alert
                    severity="warning"
                    sx={{ mt: 2 }}
                >
                    {t(
                        'device_mismatch',
                        res.mismatch
                            .map((m: any) =>
                                m.what === 'family'
                                    ? t('device_mismatchFamily', familyLabel(m.detected), familyLabel(m.chosen))
                                    : m.what === 'battery'
                                      ? t('device_mismatchBattery', battery(m.detected), battery(m.chosen))
                                      : t('device_mismatchMeter', yesNo(m.detected), yesNo(m.chosen)),
                            )
                            .join('; '),
                    )}
                </Alert>
            ) : null}
            <Alert
                severity={res.writeLock ? (res.writeLock === 'writeUnknown' ? 'info' : 'warning') : 'success'}
                sx={{ mt: 2 }}
            >
                {res.writeLock
                    ? t('device_writeLock', reasonLabel({ reason: res.writeLock, args: res.writeLockArgs }))
                    : res.forcedCharge
                      ? t('device_writeOk')
                      : t('device_writeOkNoForced')}
            </Alert>
            <Box sx={{ mt: 2 }}>
                <Typography
                    variant="subtitle2"
                    sx={{ mb: 0.5 }}
                >
                    {t('device_proposal')}
                </Typography>
                <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ mb: 1 }}
                >
                    {t('device_proposalHint', familyLabel(res.family))}
                </Typography>
                <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap' }}>
                    <ChoiceSelect
                        grow
                        id="sgl-profile"
                        label={t('chooseProfile')}
                        value={profile}
                        onChange={v => {
                            setProfile(v as Profile);
                            setApplied('');
                        }}
                        options={PROFILES.map(p => ({ value: p, label: t(`profile_${p}`) }))}
                    />
                    <Button
                        variant="outlined"
                        onClick={apply}
                    >
                        {t('device_apply')}
                    </Button>
                    <Typography
                        variant="caption"
                        color="text.secondary"
                    >
                        {t('device_preview', preview.ticked, fitting, accessory)}
                    </Typography>
                </Box>
                {applied ? (
                    <Alert
                        severity="info"
                        sx={{ mt: 1 }}
                    >
                        {applied}
                    </Alert>
                ) : null}
            </Box>
        </Box>
    );
}
