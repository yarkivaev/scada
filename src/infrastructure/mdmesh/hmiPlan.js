import paths from '../../application/deploy/paths.js';

function record(value, context) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new TypeError(`HMI ${context} must be an object`); }
    return value;
}

function text(value, context) {
    if (typeof value !== 'string' || !value.trim()) { throw new TypeError(`HMI ${context} must be a nonempty string`); }
    return value;
}

function credentials(value) {
    Object.entries(value).forEach(([key, entry]) => {
        if (/password|secret|token|credential|command/iu.test(key)) { throw new TypeError(`HMI catalog cannot embed ${key}`); }
        if (entry && typeof entry === 'object') { credentials(entry); }
    });
}

function moduleFor(servers, id) {
    const server = servers.find((entry) => { return entry.id === id; });
    const module = server?.modules?.mdmesh;
    if (!module || module.enabled !== true) { throw new TypeError(`HMI server ${id} requires enabled mdmesh module`); }
    if (typeof module.namespace !== 'string' || module.namespace.length > 63
        || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(module.namespace)) {
        throw new TypeError(`HMI server ${id} requires a DNS namespace`);
    }
    return module;
}

function profilesFor(profiles) {
    Object.entries(record(profiles, 'profiles')).forEach(([id, profile]) => {
        record(profile, `profile ${id}`);
        if (!['landscape', 'portrait'].includes(profile.orientation)) { throw new TypeError(`HMI profile ${id} has invalid orientation`); }
        ['kiosk', 'keepScreenOnWhileCharging', 'alarmSound'].forEach((key) => {
            if (typeof profile[key] !== 'boolean') { throw new TypeError(`HMI profile ${id} requires boolean ${key}`); }
        });
    });
    return profiles;
}

function unique(value, seen, context) {
    text(value, context);
    if (seen.has(value)) { throw new TypeError(`HMI duplicate ${context} ${value}`); }
    seen.add(value);
}

function artifactFor(apk, { packageName, downloadPrefix }) {
    if (apk.package !== packageName || !/^\d+\.\d+\.\d+$/u.test(apk.version)
        || !Number.isSafeInteger(apk.versionCode) || apk.versionCode < 1 || !/^[a-f0-9]{64}$/u.test(apk.sha256)) { throw new TypeError('HMI APK requires a package, version and SHA-256'); }
    const url = new URL(apk.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || (!url.pathname.startsWith(downloadPrefix) || !/^[a-z0-9-]+\.apk$/u.test(url.pathname.slice(downloadPrefix.length)))) { throw new TypeError('HMI APK requires its dedicated HTTPS download path'); }
    if (apk.retire && (!Array.isArray(apk.retire) || apk.retire.some((pkg) => { return typeof pkg !== 'string' || !pkg.startsWith(`${packageName}.`) || !/^[a-z][a-z0-9_]*$/u.test(pkg.slice(packageName.length + 1)); }))) {
        throw new TypeError('HMI APK retire list requires former machine packages');
    }
}

function applicationFor(device, policy) {
    const app = device.application;
    if (!Object.hasOwn(app, 'autoStart')) { return; }
    if (typeof app.autoStart !== 'boolean') { throw new TypeError('HMI autoStart must be boolean'); }
    if (!app.autoStart) { return; }
    const href = new URL(policy.address(app.href));
    if (href.searchParams.get('machine') !== device.machine) { throw new TypeError('HMI autoStart requires a matching machine URL'); }
    artifactFor(record(app.apk, 'application APK'), policy);
}

function shared(devices) {
    const apks = devices.filter((device) => { return device.application.autoStart; }).map((device) => { return device.application.apk; });
    if (apks.some((apk) => { return ['package', 'version', 'versionCode', 'url', 'sha256'].some((key) => { return apk[key] !== apks[0][key]; }); })) {
        throw new TypeError('HMI autoStart devices must share one APK');
    }
}

function binding(device, document, machines, profiles, policy) {
    record(device, 'device');
    record(device.orchestrator, `device ${device.id} orchestrator`);
    record(device.application, `device ${device.id} application`);
    if (device.orchestrator.module !== 'mdmesh') { throw new TypeError(`HMI device ${device.id} requires mdmesh orchestrator`); }
    moduleFor(document.servers, device.orchestrator.server);
    if (!document.servers.some((server) => { return server.id === device.application.server; })) {
        throw new TypeError(`HMI device ${device.id} references unknown application server ${device.application.server}`);
    }
    applicationFor(device, policy);
    if (device.application.autoStart && !profiles[device.profile]?.kiosk) { throw new TypeError('Automatic HMI requires a kiosk profile'); }
    if (!Object.hasOwn(profiles, device.profile)) { throw new TypeError(`HMI device ${device.id} references unknown profile ${device.profile}`); }
    if (!machines.has(device.machine) || device.application.machine !== device.machine) {
        throw new TypeError(`HMI device ${device.id} requires a matching namespace machine ${device.machine}`);
    }
}

function devicesFor(catalog) {
    if (!Array.isArray(catalog.devices)) { throw new TypeError('HMI devices must be an array'); }
    if (catalog.apk === undefined) { return catalog.devices; }
    const apk = record(catalog.apk, 'shared APK');
    return catalog.devices.map((device) => {
        if (device?.application?.autoStart !== true) { return device; }
        const app = device.application;
        const override = app.apk === undefined ? {} : record(app.apk, 'application APK');
        return { ...device, application: { ...app, apk: { ...apk, ...override } } };
    });
}

/** Validate the complete declarative tablet catalog before selecting one orchestrator server. */
export default function hmiPlan(serverId, document, policy) {
    const catalog = record(document.hmi, 'catalog');
    credentials(catalog);
    const profiles = profilesFor(catalog.profiles);
    const module = moduleFor(document.servers || [], serverId);
    const machines = new Set(paths(document).filter((name) => { return name.split('/').length === 3; }).map((name) => { return name.split('/').at(-1); }));
    const identifiers = new Set();
    const references = new Set();
    const devices = devicesFor(catalog);
    devices.forEach((device) => {
        binding(device, document, machines, profiles, policy);
        unique(device.id, identifiers, 'device id');
        if (Object.hasOwn(device, 'deviceRef')) { unique(device.deviceRef, references, 'device reference'); }
    });
    shared(devices);
    return { server: serverId, namespace: module.namespace, profiles,
        devices: devices.filter((device) => { return device.orchestrator.server === serverId; }) };
}
