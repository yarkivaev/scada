/** Build immutable text and prompt declarations for an analytics adapter. */
export default function textContentCatalog(policy, payload) {
    return Object.freeze({
        prompts: Object.freeze(policy.prompts.map((prompt) => { return Object.freeze({ ...prompt }); })),
        [policy.resource.key]: Object.freeze({ uri: policy.resource.uri, text: `${policy.resource.heading} ${JSON.stringify(payload)}` })
    });
}
