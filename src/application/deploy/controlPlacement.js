function places(tokens, home, nodes, groups) {
    const selected = tokens.flatMap((token) => {
        if (token === 'home') { return home ? [home] : []; }
        if (Object.hasOwn(groups, token)) {
            const { prefix, excludeHome } = groups[token];
            if (typeof prefix !== 'string' || !prefix) { throw new TypeError(`Invalid placement group ${token}`); }
            return nodes.filter((node) => {
                return node.startsWith(prefix) && !(excludeHome && node === home);
            }).sort();
        }
        if (!nodes.includes(token)) { throw new TypeError(`Unknown placement place ${token}`); }
        return [token];
    });
    return [...new Set(selected)];
}

function policy(copies, preference) {
    return { copies, cost: 1, eligibleNodes: preference, preference };
}

function validated(policyInput, node, config, { task, pinned, validateAdapter }) {
    const nodeIds = config.nodes.map(({ id }) => { return id; });
    const eligibleNodes = policyInput.eligibleNodes ?? nodeIds;
    const copies = policyInput.copies ?? config.defaultCopies;
    const cost = policyInput.cost ?? 1;
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > eligibleNodes.length
        || new Set(eligibleNodes).size !== eligibleNodes.length
        || eligibleNodes.some((id) => { return !nodeIds.includes(id); }) || !Number.isFinite(cost) || cost <= 0) {
        throw new TypeError('Invalid input replication policy');
    }
    validateAdapter?.(task, copies);
    if (pinned && ((policyInput.copies !== undefined && policyInput.copies !== 1)
        || (policyInput.eligibleNodes && (eligibleNodes.length !== 1 || eligibleNodes[0] !== node.id)))) {
        throw new TypeError('Serial reader must remain pinned to its physical owner');
    }
    return { copies: pinned ? 1 : copies, cost, eligibleNodes: pinned ? [node.id] : eligibleNodes,
        ...(policyInput.preference && !pinned && { preference: policyInput.preference }), ...(pinned && { pinnedNode: node.id }) };
}

/** Build read and calculation placement from named node groups and declared priorities. */
export default function controlPlacement({ groups = {}, validateAdapter } = {}) {
    return {
        readPlacement(config, streams, home, nodeIds) {
            const rules = config.placement?.areas ?? [];
            const matches = [...new Set(streams.map((stream) => {
                return rules.find(({ match }) => { return stream?.includes(`/${match}/`); });
            }).filter(Boolean))];
            if (matches.length > 1) { throw new TypeError('Conflicting placement area for grouped reader'); }
            const [rule] = matches;
            if (!rule?.read) { return null; }
            const preference = places(rule.read, home, nodeIds, groups);
            const copies = Math.min(config.placement.readCopies ?? config.defaultCopies, preference.length);
            if (copies < 1) { throw new TypeError(`Invalid placement preference for ${home}`); }
            return policy(copies, preference);
        },
        calculatePlacement(config, areaMatch, home, nodeIds) {
            const rule = config.placement?.areas?.find(({ match }) => { return match === areaMatch; });
            if (!rule?.calculate) { return null; }
            if (rule.calculate.includes('cache') && !rule.read) {
                throw new TypeError(`Calculation cache for ${areaMatch} needs a read list`);
            }
            const tokens = rule.calculate.flatMap((token) => { return token === 'cache' ? rule.read : [token]; });
            const preference = places(tokens, home, nodeIds, groups);
            if (!preference.length) { throw new TypeError(`Invalid calculation preference for ${home}`); }
            return policy(1, preference);
        },
        taskPlacement(policyInput, node, config, { task, pinned } = {}) {
            return validated(policyInput, node, config, { task, pinned, validateAdapter });
        }
    };
}
