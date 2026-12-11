const test = require('node:test');
const assert = require('node:assert/strict');
const OpenAI = require('openai');
const { MAX_LOCATIONS, MAX_TEXT_LENGTH, buildTripContext } = require('../lib/ai-context');
const { validateQuestion, createRateWindow } = require('../lib/ai-utils');
const {
    AIProviderError,
    DEFAULT_GEMINI_MODEL,
    GEMINI_OPENAI_BASE_URL,
    MAX_OUTPUT_TOKENS,
    answerTripQuestion,
    classifyProviderError,
    isConfigured
} = require('../lib/ai-provider');

test('AI context keeps expense currencies separate', () => {
    const context = buildTripContext({}, [
        { amount: 100, currency: 'TWD' },
        { amount: 50, currency: 'TWD' },
        { amount: 1000, currency: 'JPY' },
        { amount: 4, currency: '' }
    ]);
    assert.deepEqual(context.expenseSummary, [
        { currency: 'JPY', totalAmount: 1000, expenseCount: 1 },
        { currency: 'TWD', totalAmount: 150, expenseCount: 2 },
        { currency: 'UNKNOWN', totalAmount: 4, expenseCount: 1 }
    ]);
});

test('AI context is bounded and excludes chat, photos, and secrets', () => {
    const locations = Array.from({ length: MAX_LOCATIONS + 10 }, (_, index) => ({ name: `Place ${index}`, note: 'x'.repeat(MAX_TEXT_LENGTH + 20) }));
    const context = buildTripContext({ title: 'Trip', participants: ['a'], days: [{ dayNumber: 1, locations }], chatMessages: ['secret'], imageData: 'secret', password: 'secret' }, []);
    assert.equal(context.days[0].locations.length, MAX_LOCATIONS);
    assert.equal(context.days[0].locations[0].note.length, MAX_TEXT_LENGTH);
    const serialized = JSON.stringify(context);
    assert.doesNotMatch(serialized, /chatMessages|imageData|password|secret/);
});

test('AI question validation preserves exact non-empty text', () => {
    assert.equal(validateQuestion('   ').ok, false);
    assert.equal(validateQuestion('x'.repeat(1001)).ok, false);
    assert.deepEqual(validateQuestion('  question  '), { ok: true, value: '  question  ' });
});

test('AI rate window limits authenticated account requests and expires entries', () => {
    let time = 1000;
    const limiter = createRateWindow({ limit: 2, windowMs: 100, now: () => time });
    assert.equal(limiter.allow('alice'), true);
    assert.equal(limiter.allow('alice'), true);
    assert.equal(limiter.allow('alice'), false);
    assert.equal(limiter.allow('bob'), true);
    time += 101;
    assert.equal(limiter.allow('alice'), true);
});

test('AI provider errors map to controlled diagnostic categories', () => {
    assert.equal(classifyProviderError({ status: 401, code: 'invalid_api_key' }).category, 'AI_AUTH_ERROR');
    assert.equal(classifyProviderError({ status: 400, message: 'API key not valid. Please pass a valid API key.' }).category, 'AI_AUTH_ERROR');
    assert.equal(classifyProviderError({ status: 429, code: 'insufficient_quota' }).category, 'AI_BILLING_ERROR');
    assert.equal(classifyProviderError({ status: 429, code: 'rate_limit_exceeded' }).category, 'AI_RATE_LIMIT');
    assert.equal(classifyProviderError({ status: 404, code: 'model_not_found' }).category, 'AI_MODEL_ERROR');
    assert.equal(classifyProviderError({ status: 404, message: 'models/unknown-model is not found for API version' }).category, 'AI_MODEL_ERROR');
    assert.equal(classifyProviderError({ status: 500 }).category, 'AI_PROVIDER_FAILURE');
});

test('AI rate window defaults to 6 requests per 5 minutes', () => {
    let time = 10_000;
    const limiter = createRateWindow({ now: () => time });
    for (let i = 0; i < 6; i += 1) {
        assert.equal(limiter.allow('alice'), true);
    }
    assert.equal(limiter.allow('alice'), false);
    time += 5 * 60 * 1000 + 1;
    assert.equal(limiter.allow('alice'), true);
});

