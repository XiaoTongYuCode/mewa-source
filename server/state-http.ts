import { cloneStateValue } from "./clone-state-value.js";
import type { RequestHandler, Response } from "express";
import type { StateCommands } from "./state-commands.js";

/** Adapt synchronous domain routes without letting an HTTP ACK escape a command. */
export function stateRoute(commands: StateCommands | undefined, handler: RequestHandler): RequestHandler {
  if (!commands) return handler;
  if (handler.constructor.name === 'AsyncFunction') throw new Error('State command route must be synchronous');
  return async (req, res) => {
    if (req.aborted || res.destroyed) return;
    const responses: Array<() => void> = [];
    const allowed = new Set(["status", "set", "header", "setHeader", "removeHeader", "cookie", "clearCookie", "json", "send", "end", "redirect", "type", "vary"]);
    const response = new Proxy(res, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (typeof key !== "string" || !allowed.has(key)) throw new Error("Streaming HTTP responses cannot run inside a state command");
        return (...args: unknown[]) => {
          // Capture a DTO before persistence; no draft object or mutable caller
          // payload can change the acknowledged result while PostgreSQL runs.
          const captured = cloneStateValue(args);
          responses.push(() => Reflect.apply(value, target, captured));
          return response;
        };
      },
      set() { throw new Error("Direct HTTP response mutation is not supported in a state command"); },
    }) as Response;
    await commands.mutate(() => {
      if (req.aborted || res.destroyed) return;
      const result = handler(req, response, error => { throw error ?? new Error("A state command route cannot delegate middleware"); });
      if (result && typeof (result as { then?: unknown }).then === "function") {
        // A non-async wrapper may still return a promise. Observe a later
        // rejection without letting its response or draft escape this command.
        void Promise.resolve(result).catch(() => {});
        throw new Error("State command route must be synchronous");
      }
    });
    if (!res.destroyed) for (const reply of responses) reply();
  };
}
