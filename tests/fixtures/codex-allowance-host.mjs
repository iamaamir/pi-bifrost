import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Only the loopback origin is substituted. Native host qualification, decoding,
// response attribution and publication remain the shipped implementation.
export function prepareCodexAllowanceHost(scratch, origin, options = {}) {
    const hostPath = fileURLToPath(new URL('../../index.ts', import.meta.url));
    const copiedHost = join(scratch, 'index.ts');
    symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(scratch, 'node_modules'), 'dir');
    const source = readFileSync(hostPath, 'utf8');
    const acquisitionPath = fileURLToPath(new URL('../../modules/allowance-acquisition/pi/codex.ts', import.meta.url));
    const copiedAcquisition = join(scratch, 'runtime-codex-allowance.ts');
    const binding = 'model.baseUrl !== "https://chatgpt.com/backend-api"';
    const acquisition = readFileSync(acquisitionPath, 'utf8');
    assert.equal(acquisition.split(binding).length, 2);
    let copiedCapability = options.unsupportedOrigin ? acquisition : acquisition.replace(binding, `model.baseUrl !== ${JSON.stringify(origin)}`);
    for (const specifier of ['./observer.ts', '../protocols/codex.ts']) {
        const anchor = `from "${specifier}"`;
        assert.equal(copiedCapability.split(anchor).length, 2);
        copiedCapability = copiedCapability.replace(anchor, `from ${JSON.stringify(new URL(specifier, pathToFileURL(acquisitionPath)).href)}`);
    }
    writeFileSync(copiedAcquisition, copiedCapability);
    let copiedSource = source;
    if (options.duplicateCapability) {
        const anchor = 'createAllowanceObserver(pi, [codexAllowance])';
        assert.equal(copiedSource.split(anchor).length, 2);
        copiedSource = copiedSource.replace(anchor, 'createAllowanceObserver(pi, [codexAllowance, codexAllowance])');
    }
    const commitAnchor = '        state.economicSnapshot = result.snapshot;';
    assert.equal(copiedSource.split(commitAnchor).length, 2);
    copiedSource = copiedSource.replace(commitAnchor, commitAnchor + '\n        d451Snapshot = result.snapshot;');
    copiedSource = copiedSource.replace(/(from\s+)["'](\.[^"']+)["']/g, (_match, prefix, specifier) => `${prefix}${JSON.stringify(new URL(specifier, pathToFileURL(hostPath)).href)}`)
        .replace('new URL(".", import.meta.url)', `new URL(${JSON.stringify(new URL('../../', import.meta.url).href)})`);
    assert.equal(copiedSource.split(pathToFileURL(acquisitionPath).href).length, 2);
    copiedSource = copiedSource.replace(pathToFileURL(acquisitionPath).href, pathToFileURL(copiedAcquisition).href);
    copiedSource += '\nlet d451Snapshot;\nexport function d451Evidence() { return d451Snapshot; }\n';
    writeFileSync(copiedHost, copiedSource);
    return copiedHost;
}

export function codexSse(res, text, id) {
    const item = { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    const events = [
        { type: 'response.created', response: { id, status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105, input_tokens_details: { cached_tokens: 0 } } } },
    ];
    res.end(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
}
