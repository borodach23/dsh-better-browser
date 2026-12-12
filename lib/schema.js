/**
 * Raw JSON Schema builders for tool parameters plus the validator that runs before every tool
 * body. Raw-schema tools own their input validation in DSH, so nothing reaches a client command
 * without passing `validateArgs`.
 */
import { fail } from './errors.js'

/** @returns {object} string schema. */
export function str(description, extra = {}) {
  return { type: 'string', description, ...extra }
}

/** @returns {object} number schema. */
export function num(description, extra = {}) {
  return { type: 'number', description, ...extra }
}

/** @returns {object} integer schema. */
export function int(description, extra = {}) {
  return { type: 'integer', description, ...extra }
}

/** @returns {object} boolean schema. */
export function bool(description) {
  return { type: 'boolean', description }
}

/** @returns {object} string enum schema. */
export function oneOf(values, description) {
  return { type: 'string', enum: [...values], description }
}

/** @returns {object} array schema. */
export function arr(items, description, extra = {}) {
  return { type: 'array', items, description, ...extra }
}

/** @returns {object} schema for a value of one of several types, one variant per type. */
export function anyOf(variants, description) {
  return { anyOf: [...variants], description }
}

/**
 * @param {Record<string, object>} properties
 * @param {readonly string[]} [required]
 * @param {string} [description]
 * @returns {object} closed object schema.
 */
export function obj(properties, required = [], description) {
  return {
    type: 'object',
    ...(description === undefined ? {} : { description }),
    properties,
    required: [...required],
    additionalProperties: false,
  }
}

/** Open object schema for tool outputs: extra fields are tolerated. */
export function outputSchema(properties = {}) {
  return { type: 'object', additionalProperties: true, properties }
}

/**
 * Validate tool arguments against the supported JSON Schema subset.
 * @param {object} schema
 * @param {unknown} value
 * @returns {object} the arguments (unchanged) when valid.
 * @throws {BrowserError} INVALID_ARGS listing every problem.
 */
export function validateArgs(schema, value) {
  const errors = []
  check(schema, value === undefined ? {} : value, 'args', errors, new Set())
  if (errors.length > 0) throw fail('INVALID_ARGS', errors.slice(0, 8).join('; '))
  return value ?? {}
}

const TYPE_NAMES = { string: 'a string', number: 'a number', integer: 'an integer', boolean: 'a boolean', object: 'an object', array: 'an array' }

/** The JSON Schema type name of a value. */
function jsonType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** "a string, a number or a boolean" for the variants of an anyOf. */
function spellTypes(variants) {
  const names = [...new Set(variants.map(variant => TYPE_NAMES[variant.type] ?? String(variant.type)))]
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
}

/**
 * @param {Set<object>} listed - object schemas whose parameter names an error already listed, so
 *   items of one array do not repeat the same list.
 */
function check(schema, value, path, errors, listed) {
  if (schema === undefined || schema === null) return
  if (Array.isArray(schema.anyOf)) {
    const type = jsonType(value)
    const variant = schema.anyOf.find(item => item.type === type || (type === 'number' && item.type === 'integer'))
    if (variant === undefined) errors.push(`${path} must be ${spellTypes(schema.anyOf)}`)
    else check(variant, value, path, errors, listed)
    return
  }
  switch (schema.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${path} must be an object`)
        return
      }
      const properties = schema.properties ?? {}
      for (const key of schema.required ?? []) {
        if (value[key] === undefined) errors.push(`${path}.${key} is required`)
      }
      const unknown = Object.keys(value).filter(key => value[key] !== undefined && properties[key] === undefined)
      if (unknown.length > 0 && schema.additionalProperties === false) {
        const names = Object.keys(properties)
        const known = listed.has(schema) || names.length === 0 ? '' : `; known parameters: ${names.join(', ')}`
        listed.add(schema)
        errors.push(unknown.length === 1 ? `${path}.${unknown[0]} is not a known parameter${known}` : `${path} has unknown parameters ${unknown.join(', ')}${known}`)
      }
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || properties[key] === undefined) continue
        check(properties[key], item, `${path}.${key}`, errors, listed)
      }
      return
    }
    case 'array': {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`)
        return
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} needs at least ${schema.minItems} item(s)`)
      if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} allows at most ${schema.maxItems} item(s)`)
      value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`, errors, listed))
      return
    }
    case 'string': {
      if (typeof value !== 'string') {
        errors.push(`${path} must be a string`)
        return
      }
      if (schema.enum !== undefined && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(', ')}`)
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path} must not be shorter than ${schema.minLength}`)
      if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path} must not be longer than ${schema.maxLength}`)
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path} must match ${schema.pattern}`)
      return
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${path} must be a number`)
        return
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) errors.push(`${path} must be an integer`)
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be ≥ ${schema.minimum}`)
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be ≤ ${schema.maximum}`)
      return
    }
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`)
      return
    default:
  }
}
