import { call } from './controlProtocol.js';

await import('./controlEtcdAuth.js');

const { default: queueControlContainer } = await import('./queueControlContainer.js');
await queueControlContainer(call);
