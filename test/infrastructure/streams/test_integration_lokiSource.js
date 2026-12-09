/* eslint-disable no-await-in-loop -- These integration fixtures poll sequentially for external readiness. */
import assert from 'node:assert';
import { after, afterEach, before, describe, it } from 'mocha';
import { GenericContainer } from 'testcontainers';
import lokiSource from '../../../src/infrastructure/streams/lokiSource.js';
import { clock } from '@yarkivaev/source-to-sink';

/**
 * Pushes a log entry to Loki via HTTP API.
 *
 * @param {string} url - Loki base URL
 * @param {object} labels - Stream labels
 * @param {string} line - Log line content
 */
async function pushToLoki(url, labels, line) {
  const ts = Date.now() * 1000000;
  const payload = {
    streams: [{
      stream: labels,
      values: [[ts.toString(), line]]
    }]
  };
  await fetch(`${url}/loki/api/v1/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

describe('lokiSource integration', function() {
  let container;
  let url;
  let source;

  function stopSource() {
    const running = source;
    source = undefined;
    return running?.stop();
  }

  before(async function() {
    this.timeout(120000);
    container = await new GenericContainer('grafana/loki:2.9.0')
      .withExposedPorts(3100)
      .withStartupTimeout(60000)
      .start();
    const host = container.getHost();
    const port = container.getMappedPort(3100);
    url = `http://${host}:${port}`;
    let retries = 30;
    while (retries > 0) {
      try {
        const response = await fetch(`${url}/ready`);
        if (response.ok) {
          break;
        }
      } catch {
        // Loki not ready yet
      }
      retries -= 1;
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
    }
  });

  afterEach(async function() {
    this.timeout(10000);
    await stopSource();
  });

  after(async function() {
    this.timeout(30000);
    if (container) {
      await container.stop();
    }
  });

  it('receives entries from loki', async function() {
    this.timeout(30000);
    const received = [];
    const app = `app${Math.random().toString(36).slice(2)}`;
    const collector = { accept: (entry) => {return received.push(entry)} };
    const clk = clock();
    source = lokiSource(url, `{app="${app}"}`, 0.5, collector, clk);
    await source.start();
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    await pushToLoki(url, { app }, `test entry ${Math.random()}`);
    await new Promise((resolve) => { setTimeout(resolve, 3000); });
    assert.strictEqual(received.length >= 1, true, 'Should receive entries from Loki');
  });

  it('receives entries with unicode content', async function() {
    this.timeout(30000);
    const received = [];
    const app = `app${Math.random().toString(36).slice(2)}`;
    const collector = { accept: (entry) => {return received.push(entry)} };
    const clk = clock();
    source = lokiSource(url, `{app="${app}"}`, 0.5, collector, clk);
    await source.start();
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    await pushToLoki(url, { app }, `тест запись ${Math.random()}`);
    await new Promise((resolve) => { setTimeout(resolve, 3000); });
    assert.strictEqual(received.length >= 1, true, 'Should receive entries with unicode');
  });

  it('stops polling after stop is called', async function() {
    this.timeout(30000);
    const received = [];
    const app = `app${Math.random().toString(36).slice(2)}`;
    const collector = { accept: (entry) => {return received.push(entry)} };
    const clk = clock();
    source = lokiSource(url, `{app="${app}"}`, 0.5, collector, clk);
    await source.start();
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
    await stopSource();
    const snapshot = received.length;
    await pushToLoki(url, { app }, `after stop ${Math.random()}`);
    await new Promise((resolve) => { setTimeout(resolve, 2000); });
    assert.strictEqual(received.length, snapshot, 'Should not receive entries after stop');
  });
});
