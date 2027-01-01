import type { Syn } from './syntax.ts';
import type { Sym } from './sym.ts';
import type { Loc } from './js.ts';

export interface Route {
  framework: 'aspnet' | 'spring' | 'fastapi' | 'express' | 'other';
  methods: string[] | null;
  path: Sym; at: Loc;
  /** Where each prefix was added, outermost first. */
  trail: Loc[];
  handler: Syn | null;
  /** Middleware that runs before the handler. */
  guards?: Syn[];
  /** The path or the way it is mounted could not be fully resolved. */
  partial?: string;
  /** Forwards everything below it to code that dispatches by itself. */
  opaque?: boolean;
  /** Ends in a wildcard whose text is a value, such as a file name, rather than a path to dispatch on. */
  tail?: boolean;
  fold: boolean;
}
export const locOf = (n: Syn): Loc => ({ file: n.src.path, line: n.line });
