import { parse } from '@babel/parser'

/** Parse the complete module, including type annotations, without executing it.
 * Node's --check does not consistently treat .ts input as TypeScript. */
export function parseTypeScript(source, sourceFilename) {
  parse(source, { sourceFilename, sourceType: 'module', plugins: ['typescript'] })
}
