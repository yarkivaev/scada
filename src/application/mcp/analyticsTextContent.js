/** Register configured text resources and prompts with the analytics server. */
export default function analyticsTextContent(server, { resources = [], prompts = [] }) {
    resources.forEach(({ name, uri, description, text }) => {
        server.registerResource(name, uri, { description, mimeType: 'text/plain' }, () => {
            return { contents: [{ mimeType: 'text/plain', text, uri }] };
        });
    });
    prompts.forEach(({ name, text }) => {
        server.registerPrompt(name, { description: text }, () => {
            return { messages: [{ content: { text, type: 'text' }, role: 'user' }] };
        });
    });
}
