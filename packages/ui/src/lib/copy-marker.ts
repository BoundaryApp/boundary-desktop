/**
 * Lets a build count the copies of this package in its output. The sheet stack in use-dismiss and
 * the owner document context are module state, so a page must hold one copy. This statement stays
 * in a minified bundle once per copy; Boundary Desktop's build looks for it.
 */
Reflect.set(globalThis, "@boundaryapp/ui copy", true)

export {}
