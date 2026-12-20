import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function fixture() {
    const config = { enabled: true, source: 'tavily', budget: 10, cacheLifetime: 60, visit_enabled: true, insertionTemplate: '{{text}}' };
    const cache = new Map();
    const prompts = [];
    const context = { chatId: 'a', chat: [{ is_system: true }, { is_user: true, mes: 'query', extra: {} }] };
    const state = {
        context, prompts, config, calls: 0, extension_settings: { websearch: config },
        storage: { getItem: k => cache.get(k), setItem: (k,v) => cache.set(k,v), clear: () => cache.clear() },
        getStringHash: String, onlyUnique: (v,i,a) => a.indexOf(v) === i,
        WEBSEARCH_SOURCES: { TAVILY: 'tavily', SERPER: 'serper' },
        getContext: () => context, isSearchAvailable: () => true, isBreakCondition: () => false,
        extractSearchQuery: s => s, extensionPromptMarker: 'search',
        setExtensionPrompt: (_,s) => prompts.push(s), substituteParamsExtended: (_,v) => v.text,
        supportsMediaArrays: true, VISIT_TARGETS: { NONE: 2, DATA_BANK: 1 },
        visitLinks: () => 'body', uploadFileAttachment: () => 'url', window: { btoa },
        $: () => ({ length: 0 }), appendFileContent: (_,s) => s,
        console: { debug() {}, log() {}, warn() {}, error: (...args) => assert.fail(String(args)) },
    };
    state.doTavilyQuery = state.doSerperQuery = () => {
        state.calls++;
        return { textBits: ['abc😀def'], links: ['link'], images: [] };
    };
    const events = {};
    context.eventTypes = { CHAT_CHANGED: 'chat', GENERATION_STOPPED: 'stop' };
    context.eventSource = { on: (event, fn) => events[event] = fn };
    state.events = events;
    vm.runInNewContext(source.slice(source.indexOf('const pendingSearches'), source.indexOf('async function onWebSearchPrompt')), state);
    for (const name of ['performSearchRequest', 'fetchSearchResult', 'onWebSearchPrompt', 'visitLinksAndAttachToMessage']) {
        const start = source.indexOf('async function ' + name + '(');
        assert.notEqual(start, -1);
        vm.runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2), state);
    }
    state.run = () => state.onWebSearchPrompt([{ ...context.chat[1], index: 0 }]);
    return state;
}

test('cache varies by source, budget and images; never cuts surrogate pairs', async () => {
    const f = fixture();
    const search = () => f.performSearchRequest('q');
    await search(); await search();
    assert.equal(f.calls, 1);
    f.config.source = 'serper'; await search();
    f.config.include_images = true; await search();
    f.config.budget = 4;
    assert.equal((await search()).text, 'abc');
    assert.equal(f.calls, 4);
});

test('12 concurrent cacheable queries share one call, with private arrays and retry after empty results', async () => {
    const f = fixture();
    const results = await Promise.all(Array.from({ length: 12 }, () => f.performSearchRequest('same')));
    assert.equal(f.calls, 1);
    results[0].links.length = 0;
    assert.equal(results[1].links.length, 1);
    assert.equal((await f.performSearchRequest('same')).links.length, 1);
    const original = f.doTavilyQuery;
    f.doTavilyQuery = () => undefined;
    assert.equal((await f.performSearchRequest('retry')).text, '');
    f.doTavilyQuery = original;
    assert.ok((await f.performSearchRequest('retry')).text);
});

test('quiet generation and supported function tools cannot reuse an old search prompt', async () => {
    const f = fixture();
    await f.run();
    await f.onWebSearchPrompt([], 0, null, 'quiet');
    assert.equal(f.prompts.at(-1), '');
    await f.run();
    f.config.use_function_tool = true;
    f.canUseFunctionTool = () => true;
    await f.run();
    assert.equal(f.prompts.at(-1), '');
});

test('a newer generation invalidates an in-flight result on the same message', async () => {
    const f = fixture();
    const pending = Promise.withResolvers();
    f.doTavilyQuery = () => pending.promise;
    const first = f.run();
    await new Promise(resolve => setImmediate(resolve));
    await f.onWebSearchPrompt([], 0, null, 'quiet');
    pending.resolve({ textBits: ['old'], links: ['old'], images: [] });
    await first;
    assert.equal(f.prompts.at(-1), '');
    assert.deepEqual(f.context.chat[1].extra, {});
});

