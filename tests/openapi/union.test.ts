import { type SchemaType } from '../../src/types';
import { schemaTypeToOpenAPISchema } from '../../src/openapi/helpers';

const union = (...oneOf: SchemaType[]): SchemaType => ({ type: 'union', oneOf });
const scalar = union({ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' });
const nullableScalar = { oneOf: [{ type: 'string', nullable: true }, { type: 'number' }, { type: 'boolean' }] };

describe('schemaTypeToOpenAPISchema for unions', () => {
    it('makes the first typed member nullable instead of adding an untyped null member', () => {
        expect(schemaTypeToOpenAPISchema(scalar, {})).toEqual(nullableScalar);
    });

    it('applies to object properties and additional properties', () => {
        expect(schemaTypeToOpenAPISchema({ type: 'object', properties: { value: scalar } }, {})).toEqual({
            type: 'object',
            properties: { value: nullableScalar },
        });
        expect(schemaTypeToOpenAPISchema({ type: 'object', additionalProperties: scalar }, {})).toEqual({
            type: 'object',
            properties: {},
            additionalProperties: nullableScalar,
        });
    });

    it('adds null to the enum of the member made nullable', () => {
        expect(
            schemaTypeToOpenAPISchema(union({ type: 'string', enum: ['a'] }, { type: 'number' }, { type: 'null' }), {}),
        ).toEqual({
            oneOf: [{ type: 'string', enum: ['a', null], nullable: true }, { type: 'number' }],
        });
    });

    it('adds a null-only member when no member has a type', () => {
        expect(schemaTypeToOpenAPISchema(union({ type: 'null' }, { type: 'void' }), {})).toEqual({
            oneOf: [{ type: 'string', nullable: true, enum: [null] }],
        });
    });

    it('keeps unions without null as they are', () => {
        expect(schemaTypeToOpenAPISchema(union({ type: 'string' }, { type: 'number' }), {})).toEqual({
            oneOf: [{ type: 'string' }, { type: 'number' }],
        });
    });

    it('keeps a single nullable type as one nullable schema', () => {
        expect(schemaTypeToOpenAPISchema(union({ type: 'string' }, { type: 'null' }), {})).toEqual({
            type: 'string',
            nullable: true,
        });
    });
});
