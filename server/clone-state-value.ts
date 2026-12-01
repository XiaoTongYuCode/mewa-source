import { current, isDraft } from "immer";

/** Materialize draft-bearing DTOs before Proxy revocation, then validate cloneability. */
export function cloneStateValue<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const materialize = (item: unknown): unknown => {
    if (!item || typeof item !== "object") return item;
    if (isDraft(item)) return current(item);
    if (seen.has(item)) return seen.get(item);
    if (item instanceof Map) {
      const result = new Map(); seen.set(item,result);
      for (const [key,entry] of item) result.set(materialize(key),materialize(entry));
      return result;
    }
    if (item instanceof Set) {
      const result = new Set(); seen.set(item,result);
      for (const entry of item) result.add(materialize(entry));
      return result;
    }
    // These structured-clone values do not contain application state drafts.
    if (item instanceof Date || item instanceof RegExp || item instanceof ArrayBuffer || ArrayBuffer.isView(item)
      || item instanceof Error || item instanceof Promise || item instanceof WeakMap || item instanceof WeakSet || item instanceof WeakRef
      || typeof SharedArrayBuffer !== "undefined" && item instanceof SharedArrayBuffer || typeof Blob !== "undefined" && item instanceof Blob) return item;
    const result: Record<string,unknown> | unknown[] = Array.isArray(item) ? new Array(item.length) : Object.create(Object.getPrototypeOf(item));
    seen.set(item,result);
    for (const key of Object.keys(item)) Object.defineProperty(result,key,{value:materialize((item as Record<string,unknown>)[key]),enumerable:true,writable:true,configurable:true});
    return result;
  };
  return structuredClone(materialize(value)) as T;
}
