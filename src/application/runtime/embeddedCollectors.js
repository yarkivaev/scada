/** Plant API retains its request-scoped federation; autonomous readers have one owner. */
export default async function embeddedCollectors(mode, starters) {
    if (mode === 'external') { return; }
    if (mode !== undefined && mode !== 'embedded') { throw new TypeError('Unknown collector mode'); }
    await starters.reduce(async (previous, start) => { await previous; await start(); }, Promise.resolve());
}