test('stop clears search prompt and suppresses a pending attachment', async () => {
    const f = fixture();
    const original = f.doTavilyQuery;
    f.doTavilyQuery = () => { f.events.stop(); return original(); };
    await f.run();
    assert.deepEqual(f.context.chat[1].extra, {});
    assert.equal(f.prompts.at(-1), '');
});

test('editing the latest question during availability check aborts downstream injection', async () => {
    const f = fixture();
    const gate = Promise.withResolvers();
    f.isSearchAvailable = () => gate.promise;
    const aborts = [];
    const run = f.onWebSearchPrompt([{ ...f.context.chat[1] }], 2048, immediate => aborts.push(immediate), 'normal');
    f.context.chat[1].mes = 'new question';
    gate.resolve(true);
    await run;
    assert.equal(f.calls, 0);
    assert.deepEqual(f.context.chat[1].extra, {});
    assert.equal(f.prompts.at(-1), '');
    assert.deepEqual(aborts, [true]);
});

test('clearing cache invalidates running queries and late completions cannot replace a fresh entry', async () => {
    const f = fixture();
    const pending = Promise.withResolvers();
    const original = f.doTavilyQuery;
    f.doTavilyQuery = () => pending.promise;
    const first = f.performSearchRequest('same');
    await new Promise(resolve => setImmediate(resolve));
    await f.clearSearchCache();
    f.doTavilyQuery = original;
    const second = f.performSearchRequest('same');
    await new Promise(resolve => setImmediate(resolve));
    pending.resolve({ textBits: ['stale'], links: [], images: [] });
    await first;
    assert.equal((await second).text, 'abc😀def\n');
    assert.equal((await f.performSearchRequest('same')).text, 'abc😀def\n');
    assert.equal(f.calls, 1);
});

test('cache outage and bypass', async () => {
    const f = fixture();
    let accesses = 0;
    f.storage.getItem = f.storage.setItem = () => { accesses++; throw Error('offline'); };
    assert.ok((await f.performSearchRequest('q')).text);
    await f.performSearchRequest('q', { useCache: false });
    f.config.cacheLifetime = 0;
    await f.performSearchRequest('q');
    assert.equal(accesses, 2);
});

test('filtered system message does not shift attachments', async () => {
    const f = fixture();
    await f.run();
    assert.equal(f.context.chat[0].extra, undefined);
    assert.equal(f.context.chat[1].extra.files.length, 1);
    assert.ok(f.prompts.at(-1));
});

for (const stage of ['doTavilyQuery', 'visitLinks', 'uploadFileAttachment']) {
    test('switch chats during ' + stage, async () => {
        const f = fixture();
        const previous = f.context.chat;
        const original = f[stage];
        f[stage] = async () => {
            f.context.chatId = 'b';
            f.context.chat = structuredClone(previous);
            return original();
        };
        await f.run();
        assert.deepEqual(f.prompts, ['']);
        for (const chat of [previous, f.context.chat]) assert.deepEqual(chat[1].extra, {});
    });
}

test('replacement at the same index invalidates pending results', async () => {
    const f = fixture();
    const search = f.doTavilyQuery;
    f.doTavilyQuery = () => { f.context.chat[1] = structuredClone(f.context.chat[1]); return search(); };
    await f.run();
    assert.deepEqual(f.prompts, ['']);
});

test('source failure or missing arrays yields an empty result instead of throwing', async () => {
    const f = fixture();
    f.doTavilyQuery = () => undefined;
    const empty = await f.performSearchRequest('q');
    assert.equal(empty.text, '');
    assert.equal(empty.links.length, 0);
    assert.equal(empty.images.length, 0);

    f.doTavilyQuery = () => ({ textBits: ['hello'] });
    const partial = await f.performSearchRequest('q2');
    assert.equal(partial.text, 'hello\n');
    assert.equal(partial.links.length, 0);
    assert.equal(partial.images.length, 0);
});
