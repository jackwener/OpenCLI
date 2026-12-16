import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { mockSendChatGPTMessage, mockUploadChatGPTFiles, mockWaitForChatGPTResponse } = vi.hoisted(() => ({
    mockSendChatGPTMessage: vi.fn(),
    mockUploadChatGPTFiles: vi.fn(),
    mockWaitForChatGPTResponse: vi.fn(),
}));

vi.mock('./utils.js', () => ({
    CHATGPT_DOMAIN: 'chatgpt.com',
    prepareChatGPTPromptTarget: async () => '/c/test-conv',
    getVisibleMessages: async () => [],
    sendChatGPTMessage: mockSendChatGPTMessage,
    uploadChatGPTFiles: mockUploadChatGPTFiles,
    waitForChatGPTResponse: mockWaitForChatGPTResponse,
    getChatGPTResponsePairCounts: () => new Map(),
}));

import { askFileCommand } from './ask-file.js';

describe('chatgpt/ask-file command', () => {
    let tmpDir;
    const page = {};

    beforeEach(() => {
        vi.clearAllMocks();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-ask-file-test-'));
        mockUploadChatGPTFiles.mockResolvedValue({ ok: true, files: ['test.png'] });
        mockSendChatGPTMessage.mockResolvedValue({ conversationId: 'test-conv', conversationUrl: 'https://chatgpt.com/c/test-conv' });
        mockWaitForChatGPTResponse.mockResolvedValue('File received.');
    });

    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    it('does not send a prompt or wait for a reply when attachment confirmation fails', async () => {
        mockUploadChatGPTFiles.mockResolvedValue({ ok: false, reason: 'attachment not ready' });
        await expect(askFileCommand.func(page, { prompt: 'summarize', file: 'doc.txt' })).rejects.toThrow('attachment not ready');
        expect(mockSendChatGPTMessage).not.toHaveBeenCalled();
        expect(mockWaitForChatGPTResponse).not.toHaveBeenCalled();
    });

    it('rejects empty prompts', async () => {
        const filePath = path.join(tmpDir, 'sample.txt');
        fs.writeFileSync(filePath, 'hello');
        await expect(askFileCommand.func(page, { prompt: '', file: filePath }))
            .rejects.toThrow('non-empty prompt');
    });

    it('rejects missing --file argument', async () => {
        await expect(askFileCommand.func(page, { prompt: 'hello', file: '' }))
            .rejects.toThrow('requires at least one file path');
    });

    it('successfully uploads file, sends prompt, and returns structured result', async () => {
        const filePath = path.join(tmpDir, 'doc.txt');
        fs.writeFileSync(filePath, 'sample content');

        const result = await askFileCommand.func(page, { prompt: 'summarize', file: filePath });
        expect(mockUploadChatGPTFiles).toHaveBeenCalledWith(page, [filePath], '/c/test-conv');
        expect(mockSendChatGPTMessage).toHaveBeenCalledWith(page, 'summarize', '/c/test-conv');
        expect(mockWaitForChatGPTResponse).toHaveBeenCalledWith(page, 0, 'summarize', 120,
            expect.objectContaining({ conversationUrl: 'https://chatgpt.com/c/test-conv' }));
        expect(result).toEqual([{
            conversation_id: 'test-conv',
            conversation_url: 'https://chatgpt.com/c/test-conv',
            attachments: 1,
            response: 'File received.',
        }]);
    });
});
