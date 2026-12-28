import 'reflect-metadata';

import express from 'express';
import { type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { Constantia } from '../../src/constantia';
import { ExpressAdapter } from '../../src/adapters';
import { File as UploadedFile } from '../../src/types';
import { Body, Controller, File, Post } from '../../src/decorators';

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

describe('ExpressAdapter request bodies', () => {
    let server: Server;

    beforeAll(() => {
        const app = express();
        const framework = new Constantia(new ExpressAdapter(app));
        framework.registerControllers([FormController]);
        framework.finalize();
        server = app.listen(0);
    });

    afterAll(() => {
        server.close();
    });

    afterEach(() => {
        [Object, Object.prototype, Object.prototype.toString].forEach((target) =>
            Reflect.deleteProperty(target, 'polluted'),
        );
    });

    const post = async (path: string, init: RequestInit) => {
        const { port } = server.address() as AddressInfo;
        const res = await fetch(`http://127.0.0.1:${port}/forms${path}`, { method: 'POST', ...init });
        return { status: res.status, body: await res.json() };
    };

    const postJson = (path: string, body: string) =>
        post(path, { body, headers: { 'content-type': 'application/json' } });

    const postMultipart = (...fields: [string, string][]) => {
        const form = new FormData();
        fields.forEach(([name, value]) => form.append(name, value));
        form.append('_file', new Blob(['content']), 'file.txt');
        return post('/multipart', { body: form });
    };

    describe('JSON', () => {
        it.each(['__proto__[polluted]', 'constructor[prototype][polluted]', 'user[name]', 'items[0][id]'])(
            'keeps %s as a literal name',
            async (key) => {
                const res = await postJson('/json', JSON.stringify({ [key]: 'yes' }));

                expect(({} as Record<string, unknown>).polluted).toBeUndefined();
                expect(res).toEqual({ status: 200, body: { [key]: 'yes' } });
            },
        );

        it('does not read declared properties from a __proto__ key', async () => {
            const res = await postJson('/profile', '{"name":"Ada","__proto__":{"role":"admin"}}');
            expect(res).toEqual({ status: 200, body: { name: 'Ada' } });
        });

        it('does not take inherited Object members for declared properties', async () => {
            const res = await postJson('/inherited', '{"name":"Ada"}');
            expect(res).toEqual({ status: 200, body: { name: 'Ada' } });
        });

        it('does not let a __proto__ key become the prototype of an index-signature object', async () => {
            const res = await postJson('/settings', '{"settings":{"__proto__":{"role":"admin"}}}');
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

        it('does not let a field set the length of an array', async () => {
            const res = await postMultipart(['items[0]', 'yes'], ['items[length]', '5000']);
            expect(res.status).toBe(400);
        });
    });
});
