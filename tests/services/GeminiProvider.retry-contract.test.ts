import { GoogleGenAI } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';

/**
 * Contract test against the installed `@google/genai` build.
 *
 * The plugin relies on one SDK behaviour that is not obvious from the public types:
 * `generateContentStreamWithContinuation` opens the first hop *outside* its continuation
 * loop, so a rejected connect there is the caller's to retry through
 * `httpOptions.retryOptions`. Without retry options `apiCall` performs a single fetch.
 *
 * If a future SDK release stops honouring `retryOptions` for that hop, the Researcher
 * silently loses its retry, so this test drives the real client with a transport that
 * fails once and asserts two fetch calls and a body read exactly once.
 */
describe('@google/genai stream retry contract', () => {
    it('should retry a rejected first hop and read the body once', async () => {
        const sse = [
            'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}',
            '',
            'data: {"candidates":[{"content":{"parts":[{"text":" world"}]},"finishReason":"STOP"}]}',
            '',
            ''
        ].join('\n');

        let calls = 0;
        const flakyFetch = vi.fn(async (): Promise<Response> => {
            calls += 1;
            if (calls === 1) {
                throw new TypeError('Failed to fetch');
            }
            return new Response(sse, {
                headers: { 'content-type': 'text/event-stream' },
                status: 200
            });
        });

        const client = new GoogleGenAI({
            apiKey: 'test-key',
            httpOptions: {
                fetch: flakyFetch as unknown as typeof fetch,
                retryOptions: { attempts: 2, initialDelay: 0.01, maxDelay: 0.02 }
            }
        });

        const response = await client.models.generateContentStream({
            contents: [{ parts: [{ text: 'hi' }], role: 'user' }],
            model: 'gemini-4-neon'
        });

        const texts: string[] = [];
        for await (const chunk of response) {
            const text = chunk.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) texts.push(text);
        }

        expect(flakyFetch).toHaveBeenCalledTimes(2);
        expect(texts).toEqual(['Hello', ' world']);
    });
});