test('Gemini provider sends chat completions with expected baseURL, model, token cap, and prompt', async (t) => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevModel = process.env.GEMINI_MODEL;
    process.env.GEMINI_API_KEY = 'mock-gemini-key';
    delete process.env.GEMINI_MODEL;

    const calls = [];
    t.mock.method(OpenAI.Chat.Completions.prototype, 'create', async function (payload) {
        calls.push({
            baseURL: this._client.baseURL,
            apiKey: this._client.apiKey,
            payload
        });
        return {
            choices: [{ message: { content: '  建議早上先去淺草寺。  ' } }]
        };
    });

    try {
        assert.equal(isConfigured(), true);
        const context = buildTripContext({ title: 'Tokyo', days: [{ dayNumber: 1, locations: [{ name: '淺草寺' }] }] }, []);
        const answer = await answerTripQuestion('第一天去哪裡？', context);

        assert.equal(answer, '建議早上先去淺草寺。');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].baseURL, GEMINI_OPENAI_BASE_URL);
        assert.equal(calls[0].baseURL, 'https://generativelanguage.googleapis.com/v1beta/openai/');
        assert.equal(calls[0].apiKey, 'mock-gemini-key');
        assert.equal(calls[0].payload.model, DEFAULT_GEMINI_MODEL);
        assert.equal(calls[0].payload.model, 'gemini-3.8-flash');
        assert.equal(calls[0].payload.max_tokens, MAX_OUTPUT_TOKENS);
        assert.equal(calls[0].payload.max_tokens, 700);
        assert.equal(calls[0].payload.messages[0].role, 'system');
        assert.match(calls[0].payload.messages[0].content, /YashYash 的唯讀旅遊助理/);
        assert.equal(calls[0].payload.messages[1].role, 'user');
        assert.match(calls[0].payload.messages[1].content, /USER QUESTION\n第一天去哪裡？/);
        assert.match(calls[0].payload.messages[1].content, /淺草寺/);

        process.env.GEMINI_MODEL = 'gemini-custom-test';
        await answerTripQuestion('第二天去哪裡？', context);
        assert.equal(calls[1].payload.model, 'gemini-custom-test');
    } finally {
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        if (prevModel === undefined) delete process.env.GEMINI_MODEL;
        else process.env.GEMINI_MODEL = prevModel;
    }
});

test('Gemini provider classifies 429, 401, and 404 upstream errors without leaking details', async (t) => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'mock-gemini-key';

    let upstreamError;
    t.mock.method(OpenAI.Chat.Completions.prototype, 'create', async () => {
        throw upstreamError;
    });

    try {
        upstreamError = Object.assign(new Error('You exceeded your current quota'), { status: 429, code: 'insufficient_quota' });
        await assert.rejects(
            () => answerTripQuestion('Q', {}),
            err => err instanceof AIProviderError && err.category === 'AI_BILLING_ERROR' && err.providerStatus === 429
        );

        upstreamError = Object.assign(new Error('Incorrect API key provided'), { status: 401, code: 'invalid_api_key' });
        await assert.rejects(
            () => answerTripQuestion('Q', {}),
            err => err instanceof AIProviderError && err.category === 'AI_AUTH_ERROR' && err.providerStatus === 401
        );

        upstreamError = Object.assign(new Error('Model not found'), { status: 404, code: 'model_not_found' });
        await assert.rejects(
            () => answerTripQuestion('Q', {}),
            err => err instanceof AIProviderError && err.category === 'AI_MODEL_ERROR' && err.providerStatus === 404
        );
    } finally {
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
    }
});

test('Gemini provider fails gracefully when GEMINI_API_KEY is missing', async (t) => {
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    let called = false;
    t.mock.method(OpenAI.Chat.Completions.prototype, 'create', async () => {
        called = true;
        return { choices: [{ message: { content: 'unexpected' } }] };
    });

    try {
        assert.equal(isConfigured(), false);
        await assert.rejects(
            () => answerTripQuestion('Q', {}),
            err => err instanceof AIProviderError && err.category === 'AI_NOT_CONFIGURED'
        );
        assert.equal(called, false);
    } finally {
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
    }
});
