import segmentAuthority from './segmentAuthority.js';
import { markupFieldKey } from './segmentMarkupEdits.js';
import { commandError } from './segmentCommand.js';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';

function view(store, command) {
    const { targetId, segments, retire, markup, sourceRevisions } = command;
    const referenced = [...segments, ...retire, ...markup].map(row => { return row.segmentId ?? row.importId; }).filter(Boolean);
    const marks = markup.map(row => { return row.annotationId; }).filter(Boolean);
    const fields = markup.filter(row => { return row.field !== undefined; }).map(markupFieldKey);
    return {
        head: store.readTarget(targetId),
        segments: new Map(referenced.map(id => { return [id, store.readSegment(targetId, id)]; })),
        markup: new Map(marks.map(id => { return [id, store.get(targetId, 'annotation', id)]; })),
        markupFields: new Map(fields.map(id => { return [id, store.get(targetId, 'field', id) ?? []]; })),
        dependencies: sourceRevisions.map(row => {
            return { position: store.readTarget(row.targetId).revision, expected: row.expectedRevision };
        })
    };
}

// Only the admission service issues signed changes. The UUIDs are generated
// once here, prior to publication. No provisional receipt is returned to Site.
export async function prepareChange(store, value, role) {
    let prepared;
    const authority = segmentAuthority({
        indexed: true,
        readForCommit(command) { return view(store, command); },
        readChange: store.readChange,
        refuse({ receipt }) { throw commandError(receipt.refusal.code, receipt.refusal.message); },
        commit({ command, view: snapshot, event, receipt, head, markupFields }) {
            prepared = { command, base: snapshot.head.revision, event, receipt, head, fields: [...markupFields] };
            return true;
        }
    });
    await authority.commit(value, { allowImport: role === 'migration', markup: role === 'operator', processing: role === 'worker' });
    return prepared;
}

export function preparedRequest(store, request) {
    const saved = store.get(request.targetId, 'prepared', request.commandId);
    if (saved && saved.fingerprint !== jsonDigest(request)) { throw commandError('COMMAND_ID_REUSED', 'Different request'); }
    return saved?.outcome ?? null;
}
