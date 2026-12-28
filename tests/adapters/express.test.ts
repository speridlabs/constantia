import 'reflect-metadata';

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { jest } from '@jest/globals';
import { once } from 'node:events';
import { type Server } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { connect, type AddressInfo } from 'node:net';

import { Constantia } from '../../src/constantia';
import { ExpressAdapter } from '../../src/adapters';
import { File as UploadedFile, type Middleware } from '../../src/types';
import { Body, Controller, File, Files, Post, Use } from '../../src/decorators';

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'constantia-'));
const storedFiles = () => fs.readdirSync(uploadDir);

const waitForStoredFiles = async (count: number) => {
    for (let i = 0; i < 100 && storedFiles().length !== count; i++) await setTimeout(10);
    expect(storedFiles()).toHaveLength(count);
};

let filesSeenByMiddleware: string[] | undefined;
let settleAborted: (error?: unknown) => void;

const deny: Middleware = async (ctx) => {
    await setTimeout(50);
    filesSeenByMiddleware = storedFiles();
    ctx.response.status(401).end();
};

const continueAfterAbort: Middleware = async (ctx, next) => {
    await once(ctx.request as express.Request, 'close').catch(() => undefined);
    await next().then(settleAborted, settleAborted);
};

@Controller('/forms')
class FormController {
    @Post('/json')
    json(@Body() body: object): object {
        return body;
    }

    @Post('/multipart')
    multipart(@Body() body: object, @File({}) _file: UploadedFile): object {
        return body;
    }

    @Post('/profile')
    profile(@Body() body: { name: string; role?: string }): object {
        return body;
    }

    @Post('/inherited')
    inherited(@Body() body: { name: string; valueOf?: string }): object {
        return body;
    }

    @Post('/settings')
    settings(@Body() body: { settings: Record<string, object> }): object {
        return { inheritsRole: 'role' in body.settings };
    }
}

@Controller('/uploads')
class UploadController {
    @Post('/read')
    read(@Files() files: UploadedFile[]): object {
        return files.map((file) => ({ size: file.size, content: fs.readFileSync(file.tempFilePath, 'utf8') }));
    }

    @Post('/limited')
    limited(@Files({ maxFileSize: 10 }) files: UploadedFile[]): object {
        return { size: files[0].size };
    }

    @Post('/kept')
    kept(@Files() files: UploadedFile[]): object {
        files[0].keepAlive();
        return { path: files[0].tempFilePath };
    }

    @Post('/named')
    named(@File('document', {}) document: UploadedFile): object {
        return { size: document.size };
    }

    @Use(deny)
    @Post('/denied')
    denied(@Files() _files: UploadedFile[]): object {
        return {};
    }

    @Use(continueAfterAbort)
    @Post('/aborted-early')
    abortedEarly(@Files() _files: UploadedFile[]): object {
        return {};
    }
}

