import initialized from '../domain/shared/initialized.js';
import plant from '../domain/plant/plant.js';

/** Group machine descriptors and assemble shops with application-provided sensors and site options. */
export default function projectPlantShops(machines, { defaultShop, sensors, shop, extras }) {
    const groups = new Map();
    for (const entry of machines) {
        const name = entry.shop || defaultShop;
        if (!groups.has(name)) { groups.set(name, []); }
        groups.get(name).push(entry);
    }
    const shops = Object.fromEntries([...groups].map(([name, entries]) => {
        const items = entries.map((entry) => { return { name: entry.machine, kind: entry.kind, sensors: sensors(entry) }; });
        return [name, shop(items, name)];
    }));
    return plant(initialized(shops, Object.values), extras());
}
