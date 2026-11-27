import { Schema } from 'effect';
import type { SchemaAST } from 'effect';
import { RequestEnvelopeSchema, UserSchema, payloadSchemas, resultSchemas } from '../../shared/api/schemas';
import type { RequestEnvelope, Operation, ResultOf, PayloadOf } from '../../shared/api/schemas';

type Guard = (value: unknown) => boolean;

/** Compile the validation-only subset of our boundary schemas to direct guards without copying records.
 * Unsupported codecs keep the normal decoder, including its transformations.
 * Filters still come from the shared schema: dates, intervals and limits have one owner.
 */
function guard(ast: SchemaAST.AST): Guard | undefined {
  if (ast.encoding || ast.context?.constructorDefault) {return undefined;}
  const options = (ast.annotations?.parseOptions ?? {}) as SchemaAST.ParseOptions;
  let shape: Guard;
  switch (ast._tag) {
    case 'String': shape = value => typeof value === 'string'; break;
    case 'Number': shape = value => typeof value === 'number'; break;
    case 'Boolean': shape = value => typeof value === 'boolean'; break;
    case 'Null': shape = value => value === null; break;
    case 'Undefined': shape = value => value === undefined; break;
    case 'Unknown': case 'Any': shape = () => true; break;
    case 'Literal': shape = value => value === ast.literal; break;
    case 'Union': {
      if (ast.mode !== 'anyOf') {return undefined;}
      const members = ast.types.map(guard);
      if (members.some(member => !member)) {return undefined;}
      shape = value => members.some(member => member!(value));
      break;
    }
    case 'Arrays': {
      if (ast.elements.length || ast.rest.length !== 1) {return undefined;}
      const item = guard(ast.rest[0]!);
      if (!item) {return undefined;}
      shape = value => {
        if (!Array.isArray(value)) {return false;}
        for (const entry of value) {if (!item(entry)) {return false;}}
        return true;
      };
      break;
    }
    case 'Objects': {
      // A decoder may strip extra properties. Only strict objects can safely be
      // returned unchanged after validation instead of copying the whole result.
      if (ast.indexSignatures.length || options.onExcessProperty !== 'error') {return undefined;}
      const fields = ast.propertySignatures.map(property => ({ key: property.name, optional: !!property.type.context?.isOptional, valid: guard(property.type) }));
      if (fields.some(field => !field.valid)) {return undefined;}
      const allowed = new Set(fields.map(field => field.key));
      shape = value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {return false;}
        const record = value as Record<PropertyKey, unknown>;
        for (const key of Reflect.ownKeys(record)) {if (!allowed.has(key)) {return false;}}
        for (const field of fields) {
          if (!Object.hasOwn(record, field.key)) { if (!field.optional) {return false;} }
          else if (!field.valid!(record[field.key])) {return false;}
        }
        return true;
      };
      break;
    }
    default: return undefined;
  }
  if (!ast.checks) {return shape;}
  const passes = (check: SchemaAST.Check<unknown>, value: unknown): boolean => check._tag === 'Filter'
    ? check.run(value, ast, options) === undefined : check.checks.every(item => passes(item, value));
  return value => shape(value) && ast.checks!.every(check => passes(check, value));
}

function decoder<A>(schema: Schema.ConstraintDecoder<A>): (value: unknown) => A {
  const valid = guard(schema.ast);
  return valid ? (value: unknown) => {
    if (!valid(value)) {throw new Error('Invalid boundary value');}
    return value as A;
  } : Schema.decodeUnknownSync(schema);
}
const resultDecoders = new Map<Operation, (value: unknown) => object>(
  (Object.keys(resultSchemas) as Array<Operation>).map(operation => [operation, decoder<object>(resultSchemas[operation])]),
);
const payloadDecoders = new Map<Operation, (value: unknown) => object>(
  (Object.keys(payloadSchemas) as Array<Operation>).map(operation => [operation, decoder<object>(payloadSchemas[operation])]),
);
const requestDecoder = decoder(RequestEnvelopeSchema);
const userDecoder = decoder(UserSchema);
export const decodeUser = (value: unknown): typeof UserSchema.Type => userDecoder(value);

export function decodeResult<O extends Operation>(operation: O, value: unknown): ResultOf<O> {
  return resultDecoders.get(operation)!(value) as ResultOf<O>;
}
export function decodePayload<O extends Operation>(operation: O, value: unknown): PayloadOf<O> {
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- Required by tsc for generic PayloadOf<O> (tsrs widens against empty-object payloads).
  return payloadDecoders.get(operation)!(value) as PayloadOf<O>;
}
export function decodeRequest(value: unknown): RequestEnvelope {
  return requestDecoder(value);
}
