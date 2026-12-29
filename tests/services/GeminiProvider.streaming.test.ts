import { ApiError } from '@google/genai';
import { App } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GeminiProvider } from '../../src/services/GeminiProvider';
import { VaultIntelligenceSettings } from '../../src/settings';
import { ProviderError } from '../../src/types/providers';

vi.mock('obsidian', () => ({
    App: vi.fn(),
    Notice: vi.fn(),
}));

describe('GeminiProvider Streaming', () => {
    let service: GeminiProvider;
    let mockApp: App;
    let mockSettings: VaultIntelligenceSettings;

    beforeEach(() => {
        vi.clearAllMocks();
        mockSettings = {
            geminiRetries: 0,
            googleApiKey: 'AIzaTest',
        } as any;
        mockApp = {} as any;
        service = new GeminiProvider(mockSettings, mockApp);
    });

    it('should aggregate text chunks', async () => {
        // Mock the SDK response
        const mockStream = (async function* () {
            await Promise.resolve();
            yield { 
                candidates: [{ content: { parts: [{ text: 'Hello' }] } }]
            };
            yield { 
                candidates: [{ content: { parts: [{ text: ' world' }] } }]
            };
        })();

        (service as any).getClient = vi.fn().mockResolvedValue({
            models: {
                generateContentStream: vi.fn().mockResolvedValue(mockStream)
            }
        });

        const chunks: any[] = [];
        for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], {})) {
            chunks.push(chunk);
        }

        // Now expected 3 chunks: 'Hello', ' world', and final rawContent chunk
        expect(chunks).toHaveLength(3);
        expect(chunks[0].text).toBe('Hello');
        expect(chunks[1].text).toBe(' world');
        expect(chunks[2].rawContent).toHaveLength(2);
    });

    it('should aggregate and merge partial functionCall arguments', async () => {
        // Mock partial tool calls across chunks
        const mockStream = (async function* () {
            await Promise.resolve();
            yield { 
                candidates: [{ content: { parts: [{ functionCall: { args: { first: 'part' }, name: 'test_tool' } }] } }]
            };
            yield { 
                candidates: [{ content: { parts: [{ functionCall: { args: { second: 'half' }, name: 'test_tool' } }] } }]
            };
        })();

        (service as any).getClient = vi.fn().mockResolvedValue({
            models: {
                generateContentStream: vi.fn().mockResolvedValue(mockStream)
            }
        });

        const chunks: any[] = [];
        for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], {})) {
            chunks.push(chunk);
        }

        // Now expected 1 chunk: the final one with aggregated tool calls
        expect(chunks).toHaveLength(1);
        expect(chunks[0].toolCalls[0].args).toEqual({ first: 'part', second: 'half' });
        expect(chunks[0].isDone).toBe(true);
    });

    it('should honor AbortSignal and stop yielding', async () => {
        const controller = new AbortController();
        const mockStream = (async function* () {
            await Promise.resolve();
            yield { 
                candidates: [{ content: { parts: [{ text: 'Chunk 1' }] } }]
            };
            controller.abort();
            yield { 
                candidates: [{ content: { parts: [{ text: 'Chunk 2' }] } }]
            };
        })();

        (service as any).getClient = vi.fn().mockResolvedValue({
            models: {
                generateContentStream: vi.fn().mockResolvedValue(mockStream)
            }
        });

        const chunks: any[] = [];
        try {
            for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], { signal: controller.signal })) {
                chunks.push(chunk);
            }
        } catch {
            // Some implementations might throw on abort
        }

        // Expected 1 chunk: 'Chunk 1'. Final chunk is NOT yielding because of abort.
        expect(chunks).toHaveLength(1);
        expect(chunks[0].text).toBe('Chunk 1');
    });

    it('should maintain thought_signature state across chunks', async () => {
        const mockStream = (async function* () {
            await Promise.resolve();
            // Chunk 1: Thought signature only
            yield { 
                candidates: [{ content: { parts: [{ thought_signature: 'sig_123' } as any] } }]
            };
            // Chunk 2: Function call without signature
            yield { 
                candidates: [{ content: { parts: [{ functionCall: { args: { query: 'test' }, name: 'vault_search' } }] } }]
            };
        })();

        (service as any).getClient = vi.fn().mockResolvedValue({
            models: {
                generateContentStream: vi.fn().mockResolvedValue(mockStream)
            }
        });

        const chunks: any[] = [];
        for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], {})) {
            chunks.push(chunk);
        }

        // Now expected 1 chunk: the final one with the aggregated call and signature
        expect(chunks).toHaveLength(1);
        const toolCallChunk = chunks[0];
        expect(toolCallChunk.toolCalls).toBeDefined();
        expect(toolCallChunk.toolCalls[0].thought_signature).toBe('sig_123');
        expect(toolCallChunk.isDone).toBe(true);
    });

    it('should yield rawContent in the final chunk for history preservation', async () => {
        const mockStream = (async function* () {
            await Promise.resolve();
            yield { 
                candidates: [{ content: { parts: [{ text: 'Final Answer' }] } }]
            };
        })();

        (service as any).getClient = vi.fn().mockResolvedValue({
            models: {
                generateContentStream: vi.fn().mockResolvedValue(mockStream)
            }
        });

        const chunks: any[] = [];
        for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], {})) {
            chunks.push(chunk);
        }

        const finalChunk = chunks[chunks.length - 1];
        expect(finalChunk.rawContent).toBeDefined();
        expect(finalChunk.rawContent[0].text).toBe('Final Answer');
    });

    it('should bound the stream open with SDK retries and carry the abort signal', async () => {
        const controller = new AbortController();
        const mockStream = (async function* () {
            await Promise.resolve();
            yield { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
        })();
        const generateContentStream = vi.fn().mockResolvedValue(mockStream);
        (service as any).getClient = vi.fn().mockResolvedValue({ models: { generateContentStream } });

        for await (const _chunk of service.generateMessageStream(
            [{ content: 'hi', role: 'user' }],
            { modelId: 'gemini-4-neon', signal: controller.signal }
        )) {
            // Drain the stream; only the request parameters are under test here.
        }

        const params = generateContentStream.mock.calls[0]?.[0] as {
            config: {
                abortSignal?: AbortSignal,
                httpOptions?: {
                    retryOptions?: { attempts?: number, httpStatusCodes?: number[], maxDelay?: number },
                    timeout?: number
                }
            }
        };
        expect(params.config.httpOptions?.retryOptions?.attempts).toBe(4);
        expect(params.config.httpOptions?.retryOptions?.maxDelay).toBe(10);
        expect(params.config.httpOptions?.retryOptions?.httpStatusCodes).not.toContain(429);
        // A timeout here would be a whole-stream deadline, cutting long answers off.
        expect(params.config.httpOptions?.timeout).toBeUndefined();
        expect(params.config.abortSignal).toBe(controller.signal);
    });

    it('should wrap a statusless transport failure with the model and connection guidance', async () => {
        (service as any).getClient = vi.fn().mockResolvedValue({
            models: { generateContentStream: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) }
        });

        const error = await service.generateMessageStream(
            [{ content: 'hi', role: 'user' }],
            { modelId: 'gemini-4-neon' }
        ).next().then(() => null, (e: unknown) => e);

        expect(error).toBeInstanceOf(ProviderError);
        const providerError = error as ProviderError;
        expect(providerError.provider).toBe('google');
        expect(providerError.status).toBeUndefined();
        expect(providerError.message).toContain('gemini-4-neon');
        expect(providerError.message).toContain('Failed to fetch');
        expect(providerError.message).toContain('proxy');
    });

    it('should keep the SDK status and Google message when the request is rejected by the API', async () => {
        const apiError = new ApiError({
            message: JSON.stringify({
                error: {
                    code: 429,
                    message: 'You exceeded your current quota, please check your plan and billing details.',
                    status: 'RESOURCE_EXHAUSTED'
                }
            }),
            status: 429
        });
        (service as any).getClient = vi.fn().mockResolvedValue({
            models: { generateContentStream: vi.fn().mockRejectedValue(apiError) }
        });

        const error = await service.generateMessageStream(
            [{ content: 'hi', role: 'user' }],
            { modelId: 'gemini-4-neon' }
        ).next().then(() => null, (e: unknown) => e);

        expect(error).toBeInstanceOf(ProviderError);
        const providerError = error as ProviderError;
        expect(providerError.status).toBe(429);
        expect(providerError.message).toContain('Status 429');
        // The JSON envelope is unwrapped, so the user reads Google's sentence.
        expect(providerError.message).toContain('exceeded your current quota');
        expect(providerError.message).not.toContain('"error"');
        expect(providerError.message).not.toContain('proxy');
    });

    it('should rethrow a cancellation before the first chunk without relabelling it', async () => {
        const controller = new AbortController();
        controller.abort();
        const abortError = new DOMException('The operation was aborted.', 'AbortError');
        (service as any).getClient = vi.fn().mockResolvedValue({
            models: { generateContentStream: vi.fn().mockRejectedValue(abortError) }
        });

        const error = await service.generateMessageStream(
            [{ content: 'hi', role: 'user' }],
            { signal: controller.signal }
        ).next().then(() => null, (e: unknown) => e);

        expect(error).toBe(abortError);
        expect(error).not.toBeInstanceOf(ProviderError);
    });

    it('should not re-request the stream when it fails after the first chunk', async () => {
        const generateContentStream = vi.fn().mockImplementation(() => Promise.resolve((async function* () {
            await Promise.resolve();
            yield { candidates: [{ content: { parts: [{ text: 'Partial' }] } }] };
            throw new TypeError('Failed to fetch');
        })()));
        (service as any).getClient = vi.fn().mockResolvedValue({ models: { generateContentStream } });

        const chunks: any[] = [];
        const error = await (async () => {
            try {
                for await (const chunk of service.generateMessageStream([{ content: 'hi', role: 'user' }], {})) {
                    chunks.push(chunk);
                }
                return null;
            } catch (e: unknown) {
                return e;
            }
        })();

        expect(chunks.filter(chunk => chunk.text === 'Partial')).toHaveLength(1);
        expect(generateContentStream).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(ProviderError);
        expect((error as ProviderError).message).toContain('Streaming error');
    });
});