describe('ExpressAdapter request bodies', () => {
    let server: Server;

    beforeAll(() => {
        jest.spyOn(os, 'tmpdir').mockReturnValue(uploadDir);

        const app = express();
        const framework = new Constantia(new ExpressAdapter(app));
        framework.registerControllers([FormController, UploadController]);
        framework.finalize();
        server = app.listen(0);
    });

    afterAll(() => {
        server.close();
        server.closeAllConnections();
        jest.restoreAllMocks();
        fs.rmSync(uploadDir, { recursive: true });
    });

    afterEach(() => {
        [Object, Object.prototype, Object.prototype.toString].forEach((target) =>
            Reflect.deleteProperty(target, 'polluted'),
        );
    });

    const post = async (path: string, init: RequestInit) => {
        const { port } = server.address() as AddressInfo;
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', ...init });
        const text = await res.text();
        return { status: res.status, body: text && JSON.parse(text) };
    };

    const postJson = (path: string, body: string) =>
        post(path, { body, headers: { 'content-type': 'application/json' } });

    const postMultipart = (...fields: [string, string][]) => {
        const form = new FormData();
        fields.forEach(([name, value]) => form.append(name, value));
        form.append('_file', new Blob(['content']), 'file.txt');
        return post('/forms/multipart', { body: form });
    };

    describe('JSON', () => {
        it.each(['__proto__[polluted]', 'constructor[prototype][polluted]', 'user[name]', 'items[0][id]'])(
            'keeps %s as a literal name',
            async (key) => {
                const res = await postJson('/forms/json', JSON.stringify({ [key]: 'yes' }));

                expect(({} as Record<string, unknown>).polluted).toBeUndefined();
                expect(res).toEqual({ status: 200, body: { [key]: 'yes' } });
            },
        );

        it('does not read declared properties from a __proto__ key', async () => {
            const res = await postJson('/forms/profile', '{"name":"Ada","__proto__":{"role":"admin"}}');
            expect(res).toEqual({ status: 200, body: { name: 'Ada' } });
        });

        it('does not take inherited Object members for declared properties', async () => {
            const res = await postJson('/forms/inherited', '{"name":"Ada"}');
            expect(res).toEqual({ status: 200, body: { name: 'Ada' } });
        });

        it('does not let a __proto__ key become the prototype of an index-signature object', async () => {
            const res = await postJson('/forms/settings', '{"settings":{"__proto__":{"role":"admin"}}}');
            expect(res).toEqual({ status: 200, body: { inheritsRole: false } });
        });
    });

    describe('multipart', () => {
        it('expands bracketed names into objects and arrays', async () => {
            const res = await postMultipart(
                ['title', 'Order'],
                ['user[name]', 'Ada'],
                ['user[address][city]', 'Madrid'],
                ['items[0][id]', '1'],
                ['items[1][id]', '2'],
            );

            expect(res).toEqual({
                status: 200,
                body: {
                    title: 'Order',
                    user: { name: 'Ada', address: { city: 'Madrid' } },
                    items: [{ id: 1 }, { id: 2 }],
                },
            });
        });

        it.each([
            '__proto__[polluted]',
            'constructor[prototype][polluted]',
            'user[__proto__][polluted]',
            'user[constructor][polluted]',
            'user[prototype]',
        ])('rejects %s', async (name) => {
            const res = await postMultipart([name, 'yes']);

            expect(Object).not.toHaveProperty('polluted');
            expect(res.status).toBe(400);
        });

        it('does not write to inherited members', async () => {
            const res = await postMultipart(['user[toString][polluted]', 'yes']);

            expect(Object.prototype.toString).not.toHaveProperty('polluted');
            expect(res).toEqual({ status: 200, body: { user: { toString: { polluted: 'yes' } } } });
        });

        it.each([
            ['a', 'a[b]'],
            ['a[b]', 'a'],
            ['a[b]', 'a[b][c]'],
            ['a[0]', 'a[b]'],
        ])('rejects %s together with %s', async (first, second) => {
            const res = await postMultipart([first, 'null'], [second, 'null']);
            expect(res.status).toBe(400);
        });

        it('accepts array indexes below 1000 only', async () => {
            expect((await postMultipart(['items[999]', 'yes'])).status).toBe(200);
            expect((await postMultipart(['items[1000]', 'yes'])).status).toBe(400);
            expect((await postMultipart(['items[1000][id]', 'yes'])).status).toBe(400);
        });

        it('deletes the uploaded file when the fields are rejected', async () => {
            await waitForStoredFiles(0);
            expect((await postMultipart(['__proto__[polluted]', 'yes'])).status).toBe(400);
            await waitForStoredFiles(0);
        });

        it('does not let a field set the length of an array', async () => {
            const res = await postMultipart(['items[0]', 'yes'], ['items[length]', '5000']);
            expect(res.status).toBe(400);
        });
    });

    describe('raw uploads', () => {
        const postRaw = (path: string, body: string | Uint8Array) =>
            post(path, { body, headers: { 'content-type': 'application/octet-stream' } });

        const openPartialUpload = async (path: string) => {
            const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
            await once(socket, 'connect');
            socket.write(
                `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\n` +
                    'Content-Length: 1000\r\n\r\npartial',
            );
            return socket;
        };

        it('hands the body to the handler as a file and deletes it afterwards', async () => {
            const res = await postRaw('/uploads/read', 'content');

            expect(res).toEqual({ status: 200, body: [{ size: 7, content: 'content' }] });
            await waitForStoredFiles(0);
        });

        it('keeps the file when the handler calls keepAlive', async () => {
            const res = await postRaw('/uploads/kept', 'content');

            await setTimeout(50);
            expect(fs.readFileSync(res.body.path, 'utf8')).toBe('content');
            fs.rmSync(res.body.path);
        });

        it('does not store the body before the middlewares accept the request', async () => {
            const res = await postRaw('/uploads/denied', 'content');

            expect(res.status).toBe(401);
            expect(filesSeenByMiddleware).toEqual([]);
            await waitForStoredFiles(0);
        });

        it('answers 413 when the body exceeds maxFileSize', async () => {
            expect(await postRaw('/uploads/limited', '0123456789')).toEqual({ status: 200, body: { size: 10 } });
            expect((await postRaw('/uploads/limited', '0123456789a')).status).toBe(413);
            expect((await postRaw('/uploads/limited', new Uint8Array(5_000_000))).status).toBe(413);
            await waitForStoredFiles(0);
        });

        it('deletes the file when the parameters are rejected', async () => {
            expect((await postRaw('/uploads/named', 'content')).status).toBe(400);
            await waitForStoredFiles(0);
        });

        it('deletes the file when the client aborts the upload', async () => {
            const socket = await openPartialUpload('/uploads/read');
            await waitForStoredFiles(1);

            socket.destroy();
            await waitForStoredFiles(0);
        });

        it('stores nothing when the client aborts before the middlewares finish', async () => {
            const settled = new Promise<unknown>((resolve) => (settleAborted = resolve));
            const socket = await openPartialUpload('/uploads/aborted-early');
            await setTimeout(50);

            socket.destroy();
            expect(await settled).toMatchObject({ status: 400 });
            await waitForStoredFiles(0);
        });
    });
});
